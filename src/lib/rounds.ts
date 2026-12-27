// THE ROUNDS: once a minute the machine sees to what nobody should have to notice. The ledgers it writes stand; what it
// owes the beach is tried again (lib/owed.ts); and money given back in Stripe is heard (lib/refund.ts).

import type { AppContext } from '../types.js';
import type { PurchaseRow } from './db.js';
import { foundLedgers, issueGrain, noted, sendLine } from './issuance.js';
import { inTurn, isOwed, owing, putOff, type OwedRow } from './owed.js';
import { lookForRefunds, revokeTicket, sendBack } from './refund.js';

const EVERY_MS = 60_000;

// `n` counts the rounds from the machine's start: the first, 0, asks Stripe whatever it has sold
export async function round(ctx: AppContext, n = 0, now = new Date()): Promise<void> {
  await foundLedgers(ctx);
  for (const o of owing(ctx, now)) await inTurn(o.purchase_id, () => tryOwed(ctx, o, now));
  await lookForRefunds(ctx, now, n);
}

async function tryOwed(ctx: AppContext, o: OwedRow, now: Date): Promise<void> {
  if (!isOwed(ctx, o.purchase_id, o.what)) return; // done, or given back, since the round began
  const row = ctx.db.prepare('SELECT * FROM purchases WHERE id = ?').get(o.purchase_id) as PurchaseRow | undefined;
  const product = row && ctx.config.products.find((p) => p.id === row.product_id);
  if (row && product) {
    if (o.what === 'ticket') {
      const late = { ...row, notes: noted(row.notes, `issued late, ${now.toISOString()}`) };
      const r = await issueGrain({ ctx, purchase: late, product, ...(o.body ? { line: o.body } : {}) });
      if (r.ok) ctx.db.prepare('UPDATE purchases SET notes = ? WHERE id = ?').run(late.notes, row.id);
    }
    if (o.what === 'line') await sendLine(ctx, product, row.id, 'line', JSON.parse(o.body), true);
    if (o.what === 'revoke') await revokeTicket(ctx, row, o.body);
    if (o.what === 'back') await sendBack(ctx, row, JSON.parse(o.body), true);
  }
  if (isOwed(ctx, o.purchase_id, o.what)) putOff(ctx, o, now);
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
