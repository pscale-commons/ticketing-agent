// PAID DIRECT (brief:paid-direct): a maker connects their own Stripe account once, bound by their handle's own key;
// a ticket whose law says 'paid to <maker>' is then a direct charge on that account, the beach's share taken as the
// application fee; the sale completes only from that account; the line at the shore says it was paid direct; a
// refund is made on the maker's account; and a law with no 'paid to' keeps the pot's way.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import nacl from 'tweetnacl';
import { createApp } from '../src/server.js';
import { StripeDriver } from '../src/drivers/stripe.js';
import { verifyGift } from '../src/drivers/gift.js';
import { connectMessage } from '../src/lib/connect.js';
import { fakeCtx, fakeMcpClient, fakeStripeDriver, TEST_PRODUCTS } from './helpers.js';
import type { Product } from '../src/types.js';

const ENGINE = 'https://site.test/api/engine';
const MACHINE = 'https://tickets.test/share/ticket';
const ORIGIN = 'https://tickets.test';
const BEACH = 'https://beach.happyseaurchin.com';
const BACK = 'https://site.test/tickets#made';

const TICKET: Product = {
  id: 'ticket', title: 'A ticket', sed: 'sed:beach-tickets', face: 'character', scope: 'beach:happyseaurchin',
  duration_days: 30, shore_ledger: 'ledger:shore-tickets', description: 'Whatever a thing\'s law offers.',
  price: { driver: 'stripe', terms: ENGINE },
};

