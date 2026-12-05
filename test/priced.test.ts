// THE LAW'S PRICE (the block financial-engine 1.1113): a product priced by `terms` sells what a thing's own law
// offers, at the price and for the while that law names, read from the beach's engine at every checkout and never
// from the link; refused where the law sells nothing, names another machine or says 'test'; a seat written where
// the law opens one.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { loadConfig } from '../src/lib/config.js';
import { StripeDriver } from '../src/drivers/stripe.js';
import { fakeCtx, fakeMcpClient, fakeStripeDriver, TEST_PRODUCTS } from './helpers.js';
import type { Product } from '../src/types.js';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ENGINE = 'https://site.test/api/engine';
const MACHINE = 'https://tickets.test/share/ticket';   // fakeCtx's PUBLIC_URL, this product's own address

const TICKET: Product = {
  id: 'ticket',
  title: 'A ticket',
  sed: 'sed:beach-tickets',
  face: 'character',
  scope: 'beach:happyseaurchin',
  duration_days: 30,
  shore_ledger: 'ledger:shore-tickets',
  description: 'Whatever a thing\'s law offers.',
  price: { driver: 'stripe', terms: ENGINE },
};

// the engine's reading, as /api/engine answers it: the beach's law, and a thing's own ticket where its law names
// its makers and a ticket line
type Thing = { ticket: Record<string, unknown> | null; why?: string };
let THINGS: Record<string, Thing> = {};
let MACHINE_SAYS = MACHINE;
const realFetch = globalThis.fetch;
function engine() {
  globalThis.fetch = (async (url: string | URL) => {
    const u = new URL(String(url));
    if (u.origin + u.pathname !== ENGINE) return realFetch(url);
    const law = { machine: MACHINE_SAYS, ticketDays: 30, ticketPrices: [500, 1000, 5000], contribution: { 2: 100, 3: 500, 4: 1000 } };
    const name = u.searchParams.get('thing');
    const body = name ? { law, thing: { name, ...(THINGS[name] ?? { ticket: null, why: `${name} has no law` }) } } : { law };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}
afterEach(() => { globalThis.fetch = realFetch; THINGS = {}; MACHINE_SAYS = MACHINE; });

function setup() {
  engine();
  const driver = fakeStripeDriver();
  const mcp = fakeMcpClient();
  mcp.setResponse('bsp', (args: Record<string, unknown>) => (args.append ? `[append @ "https://beach.test/${String(args.block)}" → 4 (slot 4)]` : '[written]'));
  const ctx = fakeCtx({ stripeDriver: driver, mcp, products: [...TEST_PRODUCTS, TICKET] });
  return { ctx, app: createApp(ctx), driver, mcp };
}
const post = (app: ReturnType<typeof createApp>, body: Record<string, unknown>) =>
  app.request('/share/ticket', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const coil = (extra: Record<string, unknown> = {}): Thing => ({ ticket: { ticketDays: 30, ticketPrices: [300, 500], machine: MACHINE, opens: { kind: 'live' }, ...extra } });

test('the form offers what the thing\'s law offers: for it, its while, what it opens, its prices, the one asked for chosen', async () => {
  const { app } = setup();
  THINGS.coil = coil();
  const res = await app.request('/share/ticket?for=coil&amount=500&held_by=ana&back=' + encodeURIComponent('https://site.test/games/coil'));
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /<dt>for<\/dt><dd>coil<\/dd>/);
  assert.match(html, /<dt>while<\/dt><dd>30 days<\/dd>/);
  assert.match(html, /its pages and live play/);
  assert.match(html, /name="amount" value="300" \/> £3/);
  assert.match(html, /name="amount" value="500" checked \/> £5/);
  assert.match(html, /name="back" value="https:\/\/site\.test\/games\/coil"/);
  // an amount its law does not offer falls to the law's first on the form; a way back off the site is dropped
  const other = await (await app.request('/share/ticket?for=coil&amount=999&back=' + encodeURIComponent('https://elsewhere.test/'))).text();
  assert.match(other, /value="300" checked/);
  assert.doesNotMatch(other, /name="back"/);
});

test('a thing whose law sells no ticket, or says test, or names another machine is not sold here', async () => {
  const { app } = setup();
  THINGS.bare = { ticket: null, why: 'its law names no makers yet' };
  const bare = await app.request('/share/ticket?for=bare');
  assert.equal(bare.status, 404);
  assert.match(await bare.text(), /its law names no makers yet/);
  THINGS.coil = coil({ machine: 'test' });
  const tried = await app.request('/share/ticket?for=coil');
  assert.equal(tried.status, 409);
  assert.match(await tried.text(), /takes no money yet/);
  THINGS.coil = coil({ machine: 'https://other.test/share/ticket' });
  const res = await post(app, { buyer_agent_id: 'ana', for: 'coil' });
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { error: string }).error, 'not_sold_here');
});

