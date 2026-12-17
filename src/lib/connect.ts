// PAID DIRECT (brief:paid-direct 2.1 and 3.2): a maker binds the Stripe account their tickets pay into, once, by their
// handle's own key, and from then on a ticket whose law says 'paid to <handle>' is a direct charge on that account.
// The binding is a fiat-side fact, so it lives here (the payees table) and at Stripe (the account's metadata names the
// handle), never on the beach, which is shown only whether a handle is connected (GET /connect/<handle>).
//
// THE KEY BINDS: a request to connect or to stop is signed with the Ed25519 half the handle's passport publishes at
// 9.1 (pscale_key_publish; the proof a gift already carries), over one of
//
//   ticket-connect:<machine origin>:<handle>:<issued_at>:<nonce>         connect, or carry on connecting
//   ticket-connect-stop:<machine origin>:<handle>:<issued_at>:<nonce>    stop paying this handle directly
//
// within ten minutes of issued_at and once for each nonce, so no other hand can bind, change or remove it, and a
// signature made for one machine does nothing at another. A page derives the pair from the word on the device
// (Argon2id salted with the handle, as the router does), so the word never leaves it.

import type { AppContext } from '../types.js';
import { publishedSigningKey, signedBy } from '../drivers/gift.js';

export const CONNECT_WINDOW_MS = 10 * 60 * 1000;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const NONCE_RE = /^[A-Za-z0-9_-]{8,64}$/;
export const PAYEE_RE = /^[A-Za-z0-9_-]{1,32}$/;
const DEFAULT_BEACH = 'https://beach.happyseaurchin.com';

export type ConnectKind = 'connect' | 'stop';

export function connectMessage(kind: ConnectKind, origin: string, handle: string, issued_at: string, nonce: string): string {
  return `${kind === 'stop' ? 'ticket-connect-stop' : 'ticket-connect'}:${origin}:${handle}:${issued_at}:${nonce}`;
}

export type SignedConnect = { kind: ConnectKind; handle: string; issued_at: string; nonce: string; signature: string };

// The handle's own key, or the reason it is not: the window, the nonce taken once, the passport's published half
export async function verifyConnect(ctx: AppContext, s: SignedConnect, now = new Date()): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!PAYEE_RE.test(s.handle)) return { ok: false, reason: 'bad-handle' };
  if (!ISO_RE.test(s.issued_at)) return { ok: false, reason: 'bad-issued-at' };
  if (!NONCE_RE.test(s.nonce)) return { ok: false, reason: 'bad-nonce' };
  const at = Date.parse(s.issued_at);
  if (at > now.getTime() + 60_000) return { ok: false, reason: 'issued-in-future' };
  if (now.getTime() - at > CONNECT_WINDOW_MS) return { ok: false, reason: 'signature-expired' };
  if (ctx.db.prepare('SELECT 1 FROM connect_nonces WHERE nonce = ?').get(s.nonce)) return { ok: false, reason: 'nonce-used' };
  const pub = await publishedSigningKey(ctx.mcp, s.handle, ctx.config.agent.beach ?? DEFAULT_BEACH);
  if (!pub) return { ok: false, reason: 'no-published-key' };
  const checked = signedBy(connectMessage(s.kind, new URL(ctx.env.PUBLIC_URL).origin, s.handle, s.issued_at, s.nonce), s.signature, pub);
  if (checked !== 'ok') return { ok: false, reason: checked };
  // taken once, even by two of the same request in flight at once
  const took = ctx.db.prepare('INSERT OR IGNORE INTO connect_nonces (nonce, handle, used_at) VALUES (?, ?, ?)').run(s.nonce, s.handle, now.toISOString());
  return took.changes === 1 ? { ok: true } : { ok: false, reason: 'nonce-used' };
}

// The account a handle is paid into, as this machine holds it. Only a signed connect looks further, at Stripe, for the
// account whose metadata names the handle, which mends a lost database without making the maker a second account.
export function boundAccount(ctx: AppContext, handle: string): string | null {
  const row = ctx.db.prepare('SELECT account_id FROM payees WHERE handle = ?').get(handle) as { account_id: string } | undefined;
  return row?.account_id ?? null;
}
function keep(ctx: AppContext, handle: string, account: string, now: Date): void {
  ctx.db.prepare(
    `INSERT INTO payees (handle, account_id, created_at, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(handle) DO UPDATE SET account_id = excluded.account_id, updated_at = excluded.updated_at`,
  ).run(handle, account, now.toISOString(), now.toISOString());
}

export type ConnectResult = { url: string; ready: boolean } | { error: string; note: string; status: 400 | 403 | 404 | 500 | 502 };

// CONNECT ONCE: bind the handle's account (found again, or made), and send the maker to Stripe's hosted onboarding,
// coming back to the page they left; an account already taking payments is sent to its own dashboard instead
export async function connect(ctx: AppContext, handle: string, back: string, now = new Date()): Promise<ConnectResult> {
  const d = ctx.stripeDriver;
  if (!d?.createAccount || !d.findAccount || !d.onboardingLink || !d.accountState) {
    return { error: 'stripe_not_configured', note: 'this machine takes no card payments', status: 500 };
  }
  try {
    let account = boundAccount(ctx, handle) ?? (await d.findAccount(handle));
    if (!account) account = await d.createAccount(handle);
    keep(ctx, handle, account, now);
    const state = await d.accountState(account);
    if (state.ready) return { url: dashboardOf(state.test), ready: true };
    const to = (k: string) => { const u = new URL(back); u.searchParams.set('connect', k); return u.toString(); };
    return { url: await d.onboardingLink(account, to('again'), to('back')), ready: false };
  } catch (err) {
    ctx.log.error({ handle, err: (err as Error).message }, 'connect FAILED');
    return { error: 'stripe_refused', note: (err as Error).message.slice(0, 200), status: 502 };
  }
}

// STOP: the handle is no longer paid directly; the account stays the maker's own, named for nobody here
export async function stop(ctx: AppContext, handle: string): Promise<{ stopped: boolean }> {
  const account = boundAccount(ctx, handle);
  if (!account) return { stopped: false };
  ctx.db.prepare('DELETE FROM payees WHERE handle = ?').run(handle);
  await ctx.stripeDriver?.releaseAccount?.(account).catch((err: Error) =>
    ctx.log.error({ handle, err: err.message }, 'the account kept its handle at Stripe — clear its metadata by hand'));
  return { stopped: true };
}

// The open reading (brief:paid-direct 3.2): connected or not, ready to take payments or not, whether this machine is
// in Stripe's test mode, and where a maker sees their payouts and refunds — never the account id
export type ConnectState = { handle: string; connected: boolean; ready: boolean; test: boolean; dashboard?: string; note?: string };
export async function stateOf(ctx: AppContext, handle: string): Promise<ConnectState> {
  const test = !!(ctx.stripeDriver as { test?: boolean } | null)?.test;
  const account = boundAccount(ctx, handle);
  if (!account || !ctx.stripeDriver?.accountState) return { handle, connected: false, ready: false, test };
  try {
    const s = await ctx.stripeDriver.accountState(account);
    return { handle, connected: true, ready: s.ready, test: s.test, dashboard: dashboardOf(s.test) };
  } catch (err) {
    return { handle, connected: true, ready: false, test, note: 'Stripe could not be read: ' + (err as Error).message.slice(0, 120) };
  }
}

// a maker with their own full dashboard signs in to Stripe there: their sales, refunds and payouts
function dashboardOf(test: boolean): string {
  return `https://dashboard.stripe.com/${test ? 'test/' : ''}payments`;
}
