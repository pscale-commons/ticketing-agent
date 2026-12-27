// THE ROUNDS: once a minute the machine sees to what nobody should have to notice. The ledgers it writes stand; what it
// owes the beach is tried again (lib/owed.ts); and money given back in Stripe is heard (lib/refund.ts).

import type { AppContext } from '../types.js';
import type { PurchaseRow } from './db.js';
import { foundLedgers, issueGrain, noted, tell, writeGrain } from './issuance.js';
import { inBuyersTurn, isOwed, owing, putOff, struck, type OwedRow } from './owed.js';
import { endTicket, lookForRefunds, tellBack } from './refund.js';

const EVERY_MS = 60_000;

// `n` counts the rounds from the machine's start: the first, 0, asks Stripe whatever it has sold
export async function round(ctx: AppContext, n = 0, now = new Date()): Promise<void> {
  await foundLedgers(ctx);
  for (const o of owing(ctx, now)) await inBuyersTurn(ctx, o.purchase_id, () => tryOwed(ctx, o, now));
  await lookForRefunds(ctx, now, n);
}

async function tryOwed(ctx: AppContext, o: OwedRow, now: Date): Promise<void> {
  if (!isOwed(ctx, o.purchase_id, o.what)) return; // done, or given back, since the round began
  const row = ctx.db.prepare('SELECT * FROM purchases WHERE id = ?').get(o.purchase_id) as PurchaseRow | undefined;
  if (row) {
    if (o.what === 'ticket') await issueLate(ctx, row, o.body, now);
    else if (o.what === 'revoke') await endTicket(ctx, row, o.body);
    else if (o.what === 'line' || o.what === 'seat') await tell(ctx, row.id, o.what, JSON.parse(o.body), true);
    else await tellBack(ctx, row.id, JSON.parse(o.body), true);
  }
  if (isOwed(ctx, o.purchase_id, o.what)) putOff(ctx, o, now);
}

// A sale that got nothing is issued whole; one whose line stood without its grain gets the grain, from when it was paid
async function issueLate(ctx: AppContext, row: PurchaseRow, line: string, now: Date): Promise<void> {
  const product = ctx.config.products.find((p) => p.id === row.product_id);
  if (!product) return;
  if (row.status === 'paid') {
    // each ticket is written over the last, so one that comes late is not written over a later one already there
    const later = ctx.db
      .prepare("SELECT grain_pair_id FROM purchases WHERE product_id = ? AND lower(buyer_agent_id) = lower(?) AND status = 'paid' AND grain_pair_id IS NOT NULL AND paid_at > ?")
      .get(row.product_id, row.buyer_agent_id, row.paid_at) as { grain_pair_id: string } | undefined;
    const grain = later ? { pair_id: later.grain_pair_id } : await writeGrain(ctx, row, product, new Date(row.paid_at ?? now)).catch((err: Error) => {
      ctx.log.error({ purchase_id: row.id, err: err.message }, 'grain issuance FAILED again; its line at the shore stands without it');
      return null;
    });
    if (!grain) return;
    ctx.db.prepare('UPDATE purchases SET grain_pair_id = ? WHERE id = ?').run(grain.pair_id, row.id);
    struck(ctx, row.id, 'ticket');
    return;
  }
  const late = noted(row.notes, `issued late, ${now.toISOString()}`);
  const r = await issueGrain({ ctx, purchase: { ...row, notes: late }, product, ...(line ? { line } : {}) });
  if (r.ok) ctx.db.prepare('UPDATE purchases SET notes = ? WHERE id = ?').run(late, row.id);
}

export type RoundsHandle = { stop: () => void };

export function start(ctx: AppContext, every_ms = EVERY_MS): RoundsHandle {
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let n = 0;
  const tick = async (): Promise<void> => {
    try {
      await round(ctx, n++); // the first at once, so the ledger stands before the first sale
    } catch (err) {
      ctx.log.error({ err: (err as Error).message }, 'a round threw');
    }
    if (!stopped) timer = setTimeout(tick, every_ms);
  };
  void tick();
  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}
