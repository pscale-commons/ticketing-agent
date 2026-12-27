// Grain issuance — one place to do the actual issuance work.
//
// Used by:
//   - routes/webhook.ts (Stripe payment success)
//   - routes/purchase.ts (gift redemption succeeds)
//   - routes/admin.ts   (manual mark-paid)
//
// All three flows do the same end-of-flow work: derive the per-grain
// passphrase, build the [ticket ...] envelope from the product config,
// call grain.establish, then mark the SQLite row paid. Anything that
// rolls back to "purchase failed" path needs the same UPDATE.

import { derivePassphrase } from './grain-passphrase.js';
import { buildTicket } from './envelope.js';
import { establish, type GrainAddress } from './grain.js';
import { deriveCollectivePassphrase } from './audit.js';
import { parseWholeBlock } from './pscale.js';
import { owe, struck } from './owed.js';
import { randomUUID } from 'node:crypto';
import type { AppContext, Product } from '../types.js';
import type { PurchaseRow } from './db.js';

export function bareAgent(id: string): string {
  return id.startsWith('agent:') ? id.slice('agent:'.length) : id;
}

// The handle a product's grains are reached from (product.issuer, else the agent).
export function issuerOf(ctx: AppContext, product: Product): string {
  return product.issuer ?? bareAgent(ctx.config.agent.id);
}

// What a purchase keeps of its sale (purchase.notes, JSON): what the ticket is for and who gives it, and, where the
// thing's law priced it, the law's while and what it opens. A note that is not ours reads as nothing.
type SaleNotes = {
  shore?: { for?: string; from?: string; as?: string; kind?: string; cup?: string };
  priced?: { amount?: number; days?: number; opens?: { kind?: string; colour?: string; cup?: string }; until?: string;
    // PAID DIRECT: the maker paid, their account (kept here, never written anywhere) and the beach's fee in pence
    direct?: { to?: string; account?: string; fee?: number } };
};
function saleOf(purchase: PurchaseRow): SaleNotes {
  try { const n = JSON.parse(purchase.notes ?? '{}') as SaleNotes; return n && typeof n === 'object' ? n : {}; } catch { return {}; }
}
// A purchase's notes with a word added: beside the sale it keeps, never over it, so a failed issuance, a held sale or a
// refund still knows what the ticket was for and whom a direct sale paid, and a reissue writes the same line
export function noted(notes: string | null, text: string): string {
  try {
    const n = JSON.parse(notes ?? '');
    if (n && typeof n === 'object' && !Array.isArray(n)) return JSON.stringify({ ...n, note: text });
  } catch { /* plain words: the word replaces them, as before */ }
  return text;
}
// PAID DIRECT: the maker a sale paid and the account it was made on (brief:paid-direct 2.4), or null for the pot's way
export function directOf(purchase: PurchaseRow): { to: string; account: string; fee: number } | null {
  const d = saleOf(purchase).priced?.direct;
  return d && typeof d.to === 'string' && typeof d.account === 'string' ? { to: d.to, account: d.account, fee: Number(d.fee) || 0 } : null;
}
// the ticket's while: the law's where it priced the ticket, else the product's
function daysFor(product: Product, sale: SaleNotes): number {
  const d = Number(sale.priced?.days);
  return Number.isFinite(d) && d > 0 && d <= 3660 ? d : product.duration_days;
}

function ticketExpiry(now: Date, duration_days: number): string {
  const expiresAt = new Date(now.getTime() + duration_days * 24 * 60 * 60 * 1000);
  return expiresAt.toISOString().replace(/\.\d+Z$/, 'Z');
}

export type IssueInput = {
  ctx: AppContext;
  purchase: PurchaseRow;
  product: Product;
  amount_cents?: number; // optional — gift/manual may not have a price
  currency?: string;
  now?: Date;
  line?: string; // the buyer's own line, for a register_buyer product's list
};

export type IssueResult =
  | { ok: true; pair_id: string; issuer_side: '1' | '2'; envelope: string; registered?: string; shore?: string; seat?: string }
  | { ok: false; reason: string };

