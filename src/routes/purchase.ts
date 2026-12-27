// Purchase flow.
//
//   (every route answers at /share/:id and, as an alias, /buy/:id)
//   GET  /share/:id         → minimal HTML form to enter buyer_agent_id
//                              (Accept: application/json returns product info)
//   POST /share/:id         → creates a pending purchase + driver checkout;
//                              form-encoded → 303 redirect to checkout_url;
//                              JSON          → returns { checkout_url, purchase_id }
//   GET  /share/:id/success → static success page (grain arrives async)
//   GET  /share/:id/cancel  → static cancel page
//
// Per protocol §4 the *client* (xstream-play) handles the buy affordance
// and redirect; this route is the issuer-side endpoint that affordance
// points at. Both browser-form and JSON-API flows are supported so a
// fork without xstream-play in front still works.

import { Hono } from 'hono';
import type { Context } from 'hono';
import { randomUUID } from 'node:crypto';
import type { AppContext, Product } from '../types.js';
import type { PurchaseRow } from '../lib/db.js';
import * as rateLimit from '../lib/rate-limit.js';
import { verifyGift } from '../drivers/gift.js';
import { holds, issueGrain, ledgerOf, seatsFor } from '../lib/issuance.js';
import { inTurn, lineWaits, turnOf } from '../lib/owed.js';
import { readTerms, soldHere, type Priced, type Use } from '../lib/terms.js';
import { boundAccount } from '../lib/connect.js';

const AGENT_ID_RE = /^[a-zA-Z0-9_:.\-]{2,128}$/;
// What a shore ticket is for, and who gives it (the block financial-engine 1.12):
// a thing's name or 'anything', and a handle
const FOR_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const HANDLE_RE = /^[A-Za-z0-9_-]{1,32}$/;
const CUP_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
// 'beach' is the beach itself (keeping it live, ≈) and 'anything' everything; 'as' points the money at one column;
// for a game, 'kind=cup' is one cup made of it and 'cup=<name>' a place in that cup (ways:tickets 2.17), each priced
// by the engine's reading and written at the shore as the game's own gate writes it, '· a cup' or '· cup <name>'
export type ShoreTerms = { for?: string; from?: string; as?: string; kind?: 'cup'; cup?: string };
function shoreTermsOf(v: { for?: unknown; from?: unknown; as?: unknown; kind?: unknown; cup?: unknown }): ShoreTerms | 'invalid' {
  const out: ShoreTerms = {};
  const f = typeof v.for === 'string' ? v.for.trim().toLowerCase() : '';
  const g = typeof v.from === 'string' ? v.from.trim() : '';
  const a = typeof v.as === 'string' ? v.as.trim().toLowerCase() : '';
  const k = typeof v.kind === 'string' ? v.kind.trim().toLowerCase() : '';
  const cp = typeof v.cup === 'string' ? v.cup.trim().toLowerCase() : '';
  if (f) { if (!FOR_RE.test(f)) return 'invalid'; out.for = f; }
  if (g) { if (!HANDLE_RE.test(g)) return 'invalid'; out.from = g; }
  if (a) { if (!/^(makers|players|bringers)$/.test(a) || out.for === 'beach') return 'invalid'; out.as = a; }
  const aGame = !!out.for && out.for !== 'beach' && out.for !== 'anything' && !out.as;
  if (k) { if (k !== 'cup' || !aGame) return 'invalid'; out.kind = 'cup'; }
  if (cp) { if (!CUP_RE.test(cp) || out.kind || !aGame) return 'invalid'; out.cup = cp; }
  return out;
}
function useOf(t: ShoreTerms): Use | undefined {
  return t.kind === 'cup' ? { kind: 'cup' } : t.cup ? { kind: 'entry', cup: t.cup } : undefined;
}

// A product's address is /share/<id>: the beach shares, it does not sell (David,
// 2026-10-04: "the language throughout is not buy and sell, but sharing"). Every
// link this machine writes uses it; /buy/<id> answers the same, so the links
// already out in the world (a collective's purchase_url, a page) keep working.
export const SHARE = '/share';
const DEFAULT_BEACH = 'https://beach.happyseaurchin.com';

function findProduct(ctx: AppContext, id: string): Product | undefined {
  return ctx.config.products.find((p) => p.id === id);
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => {
    switch (c) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      case "'": return '&#39;';
      default: return c;
    }
  });
}

// A CHARACTER'S PRODUCT — a seat at a world's tables — is bought for a
// character, who stands at a table rather than at the beach itself: the box
// asks for the character, the hint looks for it at the tables, and the
// machinery (face, scope, collective) stays out of the player's way.
const forCharacter = (product: Product): boolean => product.buyer === 'character';

