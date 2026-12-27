// MONEY GIVEN BACK ends what it bought, however it went back: POST /admin/refund, Stripe's own Dashboard or app, a
// maker's dashboard for a sale paid to them directly. The purchase is marked refunded once, and what that calls for is
// owed to the beach in the same step (lib/owed.ts): its ticket ended on the grain; at the shore its own line again with
// a minus sum, which the beach's engine reads as that ticket ended and its money gone back; and its seat, if it had one.

import type { AppContext, Product } from '../types.js';
import type { PurchaseRow } from './db.js';
import { buildRevoked, isParseError, parseEnvelope } from './envelope.js';
import { pairOf, revoke, viewGrain } from './grain.js';
import { derivePassphrase } from './grain-passphrase.js';
import { bareAgent, beachOf, directOf, issuerOf, lineOf, noted, runsUntil, seatOf, tell, writeGrain, type Telling } from './issuance.js';
import { inBuyersTurn, inTurn, isOwed, owe, struck, waits, type What } from './owed.js';
import { readBlock } from './pscale.js';

const productOf = (ctx: AppContext, row: PurchaseRow): Product | undefined => ctx.config.products.find((p) => p.id === row.product_id);

export type TakenBack = { revoked: boolean; shore?: string; owed: What[] };

// Called in the buyer's turn, once the money has gone back. Null where it was marked refunded already.
export async function takeBack(
  ctx: AppContext,
  row: PurchaseRow,
  o: { reason: string; note: string; fee_back: boolean; now?: Date },
): Promise<TakenBack | null> {
  const now = o.now ?? new Date(), product = productOf(ctx, row), sold = row.status === 'paid', paid = new Date(row.paid_at ?? now);
  // a failed sale may have its grain all the same, landed though the answer was lost
  const revocation = sold || row.status === 'failed' ? buildRevoked({ at: now.toISOString().replace(/\.\d+Z$/, 'Z'), reason: o.reason }) : null;
  const line = sold && product?.shore_ledger && (row.amount_cents ?? 0) > 0 ? lineOf(product, row, row.amount_cents!, paid, { at: now, fee: o.fee_back }) : null;
  const seat = sold && product ? seatOf(product, row, paid, now) : null;

  const took = ctx.db.transaction(() => {
    const marked = ctx.db
      .prepare("UPDATE purchases SET status = 'refunded', refunded_at = ?, notes = ? WHERE id = ? AND status != 'refunded'")
      .run(now.toISOString(), noted(row.notes, o.note), row.id);
    if (marked.changes === 0) return false;
    struck(ctx, row.id, 'ticket'); // a ticket that never landed is not issued now
    if (revocation) owe(ctx, row.id, 'revoke', revocation);
    if (line) owe(ctx, row.id, 'back', JSON.stringify(line));
    if (seat) owe(ctx, row.id, 'unseat', JSON.stringify(seat));
    return true;
  })();
  if (!took) return null;

  const revoked = revocation ? await endTicket(ctx, row, revocation) : false;
  const shore = line ? await tellBack(ctx, row.id, 'back', line) : undefined;
  if (seat) await tellBack(ctx, row.id, 'unseat', seat);
  // what this machine cannot take back by itself is said to whoever runs it
  if (sold && !product) ctx.log.error({ purchase_id: row.id, product_id: row.product_id }, 'REFUNDED, but its product is no longer in the config: if it wrote a line at the shore, write its minus line by hand');
  if (sold && product?.register_buyer) ctx.log.warn({ purchase_id: row.id, product_id: row.product_id }, 'refunded; its name stays on the list its sale wrote it on, for whoever keeps the list');
  const owed = (['line', 'seat', 'revoke', 'back', 'unseat'] as const).filter((w) => isOwed(ctx, row.id, w));
  ctx.log.info({ purchase_id: row.id, product_id: row.product_id, buyer_agent_id: row.buyer_agent_id, reason: o.reason, revoked, shore, owed }, 'refunded');
  return { revoked, ...(shore ? { shore } : {}), owed };
}

// A line that ends another is told after it: a sale whose own line still waits is written first
export async function tellBack(ctx: AppContext, purchase_id: string, what: 'back' | 'unseat', t: Telling, again = false): Promise<string | undefined> {
  return waits(ctx, purchase_id, what) ? undefined : tell(ctx, purchase_id, what, t, again);
}