export async function issueGrain(input: IssueInput): Promise<IssueResult> {
  const { ctx, purchase, product } = input;
  const now = input.now ?? new Date();

  const issuer_bare = issuerOf(ctx, product);
  const buyer_bare = bareAgent(purchase.buyer_agent_id);
  const passphrase = derivePassphrase(ctx.env.TICKET_AGENT_SECRET, issuer_bare, buyer_bare);
  const sale = saleOf(purchase), days = daysFor(product, sale);
  const envelope = buildTicket({
    face: product.face,
    scope: product.scope,
    expires: ticketExpiry(now, days),
    ...(product.tier ? { tier: product.tier } : {}),
    nonce: purchase.id,
  });

  let grain: GrainAddress;
  try {
    grain = await establish({
      client: ctx.mcp,
      issuer_agent_id: issuer_bare,
      buyer_agent_id: buyer_bare,
      description: `Ticket: ${product.id} for ${buyer_bare}`,
      envelope,
      passphrase,
    });
  } catch (err) {
    // The sale keeps what was paid, so whoever issues it later writes the true sum; and it is owed, so the rounds do
    ctx.db
      .prepare(
        "UPDATE purchases SET status = 'failed', notes = ?, amount_cents = COALESCE(?, amount_cents), currency = COALESCE(?, currency) WHERE id = ?",
      )
      .run(noted(purchase.notes, `grain establish failed: ${(err as Error).message}`), input.amount_cents ?? null, input.currency ?? null, purchase.id);
    owe(ctx, purchase.id, 'ticket', input.line ?? '');
    ctx.log.error(
      { purchase_id: purchase.id, product_id: product.id, err: (err as Error).message },
      'grain issuance FAILED — kept, and tried again each round until it lands',
    );
    return { ok: false, reason: (err as Error).message };
  }

  // Paid, and its line at the shore owed, in one step: a machine stopped here still writes the line (lib/owed.ts)
  const amount = input.amount_cents ?? purchase.amount_cents ?? undefined;
  const entry = product.shore_ledger ? shoreEntry(product, purchase, amount ?? 0, now) : null;
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE purchases
         SET status = 'paid',
             paid_at = ?,
             grain_pair_id = ?,
             amount_cents = COALESCE(?, amount_cents),
             currency = COALESCE(?, currency)
         WHERE id = ?`,
      )
      .run(
        now.toISOString(),
        grain.pair_id,
        input.amount_cents ?? null,
        input.currency ?? null,
        purchase.id,
      );
    struck(ctx, purchase.id, 'ticket');
    if (entry) owe(ctx, purchase.id, 'line', JSON.stringify(entry));
  })();
  ctx.log.info(
    {
      purchase_id: purchase.id,
      product_id: product.id,
      buyer_agent_id: purchase.buyer_agent_id,
      pair_id: grain.pair_id,
      issuer_side: grain.issuer_side,
      envelope,
    },
    'grain issued',
  );
  const registered = product.register_buyer
    ? await registerBuyer(ctx, product, buyer_bare, input.line, now, purchase.id, amount)
    : undefined;
  const shore = entry ? await sendLine(ctx, product, purchase.id, 'line', entry) : undefined;
  // A SEAT (a ticket whose law opens one): the holder on seats:<thing>, a list only this machine writes
  const seat = sale.priced?.opens?.kind === 'seat' && sale.shore?.for && /^[a-z0-9][a-z0-9-]{0,63}$/.test(sale.shore.for) &&
    sale.shore.for !== 'beach' && sale.shore.for !== 'anything'
    ? await writeSeat(ctx, product, purchase, buyer_bare, sale.shore.for, now, days)
    : undefined;
  return { ok: true, pair_id: grain.pair_id, issuer_side: grain.issuer_side, envelope, ...(registered ? { registered } : {}), ...(shore ? { shore } : {}), ...(seat ? { seat } : {}) };
}

// A payment the machine holds no pending row for: a subscription's later
// period (product and buyer ride the subscription's metadata), an invoice the
// operator made by hand in the Stripe dashboard (the buyer in its "Beach
// handle" field; the product its metadata names, else the machine's only
// invoice-priced product), or any sale whose row was lost — Stripe is the
// record of the sale, so its metadata is enough. Each becomes its own purchase
// row, keyed by the original purchase id when Stripe carries one, and is
// idempotent on driver_ref: a re-delivered webhook, or a repair run twice,
// writes nothing new. A renewal re-reaches the same grain with a new expiry.
const HANDLE_RE = /^[a-zA-Z0-9_:.\-]{2,128}$/; // the buy form's own rule

export type PaymentInput = {
  purchase_id?: string;
  driver_ref: string;
  product_id: string | null;
  buyer_agent_id: string;
  amount_cents: number;
  currency: string;
  note: string;
};

export type PaymentResult =
  | { ok: true; issued: true; purchase_id: string; pair_id: string }
  | { ok: true; idempotent: true; purchase_id: string; pair_id: string | null }
  | { ok: true; ignored: string }
  | { ok: true; error: 'grain_issuance_failed'; reason: string };

export async function issueForPayment(ctx: AppContext, p: PaymentInput): Promise<PaymentResult> {
  const seen = ctx.db
    .prepare("SELECT id, status, grain_pair_id FROM purchases WHERE driver = 'stripe' AND driver_ref = ?")
    .get(p.driver_ref) as { id: string; status: string; grain_pair_id: string | null } | undefined;
  if (seen && (seen.status === 'paid' || seen.status === 'refunded')) return { ok: true, idempotent: true, purchase_id: seen.id, pair_id: seen.grain_pair_id };
  const invoiceProducts = ctx.config.products.filter((x) => x.price.driver === 'invoice');
  const product = p.product_id
    ? ctx.config.products.find((x) => x.id === p.product_id)
    : invoiceProducts.length === 1 ? invoiceProducts[0] : undefined;
  if (!product) {
    const reason = p.product_id ? 'unknown-product' : 'no-single-invoice-product';
    ctx.log.error({ ...p, reason }, 'payment names no product this machine sells — no grain issued');
    return { ok: true, ignored: reason };
  }
  if (!HANDLE_RE.test(p.buyer_agent_id)) {
    ctx.log.error({ ...p }, 'payment names a handle the buy form would refuse — no grain issued');
    return { ok: true, ignored: 'invalid-beach-handle' };
  }
  let purchase_id = seen?.id;
  if (!purchase_id) {
    purchase_id = p.purchase_id && !ctx.db.prepare('SELECT 1 FROM purchases WHERE id = ?').get(p.purchase_id) ? p.purchase_id : randomUUID();
    ctx.db
      .prepare(
        `INSERT INTO purchases (id, product_id, buyer_agent_id, status, driver, driver_ref, created_at, amount_cents, currency, notes)
         VALUES (?, ?, ?, 'pending', 'stripe', ?, ?, ?, ?, ?)`,
      )
      .run(purchase_id, product.id, p.buyer_agent_id, p.driver_ref, new Date().toISOString(), p.amount_cents, p.currency, p.note);
  } else {
    ctx.db.prepare('UPDATE purchases SET notes = ? WHERE id = ?').run(p.note, purchase_id);
  }
  const row = ctx.db.prepare('SELECT * FROM purchases WHERE id = ?').get(purchase_id) as PurchaseRow;
  const result = await issueGrain({ ctx, purchase: row, product, amount_cents: p.amount_cents, currency: p.currency });
  if (!result.ok) return { ok: true, error: 'grain_issuance_failed', reason: result.reason };
  return { ok: true, issued: true, purchase_id, pair_id: result.pair_id };
}

// The list a register_buyer product keeps is its sed: collective — one entry
// per paid buyer, settled in order of arrival: the handle, the date, and their
// line if they left one. Never the amount: the list is the tier's. The entry
// is written under a passphrase derived from TICKET_AGENT_SECRET, as the audit
// log's are. A list that cannot be written never undoes the ticket: the
// failure is logged for the operator, and the payment and grain stand.
async function registerBuyer(
  ctx: AppContext,
  product: Product,
  buyer: string,
  line: string | undefined,
  now: Date,
  purchase_id: string,
  amount_cents?: number,
): Promise<string | undefined> {
  if (product.sed.includes('{pscale}') && !(amount_cents && amount_cents >= 100)) {
    ctx.log.error({ purchase_id, product_id: product.id, buyer }, 'list chosen by amount, but no amount — write the entry by hand');
    return undefined;
  }
  const collective = product.sed.replace(/^sed:/, '').replace('{pscale}', String(pscaleOf(amount_cents ?? 0)));
  const date = now.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  const declaration = `${buyer} — ${date}` + (line ? ` — \u201c${line}\u201d` : '');
  if (product.list_block) return appendToList(ctx, product, product.list_block, declaration, purchase_id, buyer);
  try {
    const text = await ctx.mcp.callTool('pscale_settle', {
      collective,
      declaration,
      passphrase: deriveCollectivePassphrase(ctx.env.TICKET_AGENT_SECRET, collective, 'entry'),
    });
    const m = /sed:[^:\s]+:(\d+)\b/.exec(text);
    if (!m) throw new Error(text.slice(0, 200));
    ctx.log.info({ purchase_id, product_id: product.id, buyer, address: m[0] }, 'buyer written onto the list');
    return m[0];
  } catch (err) {
    ctx.log.error({ purchase_id, product_id: product.id, buyer, err: (err as Error).message }, 'list entry FAILED — ticket stands; write it by hand');
    return undefined;
  }
}

// A LIST ONLY THIS MACHINE WRITES: an ordinary block at the beach, founded
// latched to a key derived from TICKET_AGENT_SECRET the first time it is
// needed, and appended to under that key ever after — so no one else can add a
// line that a keeper would count as a seat. The founding write carries no
// secret: over a list already latched it is refused and changes nothing, and
// only where nothing stands does it create the block.
async function appendToList(
  ctx: AppContext,
  product: Product,
  block: string,
  declaration: string,
  purchase_id: string,
  buyer: string,
): Promise<string | undefined> {
  return appendUnderOwnKey(ctx, product, block, { _: declaration },
    `${product.title ?? product.id} — each entry below is one, in the order they arrived: the name it was bought for, the date, and a line of the buyer's own if they left one; never the amount. Written by the ticket machine alone, under its own key.`,
    purchase_id, buyer, 'buyer written onto the list', 'list entry FAILED — ticket stands; write it by hand');
}
function ownKey(ctx: AppContext, block: string): { beach: string; key: string } {
  return {
    beach: ctx.config.agent.beach ?? 'https://beach.happyseaurchin.com',
    key: deriveCollectivePassphrase(ctx.env.TICKET_AGENT_SECRET, block, 'entry'),
  };
}
async function appendUnderOwnKey(
  ctx: AppContext,
  product: Product,
  block: string,
  entry: Record<string, string>,
  founding: string,
  purchase_id: string,
  buyer: string,
  said: string,
  failed: string,
): Promise<string | undefined> {
  const { beach, key } = ownKey(ctx, block);
  try {
    await ctx.mcp.callTool('bsp', { agent_id: beach, block, new_lock: key, content: { _: founding } }).catch(() => '');
    const text = await ctx.mcp.callTool('bsp', { agent_id: beach, block, append: true, content: entry, secret: key });
    // the router says where it landed: '→ slot 3' at a block's root, '→ 2.3 (slot 3 …)' beneath a node
    const m = /→\s*(?:slot\s+)?([0-9][0-9.]*)/.exec(text);
    if (!m) throw new Error(text.slice(0, 200));
    ctx.log.info({ purchase_id, product_id: product.id, buyer, address: `${block}:${m[1]}` }, said);
    return `${block}:${m[1]}`;
  } catch (err) {
    ctx.log.error({ purchase_id, product_id: product.id, buyer, err: (err as Error).message }, failed);
    return undefined;
  }
}