test('checkout charges the law\'s amount, never one it does not offer, and keeps its while and what it opens', async () => {
  const { app, driver, ctx } = setup();
  THINGS.coil = coil({ ticketDays: 7, opens: { kind: 'seat' } });
  const no = await post(app, { buyer_agent_id: 'ana', for: 'coil', amount: 999 });
  assert.equal(no.status, 400);
  assert.deepEqual(((await no.json()) as { allowed: number[] }).allowed, [300, 500]);
  assert.equal(driver.createdSessions.length, 0);

  const res = await post(app, { buyer_agent_id: 'ana', for: 'coil', from: 'ben', amount: '500', back: 'https://site.test/games/coil' });
  assert.equal(res.status, 200);
  const s = driver.createdSessions[0]!;
  assert.deepEqual(s.priced, { amount: 500, currency: 'gbp', name: 'A ticket for coil · 7 days' });
  assert.equal(s.success_url, 'https://site.test/games/coil');
  const row = ctx.db.prepare('SELECT notes FROM purchases').get() as { notes: string };
  assert.deepEqual(JSON.parse(row.notes), { shore: { for: 'coil', from: 'ben' }, priced: { amount: 500, days: 7, opens: { kind: 'seat' } } });

  // no amount: the law's first; a way back off the site: the machine's own page
  const first = await post(app, { buyer_agent_id: 'cai', for: 'coil', back: 'https://elsewhere.test/x' });
  assert.equal(first.status, 200);
  assert.equal(driver.createdSessions[1]!.priced!.amount, 300);
  assert.match(driver.createdSessions[1]!.success_url, /^https:\/\/tickets\.test\/share\/ticket\/success\?purchase=/);
});

