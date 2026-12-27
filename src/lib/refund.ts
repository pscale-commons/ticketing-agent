// MONEY GIVEN BACK ends what it bought, however it went back: POST /admin/refund, Stripe's own Dashboard or app, a
// maker's dashboard for a sale paid to them directly. The purchase is marked refunded once, and what that calls for is
// owed to the beach in the same step (lib/owed.ts): the ticket's grain revoked, and at the shore the sale's own line
// again with a minus sum, which the beach's engine reads as that ticket ended and its money gone back.

import type { AppContext, Product } from '../types.js';
import type { PurchaseRow } from './db.js';
import { buildRevoked } from './envelope.js';
import { determineSide, revoke } from './grain.js';
import { derivePassphrase } from './grain-passphrase.js';
import { bareAgent, directOf, issuerOf, noted, sendLine, shoreEntry } from './issuance.js';
import { inTurn, isOwed, owe, struck } from './owed.js';

const nowIso = (at: Date): string => at.toISOString().replace(/\.\d+Z$/, 'Z');
const productOf = (ctx: AppContext, row: PurchaseRow): Product | undefined => ctx.config.products.find((p) => p.id === row.product_id);

export type TakenBack = { revoked: boolean; shore?: string; owed: string[] };

// Called in the purchase's own turn, once the money has gone back. Null where it was marked refunded already.
export async function takeBack(
  ctx: AppContext,
  row: PurchaseRow,
  o: { reason: string; note: string; fee_back: boolean; now?: Date },
): Promise<TakenBack | null> {
  const now = o.now ?? new Date(), product = productOf(ctx, row), sold = row.status === 'paid';
  const revocation = sold && row.grain_pair_id ? buildRevoked({ at: nowIso(now), reason: o.reason }) : null;
  const line = sold && product?.shore_ledger && row.paid_at && (row.amount_cents ?? 0) > 0
    ? shoreEntry(product, row, row.amount_cents!, new Date(row.paid_at), { at: now, fee: o.fee_back }) : null;

  const took = ctx.db.transaction(() => {
    const marked = ctx.db
      .prepare("UPDATE purchases SET status = 'refunded', refunded_at = ?, notes = ? WHERE id = ? AND status != 'refunded'")
      .run(now.toISOString(), noted(row.notes, o.note), row.id);
    if (marked.changes === 0) return false;
    struck(ctx, row.id, 'ticket'); // a ticket that never landed is not issued now
    if (revocation) owe(ctx, row.id, 'revoke', revocation);
    if (line) owe(ctx, row.id, 'back', JSON.stringify(line));
    return true;
  })();
  if (!took) return null;

  const revoked = revocation ? await revokeTicket(ctx, row, revocation) : false;
  const shore = line ? await sendBack(ctx, row, line) : undefined;
  const owed = (['line', 'revoke', 'back'] as const).filter((w) => isOwed(ctx, row.id, w));
  ctx.log.info({ purchase_id: row.id, product_id: row.product_id, buyer_agent_id: row.buyer_agent_id, reason: o.reason, revoked, shore, owed }, 'refunded');
  return { revoked, ...(shore ? { shore } : {}), owed };
}

export async function revokeTicket(ctx: AppContext, row: PurchaseRow, revocation: string): Promise<boolean> {
  // One grain stands between the machine and each buyer, and a later ticket of theirs is written over it: that one stays
  const later = ctx.db
    .prepare("SELECT 1 FROM purchases WHERE grain_pair_id = ? AND status = 'paid' AND id != ? AND paid_at > ?")
    .get(row.grain_pair_id, row.id, row.paid_at ?? '');
  if (later) {
    struck(ctx, row.id, 'revoke');
    return false;
  }
  const product = productOf(ctx, row);
  const issuer = product ? issuerOf(ctx, product) : bareAgent(ctx.config.agent.id), buyer = bareAgent(row.buyer_agent_id);
  try {
    await revoke({
      client: ctx.mcp,
      pair_id: row.grain_pair_id!,
      issuer_side: determineSide(issuer, buyer),
      passphrase: derivePassphrase(ctx.env.TICKET_AGENT_SECRET, issuer, buyer),
      revocation,
    });
  } catch (err) {
    ctx.log.error({ purchase_id: row.id, pair_id: row.grain_pair_id, err: (err as Error).message }, 'grain revoke FAILED — the refund stands; kept, and tried again each round');
    return false;
  }
  struck(ctx, row.id, 'revoke');
  return true;
}

// The refund's line, after its sale's: a sale whose own line still waits is written first
export async function sendBack(ctx: AppContext, row: PurchaseRow, line: Record<string, string>, again = false): Promise<string | undefined> {
  const product = productOf(ctx, row);
  if (!product || isOwed(ctx, row.id, 'line')) return undefined;
  return sendLine(ctx, product, row.id, 'back', line, again);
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
          if (sale) await inTurn(sale.id, () => hear(ctx, sale.id, amount, now));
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
  if (amount < (row.amount_cents ?? 0)) {
    ctx.log.warn({ purchase_id: id, amount, of: row.amount_cents }, 'PART of a payment went back: its ticket stands, and the shore still counts the whole sum');
    return;
  }
  // on a maker's own account Stripe leaves the beach its fee unless the platform gives it back (/admin/refund does)
  await takeBack(ctx, row, { reason: 'refunded-at-stripe', note: 'refunded at Stripe', fee_back: false, now });
}