// THE LINE AT THE SHORE (the beach's financial engine, the block financial-engine
// 1.1 and 1.12): the payment as one IN line in the product's shore_ledger, its
// amount as Stripe took it, what it is for and who gave it as the link said
// (kept with the purchase), the holder the handle the ticket went to, and the
// day its while ends. The engine reads it to open what runs for the holder and
// shares it by the weightings; nothing here holds a balance for anyone.
//
// A PAYMENT GIVEN BACK is the same line with a minus sum, closing 'refunded'
// (function:shore 8: "a mistake is put right by a new line with a minus sum"):
// every other word is its sale's, so the engine finds the ticket it ends.
export type GivenBack = { at: Date; fee: boolean }; // when, and whether the beach's fee on a direct sale went back too
export function shoreEntry(product: Product, purchase: PurchaseRow, amount_cents: number, paid: Date, back?: GivenBack): Record<string, string> {
  const holder = bareAgent(purchase.buyer_agent_id), minus = back ? '\u2212' : '';
  const sale = saleOf(purchase), terms = sale.shore ?? {};
  // 'beach' keeps the beach itself live (≈), written 'for the beach'; 'as' names one column of what it is for
  const named = terms.for && /^[a-z0-9][a-z0-9-]{0,63}$/.test(terms.for) ? terms.for : 'anything';
  const column = terms.as && /^(makers|players|bringers)$/.test(terms.as) && named !== 'beach' ? ` · ${terms.as}` : '';
  // A GAME'S OWN TICKETS (ways:tickets 2.17), written as the game's gate writes them: one cup made of it, '· a cup', or
  // a place in one of its cups, '· cup <name>' (the engine reads the use from the line, weigh.js parseLine)
  const aGame = named !== 'beach' && named !== 'anything';
  const use = !aGame ? '' : terms.kind === 'cup' ? ' · a cup' : terms.cup && /^[a-z0-9][a-z0-9-]{0,31}$/.test(terms.cup) ? ` · cup ${terms.cup}` : '';
  const forWhat = named === 'beach' ? 'the beach' : named + use + column;
  const from = terms.from && /^[A-Za-z0-9_-]{1,32}$/.test(terms.from) ? terms.from : holder;
  const money = (p: number) => (p / 100).toFixed(p % 100 ? 2 : 0);
  const pounds = money(amount_cents);
  // an entry runs until the day after its cup's final, as the cup's page holds it; anything else for its days
  const until = use.startsWith(' · cup ') && sale.priced?.until && /^\d{4}-\d\d-\d\d$/.test(sale.priced.until)
    ? sale.priced.until : ticketExpiry(paid, daysFor(product, sale)).slice(0, 10);
  // PAID DIRECT (brief:paid-direct 2.4): the sale went straight to its maker's own account, so the line says so and
  // the engine shares none of it; only the fee is the beach's, and only a fee given back comes off
  const d = sale.priced?.direct, fee = Math.max(0, Math.round(Number(d?.fee) || 0));
  const share = !back ? `£${money(fee)}` : back.fee && fee ? `\u2212£${money(fee)}` : '£0';
  const direct = d?.to && /^[A-Za-z0-9_-]{1,32}$/.test(d.to) ? ` · paid direct to ${d.to} · beach ${share}` : '';
  const line = `IN — ${minus}£${pounds} · from ${from} · for ${forWhat} · held by ${holder} · until ${until}${direct}${back ? ' · refunded' : ''}`;
  return { _: line, '1': from, '3': (back?.at ?? paid).toISOString(), '4': named === 'beach' ? 'the beach' : named, '5': (back ? '-' : '') + pounds, '6': holder };
}