function buyFormCopy(product: Product): { intro: string; submit: string; help: string } {
  switch (product.price.driver) {
    case 'stripe':
      return {
        intro: '',
        submit: 'Continue to payment',
        help: forCharacter(product)
          ? 'You pay on Stripe. A moment later the seat is on the list under your character\'s name, and it shows beside your character at happyseaurchin.com/models.'
          : 'You pay on Stripe. The ticket is written in your name a moment after the payment goes through.',
      };
    case 'gift':
      return {
        intro:
          'This product is invitation-only. To redeem, an authorised gifter signs a message authorising you and submits it via the API. The browser form is read-only here.',
        submit: 'Submit (gift signature required)',
        help:
          'Browser submission alone will fail with <code>missing_gift_fields</code>. See the README for the gift redemption flow.',
      };
    case 'manual':
      return {
        intro: '',
        submit: 'Request bank transfer instructions',
        help: 'You will receive bank details and a reference number. Once the operator confirms receipt, the grain is issued.',
      };
    case 'invoice':
      return {
        intro: 'Priced per job and paid by invoice. Ask the operator for one; the invoice arrives by email, and the grain is issued when it is paid.',
        submit: '',
        help: '',
      };
  }
}

// A slipped letter or capital sends a ticket to the wrong name, and a phone
// capitalises a first letter unasked. So the handle box speaks one quiet line
// when the typed name is a letter or two — or only a capital, a space or a
// hyphen — from a name standing in MORE blocks on the beach: "Did you mean …?".
// Never a gate; the button works as before. The measure is the one the beach's
// own pages take (happyseaurchin-home theme.js, xstream-bsp
// src/kernel/name-standing.ts): the last segment of every block name, so a
// person with a shell and a pool but no passport still stands.
// FOR A CHARACTER, THE HINT LOOKS AT THE TABLES: a character stands at a table
// (<beach>/w/<table>), never at the beach itself, so the box says where the
// name typed stands — or offers the spelling that does — reading each listed
// table's own index once. Never a gate; the button works as before.
function characterCheckScript(beach: string): string {
  return `<script>
(function(){
  var BEACH = ${JSON.stringify(beach.replace(/\/+$/, ''))};
  var box = document.getElementById('buyer_agent_id'), line = document.getElementById('near');
  var seen = null, asked = false;
  function ask(){
    if (asked) return; asked = true;
    fetch(BEACH + '/.well-known/pscale-beach?tables', { cache: 'no-store' }).then(function(r){ return r.ok ? r.json() : null; })
      .then(function(t){
        var tables = ((t && t.tables) || []).slice(0, 24);
        return Promise.all(tables.map(function(x){
          var name = typeof x === 'string' ? x : x.name;
          return fetch(BEACH + '/w/' + encodeURIComponent(name) + '/.well-known/pscale-beach', { cache: 'no-store' })
            .then(function(r){ return r.ok ? r.json() : null; })
            .then(function(ix){ return ((ix && ix.blocks) || []).filter(function(n){ return typeof n === 'string' && n.indexOf('passport:') === 0; })
              .map(function(n){ return { who: n.slice(9), table: name }; }); })
            .catch(function(){ return []; });
        }));
      })
      .then(function(lists){ seen = [].concat.apply([], lists || []); say(); })
      .catch(function(){ /* the form stands without it */ });
  }
  function say(){
    var name = box.value.trim();
    if (!seen || name.length < 2){ line.hidden = true; return; }
    line.textContent = '';
    var at = seen.filter(function(c){ return c.who === name; }).map(function(c){ return c.table; });
    if (at.length){ line.textContent = name + ' stands at ' + at.join(', ') + ' — the seat goes to them.'; line.hidden = false; return; }
    var near = seen.filter(function(c){ return c.who.toLowerCase() === name.toLowerCase(); })[0];
    if (near){
      line.appendChild(document.createTextNode('No character is called exactly ' + name + '. Did you mean '));
      var a = document.createElement('a'); a.href = '#'; a.textContent = near.who;
      a.addEventListener('click', function(e){ e.preventDefault(); box.value = near.who; say(); box.focus(); });
      line.appendChild(a); line.appendChild(document.createTextNode(' (at ' + near.table + ')?'));
    } else {
      line.textContent = 'No character called ' + name + ' stands at a table yet — check the spelling, or carry on if your character is new.';
    }
    line.hidden = false;
  }
  box.addEventListener('focus', ask);
  box.addEventListener('input', function(){ ask(); say(); });
})();
</script>`;
}

