// WHAT A SALE AND A REFUND OWE THE BEACH (lib/owed.ts, lib/refund.ts, lib/rounds.ts): a sale the beach could not hear is
// kept with its sum and finished by the rounds; a line is never written twice; the ledger stands before the first sale;
// and a payment given back, from this machine or in Stripe, ends its ticket at the shore by the sale's own line with a
// minus sum.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { StripeDriver } from '../src/drivers/stripe.js';
import { deriveCollectivePassphrase } from '../src/lib/audit.js';
import { round } from '../src/lib/rounds.js';
import { fakeCtx, fakeShore, fakeStripeDriver, TEST_PRODUCTS } from './helpers.js';
import { newLive, type AppContext, type Product } from '../src/types.js';
import type { PurchaseRow } from '../src/lib/db.js';

const ENGINE = 'https://site.test/api/engine', MACHINE = 'https://tickets.test/share/ticket', LEDGER = 'ledger:shore-tickets';
const TICKET: Product = {
  id: 'ticket', title: 'A ticket on the beach', sed: 'sed:beach-tickets', face: 'character', scope: 'beach:happyseaurchin',
  duration_days: 30, shore_ledger: LEDGER, description: 'Whatever a thing\'s law offers.', price: { driver: 'stripe', terms: ENGINE },
};
const ADMIN = { authorization: 'Bearer admin-token', 'content-type': 'application/json' };
const MINUTE = 60_000;
const soon = (minutes: number) => new Date(Date.now() + minutes * MINUTE);
const day = (days: number) => new Date(Date.now() + days * 864e5).toISOString().slice(0, 10);

