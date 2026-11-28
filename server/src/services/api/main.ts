import { Router } from '../../lib/http.ts';
import { bootstrap } from '../../lib/runtime.ts';
import { gauge } from '../../lib/telemetry.ts';
import { adminRoutes } from './admin.ts';
import { arcadeRoutes } from './arcade.ts';
import { authRoutes } from './auth.ts';
import { bettingRoutes } from './betting.ts';
import { catalogRoutes } from './catalog.ts';
import { authenticate, rateLimit, type Deps } from './context.ts';
import { meRoutes } from './me.ts';
import { raceRoutes } from './races.ts';

export function buildRouter(deps: Deps): Router {
  const router = new Router()
    .use(async (ctx) => authenticate(ctx))
    .use(async (ctx) => {
      if (ctx.method === 'GET' && ctx.url.pathname !== '/healthz') await rateLimit(ctx, deps, 'read');
    });
  router.get('/healthz', async () => {
    await deps.pool.query('SELECT 1');
    return { ok: true };
  });
  const groups = [authRoutes, raceRoutes, bettingRoutes, meRoutes, catalogRoutes, adminRoutes, arcadeRoutes];
  for (const routes of groups) routes(router, deps);
  return router;
}

export async function start(): Promise<void> {
  const runtime = await bootstrap('api', { outbox: ['betting', 'admin'], health: false });
  runtime.serve(buildRouter({ pool: runtime.pool, redis: runtime.redis, producer: runtime.producer }), 3000);
  gauge('ars.dlq.open', 'Dead-lettered messages not yet replayed', '', async () => {
    const { rows } = await runtime.pool.query(
      'SELECT consumer, count(*)::int AS n FROM admin.dlq WHERE replayed_at IS NULL GROUP BY consumer',
    );
    return rows.length
      ? rows.map((row) => ({ value: row.n, attributes: { consumer_group: row.consumer } }))
      : [{ value: 0, attributes: { consumer_group: 'none' } }];
  });
}
