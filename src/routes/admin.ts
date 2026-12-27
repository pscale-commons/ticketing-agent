// Admin routes — operator-only, gated by ADMIN_TOKEN bearer auth.
//
// M3 landed read + rate-limit endpoints.
// M5 lands /refund/:id — Stripe refund + grain revoke + row update.
// M6 will add gift/manual mark-paid endpoints.
//
// All admin routes require: `Authorization: Bearer <ADMIN_TOKEN>`.

import { Hono } from 'hono';
import type { Context } from 'hono';
import { randomUUID } from 'node:crypto';
import type { AppContext } from '../types.js';
import type { PurchaseRow } from '../lib/db.js';
import * as rateLimit from '../lib/rate-limit.js';
import { issueGrain, issueForPayment, directOf, noted } from '../lib/issuance.js';
import { inBuyersTurn, inTurn, turnOf } from '../lib/owed.js';
import { takeBack } from '../lib/refund.js';

function nowIso(now: Date): string {
  return now.toISOString().replace(/\.\d+Z$/, 'Z');
}

export function adminRoutes(ctx: AppContext): Hono {
  const app = new Hono();

  app.use('*', async (c, next) => {
    const auth = c.req.header('authorization') ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : null;
    if (token !== ctx.env.ADMIN_TOKEN) {
      return c.json({ error: 'unauthorized' }, 401);
    }
    return next();
  });

  app.get('/purchases', (c) => {
    const status = c.req.query('status');
    const limit = Math.min(Number(c.req.query('limit') ?? '50'), 500);
    const rows = (
      status
        ? ctx.db
            .prepare('SELECT * FROM purchases WHERE status = ? ORDER BY created_at DESC LIMIT ?')
            .all(status, limit)
        : ctx.db.prepare('SELECT * FROM purchases ORDER BY created_at DESC LIMIT ?').all(limit)
    ) as PurchaseRow[];
    return c.json({ purchases: rows });
  });

  app.get('/purchases/:id', (c) => {
    const row = ctx.db
      .prepare('SELECT * FROM purchases WHERE id = ?')
      .get(c.req.param('id')) as PurchaseRow | undefined;
    if (!row) return c.json({ error: 'not_found' }, 404);
    const owed = ctx.db.prepare('SELECT what, since, next_at, tries FROM owed WHERE purchase_id = ?').all(row.id);
    return c.json({ ...row, owed });
  });

  app.get('/rate-limit/:product_id', (c) => {
    const product = ctx.config.products.find((p) => p.id === c.req.param('product_id'));
    if (!product) return c.json({ error: 'unknown_product' }, 404);
    const decision = rateLimit.check(ctx.db, product);
    return c.json({ product_id: product.id, rate_limit: product.rate_limit ?? null, decision });
  });

  // POST /admin/refund/:id — give back a payment this machine took.
  //
  //   * Stripe refund first (on the maker's own account for a direct sale, the
  //     beach's fee given back with it); refused there, nothing else is touched.
  //   * Then what the refund calls for (lib/refund.ts): the grain revoked
  //     ([ticket-revoked at=... reason=...], which the verifier picks up on its
  //     next tick) and, for a product with a shore_ledger, the sale's line again
  //     with a minus sum. Either one the beach cannot take now is named in
  //     `owed` and tried again each round; the refund stands meanwhile.
  //   * `rate_limited` and `failed` were paid and got no ticket: the money alone.
  //
  // Body (optional): { "reason": "<short>" } — appears in the [ticket-revoked] envelope.
  app.post('/refund/:id', (c) => inBuyersTurn(ctx, c.req.param('id'), async () => {
    const purchase_id = c.req.param('id');
    const row = ctx.db
      .prepare('SELECT * FROM purchases WHERE id = ?')
      .get(purchase_id) as PurchaseRow | undefined;
    if (!row) return c.json({ error: 'not_found' }, 404);
    if (row.status !== 'paid' && row.status !== 'rate_limited' && row.status !== 'failed') {
      return c.json({ error: 'cannot_refund', status: row.status }, 400);
    }

    const body = (await c.req.json().catch(() => ({}))) as { reason?: unknown };
    const reason = typeof body.reason === 'string' && body.reason.length > 0 ? body.reason : 'admin-refund';
    if (/\s/.test(reason)) {
      return c.json({ error: 'reason_must_not_contain_whitespace' }, 400);
    }

    let refund_id: string | null = null;
    if (row.driver === 'stripe') {
      if (!ctx.stripeDriver) {
        return c.json({ error: 'stripe_not_configured' }, 500);
      }
      if (!row.driver_ref) {
        return c.json({ error: 'no_driver_ref_on_purchase' }, 500);
      }
      try {
        // a direct sale is refunded on the maker's own account, where it was made
        const direct = directOf(row);
        const result = await ctx.stripeDriver.createRefund({ driver_ref: row.driver_ref, reason, ...(direct ? { account: direct.account } : {}) });
        refund_id = result.refund_id;
      } catch (err) {
        ctx.log.error(
          { purchase_id, err: (err as Error).message },
          'admin/refund: stripe refund failed',
        );
        return c.json({ error: 'stripe_refund_failed' }, 502);
      }
    }

    const done = await takeBack(ctx, row, {
      reason,
      note: `refunded via /admin/refund: ${reason}` + (refund_id ? ` (stripe ${refund_id})` : ''),
      fee_back: true,
    });
    return c.json({ ok: true, purchase_id, refund_id, pair_id: row.grain_pair_id, ...done });
  }));

  // POST /admin/invoice — raise a Stripe invoice for an invoice-priced
  // product. Body: { product_id, buyer_agent_id, email, name?, amount_cents,
  // description, send? }. amount_cents is in the currency's minor unit
  // (pence for gbp). send=false (the default) leaves a draft to review and
  // send from the Stripe dashboard; send=true finalises and emails it. The
  // grain is issued when Stripe reports the invoice paid (invoice.paid).
  app.post('/invoice', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const product = ctx.config.products.find((p) => p.id === body.product_id);
    if (!product) return c.json({ error: 'unknown_product' }, 404);
    if (product.price.driver !== 'invoice') return c.json({ error: 'not_an_invoice_product' }, 400);
    const buyer_agent_id = body.buyer_agent_id;
    const email = body.email;
    const amount_cents = body.amount_cents;
    const description = body.description;
    if (typeof buyer_agent_id !== 'string' || !/^[a-zA-Z0-9_:.\-]{2,128}$/.test(buyer_agent_id)) {
      return c.json({ error: 'invalid_buyer_agent_id' }, 400);
    }
    if (typeof email !== 'string' || !/^[^@\s]+@[^@\s]+$/.test(email)) return c.json({ error: 'invalid_email' }, 400);
    if (typeof amount_cents !== 'number' || !Number.isInteger(amount_cents) || amount_cents <= 0) {
      return c.json({ error: 'invalid_amount_cents' }, 400);
    }
    if (typeof description !== 'string' || description.length === 0) return c.json({ error: 'missing_description' }, 400);
    if (!ctx.stripeDriver?.createInvoice) return c.json({ error: 'stripe_not_configured' }, 500);

    const purchase_id = randomUUID();
    let result;
    try {
      result = await ctx.stripeDriver.createInvoice({
        purchase_id,
        product,
        buyer_agent_id,
        email,
        ...(typeof body.name === 'string' && body.name ? { name: body.name } : {}),
        amount_cents,
        description,
        send: body.send === true,
      });
    } catch (err) {
      ctx.log.error({ err: (err as Error).message, product_id: product.id }, 'admin/invoice: stripe invoice failed');
      return c.json({ error: 'invoice_creation_failed', reason: (err as Error).message }, 502);
    }
    ctx.db
      .prepare(
        `INSERT INTO purchases (id, product_id, buyer_agent_id, status, driver, driver_ref, created_at, amount_cents, currency, notes)
         VALUES (?, ?, ?, 'pending', 'stripe', ?, ?, ?, ?, ?)`,
      )
      .run(
        purchase_id,
        product.id,
        buyer_agent_id,
        result.driver_ref,
        new Date().toISOString(),
        amount_cents,
        product.price.currency,
        `invoice: ${description}`,
      );
    ctx.log.info({ purchase_id, product_id: product.id, buyer_agent_id, driver_ref: result.driver_ref }, 'admin/invoice: raised');
    return c.json({ ok: true, purchase_id, invoice: result.driver_ref, sent: body.send === true, hosted_url: result.hosted_url });
  });

  // POST /admin/reissue/:id — write the ticket for a purchase whose payment
  // was taken but whose grain never landed (status 'failed': bsp-mcp or the
  // beach could not be reached at the moment of payment). Re-runs the same
  // issuance; on success the row is marked paid. :id is the purchase id, or
  // the Stripe invoice (in_…) or checkout session (cs_…) — and when the
  // machine holds no row for it at all, the sale is read back from Stripe,
  // which is its record. The rounds do the same by themselves, a minute after
  // the failure and on from there; this does it now. Body (optional): { notes }.
  app.post('/reissue/:id', async (c) => {
    const ref = c.req.param('id');
    const known = (ctx.db.prepare('SELECT id FROM purchases WHERE id = ?').get(ref) ??
      ctx.db.prepare("SELECT id FROM purchases WHERE driver = 'stripe' AND driver_ref = ?").get(ref)) as { id: string } | undefined;
    return known ? inBuyersTurn(ctx, known.id, () => reissue(c, known.id)) : reissueFromStripe(c, ref);
  });

  async function reissue(c: Context, purchase_id: string): Promise<Response> {
    const row = ctx.db.prepare('SELECT * FROM purchases WHERE id = ?').get(purchase_id) as PurchaseRow;
    if (row.status === 'paid') return c.json({ ok: true, idempotent: true, purchase_id, pair_id: row.grain_pair_id });
    if (row.status !== 'failed') return c.json({ error: 'not_a_failed_purchase', status: row.status }, 400);
    const product = ctx.config.products.find((p) => p.id === row.product_id);
    if (!product) return c.json({ error: 'unknown_product' }, 400);

    const body = (await c.req.json().catch(() => ({}))) as { notes?: unknown };
    const note =
      `reissued ${nowIso(new Date())} after: ${row.notes ?? 'failed'}` +
      (typeof body.notes === 'string' && body.notes ? ` — ${body.notes}` : '');
    ctx.db.prepare('UPDATE purchases SET notes = ? WHERE id = ?').run(noted(row.notes, note), purchase_id);
    const fresh = ctx.db.prepare('SELECT * FROM purchases WHERE id = ?').get(purchase_id) as PurchaseRow;

    // an older failure kept no sum, and Stripe is the record of it: a sale is never written for nothing
    let sum: { amount_cents: number; currency: string } | undefined;
    if (row.driver === 'stripe' && row.amount_cents === null && row.driver_ref && ctx.stripeDriver?.lookupPaid) {
      const found = await ctx.stripeDriver.lookupPaid(row.driver_ref, directOf(row)?.account).catch(() => null);
      if (!found?.paid) return c.json({ error: 'stripe_lookup_failed', note: 'what was paid is not known here, and Stripe did not say it was paid' }, 502);
      sum = { amount_cents: found.amount_cents, currency: found.currency };
    }
    const result = await issueGrain({ ctx, purchase: fresh, product, ...sum });
    if (!result.ok) return c.json({ error: 'grain_issuance_failed', reason: result.reason }, 502);
    ctx.log.info({ purchase_id, product_id: product.id, pair_id: result.pair_id }, 'admin/reissue: ticket written');
    return c.json({ ok: true, purchase_id, pair_id: result.pair_id, issuer_side: result.issuer_side });
  }

  async function reissueFromStripe(c: Context, ref: string): Promise<Response> {
    if (!/^(in|cs)_/.test(ref) || !ctx.stripeDriver?.lookupPaid) return c.json({ error: 'not_found' }, 404);
    let found;
    try {
      found = await ctx.stripeDriver.lookupPaid(ref);
    } catch (err) {
      ctx.log.error({ ref, err: (err as Error).message }, 'admin/reissue: stripe lookup failed');
      return c.json({ error: 'stripe_lookup_failed', reason: (err as Error).message }, 502);
    }
    if (!found) return c.json({ error: 'not_found' }, 404);
    if (!found.paid) return c.json({ error: 'not_paid' }, 400);
    const buyer_agent_id = found.buyer_agent_id;
    if (!buyer_agent_id) return c.json({ error: 'no_beach_handle' }, 400);
    const body = (await c.req.json().catch(() => ({}))) as { notes?: unknown };
    const r = await inTurn(turnOf(buyer_agent_id), () => issueForPayment(ctx, {
      ...(found.purchase_id ? { purchase_id: found.purchase_id } : {}),
      driver_ref: ref,
      product_id: found.product_id,
      buyer_agent_id,
      amount_cents: found.amount_cents,
      currency: found.currency,
      note: `reissued ${nowIso(new Date())} from Stripe ${ref}` +
        (typeof body.notes === 'string' && body.notes ? ` — ${body.notes}` : ''),
    }));
    if ('ignored' in r) return c.json({ error: r.ignored }, 400);
    if ('error' in r) return c.json(r, 502);
    ctx.log.info({ ref, purchase_id: r.purchase_id, pair_id: r.pair_id }, 'admin/reissue: ticket written from Stripe');
    return c.json(r);
  }

  // POST /admin/mark-paid/:id — operator confirms a manual (bank transfer)
  // payment and the agent issues the grain. Body (optional): { "notes": "..." }.
  app.post('/mark-paid/:id', (c) => inBuyersTurn(ctx, c.req.param('id'), async () => {
    const purchase_id = c.req.param('id');
    const row = ctx.db
      .prepare('SELECT * FROM purchases WHERE id = ?')
      .get(purchase_id) as PurchaseRow | undefined;
    if (!row) return c.json({ error: 'not_found' }, 404);
    if (row.driver !== 'manual') return c.json({ error: 'not_a_manual_purchase', driver: row.driver }, 400);
    if (row.status === 'paid') return c.json({ ok: true, idempotent: true, purchase_id });
    if (row.status !== 'pending') return c.json({ error: 'cannot_mark_paid', status: row.status }, 400);

    const product = ctx.config.products.find((p) => p.id === row.product_id);
    if (!product) return c.json({ error: 'unknown_product' }, 500);

    const decision = rateLimit.check(ctx.db, product);
    if (!decision.allowed) {
      ctx.db
        .prepare("UPDATE purchases SET status = 'rate_limited', notes = ? WHERE id = ?")
        .run(
          `rate-limit cap-hit at mark-paid: ${decision.reason} (cap=${decision.cap}, hour=${decision.hour_count}, day=${decision.day_count})`,
          purchase_id,
        );
      ctx.log.error(
        { purchase_id, product_id: product.id, reason: decision.reason },
        'mark-paid: cap hit; payment received but no grain issued — operator must reconcile',
      );
      return c.json({ error: 'rate_limited', reason: decision.reason }, 429);
    }

    const body = (await c.req.json().catch(() => ({}))) as { notes?: unknown };
    if (typeof body.notes === 'string' && body.notes.length > 0) {
      ctx.db.prepare('UPDATE purchases SET notes = ? WHERE id = ?').run(body.notes, purchase_id);
    }
    const fresh = ctx.db.prepare('SELECT * FROM purchases WHERE id = ?').get(purchase_id) as PurchaseRow;

    const result = await issueGrain({ ctx, purchase: fresh, product });
    if (!result.ok) {
      return c.json({ error: 'grain_issuance_failed', reason: result.reason }, 502);
    }
    return c.json({ ok: true, purchase_id, pair_id: result.pair_id, issuer_side: result.issuer_side });
  }));

  return app;
}