// the engine's reading: football opens open play and has a cup named lunar; coil is paid to ana directly
const realFetch = globalThis.fetch;
function engine() {
  globalThis.fetch = (async (url: string | URL) => {
    const u = new URL(String(url));
    if (u.origin + u.pathname !== ENGINE) return realFetch(url);
    const name = u.searchParams.get('thing'), t = { ticketDays: 30, ticketPrices: [100], machine: MACHINE, opens: { kind: 'open' } };
    const thing = name === 'coil' ? { name, makers: ['ana'], ticket: { ...t, ticketPrices: [500], payee: 'ana' } }
      : { name, makers: ['happyseaurchin'], ticket: t, cup: { ...t, ticketPrices: [1000] }, entry: { ...t, cup: 'lunar', ticketDays: 3, ticketPrices: [200], until: '2030-01-05' } };
    return new Response(JSON.stringify({ law: { machine: MACHINE, share: 5, ticketDays: 30, ticketPrices: [100] }, thing }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}
afterEach(() => { globalThis.fetch = realFetch; });

function setup() {
  engine();
  const stripe = fakeStripeDriver(), shore = fakeShore();
  const ctx = fakeCtx({ stripeDriver: stripe, mcp: shore, products: [...TEST_PRODUCTS, TICKET] });
  ctx.env.STRIPE_CONNECT_WEBHOOK_SECRET = 'whsec_connect';
  return { ctx, app: createApp(ctx), stripe, shore };
}
type Setup = ReturnType<typeof setup>;
const json = async (r: Response | Promise<Response>) => (await (await r).json()) as Record<string, any>;
const post = (s: Setup, path: string, body: unknown = {}, headers: Record<string, string> = { 'content-type': 'application/json' }) =>
  s.app.request(path, { method: 'POST', headers, body: JSON.stringify(body) });
const hook = (s: Setup, sig: string, path = '/webhook/stripe') => json(post(s, path, {}, { 'content-type': 'application/json', 'stripe-signature': sig }));
const row = (s: Setup, id: string) => s.ctx.db.prepare('SELECT * FROM purchases WHERE id = ?').get(id) as PurchaseRow;
const owed = (s: Setup) => (s.ctx.db.prepare('SELECT what FROM owed ORDER BY rowid').all() as { what: string }[]).map((o) => o.what);
const lines = (s: Setup) => s.shore.lines.map((l) => l._);
const revokes = (s: Setup) => s.shore.calls.filter((c) => c.name === 'bsp' && /^\[ticket-revoked/.test(String(c.args.content))).length;

// a sale: its checkout, and Stripe's word that it is paid
async function sell(s: Setup, who = 'ana', body: Record<string, unknown> = { for: 'football' }, cents = 100, account?: string) {
  const res = await post(s, '/share/ticket', { buyer_agent_id: who, ...body });
  assert.equal(res.status, 200, await res.clone().text());
  const { purchase_id: id } = await json(res);
  s.stripe.webhookEvents.set(id, { kind: 'checkout-completed', driver_ref: `cs_${id}`, purchase_id: id, amount_cents: cents, currency: 'gbp', ...(account ? { account } : {}) });
  const told = await hook(s, id, account ? '/webhook/stripe-connect' : undefined);
  return { id: id as string, told };
}
// the money goes back in Stripe itself, and the machine is not told
const gone = (s: Setup, id: string, amount = 100, account?: string) => s.stripe.gone.push({ payment: `pi_${id}`, amount, checkout: `cs_${id}`, ...(account ? { account } : {}) });

test('the ledger stands before the first sale: founded by the first round under the machine\'s own key, never over one that stands', async () => {
  const s = setup();
  await round(s.ctx);
  assert.match(s.shore.founding!, /^THE SHORE'S LEDGER for A ticket on the beach: .* A payment given back is the same line again with a minus sum/);
  assert.equal(s.shore.key, deriveCollectivePassphrase('test-secret', LEDGER, 'entry'));
  assert.deepEqual([...s.ctx.live.ledgers], [LEDGER]);
  const asked = s.shore.calls.length;
  await round(s.ctx);
  assert.equal(s.shore.calls.length, asked, 'known to stand, it is not asked about again');
  // the same machine started again: refused over the ledger that stands, which is as it was
  await sell(s);
  const again = { ...s.ctx, live: newLive() } as AppContext;
  await round(again);
  assert.deepEqual([...again.live.ledgers], [LEDGER]);
  assert.equal(s.shore.lines.length, 1);
});

test('a beach out of reach as the machine starts is asked again next round', async () => {
  const s = setup();
  s.shore.down = true;
  await round(s.ctx);
  assert.equal(s.ctx.live.ledgers.size, 0);
  s.shore.down = false;
  await round(s.ctx);
  assert.ok(s.shore.founding);
});

test('a sale the beach could not hear keeps its sum, and the rounds write its ticket and its line, once', async () => {
  const s = setup();
  s.shore.down = true;
  const { id, told } = await sell(s);
  assert.equal(told.error, 'grain_issuance_failed');
  assert.deepEqual([row(s, id).status, row(s, id).amount_cents, row(s, id).currency], ['failed', 100, 'gbp']);
  assert.deepEqual(owed(s), ['ticket']);
  await round(s.ctx, 1, soon(0.5));
  assert.equal(row(s, id).status, 'failed', 'a minute is left for whoever is at it');
  await round(s.ctx, 1, soon(2)); // still out of reach: put off
  assert.deepEqual(owed(s), ['ticket']);
  s.shore.down = false;
  await round(s.ctx, 1, soon(3));
  assert.equal(row(s, id).status, 'failed', 'tried again in two minutes, not at every round');
  await round(s.ctx, 1, soon(5));
  assert.equal(row(s, id).status, 'paid');
  assert.match(JSON.parse(row(s, id).notes!).note, /^issued late, /);
  assert.deepEqual(lines(s), [`IN — £1 · from ana · for football · held by ana · until ${day(30)}`]);
  assert.deepEqual(owed(s), []);
  await round(s.ctx, 1, soon(200));
  assert.equal(s.shore.lines.length, 1);
});

test('admin/reissue on such a sale writes what was paid, and leaves the rounds nothing to do', async () => {
  const s = setup();
  s.shore.down = true;
  const { id } = await sell(s);
  s.shore.down = false;
  assert.equal((await post(s, `/admin/reissue/${id}`, {}, ADMIN)).status, 200);
  assert.match(lines(s)[0]!, /^IN — £1 · /);
  await round(s.ctx, 1, soon(200));
  assert.equal(s.shore.lines.length, 1);
});

test('the line alone missed: nothing more is sold once it has failed again, until it stands', async () => {
  const s = setup();
  s.shore.shut = true;
  const { id } = await sell(s);
  assert.equal(row(s, id).status, 'paid');
  assert.deepEqual(owed(s), ['line']);
  assert.deepEqual((await json(s.app.request(`/admin/purchases/${id}`, { headers: ADMIN }))).owed.map((o: { what: string }) => o.what), ['line']);
  assert.equal((await s.app.request('/share/ticket?for=football')).status, 200, 'one miss may be a blink');
  await round(s.ctx, 1, soon(2));
  const form = await s.app.request('/share/ticket?for=football');
  assert.equal(form.status, 503);
  assert.match(await form.text(), /Not just now[\s\S]*already paid for is still waiting/);
  assert.equal((await json(post(s, '/share/ticket', { buyer_agent_id: 'ben', for: 'football' }))).error, 'not_just_now');
  s.shore.shut = false;
  await round(s.ctx, 1, soon(9));
  assert.equal(s.shore.lines.length, 1);
  assert.equal((await s.app.request('/share/ticket?for=football')).status, 200);
});

test('a line that landed though its answer was lost is found standing, never written twice', async () => {
  const s = setup();
  s.shore.loseAnswer = true;
  await sell(s);
  assert.deepEqual([s.shore.lines.length, ...owed(s)], [1, 'line']);
  await round(s.ctx, 1, soon(2));
  assert.deepEqual([s.shore.lines.length, ...owed(s)], [1]);
});

test('Stripe\'s word delivered twice at once issues one ticket and one line', async () => {
  const s = setup();
  const { purchase_id: id } = await json(post(s, '/share/ticket', { buyer_agent_id: 'ana', for: 'football' }));
  s.stripe.webhookEvents.set('sig', { kind: 'checkout-completed', driver_ref: `cs_${id}`, purchase_id: id, amount_cents: 100, currency: 'gbp' });
  const told = await Promise.all([hook(s, 'sig'), hook(s, 'sig'), hook(s, 'sig')]);
  assert.equal(told.filter((t) => t.idempotent).length, 2);
  assert.equal(s.shore.lines.length, 1);
});

test('refunded here: the sale\'s own line again with a minus sum, word for word, and the grain revoked', async () => {
  const s = setup();
  const { id } = await sell(s, 'ana', { for: 'football', from: 'ben' });
  const r = await json(post(s, `/admin/refund/${id}`, { reason: 'asked' }, ADMIN));
  assert.deepEqual([r.ok, r.revoked, r.shore, r.owed], [true, true, `${LEDGER}:2`, []]);
  const [sale, back] = lines(s);
  assert.equal(sale, `IN — £1 · from ben · for football · held by ana · until ${day(30)}`);
  assert.equal(back, sale!.replace('£1', '−£1') + ' · refunded');
  assert.equal(s.shore.lines[1]!['5'], '-1');
  assert.equal(s.shore.lines[1]!['3'], row(s, id).refunded_at);
  assert.equal((await post(s, `/admin/refund/${id}`, {}, ADMIN)).status, 400, 'once');
  // Stripe now lists that refund too, and the machine hears nothing new in it
  gone(s, id);
  await round(s.ctx);
  assert.equal(s.shore.lines.length, 2);
});

test('refunded in Stripe\'s own Dashboard or app: the machine asks Stripe, and does the same', async () => {
  const s = setup();
  const { id } = await sell(s);
  await round(s.ctx);
  assert.equal(row(s, id).status, 'paid');
  assert.match((await json(s.app.request('/health'))).refunds_read, /^20\d\d-/);
  gone(s, id);
  await round(s.ctx, 7); // within an hour of a sale every round asks
  assert.deepEqual([row(s, id).status, JSON.parse(row(s, id).notes!).note, revokes(s)], ['refunded', 'refunded at Stripe', 1]);
  assert.match(lines(s)[1]!, /^IN — −£1 · from ana · for football · held by ana · until \d{4}-\d\d-\d\d · refunded$/);
  await round(s.ctx);
  assert.equal(s.shore.lines.length, 2);
  assert.equal(s.stripe.refunds.length, 0, 'no second refund is asked of Stripe');
});

test('Stripe is asked by how lately an account sold: every round for an hour, every tenth for two days, every sixtieth after, and never where nothing has sold', async () => {
  const s = setup();
  const asked: (string | undefined)[] = [];
  const real = s.stripe.refundsSince!;
  s.stripe.refundsSince = async (since, account) => { asked.push(account); return real(since, account); };
  const asks = async (n: number, hours = 0) => { asked.length = 0; await round(s.ctx, n, new Date(Date.now() + hours * 60 * MINUTE)); return asked.map((a) => a ?? 'own'); };
  assert.deepEqual([await asks(0), await asks(60)], [['own'], []], 'with nothing sold, only as it starts');
  await sell(s);
  assert.deepEqual([await asks(1), await asks(1, 2), await asks(10, 2), await asks(10, 72), await asks(60, 72), await asks(60, 24 * 181)], [['own'], [], ['own'], [], ['own'], []]);
  // a maker's account, by its own last sale
  s.stripe.accounts.set('acct_ana', { handle: 'ana', ready: true });
  s.ctx.db.prepare("INSERT INTO payees VALUES ('ana', 'acct_ana', 'x', 'x')").run();
  const { id } = await sell(s, 'cai', { for: 'coil' }, 500, 'acct_ana');
  s.ctx.db.prepare('UPDATE purchases SET paid_at = ? WHERE id = ?').run(new Date(Date.now() - 5 * 60 * MINUTE).toISOString(), id);
  assert.deepEqual([await asks(1), await asks(10)], [['own'], ['own', 'acct_ana']]);
});

test('where the endpoint is told of refunds, the machine looks at once', async () => {
  const s = setup();
  const { id } = await sell(s);
  gone(s, id);
  s.stripe.webhookEvents.set('refund', { kind: 'refund' });
  assert.deepEqual(await hook(s, 'refund'), { ok: true, refunds: 'asked' });
  assert.equal(row(s, id).status, 'refunded');
  assert.equal(s.shore.lines.length, 2);
});

test('part of a payment back leaves its ticket standing; the rest of it ends the ticket', async () => {
  const s = setup();
  const { id } = await sell(s);
  gone(s, id, 40);
  await round(s.ctx);
  assert.deepEqual([row(s, id).status, s.shore.lines.length], ['paid', 1]);
  s.stripe.gone[0]!.amount = 100;
  await round(s.ctx);
  assert.deepEqual([row(s, id).status, s.shore.lines.length], ['refunded', 2]);
});

test('a sale that never got its ticket, given back, is never issued after', async () => {
  const s = setup();
  s.shore.down = true;
  const { id } = await sell(s);
  gone(s, id);
  await round(s.ctx);
  assert.deepEqual([row(s, id).status, owed(s)], ['refunded', []]);
  s.shore.down = false;
  await round(s.ctx, 1, soon(200));
  assert.equal(s.shore.lines.length, 0);
  assert.equal(s.shore.calls.filter((c) => c.name === 'pscale_grain_reach').length, 0);
  assert.equal((await hook(s, id)).ignored, 'status:refunded', 'nor by Stripe\'s word delivered again');
});

test('refunded while the beach is out of reach: the money is back, and what is left is written when it returns', async () => {
  const s = setup();
  const { id } = await sell(s);
  s.shore.down = true;
  const r = await json(post(s, `/admin/refund/${id}`, {}, ADMIN));
  assert.deepEqual([r.ok, r.revoked, r.owed], [true, false, ['revoke', 'back']]);
  assert.equal((await json(s.app.request('/health'))).owed, 2);
  s.shore.down = false;
  await round(s.ctx, 1, soon(2));
  assert.deepEqual([owed(s), revokes(s), s.shore.lines.length], [[], 1, 2]);
});

test('refunded before its own line could be written: the sale\'s line lands first, then the refund\'s', async () => {
  const s = setup();
  s.shore.shut = true;
  const { id } = await sell(s);
  s.shore.shut = false; // open again, and the sale's line not yet tried again
  assert.deepEqual((await json(post(s, `/admin/refund/${id}`, {}, ADMIN))).owed, ['line', 'back']);
  assert.deepEqual(lines(s), []);
  await round(s.ctx, 1, soon(2));
  assert.deepEqual(lines(s).map((l) => l!.slice(0, 8)), ['IN — £1 ', 'IN — −£1']);
});

test('a cup, and a place in one, are given back as what they were', async () => {
  const s = setup();
  const cup = await sell(s, 'dee', { for: 'football', kind: 'cup' }, 1000);
  const place = await sell(s, 'eve', { for: 'football', cup: 'lunar' }, 200);
  for (const { id } of [cup, place]) await post(s, `/admin/refund/${id}`, {}, ADMIN);
  assert.equal(lines(s)[2], `IN — −£10 · from dee · for football · a cup · held by dee · until ${day(30)} · refunded`);
  assert.equal(lines(s)[3], 'IN — −£2 · from eve · for football · cup lunar · held by eve · until 2030-01-05 · refunded');
});

test('paid to its maker directly: refunded here the beach\'s fee goes back too; in the maker\'s own dashboard the beach keeps it', async () => {
  const s = setup();
  s.stripe.accounts.set('acct_ana', { handle: 'ana', ready: true });
  s.ctx.db.prepare("INSERT INTO payees VALUES ('ana', 'acct_ana', 'x', 'x')").run();
  const one = await sell(s, 'cai', { for: 'coil' }, 500, 'acct_ana');
  await post(s, `/admin/refund/${one.id}`, {}, ADMIN);
  assert.match(lines(s)[1]!, /^IN — −£5 · from cai · for coil · held by cai · until [\d-]+ · paid direct to ana · beach −£0\.25 · refunded$/);
  const two = await sell(s, 'dee', { for: 'coil' }, 500, 'acct_ana');
  gone(s, two.id, 500, 'acct_ana');
  await round(s.ctx);
  assert.equal(row(s, two.id).status, 'refunded');
  assert.match(lines(s)[3]!, /^IN — −£5 · from dee · .* · paid direct to ana · beach £0 · refunded$/);
});

test('an older ticket given back leaves the later one its grain', async () => {
  const s = setup();
  const older = await sell(s);
  s.ctx.db.prepare('UPDATE purchases SET paid_at = ? WHERE id = ?').run(new Date(Date.now() - 864e5).toISOString(), older.id);
  const later = await sell(s);
  await post(s, `/admin/refund/${older.id}`, {}, ADMIN);
  assert.equal(revokes(s), 0);
  await post(s, `/admin/refund/${later.id}`, {}, ADMIN);
  assert.equal(revokes(s), 1);
  // nor is one bought while the older one's revocation still waited on the beach
  const third = await sell(s);
  s.shore.down = true;
  await post(s, `/admin/refund/${third.id}`, {}, ADMIN);
  s.shore.down = false;
  await sell(s);
  await round(s.ctx, 1, soon(2));
  assert.deepEqual([revokes(s), owed(s)], [1, []]);
});

test('Stripe out of reach, or a key that may not read refunds: /health says none were read, and it is asked again', async () => {
  const s = setup();
  const { id } = await sell(s);
  gone(s, id);
  s.stripe.failNextLook = new Error('The provided key does not have the required permissions');
  await round(s.ctx);
  assert.deepEqual([(await json(s.app.request('/health'))).refunds_read, row(s, id).status], [null, 'paid']);
  await round(s.ctx);
  assert.equal(row(s, id).status, 'refunded');
});

test('the form: a name the beach\'s engine cannot be asked about is sold nothing, and turning back at Stripe comes back to the form as it was', async () => {
  const s = setup();
  for (const who of ['ana.b', 'agent:ana', 'a'.repeat(33)]) assert.equal((await post(s, '/share/ticket', { buyer_agent_id: who, for: 'football' })).status, 400, who);
  const html = await (await s.app.request('/share/ticket?for=football&held_by=ana')).text();
  assert.match(html, /pattern="\[A-Za-z0-9_\\-\]\{1,32\}"/);
  assert.match(html, /The ticket is written in your name a moment after the payment goes through\./);
  await post(s, '/share/ticket', { buyer_agent_id: 'ana', for: 'football', cup: 'lunar', back: 'https://site.test/ticket?paid=1' });
  const back = new URL(s.stripe.createdSessions[0]!.cancel_url);
  assert.equal(back.origin + back.pathname, 'https://tickets.test/share/ticket');
  assert.deepEqual(Object.fromEntries(back.searchParams), { held_by: 'ana', for: 'football', cup: 'lunar', amount: '200', back: 'https://site.test/ticket?paid=1' });
  assert.match(await (await s.app.request(back.pathname + back.search)).text(), /<dd>football · the lunar cup<\/dd>[\s\S]*value="https:\/\/site\.test\/ticket\?paid=1"/);
});

test('the Stripe driver: what has gone back, summed for each payment and read on the maker\'s account; the checkout a payment was made at', async () => {
  const asked: unknown[][] = [];
  const refunds = [
    { payment_intent: 'pi_1', amount: 60, status: 'succeeded' }, { payment_intent: { id: 'pi_1' }, amount: 40, status: 'pending' },
    { payment_intent: 'pi_2', amount: 100, status: 'failed' }, { payment_intent: 'pi_3', amount: 100, status: 'canceled' }, { payment_intent: null, amount: 5, status: 'succeeded' },
  ];
  const stripe = {
    refunds: { list: (...a: unknown[]) => { asked.push(a); return (async function* () { yield* refunds; })(); } },
    checkout: { sessions: { list: async (...a: unknown[]) => { asked.push(a); return { data: (a[0] as { payment_intent: string }).payment_intent === 'pi_1' ? [{ id: 'cs_1' }] : [] }; } } },
    webhooks: { constructEvent: (body: string) => JSON.parse(body) },
  };
  const d = new StripeDriver({ secretKey: 'sk_test_x', webhookSecret: 'whsec_own', connectWebhookSecret: 'whsec_connect', stripe: stripe as never });
  assert.deepEqual(await d.refundsSince(new Date('2026-12-27T00:00:00Z'), 'acct_1'), [{ payment: 'pi_1', amount: 100 }]);
  assert.deepEqual(asked[0], [{ created: { gte: 1798329600 }, limit: 100 }, { stripeAccount: 'acct_1' }]);
  assert.equal(await d.checkoutOf('pi_1'), 'cs_1');
  assert.equal(await d.checkoutOf('pi_9', 'acct_1'), null);
  for (const type of ['charge.refunded', 'refund.created', 'refund.updated']) {
    assert.deepEqual(d.verifyWebhook({ rawBody: JSON.stringify({ type, data: { object: {} } }), signature: 's' }), { kind: 'refund' }, type);
    assert.deepEqual(d.verifyWebhook({ rawBody: JSON.stringify({ type, account: 'acct_1', data: { object: {} } }), signature: 's', connect: true }), { kind: 'refund' }, type);
  }
});
