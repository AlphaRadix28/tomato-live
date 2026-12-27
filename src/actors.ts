import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { requireOwner, requireRole, type Actor, type auth } from './auth.ts'

type Input = {
  riders: number, restaurants: number, customers: number,
  rider_capacity: number, near: { lat: number, lng: number }
}
const count = { type: 'integer', minimum: 0, maximum: 1000 }
const input = {
  type: 'object', additionalProperties: false,
  required: ['riders', 'restaurants', 'customers', 'near', 'rider_capacity'],
  properties: {
    riders: count, restaurants: count, customers: count,
    rider_capacity: { type: 'integer', minimum: 1, maximum: 10 },
    near: {
      type: 'object', additionalProperties: false, required: ['lat', 'lng'],
      properties: {
        lat: { type: 'number', minimum: -90, maximum: 90 },
        lng: { type: 'number', minimum: -180, maximum: 180 }
      }
    }
  }
}
const id = { type: 'string', format: 'uuid' }
const token = { type: 'string' }
const capacity = { type: 'integer' }
const credentials = { type: 'array', items: {
  type: 'object', required: ['id', 'token'], properties: { id, token }
} }
const security = [{ bearer: [] }]

export function actors(app: FastifyInstance, pool: Pool, jwt: ReturnType<typeof auth>, enableEval: boolean) {
  app.get('/api/me', {
    schema: { summary: 'Read authenticated identity', security }
  }, request => jwt.authenticate(request))

  app.get<{ Params: { id: string } }>('/api/riders/:id', {
    schema: { summary: 'Read your own rider capacity', security, params: {
      type: 'object', required: ['id'], properties: { id }
    } }
  }, async request => {
    const actor = await jwt.authenticate(request)
    requireRole(actor, 'rider')
    requireOwner(actor, request.params.id)
    const result = await pool.query(`SELECT count(*)::int AS capacity,
      EXISTS (SELECT 1 FROM online_rider_locations WHERE rider_id=$1) AS online
      FROM rider_slots WHERE rider_id=$1`, [actor.id])
    return { id: actor.id, ...result.rows[0] }
  })

  if (!enableEval) return
  app.post<{ Body: Input }>('/api/eval/actors', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    schema: {
      summary: 'Create synthetic actors with two-hour tokens', body: input,
      response: { 200: {
        type: 'object', required: ['riders', 'restaurants', 'customers'],
        properties: {
          riders: { type: 'array', items: {
            type: 'object', required: ['id', 'token', 'capacity'], properties: { id, token, capacity }
          } },
          restaurants: credentials, customers: credentials
        }
      } }
    }
  }, async (request, reply) => {
    const { riders, restaurants, customers, rider_capacity, near } = request.body
    // One statement creates all related rows or rolls back as a unit.
    const { rows } = await pool.query<Actor>(`
      WITH created AS (
        INSERT INTO actors(role)
        SELECT 'rider' FROM generate_series(1,$1::int)
        UNION ALL SELECT 'restaurant' FROM generate_series(1,$2::int)
        UNION ALL SELECT 'customer' FROM generate_series(1,$3::int)
        RETURNING id, role
      ), slots AS (
        INSERT INTO rider_slots
        SELECT id, n FROM created CROSS JOIN generate_series(1,$4::int) n WHERE role='rider'
      ), stores AS (
        INSERT INTO restaurants
        SELECT id, ST_SetSRID(ST_MakePoint($5,$6),4326)::geography
        FROM created WHERE role='restaurant' RETURNING id
      ), meals AS (
        INSERT INTO menu(restaurant_id, sku, unit_price) SELECT id, 'meal', 24900 FROM stores
      )
      SELECT * FROM created`, [riders, restaurants, customers, rider_capacity, near.lng, near.lat])
    const result = { riders: [] as {id:string, token:string, capacity:number}[],
      restaurants: [] as {id:string, token:string}[], customers: [] as {id:string, token:string}[] }
    for (const actor of rows) {
      const item = { id: actor.id, token: await jwt.sign(actor) }
      if (actor.role === 'rider') result.riders.push({ ...item, capacity: rider_capacity })
      if (actor.role === 'restaurant') result.restaurants.push(item)
      if (actor.role === 'customer') result.customers.push(item)
    }
    reply.header('Cache-Control', 'no-store')
    return result
  })
}