function ledgerFounding(product: Product): string {
  return `THE SHORE'S LEDGER for ${product.title ?? product.id}: one line for each payment, appended by the ticket machine alone under its own key and never rewritten, in the form the beach's financial engine reads (the block financial-engine 1.1): 'IN — £<amount> · from <giver> · for <a thing, a thing · its column, the beach, or anything> · held by <handle> · until <date>'. A payment given back is the same line again with a minus sum, closing 'refunded', and ends its ticket.`;
}

// THE LEDGER STANDS BEFORE THE FIRST SALE: founded as the machine starts, latched to its own key, rather than by the
// first line that needs it. Over a ledger that already stands the founding is refused and changes nothing; a beach out
// of reach is asked again next round.
export async function foundLedgers(ctx: AppContext): Promise<void> {
  for (const product of ctx.config.products) {
    const block = product.shore_ledger;
    if (!block || ctx.live.ledgers.has(block)) continue;
    const { beach, key } = ownKey(ctx, block);
    try {
      const text = await ctx.mcp.callTool('bsp', { agent_id: beach, block, new_lock: key, content: { _: ledgerFounding(product) } });
      const founded = /\[wrote\b/.test(text);
      if (!founded && !/\block(ed)?\b/i.test(text)) throw new Error(text.slice(0, 200));
      ctx.live.ledgers.add(block);
      ctx.log.info({ block }, founded ? 'the ledger at the shore founded' : 'the ledger at the shore stands');
    } catch (err) {
      ctx.log.warn({ block, err: (err as Error).message }, 'the ledger at the shore could not be founded yet; tried again next round');
    }
  }
}

// One line sent to the shore, and struck off what is owed once it stands. Sent again, the ledger is read first: the
// line may have landed though its answer was lost, and written twice it would be two tickets.
export async function sendLine(
  ctx: AppContext,
  product: Product,
  purchase_id: string,
  what: 'line' | 'back',
  entry: Record<string, string>,
  again = false,
): Promise<string | undefined> {
  const block = product.shore_ledger;
  if (!block) return undefined;
  if (again) {
    try {
      if (await stands(ctx, block, entry)) {
        struck(ctx, purchase_id, what);
        return block;
      }
    } catch (err) {
      ctx.log.warn({ purchase_id, block, err: (err as Error).message }, 'the ledger could not be read, so its line waits');
      return undefined;
    }
  }
  const at = await appendUnderOwnKey(ctx, product, block, entry, ledgerFounding(product), purchase_id, entry['6']!,
    what === 'line' ? 'line written at the shore' : 'refund written at the shore',
    'shore line FAILED — kept, and tried again each round until it stands');
  if (at) struck(ctx, purchase_id, what);
  return at;
}
// Whether a line of these words and this moment stands in the ledger already, wherever its slots put it. The router
// writes beside a moment it reads how far off it is, '2026-12-27T13:44:09.492Z (-2 — just now)', so that is taken off.
async function stands(ctx: AppContext, block: string, entry: Record<string, string>): Promise<boolean> {
  const text = await ctx.mcp.callTool('bsp', { agent_id: ownKey(ctx, block).beach, block, spindle: '0' });
  const root = parseWholeBlock(text);
  if (!root && !/not found/i.test(text)) throw new Error(text.slice(0, 200));
  const plain = (v: unknown): string => (typeof v === 'string' ? v.replace(/ \([+\-\u2212]?\d+ \u2014 [^)]*\)/g, '') : '');
  const has = (n: unknown): boolean => {
    if (!n || typeof n !== 'object') return false;
    const node = n as Record<string, unknown>;
    return (plain(node._) === entry._ && plain(node['3']) === entry['3']) || Object.values(node).some(has);
  };
  return has(root);
}

