// WHAT A SALE AND A REFUND OWE THE BEACH (lib/owed.ts, lib/refund.ts, lib/rounds.ts, and lib/issuance.ts hold and tell):
// the shore's ledger is the machine's own before anything is sold for it; a sale the beach could not hear is finished by
// the rounds, for its true sum and once; and a payment given back, from this machine or in Stripe, ends its own ticket
// and no other.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { StripeDriver } from '../src/drivers/stripe.js';
import { deriveCollectivePassphrase } from '../src/lib/audit.js';
import { round } from '../src/lib/rounds.js';
import { atBeach, fakeBeach, fakeCtx, fakeStripeDriver, TEST_PRODUCTS } from './helpers.js';
import { newLive, type AppContext, type Product } from '../src/types.js';
import type { PurchaseRow } from '../src/lib/db.js';

const ENGINE = 'https://site.test/api/engine', MACHINE = 'https://tickets.test/share/ticket', LEDGER = 'ledger:shore-tickets';
const KEY = deriveCollectivePassphrase('test-secret', LEDGER, 'entry');
const TICKET: Product = {
  id: 'ticket', title: 'A ticket on the beach', sed: 'sed:beach-tickets', face: 'character', scope: 'beach:happyseaurchin',
  duration_days: 30, shore_ledger: LEDGER, description: 'Whatever a thing\'s law offers.', price: { driver: 'stripe', terms: ENGINE },
};
// sold for good, from an issuer of its own, and never written at the shore
const SUPPORTER: Product = {
  id: 'supporter', issuer: 'founders', sed: 'sed:founders', face: 'author', scope: 'frame:founders', duration_days: 36500,
  description: 'A founding supporter.', price: { driver: 'stripe', stripe_price_id: 'price_x' },
};
const ADMIN = { authorization: 'Bearer admin-token', 'content-type': 'application/json' };
const MINUTE = 60_000;
const soon = (minutes: number) => new Date(Date.now() + minutes * MINUTE);
const day = (days: number) => new Date(Date.now() + days * 864e5).toISOString().slice(0, 10);
const blink = () => new Promise((r) => setTimeout(r, 4));

// the engine's reading: football opens open play and has a cup named lunar; coil is paid to ana directly; studio opens a seat
function engine(u: URL): Response {
  const name = u.searchParams.get('thing'), t = { ticketDays: 30, ticketPrices: [100], machine: MACHINE, opens: { kind: 'open' } };
  const thing = name === 'coil' ? { name, makers: ['ana'], ticket: { ...t, ticketPrices: [500], payee: 'ana' } }
    : name === 'studio' ? { name, makers: ['ana'], ticket: { ...t, ticketPrices: [300], opens: { kind: 'seat' } } }
    : { name, makers: ['happyseaurchin'], ticket: t, cup: { ...t, ticketPrices: [1000] }, entry: { ...t, cup: 'lunar', ticketDays: 3, ticketPrices: [200], until: '2030-01-05' } };
  return Response.json({ law: { machine: MACHINE, share: 5, ticketDays: 30, ticketPrices: [100] }, thing });
}
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function setup() {
  const stripe = fakeStripeDriver(), beach = fakeBeach(), said: string[] = [];
  atBeach(beach, engine);
  const ctx = fakeCtx({ stripeDriver: stripe, mcp: beach, products: [...TEST_PRODUCTS, TICKET, SUPPORTER] });
  ctx.env.STRIPE_CONNECT_WEBHOOK_SECRET = 'whsec_connect';
  ctx.log = { ...ctx.log, warn: (_: object, m: string) => said.push(m), error: (_: object, m: string) => said.push(m) } as unknown as AppContext['log'];
  return { ctx, app: createApp(ctx), stripe, beach, said };
}
type Setup = ReturnType<typeof setup>;
const json = async (r: Response | Promise<Response>) => (await (await r).json()) as Record<string, any>;
const post = (s: Setup, path: string, body: unknown = {}, headers: Record<string, string> = { 'content-type': 'application/json' }) =>
  s.app.request(path, { method: 'POST', headers, body: JSON.stringify(body) });
