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
import { readBlock } from './pscale.js';
import { owe, struck, type What } from './owed.js';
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
  // pair_id is null where a shore ticket's grain has not landed: its line opens what it opens, and the grain follows
  | { ok: true; pair_id: string | null; issuer_side?: '1' | '2'; registered?: string; shore?: string; seat?: string }
  | { ok: false; reason: string };

// When a purchase's ticket stops, counted from when it was paid
export function runsUntil(product: Product, purchase: PurchaseRow, paid: Date): string {
  return ticketExpiry(paid, daysFor(product, saleOf(purchase)));
}

// THE GRAIN of a purchase, as of the moment it was paid: written over whatever ticket of the same buyer's stood there.
// A SLIPPED CAPITAL is met here. Where the beach knows the name under another spelling it refuses the one typed, for
// good, and says which it knows: the purchase takes that one, since a sale is worth more than a capital letter and the
// beach's engine reads the two as one name.
export async function writeGrain(ctx: AppContext, purchase: PurchaseRow, product: Product, paid: Date): Promise<GrainAddress> {
  const issuer = issuerOf(ctx, product);
  const envelope = buildTicket({
    face: product.face,
    scope: product.scope,
    expires: runsUntil(product, purchase, paid),
    ...(product.tier ? { tier: product.tier } : {}),
    nonce: purchase.id,
  });
  const reach = (buyer: string): Promise<GrainAddress> => establish({
    client: ctx.mcp,
    issuer_agent_id: issuer,
    buyer_agent_id: buyer,
    description: `Ticket: ${product.id} for ${buyer}`,
    envelope,
    passphrase: derivePassphrase(ctx.env.TICKET_AGENT_SECRET, issuer, buyer),
  });
  let grain: GrainAddress;
  try {
    grain = await reach(bareAgent(purchase.buyer_agent_id));
  } catch (err) {
    const known = /partner_handle="[^"]*" has no presence at \S+, but "([^"]+)" does/.exec((err as Error).message)?.[1];
    if (!known) throw err;
    grain = await reach(known);
    ctx.log.info({ purchase_id: purchase.id, typed: purchase.buyer_agent_id, known }, 'the beach knows this name by another spelling, and the ticket takes it');
    ctx.db.prepare('UPDATE purchases SET buyer_agent_id = ? WHERE id = ?').run(known, purchase.id);
    purchase.buyer_agent_id = known;
  }
  ctx.log.info({ purchase_id: purchase.id, product_id: product.id, buyer_agent_id: purchase.buyer_agent_id, pair_id: grain.pair_id, issuer_side: grain.issuer_side, envelope }, 'grain issued');
  return grain;
}

export async function issueGrain(input: IssueInput): Promise<IssueResult> {
  const { ctx, product } = input;
  const purchase = { ...input.purchase }, now = input.now ?? new Date();
  let grain: GrainAddress | null = null;
  try {
    grain = await writeGrain(ctx, purchase, product, now);
  } catch (err) {
    const reason = (err as Error).message;
    owe(ctx, purchase.id, 'ticket', input.line ?? '');
    ctx.log.error({ purchase_id: purchase.id, product_id: product.id, err: reason }, 'grain issuance FAILED — kept, and tried again each round until it lands');
    // AT THE SHORE the line is what opens, not the grain, so a sale there goes on without it. Anything else waits as
    // failed, keeping what was paid, so whoever issues it later knows the true sum.
    if (!product.shore_ledger) {
      ctx.db
        .prepare("UPDATE purchases SET status = 'failed', notes = ?, amount_cents = COALESCE(?, amount_cents), currency = COALESCE(?, currency) WHERE id = ?")
        .run(noted(purchase.notes, `grain establish failed: ${reason}`), input.amount_cents ?? null, input.currency ?? null, purchase.id);
      return { ok: false, reason };
    }
  }

  // Paid, and what the beach is to be told of it owed, in one step: a machine stopped here still tells it (lib/owed.ts)
  const amount = input.amount_cents ?? purchase.amount_cents ?? undefined;
  const line = product.shore_ledger ? lineOf(product, purchase, amount ?? 0, now) : null;
  const seat = seatOf(product, purchase, now);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE purchases
         SET status = 'paid',
             paid_at = ?,
             grain_pair_id = COALESCE(?, grain_pair_id),
             amount_cents = COALESCE(?, amount_cents),
             currency = COALESCE(?, currency)
         WHERE id = ?`,
      )
      .run(now.toISOString(), grain?.pair_id ?? null, input.amount_cents ?? null, input.currency ?? null, purchase.id);
    if (grain) struck(ctx, purchase.id, 'ticket');
    if (line) owe(ctx, purchase.id, 'line', JSON.stringify(line));
    if (seat) owe(ctx, purchase.id, 'seat', JSON.stringify(seat));
  })();
  const registered = product.register_buyer
    ? await registerBuyer(ctx, product, bareAgent(purchase.buyer_agent_id), input.line, now, purchase.id, amount)
    : undefined;
  const shore = line ? await tell(ctx, purchase.id, 'line', line) : undefined;
  const seated = seat ? await tell(ctx, purchase.id, 'seat', seat) : undefined;
  return { ok: true, ...(grain ? { pair_id: grain.pair_id, issuer_side: grain.issuer_side } : { pair_id: null }), ...(registered ? { registered } : {}), ...(shore ? { shore } : {}), ...(seated ? { seat: seated } : {}) };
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
  | { ok: true; issued: true; purchase_id: string; pair_id: string | null }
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

// A LIST ONLY THIS MACHINE WRITES (product.list_block): one entry for each buyer, in the order they arrived. An entry
// that cannot be written is logged for the operator: the ticket stands without it.
async function appendToList(ctx: AppContext, product: Product, block: string, declaration: string, purchase_id: string, buyer: string): Promise<string | undefined> {
  try {
    const at = await appendOwn(ctx, block, { _: declaration },
      `${product.title ?? product.id} — each entry below is one, in the order they arrived: the name it was bought for, the date, and a line of the buyer's own if they left one; never the amount. Written by the ticket machine alone, under its own key.`);
    ctx.log.info({ purchase_id, product_id: product.id, buyer, address: at }, 'buyer written onto the list');
    return at;
  } catch (err) {
    ctx.log.error({ purchase_id, product_id: product.id, buyer, err: (err as Error).message }, 'list entry FAILED — ticket stands; write it by hand');
    return undefined;
  }
}

