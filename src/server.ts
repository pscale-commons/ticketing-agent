import { Hono } from 'hono';
import type { Env, Logger, AppContext } from './types.js';
import { catalogueRoutes } from './routes/catalogue.js';
import { purchaseRoutes } from './routes/purchase.js';
import { webhookRoutes } from './routes/webhook.js';
import { adminRoutes } from './routes/admin.js';
import { connectRoutes } from './routes/connect.js';
import { owedCount } from './lib/owed.js';

export function createApp(ctx: AppContext): Hono {
  const app = new Hono();

  // Beside who it is, what an operator would ask of it: the shore's ledgers it
  // holds, how much it still owes the beach, and when it last read what
  // Stripe has given back (null: not yet, or it cannot).
  app.get('/health', (c) =>
    c.json({
      status: 'ok',
      agent_id: ctx.config.agent.id,
      products: ctx.config.products.length,
      version: '0.1.0',
      ledgers: ctx.config.products.flatMap((p) => (p.shore_ledger && ctx.live.own.has(p.shore_ledger) ? [p.shore_ledger] : [])),
      owed: owedCount(ctx),
      refunds_read: ctx.live.refunds_read,
    }),
  );

  app.route('/', catalogueRoutes(ctx));
  app.route('/', purchaseRoutes(ctx));
  app.route('/', webhookRoutes(ctx));
  app.route('/', connectRoutes(ctx));
  app.route('/admin', adminRoutes(ctx));

  app.notFound((c) => c.json({ error: 'not_found' }, 404));

  app.onError((err, c) => {
    ctx.log.error({ err: err.message, stack: err.stack }, 'unhandled error');
    return c.json({ error: 'internal_error' }, 500);
  });

  return app;
}

export type { Env, Logger, AppContext };