const hook = (s: Setup, sig: string, path = '/webhook/stripe') => json(post(s, path, {}, { 'content-type': 'application/json', 'stripe-signature': sig }));
const row = (s: Setup, id: string) => s.ctx.db.prepare('SELECT * FROM purchases WHERE id = ?').get(id) as PurchaseRow;
const owed = (s: Setup) => (s.ctx.db.prepare('SELECT what FROM owed ORDER BY rowid').all() as { what: string }[]).map((o) => o.what);
const lines = (s: Setup, block = LEDGER) => s.beach.lines(block).map((l) => l._!);
const refund = (s: Setup, id: string) => json(post(s, `/admin/refund/${id}`, { reason: 'asked' }, ADMIN));
// a buyer's ticket as their grain holds it: whose it is, and whether it has been revoked
const onGrain = (s: Setup, issuer: string, buyer: string) => {
  const g = s.beach.grain(issuer, buyer), side = g?.[issuer < buyer ? '1' : '2'];
  return side ? { ticket: /nonce=(\S+)\]/.exec(side._)?.[1], revoked: /^\[ticket-revoked/.test(side['1'] ?? '') } : null;
};

// a sale: its checkout, and Stripe's word that it is paid
async function open(s: Setup, who: string, body: Record<string, unknown>, product = 'ticket'): Promise<string> {
  const res = await post(s, `/share/${product}`, { buyer_agent_id: who, ...body });
  assert.equal(res.status, 200, await res.clone().text());
  return (await json(res)).purchase_id;
}
const paid = (s: Setup, id: string, cents: number, account?: string) => {
  s.stripe.webhookEvents.set(id, { kind: 'checkout-completed', driver_ref: `cs_${id}`, purchase_id: id, amount_cents: cents, currency: 'gbp', ...(account ? { account } : {}) });
  return hook(s, id, account ? '/webhook/stripe-connect' : undefined);
};
async function sell(s: Setup, who = 'ana', body: Record<string, unknown> = { for: 'football' }, cents = 100, account?: string) {
  const id = await open(s, who, body);
  return { id, told: await paid(s, id, cents, account) };
}
async function support(s: Setup, who = 'ana') {
  const id = await open(s, who, {}, 'supporter');
  return { id, told: await paid(s, id, 5000) };
}
// the money goes back in Stripe itself, and the machine is not told
const gone = (s: Setup, id: string, amount = 100, account?: string) => s.stripe.gone.push({ payment: `pi_${id}`, amount, checkout: `cs_${id}`, ...(account ? { account } : {}) });

// ── the ledger ─────────────────────────────────────────────────────────