// the engine's reading: coil's law names ana and ben as its makers, and its ticket line may say whom it pays
let TICKET_LINE: Record<string, unknown> = {};
let SHARE: Record<string, unknown> = { share: 5 };
const realFetch = globalThis.fetch;
function engine() {
  globalThis.fetch = (async (url: string | URL) => {
    const u = new URL(String(url));
    if (u.origin + u.pathname !== ENGINE) return realFetch(url);
    const law = { machine: MACHINE, ticketDays: 30, ticketPrices: [500], contribution: { 2: 100 }, ...SHARE };
    const thing = { name: 'coil', makers: ['ana', 'ben'], ticket: { ticketDays: 30, ticketPrices: [300, 500], machine: MACHINE, opens: { kind: 'live' }, ...TICKET_LINE } };
    return new Response(JSON.stringify({ law, thing }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}
afterEach(() => { globalThis.fetch = realFetch; TICKET_LINE = {}; SHARE = { share: 5 }; });

// a maker's keys, as pscale_key_publish publishes them: the Ed25519 half at their passport's 9.1
const keys = { ana: nacl.sign.keyPair(), ben: nacl.sign.keyPair() };
const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64');

function setup() {
  engine();
  const driver = fakeStripeDriver();
  const mcp = fakeMcpClient();
  for (const [h, k] of Object.entries(keys)) mcp.setBlock(BEACH, `passport:${h}`, { _: `${h}'s passport`, 9: { _: 'Published public keys', 1: b64(k.publicKey), 2: 'x25519-half' } });
  const ctx = fakeCtx({ stripeDriver: driver, mcp, products: [...TEST_PRODUCTS, TICKET] });
  ctx.env.STRIPE_CONNECT_WEBHOOK_SECRET = 'whsec_connect';
  return { ctx, app: createApp(ctx), driver, mcp };
}

let n = 0;
function signed(handle: 'ana' | 'ben', opts: { as?: string; kind?: 'connect' | 'stop'; origin?: string; at?: Date; nonce?: string } = {}) {
  const issued_at = (opts.at ?? new Date()).toISOString();
  const nonce = opts.nonce ?? `nonce-${Date.now()}-${n++}`;
  const as = opts.as ?? handle;
  const msg = connectMessage(opts.kind ?? 'connect', opts.origin ?? ORIGIN, as, issued_at, nonce);
  const signature = b64(nacl.sign.detached(new TextEncoder().encode(msg), keys[handle].secretKey));
  return { handle: as, issued_at, nonce, signature, ...(opts.kind === 'stop' ? { stop: true } : {}), back: BACK };
}
const postJson = (app: ReturnType<typeof createApp>, path: string, body: Record<string, unknown>) =>
  app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('connect once: the maker\'s own key binds a new account and sends them to Stripe\'s hosted onboarding', async () => {
  const { app, driver } = setup();
  const res = await postJson(app, '/connect', signed('ana'));
  assert.equal(res.status, 200);
  const r = (await res.json()) as { url: string; ready: boolean };
  assert.equal(r.ready, false);
  const [id] = [...driver.accounts.keys()];
  assert.equal(r.url, `https://connect.stripe.test/setup/${id}`);
  assert.equal(driver.accounts.get(id!)!.handle, 'ana');
  assert.equal(driver.links[0]!.return_url, 'https://site.test/tickets?connect=back#made');
  assert.equal(driver.links[0]!.refresh_url, 'https://site.test/tickets?connect=again#made');
  assert.equal(res.headers.get('access-control-allow-origin'), '*');

  // the open reading: connected, not yet ready, a test — and never the account id
  const st = await app.request('/connect/ana');
  const body = await st.text();
  assert.deepEqual(JSON.parse(body), { handle: 'ana', connected: true, ready: false, test: true, dashboard: 'https://dashboard.stripe.com/test/payments' });
  assert.doesNotMatch(body, /acct_/);
  assert.deepEqual(await (await app.request('/connect/ben')).json(), { handle: 'ben', connected: false, ready: false, test: true });

  // connecting again carries on with the same account; once Stripe says it takes payments, its own dashboard
  await postJson(app, '/connect', signed('ana'));
  assert.equal(driver.accounts.size, 1);
  driver.accounts.get(id!)!.ready = true;
  const ready = (await (await postJson(app, '/connect', signed('ana'))).json()) as { url: string; ready: boolean };
  assert.deepEqual(ready, { url: 'https://dashboard.stripe.com/test/payments', ready: true });
});

test('no other hand can bind, change or stop it: another key, an old or reused signature, another machine\'s, a page off the site', async () => {
  const { app, driver } = setup();
  const theirs = await postJson(app, '/connect', signed('ben', { as: 'ana' }));
  assert.equal(theirs.status, 403);
  assert.equal(((await theirs.json()) as { reason: string }).reason, 'signature-mismatch');
  const once = signed('ana');
  assert.equal((await postJson(app, '/connect', once)).status, 200);
  const again = await postJson(app, '/connect', once);
  assert.equal(((await again.json()) as { reason: string }).reason, 'nonce-used');
  const old = await postJson(app, '/connect', signed('ana', { at: new Date(Date.now() - 11 * 60 * 1000) }));
  assert.equal(((await old.json()) as { reason: string }).reason, 'signature-expired');
  const elsewhere = await postJson(app, '/connect', signed('ana', { origin: 'https://other-machine.test' }));
  assert.equal(((await elsewhere.json()) as { reason: string }).reason, 'signature-mismatch');
  const offSite = await postJson(app, '/connect', { ...signed('ana'), back: 'https://elsewhere.test/' });
  assert.equal(offSite.status, 400);
  // ben's key cannot stop ana's connection either
  const stopTheirs = await postJson(app, '/connect', signed('ben', { as: 'ana', kind: 'stop' }));
  assert.equal(stopTheirs.status, 403);
  assert.equal(driver.accounts.size, 1);
  assert.equal(((await (await app.request('/connect/ana')).json()) as { connected: boolean }).connected, true);
});

test('a passport with no signing half is told to publish its keys first', async () => {
  const { app, mcp } = setup();
  mcp.setBlock(BEACH, 'passport:ana', { _: 'no keys' });
  const res = await postJson(app, '/connect', signed('ana'));
  assert.equal(res.status, 403);
  const r = (await res.json()) as { reason: string; note: string };
  assert.equal(r.reason, 'no-published-key');
  assert.match(r.note, /pscale_key_publish/);
});

test('stop: by the maker\'s own key; the account stays theirs, named for nobody here; and a lost database is mended from Stripe', async () => {
  const { app, driver, ctx } = setup();
  await postJson(app, '/connect', signed('ana'));
  const [id] = [...driver.accounts.keys()];
  // the machine's row is lost: a signed connect finds the account Stripe holds for ana, and makes no second one
  ctx.db.prepare('DELETE FROM payees').run();
  assert.equal(((await (await app.request('/connect/ana')).json()) as { connected: boolean }).connected, false);
  await postJson(app, '/connect', signed('ana'));
  assert.equal(driver.accounts.size, 1);
  assert.equal(((await (await app.request('/connect/ana')).json()) as { connected: boolean }).connected, true);

  const stopped = await postJson(app, '/connect', signed('ana', { kind: 'stop' }));
  assert.deepEqual(await stopped.json(), { stopped: true });
  assert.equal(driver.accounts.get(id!)!.handle, '');
  assert.equal(((await (await app.request('/connect/ana')).json()) as { connected: boolean }).connected, false);
});

test('a ticket paid directly is not yet on sale until its maker is connected and ready, or where it names no maker', async () => {
  const { app, driver, ctx } = setup();
  TICKET_LINE = { payee: 'ana' };
  const before = await app.request('/share/ticket?for=coil');
  assert.equal(before.status, 409);
  assert.match(await before.text(), /Not yet on sale[\s\S]*ana has not connected their own account yet/);
  await postJson(app, '/connect', signed('ana'));
  const notReady = await postJson(app, '/share/ticket', { buyer_agent_id: 'cai', for: 'coil' });
  assert.equal(notReady.status, 409);
  assert.match(((await notReady.json()) as { note: string }).note, /not yet finished setting up ana's account/);
  // without the Connect endpoint's secret a direct sale would never be heard, so none is made
  for (const a of driver.accounts.values()) a.ready = true;
  ctx.env.STRIPE_CONNECT_WEBHOOK_SECRET = undefined;
  assert.equal((await postJson(app, '/share/ticket', { buyer_agent_id: 'cai', for: 'coil' })).status, 409);
  ctx.env.STRIPE_CONNECT_WEBHOOK_SECRET = 'whsec_connect';
  // a payee who is not one of its makers: not on sale, whatever the engine said
  TICKET_LINE = { payee: 'dee' };
  const stranger = await postJson(app, '/share/ticket', { buyer_agent_id: 'cai', for: 'coil' });
  assert.equal(stranger.status, 404);
  assert.match(((await stranger.json()) as { note: string }).note, /dee is not one of coil's makers/);
  TICKET_LINE = { payee: 'ana', notOnSale: 'the engine says not yet' };
  assert.equal((await postJson(app, '/share/ticket', { buyer_agent_id: 'cai', for: 'coil' })).status, 404);
  assert.equal(driver.createdSessions.length, 0);
});

test('paid direct: a direct charge on the maker\'s account with the beach\'s share as the fee, taken only from that account, written "paid direct" at the shore', async () => {
  const { app, driver, ctx, mcp } = setup();
  mcp.setResponse('bsp', (args: Record<string, unknown>) => {
    if (args.append) return `[append @ "https://beach.test/${String(args.block)}" → 4 (slot 4)]`;
    if (String(args.block).startsWith('passport:')) {
      const k = keys[String(args.block).slice(9) as 'ana' | 'ben'];
      return `[whole block]\n${JSON.stringify({ 9: { _: 'keys', 1: b64(k.publicKey) } })}`;
    }
    return `[wrote point @ "${String(args.spindle ?? '')}"]`;
  });
  TICKET_LINE = { payee: 'ana' };
  await postJson(app, '/connect', signed('ana'));
  const [account] = [...driver.accounts.keys()];
  driver.accounts.get(account!)!.ready = true;

  const form = await (await app.request('/share/ticket?for=coil&amount=500')).text();
  assert.match(form, /<dt>paid to<\/dt><dd>ana directly; the beach takes 5%<\/dd>/);

  const res = await postJson(app, '/share/ticket', { buyer_agent_id: 'cai', for: 'coil', amount: 500 });
  assert.equal(res.status, 200);
  const { purchase_id } = (await res.json()) as { purchase_id: string };
  assert.deepEqual(driver.createdSessions[0]!.direct, { account, fee: 25 });
  const row = ctx.db.prepare('SELECT notes FROM purchases WHERE id = ?').get(purchase_id) as { notes: string };
  assert.deepEqual(JSON.parse(row.notes).priced.direct, { to: 'ana', account, fee: 25 });

  // from the machine's own endpoint, or from another maker's account: not this sale
  const completed = { kind: 'checkout-completed' as const, driver_ref: `cs_${purchase_id}`, purchase_id, amount_cents: 500, currency: 'gbp' };
  driver.webhookEvents.set('own', completed);
  driver.webhookEvents.set('other', { ...completed, account: 'acct_someone_else' });
  driver.webhookEvents.set('right', { ...completed, account: account! });
  const hook = (sig: string, path = '/webhook/stripe-connect') =>
    app.request(path, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': sig }, body: '{}' }).then((r) => r.json() as Promise<Record<string, unknown>>);
  assert.equal((await hook('own', '/webhook/stripe')).ignored, 'account-mismatch');
  assert.equal((await hook('other')).ignored, 'account-mismatch');
  const done = await hook('right');
  assert.equal(done.ok, true);
  assert.ok(done.pair_id, 'the ticket is issued');

  const until = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
  const shore = mcp.calls.find((c) => c.name === 'bsp' && c.args.append && c.args.block === 'ledger:shore-tickets')!;
  assert.equal((shore.args.content as Record<string, string>)._, `IN — £5 · from cai · for coil · held by cai · until ${until} · paid direct to ana · beach £0.25`);

  // a refund from the machine is made on ana's account, where the sale was made
  const refund = await app.request(`/admin/refund/${purchase_id}`, { method: 'POST', headers: { authorization: 'Bearer admin-token', 'content-type': 'application/json' }, body: '{"reason":"asked"}' });
  assert.equal(refund.status, 200);
  assert.deepEqual(driver.refunds[0], { driver_ref: `cs_${purchase_id}`, reason: 'asked', account });
  const after = ctx.db.prepare('SELECT status, notes FROM purchases WHERE id = ?').get(purchase_id) as { status: string; notes: string };
  assert.equal(after.status, 'refunded');
  assert.equal(JSON.parse(after.notes).priced.direct.to, 'ana', 'the sale is still known after its refund');
});

test('the beach\'s share follows the engine: its direct share where named, none at 0; a direct sale with no row is never written as pot money', async () => {
  const { app, driver } = setup();
  TICKET_LINE = { payee: 'ana' };
  SHARE = { share: 5, directShare: 0 };
  await postJson(app, '/connect', signed('ana'));
  for (const a of driver.accounts.values()) a.ready = true;
  await postJson(app, '/share/ticket', { buyer_agent_id: 'cai', for: 'coil', amount: 300 });
  assert.equal(driver.createdSessions[0]!.direct!.fee, 0);
  driver.webhookEvents.set('lost', { kind: 'checkout-completed', driver_ref: 'cs_lost', purchase_id: 'gone', amount_cents: 300, currency: 'gbp', product_id: 'ticket', buyer_agent_id: 'cai', account: 'acct_x' });
  const r = await (await app.request('/webhook/stripe-connect', { method: 'POST', headers: { 'stripe-signature': 'lost' }, body: '{}' })).json() as { ignored: string };
  assert.equal(r.ignored, 'direct-sale-without-row');
});

test('a law with no "paid to" keeps the pot\'s way: the machine\'s own account, no fee, no "paid direct"', async () => {
  const { app, driver } = setup();
  const res = await postJson(app, '/share/ticket', { buyer_agent_id: 'cai', for: 'coil', amount: 300 });
  assert.equal(res.status, 200);
  assert.equal(driver.createdSessions[0]!.direct, undefined);
});

test('the Stripe driver: the account a platform makes for a seller, a direct charge, the Connect endpoint\'s own secret, a refund on the account', async () => {
  const made: Record<string, unknown[]> = {};
  const log = (k: string) => async (...a: unknown[]) => { (made[k] ??= []).push(a); return k === 'session' ? { id: 'cs_1', url: 'https://checkout.test/cs_1', payment_intent: 'pi_1' } : k === 'account' ? { id: 'acct_1' } : k === 'link' ? { url: 'https://connect.test/1' } : { id: 're_1', charges_enabled: true }; };
  const stripe = {
    accounts: { create: log('account'), retrieve: log('retrieve'), update: log('update') },
    accountLinks: { create: log('link') },
    checkout: { sessions: { create: log('session'), retrieve: log('session') } },
    refunds: { create: log('refund') },
    webhooks: { constructEvent: (_b: string, _s: string, secret: string) => ({ type: 'checkout.session.completed', account: secret === 'whsec_connect' ? 'acct_1' : undefined,
      data: { object: { id: 'cs_1', metadata: { purchase_id: 'p1' }, payment_status: 'paid', amount_total: 500, currency: 'gbp' } } }) },
  };
  const d = new StripeDriver({ secretKey: 'sk_test_x', webhookSecret: 'whsec_own', connectWebhookSecret: 'whsec_connect', stripe: stripe as never });
  assert.equal(d.test, true);
  assert.equal(await d.createAccount('ana'), 'acct_1');
  assert.deepEqual(made.account![0], [{ controller: { fees: { payer: 'account' }, losses: { payments: 'stripe' }, stripe_dashboard: { type: 'full' } }, metadata: { handle: 'ana' } }]);
  assert.equal(await d.onboardingLink('acct_1', 'https://r', 'https://b'), 'https://connect.test/1');
  assert.deepEqual(made.link![0], [{ account: 'acct_1', type: 'account_onboarding', refresh_url: 'https://r', return_url: 'https://b' }]);

  await d.createCheckout({ purchase_id: 'p1', product: TICKET, buyer_agent_id: 'cai', success_url: 'https://s', cancel_url: 'https://c',
    priced: { amount: 500, currency: 'gbp', name: 'A ticket for coil · 30 days' }, direct: { account: 'acct_1', fee: 25 } });
  const [params, opts] = made.session![0] as [Record<string, unknown>, Record<string, unknown>];
  assert.deepEqual(opts, { stripeAccount: 'acct_1' });
  assert.deepEqual(params.payment_intent_data, { metadata: { purchase_id: 'p1', product_id: 'ticket', buyer_agent_id: 'cai' }, application_fee_amount: 25 });

  const ev = d.verifyWebhook({ rawBody: '{}', signature: 'sig', connect: true });
  assert.equal(ev.kind === 'checkout-completed' && ev.account, 'acct_1');
  // an event on a connected account at the machine's own endpoint is not the machine's own sale
  stripe.webhooks.constructEvent = () => ({ type: 'checkout.session.completed', account: 'acct_1', data: { object: {} } }) as never;
  assert.equal(d.verifyWebhook({ rawBody: '{}', signature: 'sig' }).kind, 'ignored');

  await d.createRefund({ driver_ref: 'cs_1', reason: 'asked', account: 'acct_1' });
  assert.deepEqual(made.refund![0], [{ payment_intent: 'pi_1', refund_application_fee: true, metadata: { reason: 'asked' } }, { stripeAccount: 'acct_1' }]);
});

test('a gift is checked against the signing half as the router publishes it, at the passport\'s 9.1', async () => {
  const mcp = fakeMcpClient();
  const k = nacl.sign.keyPair();
  mcp.setBlock('host', 'passport', { 9: { _: 'Published public keys', 1: b64(k.publicKey), 2: 'x' } });
  const issued_at = new Date().toISOString();
  const msg = `ticket-gift:designer-90d:ana:${issued_at}:n1`;
  const signature = b64(nacl.sign.detached(new TextEncoder().encode(msg), k.secretKey));
  assert.deepEqual(await verifyGift({ client: mcp, product_id: 'designer-90d', buyer_agent_id: 'ana', gifter_agent_id: 'agent:host', issued_at, nonce: 'n1', signature }), { ok: true });
});
