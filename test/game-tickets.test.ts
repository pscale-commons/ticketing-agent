// A GAME'S OWN TICKETS (ways:tickets 2.17; 11 Dec 2026, lane tickets-real.1): beside the game itself, the one ticket
// sells one cup of a game (kind=cup), at the price its law's cup ticket names, and a place in one of its cups
// (cup=<name>), at the entry the cup's maker set, each read from the beach's engine and never from the link, and each
// written at the shore as the game's own gate writes it: '· a cup', '· cup <name>' (weigh.js parseLine reads the use).

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { fakeCtx, fakeMcpClient, fakeStripeDriver, TEST_PRODUCTS } from './helpers.js';
import type { Product } from '../src/types.js';

const ENGINE = 'https://site.test/api/engine';
const MACHINE = 'https://tickets.test/share/ticket';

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

// the engine's reading of a game: its open-play ticket, its cup ticket, and the entry of each of its cups
type Game = { ticket: Record<string, unknown> | null; cup: Record<string, unknown> | null; entries?: Record<string, Record<string, unknown>> };
let GAMES: Record<string, Game> = {};
let asked: string[] = [];
const realFetch = globalThis.fetch;
function engine() {
  globalThis.fetch = (async (url: string | URL) => {
    const u = new URL(String(url));
    if (u.origin + u.pathname !== ENGINE) return realFetch(url);
    asked.push(u.search);
    const law = { machine: MACHINE, ticketDays: 30, ticketPrices: [100, 1000, 5000], contribution: { 2: 100, 3: 500, 4: 1000 } };
    const name = u.searchParams.get('thing') ?? '', cup = u.searchParams.get('cup');
    const g = GAMES[name];
    const thing = g
      ? { name, ticket: g.ticket, cup: g.cup, ...(cup ? { entry: g.entries?.[cup] ?? { cup, ticketPrices: [], machine: MACHINE, why: `no cup named ${cup} stands for this game` } } : {}) }
      : { name, ticket: null, cup: null, why: `${name} has no law` };
    return new Response(JSON.stringify({ law, thing }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}
afterEach(() => { globalThis.fetch = realFetch; GAMES = {}; asked = []; });

const footy = (): Game => ({
  ticket: { ticketDays: 30, ticketPrices: [100], machine: MACHINE, opens: { kind: 'open', words: 'open play' } },
  cup: { ticketDays: 30, ticketPrices: [1000], machine: MACHINE },
  entries: {
    sunday: { cup: 'sunday', title: 'Sunday Cup', final: '2026-12-13T21:00:00.000Z', until: '2026-12-14', ticketDays: 4, ticketPrices: [200], machine: MACHINE },
    freebie: { cup: 'freebie', title: 'Freebie Cup', final: '2026-12-13T21:00:00.000Z', until: '2026-12-14', ticketDays: 4, ticketPrices: [], machine: MACHINE, why: 'the freebie cup asks no entry' },
  },
});

function setup() {
  engine();
  const driver = fakeStripeDriver();
  const mcp = fakeMcpClient();
  mcp.setResponse('bsp', (args: Record<string, unknown>) => (args.append ? `[append @ "https://beach.test/${String(args.block)}" → slot 4]` : '[written]'));
  const ctx = fakeCtx({ stripeDriver: driver, mcp, products: [...TEST_PRODUCTS, TICKET] });
  return { ctx, app: createApp(ctx), driver, mcp };
}
const post = (app: ReturnType<typeof createApp>, body: Record<string, unknown>) =>
  app.request('/share/ticket', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
async function pay(app: ReturnType<typeof createApp>, driver: ReturnType<typeof fakeStripeDriver>, body: Record<string, unknown>, cents: number) {
  const res = await post(app, body);
  assert.equal(res.status, 200, await res.clone().text());
  const { purchase_id } = (await res.json()) as { purchase_id: string };
  driver.webhookEvents.set('sig', { kind: 'checkout-completed', driver_ref: `cs_${purchase_id}`, purchase_id, amount_cents: cents, currency: 'gbp' });
  await app.request('/webhook/stripe', { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': 'sig' }, body: '{}' });
}
const shoreLines = (mcp: ReturnType<typeof fakeMcpClient>) =>
  mcp.calls.filter((c) => c.name === 'bsp' && c.args.append && c.args.block === 'ledger:shore-tickets').map((c) => (c.args.content as Record<string, string>)._);

test('open play: the form says what a game\'s own ticket opens, playing with whoever is there', async () => {
  const { app } = setup();
  GAMES.footy = footy();
  const html = await (await app.request('/share/ticket?for=footy&held_by=Calm-Heron&from=Calm-Heron')).text();
  assert.match(html, /<dt>for<\/dt><dd>footy<\/dd>/);
  assert.match(html, /<dt>opens<\/dt><dd>open play, with whoever’s there, while it lasts<\/dd>/);
  assert.match(html, /value="Calm-Heron"/);
});

test('a cup of a game: the form and the checkout take the price its law\'s cup ticket names, never another', async () => {
  const { app, driver, ctx } = setup();
  GAMES.footy = footy();
  const html = await (await app.request('/share/ticket?for=footy&kind=cup&held_by=Dee')).text();
  assert.match(html, /<dt>for<\/dt><dd>footy · a cup<\/dd>/);
  assert.match(html, /name="amount" value="1000" checked \/> £10/);
  assert.match(html, /<input type="hidden" name="kind" value="cup" \/>/);
  assert.match(html, /the making of one cup of it/);

  const no = await post(app, { buyer_agent_id: 'Dee', for: 'footy', kind: 'cup', amount: 100 });
  assert.equal(no.status, 400);
  assert.deepEqual(((await no.json()) as { allowed: number[] }).allowed, [1000]);

  const res = await post(app, { buyer_agent_id: 'Dee', for: 'footy', kind: 'cup', from: 'Dee' });
  assert.equal(res.status, 200);
  assert.deepEqual(driver.createdSessions.at(-1)!.priced, { amount: 1000, currency: 'gbp', name: 'A cup of footy' });
  const row = ctx.db.prepare('SELECT notes FROM purchases').get() as { notes: string };
  assert.deepEqual(JSON.parse(row.notes), { shore: { for: 'footy', from: 'Dee', kind: 'cup' }, priced: { amount: 1000, days: 30, opens: { kind: 'cup' } } });
});

test('a place in a cup: priced by the cup\'s own entry as the engine reads it, held until the day after its final', async () => {
  const { app, driver, ctx } = setup();
  GAMES.footy = footy();
  const html = await (await app.request('/share/ticket?for=footy&cup=sunday&amount=500&held_by=Fay')).text();
  assert.ok(asked.some((q) => /thing=footy&cup=sunday/.test(q)), 'the engine is asked about that cup');
  assert.match(html, /<dt>for<\/dt><dd>footy · the sunday cup<\/dd>/);
  assert.match(html, /until 14 December 2026, the day after its final/);
  assert.match(html, /name="amount" value="200" checked \/> £2/, 'the link\'s £5 is not the cup\'s entry');
  assert.match(html, /<input type="hidden" name="cup" value="sunday" \/>/);

  const res = await post(app, { buyer_agent_id: 'Fay', for: 'footy', cup: 'sunday' });
  assert.equal(res.status, 200);
  assert.deepEqual(driver.createdSessions.at(-1)!.priced, { amount: 200, currency: 'gbp', name: 'A place in Sunday Cup · footy' });
  const row = ctx.db.prepare('SELECT notes FROM purchases').get() as { notes: string };
  assert.deepEqual(JSON.parse(row.notes).priced, { amount: 200, days: 4, opens: { kind: 'entry', cup: 'sunday' }, until: '2026-12-14' });
});

test('paid: the shore line says the cup or the place, as the game\'s gate writes it, and the holder is the player\'s name', async () => {
  const { app, driver, mcp } = setup();
  GAMES.footy = footy();
  await pay(app, driver, { buyer_agent_id: 'Dee', for: 'footy', kind: 'cup', from: 'Dee' }, 1000);
  await pay(app, driver, { buyer_agent_id: 'Fay', for: 'footy', cup: 'sunday', from: 'Fay' }, 200);
  await pay(app, driver, { buyer_agent_id: 'Calm-Heron', for: 'footy', from: 'Calm-Heron' }, 100);
  const in30 = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
  assert.deepEqual(shoreLines(mcp), [
    `IN — £10 · from Dee · for footy · a cup · held by Dee · until ${in30}`,
    'IN — £2 · from Fay · for footy · cup sunday · held by Fay · until 2026-12-14',
    `IN — £1 · from Calm-Heron · for footy · held by Calm-Heron · until ${in30}`,
  ]);
  assert.equal(mcp.calls.filter((c) => c.name === 'bsp' && String(c.args.block).startsWith('seats:')).length, 0, 'no seat for any of them');
});

test('refused: a cup its law asks no ticket for, a cup that asks no entry or stands nowhere, and a link that mixes what it is for', async () => {
  const { app, driver } = setup();
  GAMES.footy = footy();
  GAMES.tank = { ...footy(), cup: null };
  const noCup = await app.request('/share/ticket?for=tank&kind=cup');
  assert.equal(noCup.status, 404);
  assert.match(await noCup.text(), /asks no ticket for a cup/);
  const free = await post(app, { buyer_agent_id: 'Fay', for: 'footy', cup: 'freebie' });
  assert.equal(free.status, 404);
  assert.match(((await free.json()) as { note: string }).note, /asks no entry/);
  const none = await post(app, { buyer_agent_id: 'Fay', for: 'footy', cup: 'nosuch' });
  assert.equal(none.status, 404);
  for (const body of [
    { for: 'beach', kind: 'cup' }, { for: 'anything', cup: 'sunday' }, { for: 'footy', kind: 'open' },
    { for: 'footy', cup: 'Bad Cup!' }, { for: 'footy', kind: 'cup', cup: 'sunday' }, { for: 'footy', as: 'makers', kind: 'cup' },
  ]) {
    const res = await post(app, { buyer_agent_id: 'Fay', ...body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(((await res.json()) as { error: string }).error, 'invalid_shore_terms');
  }
  assert.equal(driver.createdSessions.length, 0, 'nothing was taken to a checkout');
});

test('config: the same YAML read from text, as a host variable gives it, and refused with its source named', async () => {
  const { parseConfig } = await import('../src/lib/config.js');
  const yaml = 'agent:\n  id: agent:t\n  secret_env: S\n  pscale_mcp_url: https://m.test/mcp\nproducts:\n  - id: ticket\n    sed: sed:t\n    face: character\n    scope: beach:t\n    duration_days: 30\n    description: d\n    shore_ledger: ledger:shore-tickets\n    price:\n      driver: stripe\n      terms: https://site.test/api/engine\n';
  const c = parseConfig(yaml, 'TICKET_AGENT_CONFIG_YAML');
  assert.equal(c.products[0]!.id, 'ticket');
  assert.throws(() => parseConfig(yaml.replace('agent:t', 't'), 'TICKET_AGENT_CONFIG_YAML'), /Invalid config at TICKET_AGENT_CONFIG_YAML/);
});