// THE TICKET ENDED ON ITS GRAIN. One grain stands between the machine and each buyer, and each ticket of theirs is
// written there over the last. So the grain is read first, as the beach holds it: where it carries another purchase's
// ticket there is nothing to end. Where it carries this one, and they hold another still paid for and running, that one
// is written back; only where they hold none is the grain revoked. True where it was.
export async function endTicket(ctx: AppContext, row: PurchaseRow, revocation: string): Promise<boolean> {
  const buyer = bareAgent(row.buyer_agent_id), product = productOf(ctx, row);
  let revoked = false;
  try {
    const pair = row.grain_pair_id ?? (product ? await pairOf(ctx.mcp, issuerOf(ctx, product), buyer) : null);
    const grain = viewGrain((pair && (await readBlock(beachOf(ctx), `grain:${pair}`))) || {});
    const mine = (who: string | null): boolean => (product ? who === issuerOf(ctx, product) : !!who && who.toLowerCase() !== buyer.toLowerCase());
    const side = (['1', '2'] as const).find((s) => mine(grain.agents[s]));
    const ticket = parseEnvelope((side && grain.sides[side].envelope) ?? '');
    if (pair && side && !isParseError(ticket) && ticket.kind === 'ticket' && ticket.nonce === row.id) {
      const other = stillRunning(ctx, row, pair);
      if (other) await writeGrain(ctx, other.row, other.product, new Date(other.row.paid_at!));
      else {
        await revoke({ client: ctx.mcp, pair_id: pair, issuer_side: side, passphrase: derivePassphrase(ctx.env.TICKET_AGENT_SECRET, grain.agents[side]!, buyer), revocation });
        revoked = true;
      }
    }
  } catch (err) {
    ctx.log.error({ purchase_id: row.id, pair_id: row.grain_pair_id, err: (err as Error).message }, 'grain revoke FAILED — the refund stands; kept, and tried again each round');
    return false;
  }
  struck(ctx, row.id, 'revoke');
  return revoked;
}
// The latest other ticket this buyer holds on the same grain, paid for and not yet run out
function stillRunning(ctx: AppContext, row: PurchaseRow, pair: string): { row: PurchaseRow; product: Product } | null {
  const others = ctx.db
    .prepare("SELECT * FROM purchases WHERE grain_pair_id = ? AND status = 'paid' AND id != ? ORDER BY paid_at DESC")
    .all(pair, row.id) as PurchaseRow[];
  for (const other of others) {
    const product = productOf(ctx, other);
    if (product && other.paid_at && runsUntil(product, other, new Date(other.paid_at)) > new Date().toISOString()) return { row: other, product };
  }
  return null;
}

// HEARD FROM STRIPE ITSELF: a refund made in the Dashboard, or in Stripe's app, never passes through this machine, and
// a webhook tells of it only where someone has switched that event on. So the machine asks what has gone back, on its
// own account and on each maker's account it has sold on. Only the whole of a payment ends its ticket; where part went
// back the ticket stands, and the machine says so for the operator.
//
// Most money given back goes back soon, so an account is asked by how lately it last sold: every round for an hour,
// every tenth for two days, every sixtieth for as long as a refund is looked for. That stays well within the 500 reads
// for each payment that Stripe allows an account (docs.stripe.com/rate-limits).
const HOUR = 60 * 60 * 1000;
const LOOK_BACK_HOURS = 180 * 24;
const EVERY: [hours: number, rounds: number][] = [[1, 1], [48, 10], [LOOK_BACK_HOURS, 60]];

// `n` is the round, counted from the machine's start; at 0 every account is asked, this machine's own even where it has
// sold nothing, so /health says from the first whether its refunds can be read.
export function lookForRefunds(ctx: AppContext, now = new Date(), n = 0): Promise<void> {
  return inTurn('refunds', async () => {
    const stripe = ctx.stripeDriver;
    if (!stripe?.refundsSince || !stripe.checkoutOf) return;
    const since = new Date(now.getTime() - LOOK_BACK_HOURS * HOUR);
    const sales = ctx.db
      .prepare("SELECT * FROM purchases WHERE driver = 'stripe' AND status IN ('paid', 'failed', 'rate_limited') AND created_at >= ?")
      .all(since.toISOString()) as PurchaseRow[];
    const lastSold = new Map<string | undefined, number>([[undefined, 0]]);
    for (const s of sales) {
      const account = directOf(s)?.account;
      lastSold.set(account, Math.max(lastSold.get(account) ?? 0, Date.parse(s.paid_at ?? s.created_at)));
    }
    for (const [account, at] of lastSold) {
      const every = EVERY.find(([hours]) => now.getTime() - at < hours * HOUR)?.[1];
      if (n !== 0 && (!every || n % every !== 0)) continue;
      try {
        for (const { payment, amount } of await stripe.refundsSince(since, account)) {
          if (ctx.live.refunds.get(payment) === amount) continue;
          const ref = await stripe.checkoutOf(payment, account);
          const sale = ref && (ctx.db.prepare("SELECT id FROM purchases WHERE driver = 'stripe' AND driver_ref = ?").get(ref) as { id: string } | undefined);
          if (sale) await inBuyersTurn(ctx, sale.id, () => hear(ctx, sale.id, amount, now));
          ctx.live.refunds.set(payment, amount);
        }
        if (!account) ctx.live.refunds_read = now.toISOString();
      } catch (err) {
        ctx.log.error({ on: account ? 'a maker\'s account' : 'this account', err: (err as Error).message }, 'refunds could not be read from Stripe (a restricted key needs charge_read); asked again later');
      }
    }
  });
}

async function hear(ctx: AppContext, id: string, amount: number, now: Date): Promise<void> {
  const row = ctx.db.prepare('SELECT * FROM purchases WHERE id = ?').get(id) as PurchaseRow;
  if (row.status === 'refunded') return;
  // a sale this machine was never told the sum of is asked of Stripe, never taken as given back whole
  const paid = row.amount_cents ?? (await ctx.stripeDriver!.lookupPaid?.(row.driver_ref!, directOf(row)?.account))?.amount_cents;
  if (!paid || amount < paid) {
    ctx.log.warn({ purchase_id: id, amount, of: paid }, 'PART of a payment went back, or its whole is not known: its ticket stands, and the shore still counts the whole sum');
    return;
  }
  // on a maker's own account Stripe leaves the beach its fee unless the platform gives it back (/admin/refund does)
  await takeBack(ctx, row, { reason: 'refunded-at-stripe', note: 'refunded at Stripe', fee_back: false, now });
}