// ── a block of the machine's own ───────────────────────────────────────
// An ordinary block at the beach, latched to a key derived from TICKET_AGENT_SECRET, where a line is worth something: a
// ledger, a list of seats. Nothing is written in one until it is KNOWN to answer to that key and to nobody without it.
// The founding carries no secret, so over a block that stands it is refused and changes nothing. Then two appends are
// tried beneath an address where nothing can stand (the ninth field of the ninth line), which the beach weighs by the
// key before it looks for the place: with no key it must ask for one, and with this one it must find nothing there.
const NOWHERE = '9.9';
export const beachOf = (ctx: AppContext): string => ctx.config.agent.beach ?? 'https://beach.happyseaurchin.com';

async function hold(ctx: AppContext, block: string, founding: string): Promise<string> {
  const key = deriveCollectivePassphrase(ctx.env.TICKET_AGENT_SECRET, block, 'entry');
  if (ctx.live.own.has(block)) return key;
  const ask = (args: Record<string, unknown>): Promise<string> => ctx.mcp.callTool('bsp', { agent_id: beachOf(ctx), block, ...args });
  const founded = await ask({ new_lock: key, content: { _: founding } });
  const without = await ask({ append: true, spindle: NOWHERE, content: '-' });
  const within = await ask({ append: true, spindle: NOWHERE, content: '-', secret: key });
  if (!/secret required/.test(without) || !/no node at/.test(within)) {
    throw new Error(`${block} is not held under this machine's own key: ${[founded, without, within].map((t) => t.slice(0, 120)).join(' | ')}`);
  }
  // and it is seen at the address this machine reads the beach by, so a line is never sent again for being looked for elsewhere
  if (!(await readBlock(beachOf(ctx), block))) throw new Error(`${beachOf(ctx)} shows no ${block}, which was taken there just now: agent.beach is to be the beach's own address`);
  ctx.live.own.add(block);
  ctx.log.info({ block }, /\[wrote\b/.test(founded) ? 'founded, under this machine\'s own key' : 'stands, under this machine\'s own key');
  return key;
}

async function appendOwn(ctx: AppContext, block: string, entry: Record<string, string>, founding: string): Promise<string> {
  const secret = await hold(ctx, block, founding);
  const text = await ctx.mcp.callTool('bsp', { agent_id: beachOf(ctx), block, append: true, content: entry, secret });
  // the router says where it landed: '→ slot 3' at a block's root
  const at = /→\s*(?:slot\s+)?([0-9][0-9.]*)/.exec(text)?.[1];
  if (!at) throw new Error(text.slice(0, 200));
  return `${block}:${at}`;
}

// WHAT THE BEACH IS TOLD: one entry for one of the machine's own blocks, kept as it was composed (owed.body, as JSON)
export type Telling = { block: string; founding: string; entry: Record<string, string> };

// Told, and struck off what is owed once it stands. Told again, the block is read first: the entry may have landed
// though its answer was lost, and written twice a sale would be two tickets.
export async function tell(ctx: AppContext, purchase_id: string, what: What, t: Telling, again = false): Promise<string | undefined> {
  try {
    const at = again && (await stands(ctx, t)) ? t.block : await appendOwn(ctx, t.block, t.entry, t.founding);
    struck(ctx, purchase_id, what);
    ctx.log.info({ purchase_id, what, address: at }, 'written at the beach');
    return at;
  } catch (err) {
    ctx.log.error({ purchase_id, what, block: t.block, err: (err as Error).message }, 'the beach could not be told — kept, and tried again each round until it stands');
    return undefined;
  }
}
async function stands(ctx: AppContext, t: Telling): Promise<boolean> {
  const has = (n: unknown): boolean => {
    if (!n || typeof n !== 'object') return false;
    const node = n as Record<string, unknown>;
    return (node._ === t.entry._ && node['3'] === t.entry['3']) || Object.values(node).some(has);
  };
  return has(await readBlock(beachOf(ctx), t.block));
}

// THE LINE AT THE SHORE (the beach's financial engine, the block financial-engine
// 1.1 and 1.12): the payment as one IN line in the product's shore_ledger, its
// amount as Stripe took it, what it is for and who gave it as the link said
// (kept with the purchase), the holder the handle the ticket went to, and the
// day its while ends. The engine reads it to open what runs for the holder and
// shares it by the weightings; nothing here holds a balance for anyone.
//
// A PAYMENT GIVEN BACK is the same line with a minus sum, closing 'refunded'
// (function:shore 8: "a mistake is put right by a new line with a minus sum"),
// and at its 7 the moment of the sale it gives back, which the engine knows that
// sale by: of two alike, the one refunded is the one that ends.
export type GivenBack = { at: Date; fee: boolean }; // when, and whether the beach's fee on a direct sale went back too
export function lineOf(product: Product, purchase: PurchaseRow, amount_cents: number, paid: Date, back?: GivenBack): Telling {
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
    ? sale.priced.until : runsUntil(product, purchase, paid).slice(0, 10);
  // PAID DIRECT (brief:paid-direct 2.4): the sale went straight to its maker's own account, so the line says so and
  // the engine shares none of it; only the fee is the beach's, and only a fee given back comes off
  const d = sale.priced?.direct, fee = Math.max(0, Math.round(Number(d?.fee) || 0));
  const share = !back ? `£${money(fee)}` : back.fee && fee ? `\u2212£${money(fee)}` : '£0';
  const direct = d?.to && /^[A-Za-z0-9_-]{1,32}$/.test(d.to) ? ` · paid direct to ${d.to} · beach ${share}` : '';
  const line = `IN — ${minus}£${pounds} · from ${from} · for ${forWhat} · held by ${holder} · until ${until}${direct}${back ? ' · refunded' : ''}`;
  const entry = { _: line, '1': from, '3': (back?.at ?? paid).toISOString(), '4': named === 'beach' ? 'the beach' : named, '5': (back ? '-' : '') + pounds, '6': holder,
    ...(back ? { '7': paid.toISOString() } : {}) };
  return { block: product.shore_ledger!, founding: ledgerFounding(product), entry };
}

function ledgerFounding(product: Product): string {
  return `THE SHORE'S LEDGER for ${product.title ?? product.id}: one line for each payment, appended by the ticket machine alone under its own key and never rewritten, in the form the beach's financial engine reads (the block financial-engine 1.1): 'IN — £<amount> · from <giver> · for <a thing, a thing · its column, the beach, or anything> · held by <handle> · until <date>', the moment it was paid at its 3. A payment given back is the same line again with a minus sum, closing 'refunded', its 7 the moment of the sale it gives back, and ends that sale's ticket.`;
}

// Whether a block is the machine's own to write in, taking it where it can be taken: asked before anything is sold that
// would be written there (routes/purchase.ts)
export async function holds(ctx: AppContext, at: { block: string; founding: string }): Promise<boolean> {
  try {
    await hold(ctx, at.block, at.founding);
    return true;
  } catch (err) {
    ctx.log.error({ block: at.block, err: (err as Error).message }, 'not this machine\'s own to write in, so nothing is sold that would be written there');
    return false;
  }
}
// THE LEDGERS STAND BEFORE THE FIRST SALE: founded as the machine starts, and asked for again each round until held
export const ledgerOf = (product: Product): { block: string; founding: string } | null =>
  product.shore_ledger ? { block: product.shore_ledger, founding: ledgerFounding(product) } : null;
export async function foundLedgers(ctx: AppContext): Promise<void> {
  for (const at of ctx.config.products.map(ledgerOf)) if (at && !ctx.live.own.has(at.block)) await holds(ctx, at);
}

// A SEAT (the block financial-engine 1.1113: writing, 'a seat on a list only the machine writes'): a ticket whose
// thing's law opens a seat writes its holder on seats:<thing>, a block of this machine's own, so no one else can add
// one. Whoever keeps the thing reads the list to let the holder write. What reads one counts its lines, so a payment
// given back writes nothing there: its seat is taken off by whoever keeps the thing.
export function seatOf(product: Product, purchase: PurchaseRow, paid: Date): Telling | null {
  const sale = saleOf(purchase), thing = sale.shore?.for ?? '';
  if (sale.priced?.opens?.kind !== 'seat' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(thing) || thing === 'beach' || thing === 'anything') return null;
  const holder = bareAgent(purchase.buyer_agent_id);
  return {
    ...seatsFor(thing),
    entry: { _: `${holder} — ${paid.toISOString().slice(0, 10)} · until ${runsUntil(product, purchase, paid).slice(0, 10)}`, '1': holder, '3': paid.toISOString() },
  };
}
export function seatsFor(thing: string): { block: string; founding: string } {
  return {
    block: `seats:${thing}`,
    founding: `THE SEATS of ${thing}: one line for each ticket its law sells that opens a seat, '<handle> — <date> · until <date>', appended by the ticket machine alone under its own key and never rewritten, so no one else can add one. Whoever keeps ${thing} reads it to let a holder write while their seat lasts.`,
  };
}

// The place-value of a sum's first digit, in whole pounds: £50 → 1, £500 → 2,
// £1,000 → 3. A sum is already a pscale number; this reads its scale.
export function pscaleOf(amount_cents: number): number {
  return String(Math.floor(amount_cents / 100)).length - 1;
}

