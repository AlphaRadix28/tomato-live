import { randomUUID } from 'node:crypto'
import Fastify from 'fastify'
import swagger from '@fastify/swagger'
import swaggerUI from '@fastify/swagger-ui'
import rateLimit from '@fastify/rate-limit'
import type { Pool } from 'pg'
import { ApiError, auth, requireRole } from './auth.ts'
import { actors } from './actors.ts'
import { orders } from './orders.ts'
import { payments } from './payments.ts'
import { locations } from './locations.ts'
import { offers } from './offers.ts'
import { tracking } from './tracking.ts'
import { dashboard } from './dashboard.ts'
import { support } from './support.ts'

export async function buildApp(pool: Pool, enableEval = false) {
  const jwt = auth(pool)
  const app = Fastify({
    genReqId: () => randomUUID(), bodyLimit: 65536,
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } }
  })
  app.addHook('onRequest', async (request, reply) => {
    reply.header('X-Request-Id', request.id)
    if (request.url.startsWith('/api/')) reply.header('Cache-Control','private, no-store')
  })
  app.setErrorHandler((error: Error & { statusCode?: number, code?: string }, request, reply) => {
    const status = error.statusCode ?? 500
    let code = 'INVALID_REQUEST'
    let message = 'Check the request body and parameters'
    if (error instanceof ApiError) {
      code = error.code
      message = error.message
    } else if (status === 429) {
      code = 'RATE_LIMITED'
      message = 'Too many requests'
    } else if (status >= 500) {
      console.error(request.id, error.name, error.code)
      code = 'INTERNAL_ERROR'
      message = 'Request failed'
    }
    reply.code(status).send({ error: { code, message, request_id: request.id } })
  })
  app.setNotFoundHandler(async () => { throw new ApiError(404, 'NOT_FOUND', 'Resource not found') })
  app.addHook('onRoute', route => {
    if (!route.schema?.security || route.method==='HEAD') return
    const max = route.url.endsWith('/ask') ? 20 : route.url.endsWith('/location') ? 90
      : route.url.endsWith('/offers') ? 180 : 1200
    route.config = { ...route.config, rateLimit: { max, timeWindow:'1 minute',
      keyGenerator: async request => (await jwt.authenticate(request)).id } }
  })
  await app.register(rateLimit, { global: false, cache: 10000 })
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: { title: 'Tomato Live', version: '0.8.0',
        description: 'Customers can track their delivery and ask about progress or delays. Rider positions refresh every five seconds. Offers expire after 30 seconds.' },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } }
    }
  })
  await app.register(swaggerUI, {
    routePrefix: '/docs',
    uiConfig: { validatorUrl: null, defaultModelsExpandDepth: -1 },
    theme: { css: [{ filename: 'tomato.css', content: `
      .swagger-ui .topbar{display:none} body{background:#f8f7f2}
      .swagger-ui .info .title,.swagger-ui .opblock-tag{color:#22251c}
      .swagger-ui .opblock.opblock-get{border-color:#bd351b;background:#fff5ef}
      .swagger-ui .opblock.opblock-get .opblock-summary-method{background:#bd351b}
      .swagger-ui .opblock.opblock-get .opblock-summary{border-color:#bd351b}
      .swagger-ui .opblock.opblock-post .opblock-summary-method{background:#396034}
      .swagger-ui .link,.swagger-ui .info a{color:#ad3119}
    ` }] }
  })
  dashboard(app,pool,jwt)
  app.get('/openapi.json', { schema: { hide: true } }, async () => app.swagger())
  app.get('/health/live', async () => ({ status: 'ok' }))
  app.get('/health/ready', async () => {
    try {
      const result = await pool.query("SELECT postgis_version() FROM worker_health WHERE last_poll > statement_timestamp() - interval '20 seconds'")
      if (result.rowCount) return { status: 'ready' }
    } catch { /* Hide database details from public probes. */ }
    throw new ApiError(503, 'NOT_READY', 'Database or dispatch worker unavailable')
  })
  app.get('/api/admin/dispatch-health', {
    schema: {summary:'Dispatch failures awaiting retry', security:[{bearer:[]}]}
  }, async request => {
    const actor=await jwt.authenticate(request)
    requireRole(actor,'admin')
    const {rows:[health]}=await pool.query(`
      SELECT count(*)::int AS failing_jobs,
        count(*) FILTER (WHERE failure_count >= 2)::int AS repeatedly_failing_jobs,
        COALESCE(floor(extract(epoch FROM clock_timestamp()-min(first_failed_at))),0)::int AS oldest_failure_seconds,
        COALESCE(max(failure_count),0)::int AS max_failures
      FROM dispatch_jobs WHERE first_failed_at IS NOT NULL`)
    return health
  })
  actors(app, pool, jwt, enableEval)
  locations(app, pool, jwt)
  offers(app, pool, jwt)
  tracking(app, pool, jwt)
  support(app, pool, jwt)
  orders(app, pool, jwt)
  await payments(app, pool)
  return app
}