test('the ledger is the machine\'s own before the first sale: founded by the first round, proved to answer to its key and to nobody without it', async () => {
  const s = setup();
  await round(s.ctx);
  assert.match(s.beach.held.get(LEDGER)!.root._, /^THE SHORE'S LEDGER for A ticket on the beach: .* A payment given back is the same line again with a minus sum/);
  assert.equal(s.beach.held.get(LEDGER)!.key, KEY);
  assert.deepEqual((await json(s.app.request('/health'))).ledgers, [LEDGER]);
  assert.deepEqual(lines(s), [], 'the proof writes nothing');
  const asked = s.beach.calls.length;
  await round(s.ctx, 1);
  assert.equal(s.beach.calls.length, asked, 'known to be held, it is not asked about again');
  // the machine started again: the founding is refused over the ledger that stands, which is held as before
  await sell(s);
  const again = { ...s.ctx, live: newLive() } as AppContext;
  await round(again);
  assert.deepEqual([...again.live.own], [LEDGER]);
  assert.equal(lines(s).length, 1);
});

for (const [how, before] of [
  ['answers to another key', (s: Setup) => s.beach.held.set(LEDGER, { key: 'another', root: { _: 'another\'s' } })],
  ['cannot be latched', (s: Setup) => s.beach.unlatchable.add(LEDGER)],
  ['stands open and cannot be latched', (s: Setup) => { s.beach.unlatchable.add(LEDGER); s.beach.held.set(LEDGER, { key: null, root: { _: 'open' } }); }],
  ['cannot be asked about', (s: Setup) => s.beach.shut.add(LEDGER)],
  ['is not seen at the beach\'s own address', (s: Setup) => { s.beach.deaf = true; }],
] as const) {
  test(`a ledger that ${how} is not the machine's own: nothing is written in it, and nothing sold for it`, async () => {
    const s = setup();
    before(s);
    await round(s.ctx);
    assert.deepEqual((await json(s.app.request('/health'))).ledgers, []);
    const form = await s.app.request('/share/ticket?for=football');
    assert.equal(form.status, 503);
    assert.match(await form.text(), /Not just now[\s\S]*no ticket is sold until it can/);
    assert.equal((await json(post(s, '/share/ticket', { buyer_agent_id: 'ana', for: 'football' }))).error, 'not_just_now');
    assert.deepEqual([s.stripe.createdSessions.length, lines(s)], [0, []]);
    // and once it can be held, it is, and it sells
    s.beach.held.clear(); s.beach.shut.clear(); s.beach.unlatchable.clear(); s.beach.deaf = false;
    assert.equal((await s.app.request('/share/ticket?for=football')).status, 200);
  });
}

// ── a sale the beach missed ────────────────────────────────────────────

test('a sale the beach could not hear is finished by the rounds: its line and its grain, once, for the time it was paid', async () => {
  const s = setup();
  await round(s.ctx);
  const id = await open(s, 'ana', { for: 'football' });
  s.beach.down = true;
  await paid(s, id, 100);
  assert.deepEqual([row(s, id).status, row(s, id).amount_cents, owed(s)], ['paid', 100, ['ticket', 'line']]);
  await round(s.ctx, 1, soon(0.5));
  assert.deepEqual(s.beach.calls.filter((c) => c.name === 'pscale_grain_reach').length, 1, 'a minute is left for whoever is at it');
  await round(s.ctx, 1, soon(2)); // still out of reach: put off
  s.beach.down = false;
  await round(s.ctx, 1, soon(3));
  assert.deepEqual(lines(s), [], 'tried again in two minutes, not at every round');
  await round(s.ctx, 1, soon(5));
  assert.deepEqual(lines(s), [`IN — £1 · from ana · for football · held by ana · until ${day(30)}`]);
  assert.equal(s.beach.lines(LEDGER)[0]!['3'], row(s, id).paid_at);
  assert.deepEqual([onGrain(s, 'tickets-test', 'ana'), !!row(s, id).grain_pair_id, owed(s)], [{ ticket: id, revoked: false }, true, []]);
  await round(s.ctx, 1, soon(200));
  assert.equal(lines(s).length, 1);
});

test('where the grain alone is refused, the line still lands and opens what it opens; the grain follows when it can', async () => {
  const s = setup();
  s.beach.shut.add('grain:');
  const { id, told } = await sell(s);
  assert.deepEqual([told.ok, told.pair_id, row(s, id).status, lines(s).length, owed(s)], [true, null, 'paid', 1, ['ticket']]);
  assert.equal((await s.app.request('/share/ticket?for=football')).status, 200, 'and the door stays open');
  s.beach.shut.clear();
  await round(s.ctx, 1, soon(2));
  assert.deepEqual([onGrain(s, 'tickets-test', 'ana'), owed(s), lines(s).length], [{ ticket: id, revoked: false }, [], 1]);
});

test('a sale with no line at the shore waits as failed, keeps its sum, and is issued late, or by hand', async () => {
  const s = setup();
  const one = await open(s, 'ana', {}, 'supporter'), two = await open(s, 'ben', {}, 'supporter');
  s.beach.down = true;
  for (const id of [one, two]) assert.equal((await paid(s, id, 5000)).error, 'grain_issuance_failed');
  assert.deepEqual([row(s, one).status, row(s, one).amount_cents, row(s, one).currency], ['failed', 5000, 'gbp']);
  s.beach.down = false;
  assert.equal((await post(s, `/admin/reissue/${two}`, {}, ADMIN)).status, 200);
  await round(s.ctx, 1, soon(2));
  assert.deepEqual([row(s, one).status, row(s, two).status, owed(s)], ['paid', 'paid', []]);
  assert.match(row(s, one).notes!, /^issued late, /);
  assert.deepEqual(onGrain(s, 'founders', 'ana'), { ticket: one, revoked: false });
});

test('the line alone missed: nothing more is sold once it has failed again, until it stands', async () => {
  const s = setup();
  await round(s.ctx);
  const id = await open(s, 'ana', { for: 'football' });
  s.beach.shut.add(LEDGER);
  await paid(s, id, 100);
  assert.deepEqual([row(s, id).status, owed(s)], ['paid', ['line']]);
  assert.deepEqual((await json(s.app.request(`/admin/purchases/${id}`, { headers: ADMIN }))).owed.map((o: { what: string }) => o.what), ['line']);
  assert.equal((await s.app.request('/share/ticket?for=football')).status, 200, 'one miss may be a blink');
  await round(s.ctx, 1, soon(2));
  assert.equal((await s.app.request('/share/ticket?for=football')).status, 503);
  assert.equal((await json(post(s, '/share/ticket', { buyer_agent_id: 'ben', for: 'football' }))).error, 'not_just_now');
  s.beach.shut.clear();
  await round(s.ctx, 1, soon(9));
  assert.equal(lines(s).length, 1);
  assert.equal((await s.app.request('/share/ticket?for=football')).status, 200);
});

test('a line that landed though its answer was lost is found standing, never written twice; and a beach that cannot say is asked again', async () => {
  const s = setup();
  s.beach.loseAnswer = true;
  await sell(s);
  assert.deepEqual([lines(s).length, owed(s)], [1, ['line']]);
  s.beach.deaf = true; // a read that fails says nothing of whether the line stands
  await round(s.ctx, 1, soon(2));
  assert.deepEqual([lines(s).length, owed(s)], [1, ['line']]);
  s.beach.deaf = false;
  await round(s.ctx, 1, soon(9));
  assert.deepEqual([lines(s).length, owed(s)], [1, []]);
});

test('Stripe\'s word delivered three times at once issues one ticket and one line', async () => {
  const s = setup();
  const id = await open(s, 'ana', { for: 'football' });
  const told = await Promise.all([paid(s, id, 100), paid(s, id, 100), paid(s, id, 100)]);
  assert.equal(told.filter((t) => t.idempotent).length, 2);
  assert.equal(lines(s).length, 1);
});

test('a name typed with a slipped capital, where the beach knows it without, gets its ticket under the name the beach knows', async () => {
  const s = setup();
  s.beach.known.add('ana');
  const { id } = await sell(s, 'Ana');
  assert.deepEqual([row(s, id).status, row(s, id).buyer_agent_id, owed(s)], ['paid', 'ana', []]);
  assert.match(lines(s)[0]!, /from ana · for football · held by ana/);
  assert.deepEqual(onGrain(s, 'tickets-test', 'ana'), { ticket: id, revoked: false });
  await refund(s, id);
  assert.deepEqual(onGrain(s, 'tickets-test', 'ana'), { ticket: id, revoked: true });
});

test('a seat that could not be written is written later; given back, nothing is added to its list, whose readers count its lines', async () => {
  const s = setup();
  const id = await open(s, 'ana', { for: 'studio' });
  s.beach.shut.add('seats:studio');
  await paid(s, id, 300);
  assert.deepEqual(owed(s), ['seat']);
  s.beach.shut.clear();
  await round(s.ctx, 1, soon(2));
  assert.deepEqual(lines(s, 'seats:studio'), [`ana — ${day(0)} · until ${day(30)}`]);
  await refund(s, id);
  assert.deepEqual([lines(s, 'seats:studio').length, owed(s)], [1, []]);
  assert.ok(s.said.some((m) => /its name stays on the list/.test(m)), 'whoever runs the machine is told');
});

test('a seat still to be written when its sale is given back is not written after', async () => {
  const s = setup();
  const id = await open(s, 'ana', { for: 'studio' });
  s.beach.shut.add('seats:studio');
  await paid(s, id, 300);
  await refund(s, id);
  s.beach.shut.clear();
  await round(s.ctx, 1, soon(9));
  assert.deepEqual([lines(s, 'seats:studio'), owed(s)], [[], []]);
});

test('a seat is sold only where this machine can write it', async () => {
  const s = setup();
  s.beach.unlatchable.add('seats:studio');
  assert.match(await (await s.app.request('/share/ticket?for=studio')).text(), /Not yet on sale[\s\S]*Its seats cannot be written at the beach/);
  assert.equal((await json(post(s, '/share/ticket', { buyer_agent_id: 'ana', for: 'studio' }))).error, 'not_on_sale');
  assert.equal((await s.app.request('/share/ticket?for=football')).status, 200, 'and anything else sells as before');
});

// ── a payment given back ───────────────────────────────────────────────

test('refunded here: the sale\'s own line again with a minus sum, word for word, naming its moment, and its ticket revoked', async () => {
  const s = setup();
  const { id } = await sell(s, 'ana', { for: 'football', from: 'ben' });
  const r = await refund(s, id);
  assert.deepEqual([r.ok, r.revoked, r.shore, r.owed], [true, true, `${LEDGER}:2`, []]);
  const [sale, back] = s.beach.lines(LEDGER);
  assert.equal(sale!._, `IN — £1 · from ben · for football · held by ana · until ${day(30)}`);
  assert.equal(back!._, sale!._!.replace('£1', '−£1') + ' · refunded');
  assert.deepEqual([back!['3'], back!['5'], back!['7']], [row(s, id).refunded_at, '-1', sale!['3']]);
  assert.equal((await post(s, `/admin/refund/${id}`, {}, ADMIN)).status, 400, 'once');
  // Stripe now lists that refund too, and the machine hears nothing new in it
  gone(s, id);
  await round(s.ctx);
  assert.equal(lines(s).length, 2);
});

test('refunded in Stripe\'s own Dashboard or app: the machine asks Stripe, and does the same', async () => {
  const s = setup();
  const { id } = await sell(s);
  await round(s.ctx);
  assert.equal(row(s, id).status, 'paid');
  assert.match((await json(s.app.request('/health'))).refunds_read, /^20\d\d-/);
  gone(s, id);
  await round(s.ctx, 7); // within an hour of a sale every round asks
  assert.deepEqual([row(s, id).status, JSON.parse(row(s, id).notes!).note, onGrain(s, 'tickets-test', 'ana')], ['refunded', 'refunded at Stripe', { ticket: id, revoked: true }]);
  assert.match(lines(s)[1]!, /^IN — −£1 · from ana · for football · held by ana · until \d{4}-\d\d-\d\d · refunded$/);
  await round(s.ctx);
  assert.equal(lines(s).length, 2);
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
  assert.equal(lines(s).length, 2);
});

test('part of a payment back leaves its ticket standing; the rest of it ends the ticket', async () => {
  const s = setup();
  const { id } = await sell(s);
  gone(s, id, 40);
  await round(s.ctx);
  assert.deepEqual([row(s, id).status, lines(s).length], ['paid', 1]);
  s.stripe.gone[0]!.amount = 100;
  await round(s.ctx);
  assert.deepEqual([row(s, id).status, lines(s).length], ['refunded', 2]);
});

test('a refund heard before the sale\'s own word: part of it leaves the sale to be issued, the whole of it never issues', async () => {
  const s = setup();
  const part = await open(s, 'ana', {}, 'supporter'), whole = await open(s, 'ben', {}, 'supporter'), unsaid = await open(s, 'cai', {}, 'supporter');
  for (const id of [part, whole]) s.stripe.lookups.set(`cs_${id}`, { paid: true, purchase_id: id, product_id: 'supporter', buyer_agent_id: 'x', amount_cents: 5000, currency: 'gbp' });
  gone(s, part, 500); gone(s, whole, 5000); gone(s, unsaid, 5000); // of the third, Stripe cannot say what was paid
  await round(s.ctx);
  assert.deepEqual([row(s, part).status, row(s, whole).status, row(s, unsaid).status], ['pending', 'refunded', 'pending']);
  await paid(s, part, 5000);
  assert.equal((await paid(s, whole, 5000)).ignored, 'status:refunded');
  assert.deepEqual([row(s, part).status, onGrain(s, 'founders', 'ben')], ['paid', null]);
});

test('a sale that never got its ticket, given back, is never issued after', async () => {
  const s = setup();
  const id = await open(s, 'ana', {}, 'supporter');
  s.beach.down = true;
  await paid(s, id, 5000);
  gone(s, id, 5000);
  await round(s.ctx);
  assert.deepEqual([row(s, id).status, owed(s)], ['refunded', ['revoke']], 'whether its grain landed all the same is looked at when the beach can say');
  s.beach.down = false;
  await round(s.ctx, 1, soon(200));
  assert.deepEqual([onGrain(s, 'founders', 'ana'), owed(s)], [null, []]);
  assert.equal((await paid(s, id, 5000)).ignored, 'status:refunded', 'nor by Stripe\'s word delivered again');
});

test('a sale marked failed whose grain had landed all the same, given back, has it revoked', async () => {
  const s = setup();
  const { id } = await support(s);
  // as it stands where the grain landed and its answer was lost
  s.ctx.db.prepare("UPDATE purchases SET status = 'failed', grain_pair_id = NULL, paid_at = NULL WHERE id = ?").run(id);
  const r = await refund(s, id);
  assert.deepEqual([r.ok, r.revoked, onGrain(s, 'founders', 'ana')], [true, true, { ticket: id, revoked: true }]);
});

test('a failed sale given back while the beach stumbles: an error is not taken for "no grain", and its ticket is ended after', async () => {
  const s = setup();
  const { id } = await support(s);
  s.ctx.db.prepare("UPDATE purchases SET status = 'failed', grain_pair_id = NULL, paid_at = NULL WHERE id = ?").run(id);
  const call = s.beach.callTool;
  s.beach.callTool = async (name, args) => (args.verify_only ? 'Tool pscale_grain_reach failed: HTTP 500: {"error":"fetch failed","code":"handler_crash"}' : call(name, args));
  assert.deepEqual((await refund(s, id)).owed, ['revoke']);
  s.beach.callTool = call;
  await round(s.ctx, 1, soon(2));
  assert.deepEqual([onGrain(s, 'founders', 'ana'), owed(s)], [{ ticket: id, revoked: true }, []]);
});

test('refunded while the beach is out of reach: the money is back, and what is left is written when it returns', async () => {
  const s = setup();
  const { id } = await sell(s);
  s.beach.down = true;
  const r = await refund(s, id);
  assert.deepEqual([r.ok, r.revoked, r.owed], [true, false, ['revoke', 'back']]);
  assert.equal((await json(s.app.request('/health'))).owed, 2);
  s.beach.down = false;
  await round(s.ctx, 1, soon(2));
  assert.deepEqual([owed(s), onGrain(s, 'tickets-test', 'ana'), lines(s).length], [[], { ticket: id, revoked: true }, 2]);
});

test('refunded before its own line could be written: the sale\'s line lands first, then the refund\'s', async () => {
  const s = setup();
  await round(s.ctx);
  const id = await open(s, 'ana', { for: 'football' });
  s.beach.shut.add(LEDGER);
  await paid(s, id, 100);
  s.beach.shut.clear(); // open again, and the sale's line not yet tried again
  assert.deepEqual((await refund(s, id)).owed, ['line', 'back']);
  assert.deepEqual(lines(s), []);
  await round(s.ctx, 1, soon(2));
  assert.deepEqual(lines(s).map((l) => l.slice(0, 8)), ['IN — £1 ', 'IN — −£1']);
});

test('a cup, and a place in one, are given back as what they were', async () => {
  const s = setup();
  const cup = await sell(s, 'dee', { for: 'football', kind: 'cup' }, 1000);
  const place = await sell(s, 'eve', { for: 'football', cup: 'lunar' }, 200);
  for (const { id } of [cup, place]) await refund(s, id);
  assert.equal(lines(s)[2], `IN — −£10 · from dee · for football · a cup · held by dee · until ${day(30)} · refunded`);
  assert.equal(lines(s)[3], 'IN — −£2 · from eve · for football · cup lunar · held by eve · until 2030-01-05 · refunded');
});

test('paid to its maker directly: refunded here the beach\'s fee goes back too; in the maker\'s own dashboard the beach keeps it', async () => {
  const s = setup();
  s.stripe.accounts.set('acct_ana', { handle: 'ana', ready: true });
  s.ctx.db.prepare("INSERT INTO payees VALUES ('ana', 'acct_ana', 'x', 'x')").run();
  const one = await sell(s, 'cai', { for: 'coil' }, 500, 'acct_ana');
  await refund(s, one.id);
  assert.match(lines(s)[1]!, /^IN — −£5 · from cai · for coil · held by cai · until [\d-]+ · paid direct to ana · beach −£0\.25 · refunded$/);
  const two = await sell(s, 'dee', { for: 'coil' }, 500, 'acct_ana');
  gone(s, two.id, 500, 'acct_ana');
  await round(s.ctx);
  assert.equal(row(s, two.id).status, 'refunded');
  assert.match(lines(s)[3]!, /^IN — −£5 · from dee · .* · paid direct to ana · beach £0 · refunded$/);
});

// ── one grain to a buyer ───────────────────────────────────────────────

test('paid twice and one given back: the other still stands on their grain, whichever went back', async () => {
  const s = setup();
  const first = await support(s); await blink();
  const second = await support(s);
  assert.deepEqual(onGrain(s, 'founders', 'ana'), { ticket: second.id, revoked: false });
  // the later, given back in Stripe before this machine ever asked
  gone(s, second.id, 5000);
  await round(s.ctx);
  assert.deepEqual([row(s, second.id).status, onGrain(s, 'founders', 'ana')], ['refunded', { ticket: first.id, revoked: false }]);
  // and an older one, given back while a later stands
  await blink();
  const third = await support(s);
  await refund(s, first.id);
  assert.deepEqual(onGrain(s, 'founders', 'ana'), { ticket: third.id, revoked: false });
  assert.equal((await refund(s, third.id)).revoked, true);
  assert.deepEqual(onGrain(s, 'founders', 'ana'), { ticket: third.id, revoked: true });
});

test('a ticket on their grain that is not the one refunded is left as it is', async () => {
  const s = setup();
  const { id } = await support(s);
  s.beach.grain('founders', 'ana')!['ana' < 'founders' ? '2' : '1']._ = '[ticket face=author scope=frame:founders expires=2099-01-01T00:00:00Z nonce=not-in-these-records]';
  assert.deepEqual([(await refund(s, id)).revoked, onGrain(s, 'founders', 'ana'), owed(s)], [false, { ticket: 'not-in-these-records', revoked: false }, []]);
});

test('one that has run out does not keep a refunded ticket standing', async () => {
  const s = setup();
  const old = await sell(s); await blink();
  s.ctx.db.prepare('UPDATE purchases SET paid_at = ? WHERE id = ?').run(new Date(Date.now() - 40 * 864e5).toISOString(), old.id);
  const now = await sell(s);
  await refund(s, now.id);
  assert.deepEqual(onGrain(s, 'tickets-test', 'ana'), { ticket: now.id, revoked: true });
});

test('a refund, and the same buyer\'s new purchase landing in the middle of it: the new ticket stands', async () => {
  const s = setup();
  const old = await support(s), next = await open(s, 'ana', {}, 'supporter');
  const call = s.beach.callTool;
  let let_go!: () => void, sent!: () => void;
  const gate = new Promise<void>((r) => { let_go = r; }), started = new Promise<void>((r) => { sent = r; });
  s.beach.callTool = async (name, args) => {
    if (/^\[ticket-revoked/.test(String(args.content))) { sent(); await gate; }
    return call(name, args);
  };
  const back = refund(s, old.id);
  await started;
  const bought = paid(s, next, 5000);
  await new Promise((r) => setTimeout(r, 40)); // as far as it can get while the refund is still at the beach
  let_go();
  await Promise.all([back, bought]);
  assert.deepEqual([row(s, next).status, onGrain(s, 'founders', 'ana')], ['paid', { ticket: next, revoked: false }]);
});

test('a product whose issuer has changed since: the ticket is ended where it stands, under the issuer that wrote it', async () => {
  const s = setup();
  const { id } = await support(s);
  s.ctx.config.products = s.ctx.config.products.map((p) => (p.id === 'supporter' ? { ...p, issuer: 'founders-two' } : p));
  assert.deepEqual([(await refund(s, id)).revoked, onGrain(s, 'founders', 'ana')], [true, { ticket: id, revoked: true }]);
});

test('an older ticket whose grain comes late is not written over a later one', async () => {
  const s = setup();
  s.beach.shut.add('grain:');
  const older = await sell(s, 'eve', { for: 'football', cup: 'lunar' }, 200); await blink();
  s.beach.shut.clear();
  const later = await sell(s, 'eve');
  await round(s.ctx, 1, soon(2));
  assert.deepEqual([onGrain(s, 'tickets-test', 'eve'), owed(s), lines(s).length], [{ ticket: later.id, revoked: false }, [], 2]);
  assert.equal(row(s, older.id).grain_pair_id, row(s, later.id).grain_pair_id);
});

test('a failure that kept no sum, issued by hand: the sum is asked of Stripe, and nothing is written where Stripe cannot say', async () => {
  const s = setup();
  const id = await open(s, 'ana', { for: 'football' });
  s.ctx.db.prepare("UPDATE purchases SET status = 'failed' WHERE id = ?").run(id);
  assert.equal((await post(s, `/admin/reissue/${id}`, {}, ADMIN)).status, 502);
  assert.deepEqual([row(s, id).status, lines(s)], ['failed', []]);
  s.stripe.lookups.set(`cs_${id}`, { paid: true, purchase_id: id, product_id: 'ticket', buyer_agent_id: 'ana', amount_cents: 100, currency: 'gbp' });
  assert.equal((await post(s, `/admin/reissue/${id}`, {}, ADMIN)).status, 200);
  assert.match(lines(s)[0]!, /^IN — £1 · from ana · for football/);
});

test('a product no longer in the config: its refund still ends the ticket on the grain, and says what is left to a hand', async () => {
  const s = setup();
  const { id } = await sell(s);
  s.ctx.config.products = s.ctx.config.products.filter((p) => p.id !== 'ticket');
  const r = await refund(s, id);
  assert.deepEqual([r.revoked, r.owed, onGrain(s, 'tickets-test', 'ana')], [true, [], { ticket: id, revoked: true }]);
  assert.ok(s.said.some((m) => /no longer in the config.*write its minus line by hand/.test(m)));
});

// ── Stripe, and the form ───────────────────────────────────────────────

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