function nameCheckScript(beach: string): string {
  return `<script>
(function(){
  var INDEX = ${JSON.stringify(beach.replace(/\/+$/, '') + '/.well-known/pscale-beach')};
  var box = document.getElementById('buyer_agent_id'), line = document.getElementById('near');
  function tail(n){ return n.slice(n.lastIndexOf(':') + 1); }
  function fold(s){ return s.toLowerCase().replace(/[\\s\\-_]/g, ''); }
  function edits(a, b){
    if (Math.abs(a.length - b.length) > 2) return 9;
    var prev = [], i, j;
    for (j = 0; j <= b.length; j++) prev.push(j);
    for (i = 1; i <= a.length; i++){
      var cur = [i];
      for (j = 1; j <= b.length; j++)
        cur.push(Math.min(prev[j] + 1, cur[j-1] + 1, prev[j-1] + (a[i-1] !== b[j-1] ? 1 : 0)));
      prev = cur;
    }
    return prev[b.length];
  }
  function standing(blocks){
    var m = new Map();
    blocks.forEach(function(b){
      if (b.indexOf(':') < 0 || /^(archive|sed|grain):/.test(b)) return;
      var t = tail(b); m.set(t, (m.get(t) || 0) + 1);
    });
    return m;
  }
  function near(name, stand){
    var f = fold(name), mine = stand.get(name) || 0, best = null;
    stand.forEach(function(n, o){
      if (o === name || n <= mine) return;
      var same = fold(o) === f;
      if (!same && (Math.min(name.length, o.length) < 5 || edits(f, fold(o)) > 2)) return;
      if (!best || n > best.n) best = { name: o, n: n };
    });
    return best ? { name: best.name, mine: mine } : null;
  }
  var stand = null, asked = false;
  function say(){
    var name = box.value.trim();
    var hit = stand && name.length >= 3 ? near(name, stand) : null;
    if (!hit){ line.hidden = true; return; }
    line.textContent = '';
    line.appendChild(document.createTextNode(hit.mine
      ? name + ' stands in ' + hit.mine + ' block' + (hit.mine === 1 ? '' : 's') + ' on the beach, a near name in more. Did you mean '
      : 'Nothing stands under ' + name + ' on the beach. Did you mean '));
    var pick = document.createElement('a');
    pick.href = '#'; pick.textContent = hit.name;
    pick.addEventListener('click', function(e){ e.preventDefault(); box.value = hit.name; say(); box.focus(); });
    line.appendChild(pick);
    line.appendChild(document.createTextNode('? Or carry on, if this name is yours.'));
    line.hidden = false;
  }
  function ask(){
    if (asked) return; asked = true;
    fetch(INDEX, { cache: 'no-store' }).then(function(r){ return r.ok ? r.json() : null; })
      .then(function(ix){ if (ix && ix.blocks){ stand = standing(ix.blocks); say(); } })
      .catch(function(){ /* the form stands without it */ });
  }
  box.addEventListener('focus', ask);
  box.addEventListener('input', function(){ ask(); say(); });
})();
</script>`;
}

// THE LAW'S PRICE on the form: what the ticket is for, its while and what it opens, as the thing's law says them,
// each amount the law offers to choose from (the one the link asked for chosen, else the law's first), and where
// the buyer came from, to go back to once paid
type PricedForm = { priced: Priced; forWhat: string; amount: number; back?: string; direct?: { to: string; account: string; share: number } };
const OPENS_WORDS = { live: 'its pages and live play, while it lasts', open: 'open play, with whoever\u2019s there, while it lasts',
  seat: 'a seat: your name on its list of seats', colour: 'a colour\'s key: its keeper lets you in',
  cup: 'the making of one cup of it: the cup you make names this ticket', entry: 'a place in the cup, for you and the team you play in' } as const;
