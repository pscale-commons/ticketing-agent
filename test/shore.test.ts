// The one ticket (the beach's financial engine, the block financial-engine 1.1 and 1.12): a product with a
// shore_ledger writes each payment as one IN line there, under the machine's own key, with what the ticket is
// for and who gave it as the link said, the holder the handle it went to, and the day its while ends.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { deriveCollectivePassphrase } from '../src/lib/audit.js';
import { loadConfig } from '../src/lib/config.js';
import { atBeach, fakeCtx, fakeBeach, fakeStripeDriver, TEST_PRODUCTS } from './helpers.js';
import type { Product } from '../src/types.js';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TICKET: Product = {
  id: 'ticket',
  title: 'A ticket for the beach',
  sed: 'sed:beach-tickets',
  face: 'character',
  scope: 'beach:happyseaurchin',
  duration_days: 30,
  shore_ledger: 'ledger:shore-tickets',
  description: 'The beach for a month: everything live while it lasts.',
  price: { driver: 'stripe', stripe_price_id: 'price_ticket' },
};

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
function setup() {
  const driver = fakeStripeDriver();
  const mcp = fakeBeach();
  atBeach(mcp);
  const ctx = fakeCtx({ stripeDriver: driver, mcp, products: [...TEST_PRODUCTS, TICKET] });
  return { ctx, app: createApp(ctx), driver, mcp };
}
async function pay(app: ReturnType<typeof createApp>, driver: ReturnType<typeof fakeStripeDriver>, body: Record<string, string>, amount: number) {
  const res = await app.request('/share/ticket', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal(res.status, 200);
  const { purchase_id } = (await res.json()) as { purchase_id: string };
  driver.webhookEvents.set('sig', { kind: 'checkout-completed', driver_ref: `cs_${purchase_id}`, purchase_id, amount_cents: amount, currency: 'gbp' });
  const hook = () => app.request('/webhook/stripe', { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': 'sig' }, body: '{}' });
  await hook();
  return { purchase_id, hook };
}

test('the link fills the form: the holder, and what the ticket is for and who gives it as hidden fields', async () => {
  const { app } = setup();
  const html = await (await app.request('/share/ticket?held_by=ana&for=ghost-race&from=ben')).text();
  assert.match(html, /name="buyer_agent_id"[^>]* value="ana"/);
  assert.match(html, /<input type="hidden" name="for" value="ghost-race" \/>/);
  assert.match(html, /<input type="hidden" name="from" value="ben" \/>/);
  const plain = await (await app.request('/share/founders-test?for=ghost-race')).text().catch(() => '');
  assert.doesNotMatch(plain, /name="for"/);
});

test('a gift for one thing: one IN line at the shore, under the machine\'s own key, after the grain', async () => {
  const { app, driver, mcp } = setup();
  await pay(app, driver, { buyer_agent_id: 'ana', for: 'ghost-race', from: 'ben' }, 500);
  const appends = mcp.calls.filter((c) => c.name === 'bsp' && c.args.append && !c.args.spindle);
  assert.equal(appends.length, 1);
  const a = appends[0]!.args, entry = a.content as Record<string, string>;
  assert.equal(a.block, 'ledger:shore-tickets');
  assert.equal(a.secret, deriveCollectivePassphrase('test-secret', 'ledger:shore-tickets', 'entry'));
  assert.match(entry._, /^IN — £5 · from ben · for ghost-race · held by ana · until \d{4}-\d\d-\d\d$/);
  assert.equal(entry['4'], 'ghost-race');
  assert.equal(entry['6'], 'ana');
  const founding = mcp.calls.find((c) => c.name === 'bsp' && c.args.new_lock);
  assert.ok(founding && founding.args.block === 'ledger:shore-tickets', 'the ledger is founded latched to the machine\'s key where none stands');
  const grainAt = mcp.calls.findIndex((c) => c.name === 'pscale_grain_reach'), lineAt = mcp.calls.findIndex((c) => c.name === 'bsp' && c.args.append && !c.args.spindle);
  assert.ok(grainAt >= 0 && grainAt < lineAt, 'the grain first, then the line');
});

test('the beach for a while: no for and no from reads anything, given by the holder; pence where there are pence', async () => {
  const { app, driver, mcp } = setup();
  await pay(app, driver, { buyer_agent_id: 'cai' }, 1050);
  const entry = mcp.calls.find((c) => c.name === 'bsp' && c.args.append && !c.args.spindle)!.args.content as Record<string, string>;
  assert.match(entry._, /^IN — £10\.50 · from cai · for anything · held by cai · until /);
});

test('a webhook told twice writes the line once', async () => {
  const { app, driver, mcp } = setup();
  const { hook } = await pay(app, driver, { buyer_agent_id: 'ana' }, 500);
  await hook();
  assert.equal(mcp.calls.filter((c) => c.name === 'bsp' && c.args.append && !c.args.spindle).length, 1);
});

test('what the ticket is for must be a thing\'s name or anything, and who gives it a handle', async () => {
  const { app } = setup();
  for (const body of [{ buyer_agent_id: 'ana', for: 'Not A Thing!' }, { buyer_agent_id: 'ana', from: 'two words' }]) {
    const res = await app.request('/share/ticket', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(res.status, 400);
  }
});

test('a product with no shore_ledger writes no line', async () => {
  const { app, driver, mcp } = setup();
  const res = await app.request(`/share/${TEST_PRODUCTS[0]!.id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ buyer_agent_id: 'ana', for: 'ghost-race' }) });
  if (res.status === 200) {
    const { purchase_id } = (await res.json()) as { purchase_id: string };
    driver.webhookEvents.set('sig', { kind: 'checkout-completed', driver_ref: `cs_${purchase_id}`, purchase_id, amount_cents: 500, currency: 'gbp' });
    await app.request('/webhook/stripe', { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': 'sig' }, body: '{}' });
  }
  assert.equal(mcp.calls.filter((c) => c.name === 'bsp' && c.args.append && !c.args.spindle).length, 0);
});

test('the config takes shore_ledger as a block name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'shore-'));
  const file = join(dir, 'agent.yaml');
  writeFileSync(file, [
    'agent:', '  id: agent:test-machine', '  secret_env: TICKET_AGENT_SECRET', '  pscale_mcp_url: https://bsp.test/mcp/v1',
    'products:', '  - id: ticket', '    sed: sed:beach-tickets', '    face: character', '    scope: beach:happyseaurchin',
    '    duration_days: 30', '    shore_ledger: ledger:shore-tickets', '    description: the beach for a month',
    '    price:', '      driver: stripe', '      stripe_price_id: price_ticket', '',
  ].join('\n'));
  const cfg = loadConfig(file);
  assert.equal(cfg.products[0]!.shore_ledger, 'ledger:shore-tickets');
});

test('the two doors: for=beach keeps the beach live, written for the beach; as= names one column of a thing', async () => {
  const one = setup();
  await pay(one.app, one.driver, { buyer_agent_id: 'ana', for: 'beach' }, 100);
  const b = one.mcp.calls.find((c) => c.name === 'bsp' && c.args.append && !c.args.spindle)!.args.content as Record<string, string>;
  assert.match(b._, /^IN — £1 · from ana · for the beach · held by ana · until /);
  assert.equal(b['4'], 'the beach');
  const two = setup();
  await pay(two.app, two.driver, { buyer_agent_id: 'ana', for: 'coil', as: 'players' }, 500);
  const p = two.mcp.calls.find((c) => c.name === 'bsp' && c.args.append && !c.args.spindle)!.args.content as Record<string, string>;
  assert.match(p._, /^IN — £5 · from ana · for coil · players · held by ana · until /);
  const html = await (await two.app.request('/share/ticket?held_by=ana&for=coil&as=makers')).text();
  assert.match(html, /<input type="hidden" name="as" value="makers" \/>/);
  for (const body of [{ buyer_agent_id: 'ana', for: 'beach', as: 'makers' }, { buyer_agent_id: 'ana', for: 'coil', as: 'cooks' }]) {
    const res = await two.app.request('/share/ticket', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(res.status, 400);
  }
});