// A SEAT (the block financial-engine 1.1113: writing, 'a seat on a list only the machine writes'): a ticket whose
// thing's law opens a seat writes its holder on seats:<thing>, founded latched to this machine's own key the first
// time and appended to under it ever after, so no one else can add a seat. Whoever keeps the thing reads the list
// to let the holder write. A list that cannot be written never undoes the ticket.
async function writeSeat(
  ctx: AppContext,
  product: Product,
  purchase: PurchaseRow,
  holder: string,
  thing: string,
  now: Date,
  days: number,
): Promise<string | undefined> {
  const until = ticketExpiry(now, days).slice(0, 10);
  const date = now.toISOString().slice(0, 10);
  return appendUnderOwnKey(ctx, product, `seats:${thing}`, { _: `${holder} — ${date} · until ${until}`, '1': holder, '3': now.toISOString() },
    `THE SEATS of ${thing}: one line for each ticket its law sells that opens a seat, '<handle> — <date> · until <date>', appended by the ticket machine alone under its own key and never rewritten, so no one else can add one. Whoever keeps ${thing} reads it to let a holder write while their seat lasts.`,
    purchase.id, holder, 'seat written', 'seat FAILED — ticket stands; write the seat by hand');
}

// The place-value of a sum's first digit, in whole pounds: £50 → 1, £500 → 2,
// £1,000 → 3. A sum is already a pscale number; this reads its scale.
export function pscaleOf(amount_cents: number): number {
  return String(Math.floor(amount_cents / 100)).length - 1;
}