function pricedBlock(f: PricedForm): string {
  const o = f.priced.opens;
  const what = f.forWhat === 'beach' ? 'keeping the beach live' : f.forWhat === 'anything' ? 'anything'
    : o.kind === 'cup' ? `${f.forWhat} · a cup` : o.kind === 'entry' ? `${f.forWhat} · the ${o.cup} cup` : f.forWhat;
  const pounds = (p: number) => '£' + (p / 100).toFixed(p % 100 ? 2 : 0);
  const until = f.priced.until ? new Date(f.priced.until + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : '';
  return `<div class="meta"><dl>
      <dt>for</dt><dd>${escapeHtml(what)}</dd>
      <dt>while</dt><dd>${f.forWhat === 'beach' ? 'a month' : until ? 'until ' + escapeHtml(until) + ', the day after its final' : f.priced.days + ' days'}</dd>
      ${f.forWhat === 'beach' || f.forWhat === 'anything' ? '' : `<dt>opens</dt><dd>${escapeHtml(OPENS_WORDS[f.priced.opens.kind])}</dd>`}
      ${f.direct ? `<dt>paid to</dt><dd>${escapeHtml(f.direct.to)} directly; the beach takes ${f.direct.share ? f.direct.share + '%' : 'nothing'}</dd>` : ''}
    </dl></div>
    <fieldset class="amounts"><legend>The price its law names</legend>${f.priced.amounts.map((p) =>
      `<label class="amt"><input type="radio" name="amount" value="${p}"${p === f.amount ? ' checked' : ''} /> ${pounds(p)}</label>`).join('')}</fieldset>
    ${f.back ? `<input type="hidden" name="back" value="${escapeHtml(f.back)}" />` : ''}`;
}

function renderBuyForm(product: Product, beach: string, prefill: { holder?: string } & ShoreTerms = {}, priced?: PricedForm): string {
  const copy = buyFormCopy(product);
  const holder = prefill.holder && AGENT_ID_RE.test(prefill.holder) ? prefill.holder : '';
  const shore = product.shore_ledger
    ? (prefill.for ? `<input type="hidden" name="for" value="${escapeHtml(prefill.for)}" />` : '') +
      (prefill.from ? `<input type="hidden" name="from" value="${escapeHtml(prefill.from)}" />` : '') +
      (prefill.as ? `<input type="hidden" name="as" value="${escapeHtml(prefill.as)}" />` : '') +
      (prefill.kind ? `<input type="hidden" name="kind" value="${escapeHtml(prefill.kind)}" />` : '') +
      (prefill.cup ? `<input type="hidden" name="cup" value="${escapeHtml(prefill.cup)}" />` : '')
    : '';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(product.title ?? 'Buy — ' + product.id)}</title>
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <style>
    body { font-family: system-ui, sans-serif; max-width: 36rem; margin: 2rem auto; padding: 0 1rem; line-height: 1.5; }
    label { display: block; margin: 1rem 0 0.25rem; font-size: 0.9rem; color: #555; }
    input { width: 100%; padding: 0.5rem; font-size: 1rem; border: 1px solid #ccc; border-radius: 4px; box-sizing: border-box; }
    .meta { background: #f6f6f6; padding: 0.75rem 1rem; border-radius: 4px; font-size: 0.9rem; }
    .meta dt { color: #666; }
    .meta dl { display: grid; grid-template-columns: max-content 1fr; gap: 0.25rem 0.75rem; margin: 0; }
    button { margin-top: 1rem; padding: 0.6rem 1.25rem; background: #111; color: #fff; border: 0; border-radius: 4px; font-size: 1rem; cursor: pointer; }
    .help { color: #777; font-size: 0.85rem; margin-top: 0.75rem; }
    .near { color: #8a5a00; font-size: 0.85rem; margin: 0.5rem 0 0; }
    .intro { background: #fff8e1; border-left: 3px solid #d4a017; padding: 0.75rem 1rem; margin: 1rem 0; font-size: 0.9rem; }
    a { color: #555; }
    code { background: #f0f0f0; padding: 0.1rem 0.3rem; border-radius: 3px; }
    fieldset.amounts { border: 0; padding: 0; margin: 1rem 0 0; }
    fieldset.amounts legend { font-size: 0.9rem; color: #555; margin-bottom: 0.25rem; }
    label.amt { display: inline-flex; gap: 0.35rem; align-items: center; margin: 0 1rem 0 0; font-size: 1rem; color: #111; }
    label.amt input { width: auto; }
  </style>
</head>
<body>
  <p><a href="/">&larr; back to catalogue</a></p>
  <h1>${escapeHtml(product.title ?? product.id)}</h1>
  <p>${escapeHtml(product.description)}</p>
  ${priced ? '' : forCharacter(product) ? '' : `<div class="meta">
    <dl>
      <dt>face</dt><dd>${escapeHtml(product.face)}</dd>
      <dt>scope</dt><dd>${escapeHtml(product.scope)}</dd>
      <dt>duration</dt><dd>${product.duration_days >= 36500 ? 'for good' : product.duration_days + ' days'}</dd>
      ${product.tier ? `<dt>tier</dt><dd>${escapeHtml(product.tier)}</dd>` : ''}
      <dt>collective</dt><dd><code>${escapeHtml(product.sed)}</code></dd>
      <dt>payment</dt><dd>${escapeHtml(product.price.driver)}</dd>
    </dl>
  </div>`}
  ${copy.intro ? `<div class="intro">${escapeHtml(copy.intro)}</div>` : ''}
  ${product.price.driver === 'invoice' ? '' : `<form method="post" action="${SHARE}/${encodeURIComponent(product.id)}">
    <label for="buyer_agent_id">${forCharacter(product)
      ? "Your character's name — exactly as it stands at the table, capitals and all. The seat goes to that character."
      : 'Your handle on the beach — exactly as it stands, capitals and all. The ticket goes to that name.'}</label>
    <input id="buyer_agent_id" name="buyer_agent_id" type="text" required pattern="${product.shore_ledger ? '[A-Za-z0-9_\\-]{1,32}' : '[a-zA-Z0-9_:.\\-]{2,128}'}" placeholder="e.g. brisa" autocapitalize="none" autocorrect="off" spellcheck="false"${holder ? ` value="${escapeHtml(holder)}"` : ''} />
    ${shore}
    ${priced ? pricedBlock(priced) : ''}
    <p id="near" class="near" hidden></p>
    ${product.bank_transfer ? emailField() : ''}
    <button type="submit">${escapeHtml(copy.submit)}</button>
    <p class="help">${copy.help}</p>
  </form>
  ${forCharacter(product) ? characterCheckScript(beach) : nameCheckScript(beach)}`}
</body>
</html>`;
}

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

function emailField(): string {
  return `<label for="email">Your email — Stripe sends your receipt here, and can give you bank transfer details if you would rather pay that way than by card.</label>
    <input id="email" name="email" type="email" required autocomplete="email" />`;
}

// A product that offers a bank transfer needs the payer's email before
// checkout. Someone arriving with only a handle (from a page with a handle
// box alone) is asked for it here, in one step, and carries on.
function renderEmailStep(product: Product, buyer_agent_id: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(product.title ?? product.id)}</title>
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <style>
    body { font-family: system-ui, sans-serif; max-width: 36rem; margin: 2rem auto; padding: 0 1rem; line-height: 1.5; }
    label { display: block; margin: 1rem 0 0.25rem; font-size: 0.9rem; color: #555; }
    input { width: 100%; padding: 0.5rem; font-size: 1rem; border: 1px solid #ccc; border-radius: 4px; box-sizing: border-box; }
    button { margin-top: 1rem; padding: 0.6rem 1.25rem; background: #111; color: #fff; border: 0; border-radius: 4px; font-size: 1rem; cursor: pointer; }
    .who { color: #555; }
  </style>
</head>
<body>
  <h1>${escapeHtml(product.title ?? product.id)}</h1>
  <p class="who">For <strong>${escapeHtml(buyer_agent_id)}</strong>.</p>
  <form method="post" action="${SHARE}/${encodeURIComponent(product.id)}">
    <input type="hidden" name="buyer_agent_id" value="${escapeHtml(buyer_agent_id)}" />
    ${emailField()}
    <button type="submit">Continue to payment</button>
  </form>
</body>
</html>`;
}

// NOTHING IS SOLD THAT COULD NOT BE WRITTEN DOWN: a shore ticket waits for its ledger to be this machine's own
// (lib/issuance.ts hold), and for any line already paid for to land (lib/owed.ts lineWaits)
const NOT_NOW = 'The beach\u2019s ledger cannot be written just now, so no ticket is sold until it can. It is tried again every few minutes: come back shortly.';
async function canWrite(ctx: AppContext, product: Product): Promise<boolean> {
  const ledger = ledgerOf(product);
  return !ledger || ((await holds(ctx, ledger)) && !lineWaits(ctx, product.id));
}

function renderStatus(title: string, message: string, productId: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 36rem; margin: 4rem auto; padding: 0 1rem; line-height: 1.5; text-align: center; }
    h1 { margin-bottom: 0.5rem; }
    p { color: #555; }
  </style>
</head>
<body>
  <h1>${escapeHtml(title)}</h1>
  <p>${escapeHtml(message)}</p>
  <p><a href="${SHARE}/${encodeURIComponent(productId)}">&larr; back</a> · <a href="/">catalogue</a></p>
</body>
</html>`;
}

export function purchaseRoutes(ctx: AppContext): Hono {
  const app = new Hono();

  app.get('/:door{share|buy}/:id', async (c) => {
    const product = findProduct(ctx, c.req.param('id'));
    if (!product) return c.json({ error: 'unknown_product' }, 404);
    if (c.req.header('accept')?.includes('application/json')) {
      return c.json({
        id: product.id,
        sed: product.sed,
        face: product.face,
        scope: product.scope,
        duration_days: product.duration_days,
        ...(product.tier ? { tier: product.tier } : {}),
        description: product.description,
        ...(product.title ? { title: product.title } : {}),
        driver: product.price.driver,
        ...(product.price.driver === 'stripe' && product.price.terms ? { priced_by: product.price.terms } : {}),
      });
    }
    if (!(await canWrite(ctx, product))) return c.html(renderStatus('Not just now', NOT_NOW, product.id), 503);
    // a shore ticket's link names its holder, what it is for and who gives it (/ticket on the beach's site)
    const terms = product.shore_ledger ? shoreTermsOf({ for: c.req.query('for'), from: c.req.query('from'), as: c.req.query('as'), kind: c.req.query('kind'), cup: c.req.query('cup') }) : {};
    const prefill = { holder: c.req.query('held_by') ?? '', ...(terms === 'invalid' ? {} : terms) };
    // THE LAW'S PRICE: the form offers what the thing's law offers, read now; a thing its law does not sell here, none
    if (product.price.driver === 'stripe' && product.price.terms) {
      if (terms === 'invalid') return c.html(renderStatus('Not a ticket', 'The link names no thing this machine knows how to read.', product.id), 400);
      const sale = await lawsSale(ctx, product, product.price.terms, terms, c.req.query('amount'), c.req.query('back'), false);
      if ('error' in sale) return c.html(renderStatus(sale.error === 'not_on_sale' ? 'Not yet on sale' : 'Not sold here', sale.note, product.id), sale.status);
      return c.html(renderBuyForm(product, ctx.config.agent.beach ?? DEFAULT_BEACH, prefill, sale.form));
    }
    return c.html(renderBuyForm(product, ctx.config.agent.beach ?? DEFAULT_BEACH, prefill));
  });

  app.post('/:door{share|buy}/:id', async (c) => {
    const product = findProduct(ctx, c.req.param('id'));
    if (!product) return c.json({ error: 'unknown_product' }, 404);

    const contentType = c.req.header('content-type') ?? '';
    const isJson = contentType.includes('application/json');
    const body: Record<string, unknown> = isJson
      ? ((await c.req.json().catch(() => ({}))) as Record<string, unknown>)
      : (await c.req.parseBody()) as Record<string, unknown>;

    const buyer_agent_id = typeof body.buyer_agent_id === 'string' ? body.buyer_agent_id : undefined;
    if (!buyer_agent_id || !AGENT_ID_RE.test(buyer_agent_id)) {
      return c.json({ error: 'invalid_buyer_agent_id' }, 400);
    }
    // a shore ticket opens nothing for a name the beach's engine cannot be asked about, so none is sold to one
    if (product.shore_ledger && !HANDLE_RE.test(buyer_agent_id)) {
      return c.json({ error: 'invalid_buyer_agent_id', note: 'a handle on the beach: letters, numbers, - and _, up to 32' }, 400);
    }
    if (buyer_agent_id === ctx.config.agent.id || buyer_agent_id === bareId(ctx.config.agent.id)) {
      return c.json({ error: 'cannot_buy_from_self' }, 400);
    }

    // Pre-check rate-limit so we don't take payment / issue gifts we'd
    // have to refund. Authoritative re-check happens immediately before
    // grain issuance.
    const decision = rateLimit.check(ctx.db, product);
    if (!decision.allowed) {
      ctx.log.warn(
        { product_id: product.id, reason: decision.reason, hour_count: decision.hour_count, day_count: decision.day_count },
        'purchase rejected by rate limit (pre-checkout)',
      );
      return c.json({ error: 'rate_limited', reason: decision.reason }, 429);
    }

    if (!(await canWrite(ctx, product))) return c.json({ error: 'not_just_now', note: NOT_NOW }, 503);
    // A shore ticket keeps what it is for and who gives it with the purchase, for its line at the shore
    const terms = product.shore_ledger ? shoreTermsOf(body) : {};
    if (terms === 'invalid') return c.json({ error: 'invalid_shore_terms', note: 'for is a thing\'s name, beach or anything; from is a handle; as is makers, players or bringers; kind=cup or cup=<name> go with a game and without as' }, 400);
    let notes = product.shore_ledger ? JSON.stringify({ shore: terms }) : undefined;

    switch (product.price.driver) {
      case 'stripe': {
        const email = typeof body.email === 'string' ? body.email.trim() : '';
        if (email && !EMAIL_RE.test(email)) return c.json({ error: 'invalid_email' }, 400);
        if (product.bank_transfer && !email && !isJson) return c.html(renderEmailStep(product, buyer_agent_id));
        // THE LAW'S PRICE: the amount is one the thing's law offers, read now, and the while and what it opens are
        // the law's, kept with the purchase for the grain, the line at the shore and a seat
        if (product.price.terms) {
          const sale = await lawsSale(ctx, product, product.price.terms, terms, body.amount, body.back);
          if ('error' in sale) return c.json({ error: sale.error, note: sale.note, ...(sale.allowed ? { allowed: sale.allowed } : {}) }, sale.status);
          const { priced, amount, back, direct } = sale.form;
          // PAID DIRECT: the maker, their account and the beach's fee are kept with the purchase (here, never on the
          // beach), so the webhook takes the sale only from that account and the line at the shore says who was paid
          const fee = direct ? Math.round((amount * direct.share) / 100) : 0;
          notes = JSON.stringify({ shore: terms, priced: { amount, days: priced.days, opens: priced.opens, ...(priced.until ? { until: priced.until } : {}),
            ...(direct ? { direct: { to: direct.to, account: direct.account, fee } } : {}) } });
          // Turning back at Stripe comes back to this form as it was filled in, still for the same thing
          const form = new URLSearchParams({ held_by: buyer_agent_id, ...terms, amount: String(amount), ...(back ? { back } : {}) });
          return handleStripe(ctx, c, product, buyer_agent_id, isJson, email || undefined, notes,
            { amount, currency: 'gbp', name: priced.name }, { back, form: `?${form}` }, direct ? { account: direct.account, fee } : undefined);
        }
        return handleStripe(ctx, c, product, buyer_agent_id, isJson, email || undefined, notes);
      }
      case 'gift':   return handleGift(ctx, c, product, buyer_agent_id, body);
      case 'manual': return handleManual(ctx, c, product, buyer_agent_id);
      case 'invoice': return c.json({ error: 'invoice_only', note: 'a contribution for each piece of work — the operator raises an invoice' }, 400);
    }
  });

  app.get('/:door{share|buy}/:id/success', (c) => {
    const product = findProduct(ctx, c.req.param('id'));
    if (!product) return c.json({ error: 'unknown_product' }, 404);
    return c.html(
      renderStatus(
        'Payment received',
        forCharacter(product)
          ? 'Thanks — your seat is on its way. In a minute it shows beside your character at happyseaurchin.com/models, and the world keeps moving for the beats it covers. You can close this tab.'
          : product.bank_transfer
          ? 'Thanks. If you paid by card, your ticket arrives on the beach shortly. If you chose a bank transfer, send it with the details Stripe gave you: your ticket arrives when the money lands. You can close this tab.'
          : 'Thanks. Your ticket is being written in your name, and stands in a moment. You can close this tab.',
        product.id,
      ),
    );
  });

  app.get('/:door{share|buy}/:id/cancel', (c) => {
    const product = findProduct(ctx, c.req.param('id'));
    if (!product) return c.json({ error: 'unknown_product' }, 404);
    return c.html(renderStatus('Payment cancelled', 'No charge was made.', product.id));
  });

  return app;
}

// ── the law's sale ─────────────────────────────────────────────────────
// What a thing's law offers, read from the beach's engine now: refused where the law sells no ticket, where it
// names another machine (or 'test', which takes no money), or where the amount asked is not one it offers. The
// way back is kept only where it is on the engine's own site.
type Sale =
  | { form: PricedForm }
  | { error: string; note: string; status: 400 | 404 | 409 | 502; allowed?: number[] };
async function lawsSale(ctx: AppContext, product: Product, termsUrl: string, terms: ShoreTerms, amountAsked: unknown, backAsked: unknown, strict = true): Promise<Sale> {
  const forWhat = terms.for ?? 'anything';
  const priced = await readTerms(termsUrl, forWhat, fetch, useOf(terms));
  if ('error' in priced) return { error: priced.error, note: priced.note, status: priced.error === 'no_ticket' ? 404 : 502 };
  if (!soldHere(priced.machine, ctx.env.PUBLIC_URL, product.id)) {
    return { error: 'not_sold_here', note: priced.machine === 'test'
      ? 'Its law takes no money yet: tickets for it are a test, written at the beach and never charged.'
      : 'Its law names another ticket machine.', status: 409 };
  }
  // A SEAT is sold only where this machine can write it: its list is to be the machine's own before anyone pays for a place
  if (priced.opens.kind === 'seat' && !(await holds(ctx, seatsFor(forWhat)))) {
    return { error: 'not_on_sale', note: `Its seats cannot be written at the beach, so none is on sale: ${seatsFor(forWhat).block} is not this machine's to write in.`, status: 409 };
  }
  // PAID DIRECT (brief:paid-direct 2.2): its line names a maker to be paid directly, so it is on sale only once that
  // maker has connected their own account here and Stripe says the account takes payments
  let direct: PricedForm['direct'];
  if (priced.payee) {
    const ready = await payeeReady(ctx, priced.payee);
    if ('note' in ready) return { error: 'not_on_sale', note: ready.note, status: 409 };
    direct = { to: priced.payee, account: ready.account, share: priced.share ?? 5 };
  }
  const raw = typeof amountAsked === 'string' || typeof amountAsked === 'number' ? String(amountAsked).trim() : '';
  const asked = raw === '' ? priced.amounts[0]! : Number(raw);
  // the form offers every amount the law names, the one asked for chosen where it is one of them
  const amount = strict || priced.amounts.includes(asked) ? asked : priced.amounts[0]!;
  if (!priced.amounts.includes(amount)) {
    return { error: 'invalid_amount', note: 'the amount is in pence, and one its law offers', status: 400, allowed: priced.amounts };
  }
  let back: string | undefined;
  if (typeof backAsked === 'string' && backAsked) {
    try {
      const u = new URL(backAsked), site = new URL(termsUrl);
      if (u.protocol === 'https:' && u.origin === site.origin) back = u.toString();
    } catch { /* no way back: the machine's own page */ }
  }
  return { form: { priced, forWhat, amount, ...(back ? { back } : {}), ...(direct ? { direct } : {}) } };
}

async function payeeReady(ctx: AppContext, handle: string): Promise<{ account: string } | { note: string }> {
  // without the Connect endpoint's secret a sale on a maker's account is never heard, so no ticket would follow it
  if (!ctx.env.STRIPE_CONNECT_WEBHOOK_SECRET) return { note: 'This machine does not yet hear sales on makers\' own accounts, so a ticket paid directly is not yet on sale.' };
  const account = boundAccount(ctx, handle);
  if (!account) return { note: `It is paid to ${handle} directly, and ${handle} has not connected their own account yet, so it is not yet on sale.` };
  const state = await ctx.stripeDriver?.accountState?.(account).catch(() => null);
  if (!state?.ready) return { note: `It is paid to ${handle} directly, and Stripe has not yet finished setting up ${handle}'s account, so it is not yet on sale.` };
  return { account };
}

function bareId(prefixed: string): string {
  return prefixed.startsWith('agent:') ? prefixed.slice('agent:'.length) : prefixed;
}

// ── per-driver handlers ────────────────────────────────────────────────

async function handleStripe(
  ctx: AppContext,
  c: Context,
  product: Product,
  buyer_agent_id: string,
  isJson: boolean,
  email?: string,
  notes?: string,
  priced?: { amount: number; currency: string; name: string },
  ways?: { back?: string; form: string }, // where a buyer goes once paid, and the form's own query if they turn back
  direct?: { account: string; fee: number },
): Promise<Response> {
  if (product.price.driver !== 'stripe') throw new Error('handleStripe called with wrong driver');
  if (!ctx.stripeDriver) {
    ctx.log.error({ product_id: product.id }, 'stripe driver not configured');
    return c.json({ error: 'stripe_not_configured' }, 500);
  }

  const purchase_id = randomUUID();
  const created_at = new Date().toISOString();

  let driver_ref: string;
  let checkout_url: string;
  try {
    const result = await ctx.stripeDriver.createCheckout({
      purchase_id,
      product,
      buyer_agent_id,
      ...(email ? { email } : {}),
      ...(priced ? { priced } : {}),
      ...(direct ? { direct } : {}),
      success_url: ways?.back ?? `${ctx.env.PUBLIC_URL}${SHARE}/${encodeURIComponent(product.id)}/success?purchase=${purchase_id}`,
      cancel_url: `${ctx.env.PUBLIC_URL}${SHARE}/${encodeURIComponent(product.id)}` + (ways?.form ?? `/cancel?purchase=${purchase_id}`),
    });
    driver_ref = result.driver_ref;
    checkout_url = result.checkout_url;
  } catch (err) {
    ctx.log.error({ err: (err as Error).message, product_id: product.id }, 'stripe checkout creation failed');
    return c.json({ error: 'checkout_creation_failed' }, 502);
  }

  ctx.db
    .prepare(
      `INSERT INTO purchases (id, product_id, buyer_agent_id, status, driver, driver_ref, created_at, notes)
       VALUES (?, ?, ?, 'pending', 'stripe', ?, ?, ?)`,
    )
    .run(purchase_id, product.id, buyer_agent_id, driver_ref, created_at, notes ?? null);

  ctx.log.info(
    { purchase_id, product_id: product.id, buyer_agent_id, driver_ref },
    'purchase pending; redirecting to Stripe Checkout',
  );

  if (isJson) return c.json({ checkout_url, purchase_id });
  return c.redirect(checkout_url, 303);
}

async function handleGift(
  ctx: AppContext,
  c: Context,
  product: Product,
  buyer_agent_id: string,
  body: Record<string, unknown>,
): Promise<Response> {
  if (product.price.driver !== 'gift') throw new Error('handleGift called with wrong driver');
  const gifter_agent_id = typeof body.gifter_agent_id === 'string' ? body.gifter_agent_id : '';
  const issued_at = typeof body.issued_at === 'string' ? body.issued_at : '';
  const nonce = typeof body.nonce === 'string' ? body.nonce : '';
  const signature = typeof body.signature === 'string' ? body.signature : '';
  if (!gifter_agent_id || !issued_at || !nonce || !signature) {
    return c.json({ error: 'missing_gift_fields', required: ['gifter_agent_id', 'issued_at', 'nonce', 'signature'] }, 400);
  }
  if (!product.price.gifters.includes(gifter_agent_id)) {
    return c.json({ error: 'gifter_not_authorised' }, 403);
  }

  // Idempotency: nonce already redeemed?
  const existing = ctx.db
    .prepare("SELECT id, status FROM purchases WHERE driver = 'gift' AND driver_ref = ?")
    .get(nonce) as { id: string; status: string } | undefined;
  if (existing) {
    if (existing.status === 'paid') {
      return c.json({ error: 'gift_already_redeemed', purchase_id: existing.id }, 409);
    }
    return c.json({ error: 'gift_redemption_in_progress', purchase_id: existing.id }, 409);
  }

  const verified = await verifyGift({
    client: ctx.mcp,
    product_id: product.id,
    buyer_agent_id,
    gifter_agent_id,
    issued_at,
    nonce,
    signature,
  });
  if (!verified.ok) {
    ctx.log.warn(
      { product_id: product.id, gifter_agent_id, buyer_agent_id, reason: verified.reason },
      'gift verification rejected',
    );
    return c.json({ error: 'gift_verification_failed', reason: verified.reason }, 400);
  }

  const purchase_id = randomUUID();
  const now = new Date();
  ctx.db
    .prepare(
      `INSERT INTO purchases (id, product_id, buyer_agent_id, status, driver, driver_ref, created_at, notes)
       VALUES (?, ?, ?, 'pending', 'gift', ?, ?, ?)`,
    )
    .run(purchase_id, product.id, buyer_agent_id, nonce, now.toISOString(), `gift from ${gifter_agent_id}`);
  const purchase = ctx.db.prepare('SELECT * FROM purchases WHERE id = ?').get(purchase_id) as PurchaseRow;

  const result = await inTurn(turnOf(buyer_agent_id), () => issueGrain({ ctx, purchase, product, now }));
  if (!result.ok) {
    return c.json({ error: 'grain_issuance_failed', reason: result.reason, purchase_id }, 502);
  }
  return c.json({ ok: true, purchase_id, pair_id: result.pair_id, issuer_side: result.issuer_side });
}

async function handleManual(
  ctx: AppContext,
  c: Context,
  product: Product,
  buyer_agent_id: string,
): Promise<Response> {
  if (product.price.driver !== 'manual') throw new Error('handleManual called with wrong driver');
  const purchase_id = randomUUID();
  const now = new Date().toISOString();
  ctx.db
    .prepare(
      `INSERT INTO purchases (id, product_id, buyer_agent_id, status, driver, created_at)
       VALUES (?, ?, ?, 'pending', 'manual', ?)`,
    )
    .run(purchase_id, product.id, buyer_agent_id, now);
  ctx.log.info(
    { purchase_id, product_id: product.id, buyer_agent_id },
    'manual purchase pending; awaiting operator mark-paid',
  );
  return c.json({
    ok: true,
    purchase_id,
    status: 'pending',
    instructions: product.price.instructions ?? null,
    reference: purchase_id,
  });
}