test('paid: the grain and the line at the shore run for the law\'s while, and a seat is written on seats:<thing>', async () => {
  const { app, driver, mcp } = setup();
  THINGS.coil = coil({ ticketDays: 7, opens: { kind: 'seat' } });
  const res = await post(app, { buyer_agent_id: 'ana', for: 'coil', amount: 300 });
  const { purchase_id } = (await res.json()) as { purchase_id: string };
  driver.webhookEvents.set('sig', { kind: 'checkout-completed', driver_ref: `cs_${purchase_id}`, purchase_id, amount_cents: 300, currency: 'gbp' });
  await app.request('/webhook/stripe', { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': 'sig' }, body: '{}' });

  const until = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10);
  const appends = mcp.calls.filter((c) => c.name === 'bsp' && c.args.append);
  const shore = appends.find((c) => c.args.block === 'ledger:shore-tickets')!;
  assert.equal((shore.args.content as Record<string, string>)._, `IN — £3 · from ana · for coil · held by ana · until ${until}`);
  const seat = appends.find((c) => c.args.block === 'seats:coil')!;
  assert.ok(seat, 'a seat is written');
  assert.match((seat.args.content as Record<string, string>)._, new RegExp(`^ana — \\d{4}-\\d{2}-\\d{2} · until ${until}$`));
  assert.ok(seat.args.secret, 'under the machine\'s own key');
  const reach = mcp.calls.find((c) => c.name === 'pscale_grain_reach')!;
  assert.match(String(reach.args.my_side_content), new RegExp(`expires=${until}T`));
});

test('a ticket that opens live play writes no seat; the beach is kept live at its contributions by plex', async () => {
  const { app, driver, mcp } = setup();
  THINGS.coil = coil();
  const res = await post(app, { buyer_agent_id: 'ana', for: 'coil' });
  const { purchase_id } = (await res.json()) as { purchase_id: string };
  driver.webhookEvents.set('sig', { kind: 'checkout-completed', driver_ref: `cs_${purchase_id}`, purchase_id, amount_cents: 300, currency: 'gbp' });
  await app.request('/webhook/stripe', { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': 'sig' }, body: '{}' });
  assert.equal(mcp.calls.filter((c) => c.name === 'bsp' && c.args.block === 'seats:coil').length, 0);

  const beach = await post(app, { buyer_agent_id: 'ana', for: 'beach', amount: 500 });
  assert.equal(beach.status, 200);
  assert.deepEqual(driver.createdSessions.at(-1)!.priced, { amount: 500, currency: 'gbp', name: 'Keeping the beach live · a month' });
  const tooMuch = await post(app, { buyer_agent_id: 'ana', for: 'beach', amount: 5000 });
  assert.deepEqual(((await tooMuch.json()) as { allowed: number[] }).allowed, [100, 500, 1000]);
  const any = await post(app, { buyer_agent_id: 'ana', for: 'anything', amount: 5000 });
  assert.equal(any.status, 200);
  assert.equal(driver.createdSessions.at(-1)!.priced!.name, 'A ticket for anything · 30 days');
});

test('the engine unread is a refusal, never a sale at a guessed price', async () => {
  const { app, driver } = setup();
  globalThis.fetch = (async () => new Response('down', { status: 503 })) as typeof fetch;
  const res = await post(app, { buyer_agent_id: 'ana', for: 'coil', amount: 300 });
  assert.equal(res.status, 502);
  assert.equal(((await res.json()) as { error: string }).error, 'terms_unread');
  assert.equal(driver.createdSessions.length, 0);
});

test('the Stripe driver charges the law\'s price as a one-off price, and a fixed price as before', async () => {
  let made: Record<string, unknown> | null = null;
  const stripe = {
    prices: { retrieve: async () => ({ type: 'one_time' }) },
    checkout: { sessions: { create: async (p: Record<string, unknown>) => { made = p; return { id: 'cs_1', url: 'https://checkout.test/cs_1' }; } } },
  };
  const d = new StripeDriver({ secretKey: 'sk_test_x', webhookSecret: 'whsec_x', stripe: stripe as never });
  await d.createCheckout({ purchase_id: 'p1', product: TICKET, buyer_agent_id: 'ana', success_url: 'https://s', cancel_url: 'https://c',
    priced: { amount: 300, currency: 'gbp', name: 'A ticket for coil · 30 days' } });
  assert.deepEqual((made as unknown as { line_items: unknown[] }).line_items,
    [{ price_data: { currency: 'gbp', unit_amount: 300, product_data: { name: 'A ticket for coil · 30 days' } }, quantity: 1 }]);
  assert.equal((made as unknown as { mode: string }).mode, 'payment');
  await assert.rejects(() => d.createCheckout({ purchase_id: 'p2', product: TICKET, buyer_agent_id: 'ana', success_url: 'https://s', cancel_url: 'https://c' }), /priced by the law/);
  await d.createCheckout({ purchase_id: 'p3', product: TEST_PRODUCTS[0]!, buyer_agent_id: 'ana', success_url: 'https://s', cancel_url: 'https://c' });
  assert.deepEqual((made as unknown as { line_items: unknown[] }).line_items, [{ price: 'price_test', quantity: 1 }]);
});

test('config: a Stripe price is fixed or the law\'s, one of the two, and the law\'s keeps a shore ledger', () => {
  const dir = mkdtempSync(join(tmpdir(), 'priced-'));
  const write = (price: string, shore = true) => {
    const p = join(dir, `c${Math.random().toString(36).slice(2)}.yaml`);
    writeFileSync(p, `agent:\n  id: agent:t\n  secret_env: S\n  pscale_mcp_url: https://m.test/mcp\nproducts:\n  - id: ticket\n    sed: sed:t\n    face: character\n    scope: beach:t\n    duration_days: 30\n    description: d\n${shore ? '    shore_ledger: ledger:shore-tickets\n' : ''}    price:\n${price}`);
    return p;
  };
  assert.equal(loadConfig(write('      driver: stripe\n      terms: https://site.test/api/engine\n')).products[0]!.price.driver, 'stripe');
  assert.throws(() => loadConfig(write('      driver: stripe\n      terms: https://site.test/api/engine\n      stripe_price_id: price_x\n')), /one of them/);
  assert.throws(() => loadConfig(write('      driver: stripe\n')), /one of them/);
  assert.throws(() => loadConfig(write('      driver: stripe\n      terms: https://site.test/api/engine\n', false)), /needs a shore_ledger/);
  assert.throws(() => loadConfig(write('      driver: stripe\n      terms: http://site.test/api/engine\n')), /https/);
});
