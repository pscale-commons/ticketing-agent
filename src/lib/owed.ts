// WHAT IS OWED TO THE BEACH. A sale calls for a ticket, a line at the shore and sometimes a seat; a refund calls for
// each of them to be ended. Each is kept here before it is tried and struck off once it stands, so a beach or a router
// out of reach at that moment, or a machine stopped halfway, only makes it late: the rounds (lib/rounds.ts) try it again
// until it is done, and nobody who has paid waits for an operator to notice.

import type { AppContext } from '../types.js';

export type What =
  | 'ticket'   // the grain of a sale that is paid for (body: the buyer's own line for a list, if any)
  | 'line'     // the sale's line at the shore       (body, as for all below: a Telling, lib/issuance.ts, as JSON)
  | 'seat'     // its seat on seats:<thing>
  | 'revoke'   // the ticket of a refunded sale (body: its [ticket-revoked …] envelope)
  | 'back'     // the refund's own line at the shore, a minus sum
  | 'unseat';  // the seat given back

// what ends a thing is written after the thing itself
const AFTER: Partial<Record<What, What>> = { back: 'line', unseat: 'seat' };

export type OwedRow = { purchase_id: string; what: What; body: string; since: string; next_at: string; tries: number };

const MINUTE = 60_000;

// Kept as whoever keeps it is about to try it, so the rounds leave it a minute; kept twice, the first stands
export function owe(ctx: AppContext, purchase_id: string, what: What, body = ''): void {
  const now = Date.now();
  ctx.db
    .prepare('INSERT OR IGNORE INTO owed (purchase_id, what, body, since, next_at) VALUES (?, ?, ?, ?, ?)')
    .run(purchase_id, what, body, new Date(now).toISOString(), new Date(now + MINUTE).toISOString());
}

export function struck(ctx: AppContext, purchase_id: string, what: What): void {
  ctx.db.prepare('DELETE FROM owed WHERE purchase_id = ? AND what = ?').run(purchase_id, what);
}

export function isOwed(ctx: AppContext, purchase_id: string, what: What): boolean {
  return !!ctx.db.prepare('SELECT 1 FROM owed WHERE purchase_id = ? AND what = ?').get(purchase_id, what);
}

// Whether this must wait for what it ends
export function waits(ctx: AppContext, purchase_id: string, what: What): boolean {
  const first = AFTER[what];
  return !!first && isOwed(ctx, purchase_id, first);
}

// Everything due by a moment, in the order it was kept
export function owing(ctx: AppContext, now: Date): OwedRow[] {
  return ctx.db.prepare('SELECT * FROM owed WHERE next_at <= ? ORDER BY rowid').all(now.toISOString()) as OwedRow[];
}

export function owedCount(ctx: AppContext): number {
  return (ctx.db.prepare('SELECT COUNT(*) AS n FROM owed').get() as { n: number }).n;
}

// Tried and not done: again in two minutes, then four, eight and so on, to once an hour
export function putOff(ctx: AppContext, o: OwedRow, now: Date): void {
  const wait = Math.min(2 ** (o.tries + 1), 60) * MINUTE;
  ctx.db
    .prepare('UPDATE owed SET tries = tries + 1, next_at = ? WHERE purchase_id = ? AND what = ?')
    .run(new Date(now.getTime() + wait).toISOString(), o.purchase_id, o.what);
}

// NOTHING IS SOLD WHILE A LINE ALREADY PAID FOR IS WAITING: a sale's line that has failed a second time means the
// ledger, or the way to it, is at fault, and the next buyer's line would only wait behind it
export function lineWaits(ctx: AppContext, product_id: string): boolean {
  return !!ctx.db
    .prepare("SELECT 1 FROM owed o JOIN purchases p ON p.id = o.purchase_id WHERE o.what = 'line' AND o.tries > 0 AND p.product_id = ? LIMIT 1")
    .get(product_id);
}

// ONE AT A TIME FOR ONE BUYER. Every ticket of theirs is written on one grain, so whatever is done for one of their
// purchases waits for what was begun before on any of them: a webhook delivered twice at once, a refund and a round, a
// refund and a new purchase never both read things as they were. A turn never takes another of the same name inside it.
const turns = new Map<string, Promise<unknown>>();
export async function inTurn<T>(name: string, work: () => Promise<T>): Promise<T> {
  const before = turns.get(name);
  const mine = (async () => {
    await before?.catch(() => {});
    return work();
  })();
  turns.set(name, mine);
  try {
    return await mine;
  } finally {
    if (turns.get(name) === mine) turns.delete(name);
  }
}
export const turnOf = (buyer: string): string => `buyer ${buyer.replace(/^agent:/, '').toLowerCase()}`;
export function inBuyersTurn<T>(ctx: AppContext, purchase_id: string, work: () => Promise<T>): Promise<T> {
  const row = ctx.db.prepare('SELECT buyer_agent_id FROM purchases WHERE id = ?').get(purchase_id) as { buyer_agent_id: string } | undefined;
  return inTurn(row ? turnOf(row.buyer_agent_id) : purchase_id, work);
}
