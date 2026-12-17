// PAID DIRECT — a maker connects their own Stripe account once (brief:paid-direct 2.1).
//
//   GET  /connect/:handle   → { handle, connected, ready, test, dashboard? } — open to anyone, from any page; never an id
//   POST /connect           { handle, issued_at, nonce, signature, stop?, back }
//                              connect → { url, ready }: Stripe's hosted onboarding (or, once the account takes
//                                         payments, the maker's own dashboard); the page sends the maker there
//                              stop    → { stopped }
//
// The signature is the handle's own key (lib/connect.ts): the message is ticket-connect:<this machine's origin>:
// <handle>:<issued_at>:<nonce> (ticket-connect-stop:… to stop), signed with the Ed25519 half its passport publishes.
// `back` is the page to come back to, on the beach's engine's own site; Stripe returns there with ?connect=back, or
// ?connect=again when its link has run out.

import { Hono } from 'hono';
import type { AppContext } from '../types.js';
import { connect, stateOf, stop, verifyConnect, PAYEE_RE } from '../lib/connect.js';

// the pages a maker may be sent back to: the beach's engine's own site, where a product's law is read
function backOf(ctx: AppContext, back: unknown): string | null {
  if (typeof back !== 'string' || !back) return null;
  try {
    const u = new URL(back);
    const sites = ctx.config.products.flatMap((p) => (p.price.driver === 'stripe' && p.price.terms ? [new URL(p.price.terms).origin] : []));
    return u.protocol === 'https:' && sites.includes(u.origin) ? u.toString() : null;
  } catch {
    return null;
  }
}

export function connectRoutes(ctx: AppContext): Hono {
  const app = new Hono();
  // any page may ask, and the signature is the authority: no cookie, no session
  app.use('/connect/*', async (c, next) => { await next(); c.header('Access-Control-Allow-Origin', '*'); });
  app.use('/connect', async (c, next) => { await next(); c.header('Access-Control-Allow-Origin', '*'); });
  app.options('/connect', (c) => c.body(null, 204, { 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'content-type' }));

  app.get('/connect/:handle', async (c) => {
    const handle = c.req.param('handle');
    if (!PAYEE_RE.test(handle)) return c.json({ error: 'invalid_handle' }, 400);
    return c.json(await stateOf(ctx, handle));
  });

  app.post('/connect', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const str = (k: string) => (typeof body[k] === 'string' ? (body[k] as string).trim() : '');
    const kind = body.stop === true ? 'stop' : 'connect';
    const handle = str('handle');
    const back = backOf(ctx, body.back);
    if (kind === 'connect' && !back) return c.json({ error: 'invalid_back', note: 'back is an https page on the beach\'s own site, to come back to from Stripe' }, 400);
    const v = await verifyConnect(ctx, { kind, handle, issued_at: str('issued_at'), nonce: str('nonce'), signature: str('signature') });
    if (!v.ok) {
      ctx.log.warn({ handle, kind, reason: v.reason }, 'connect refused');
      return c.json({ error: 'not_your_key', reason: v.reason, note: v.reason === 'no-published-key'
        ? 'the passport publishes no signing half at its 9: publish your keys at the beach first (your AI: pscale_key_publish), then connect'
        : 'only the handle\'s own key binds an account to it' }, 403);
    }
    if (kind === 'stop') return c.json(await stop(ctx, handle));
    const r = await connect(ctx, handle, back!);
    if ('error' in r) return c.json({ error: r.error, note: r.note }, r.status);
    ctx.log.info({ handle, ready: r.ready }, 'connect: the maker goes to Stripe');
    return c.json(r);
  });

  return app;
}
