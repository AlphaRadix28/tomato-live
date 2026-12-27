import type { FastifyInstance } from 'fastify'
import type { Pool, PoolClient } from 'pg'
import { requireOwner, requireRole, type auth } from './auth.ts'

type Point = { lat: number, lng: number }

export function locations(app: FastifyInstance, pool: Pool, jwt: ReturnType<typeof auth>) {
  app.post<{ Params: { id: string }, Body: Point }>('/api/riders/:id/location', {
    schema: {
      summary: 'Report your current position every five seconds',
      description: 'A rider goes offline 60 seconds after the latest server timestamp.',
      security: [{ bearer: [] }],
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } },
      body: {
        type: 'object', additionalProperties: false, required: ['lat', 'lng'],
        properties: {
          lat: { type: 'number', minimum: -90, maximum: 90 },
          lng: { type: 'number', minimum: -180, maximum: 180 }
        }
      },
      response: { 200: { type: 'object', required: ['seen_at'],
        properties: { seen_at: { type: 'string', format: 'date-time' } } } }
    }
  }, async request => {
    const actor = await jwt.authenticate(request)
    requireRole(actor, 'rider')
    requireOwner(actor, request.params.id)
    const { lat, lng } = request.body
    const { rows } = await pool.query(`
      INSERT INTO rider_locations(rider_id, point)
      VALUES ($1, ST_SetSRID(ST_MakePoint($2,$3),4326)::geography)
      ON CONFLICT (rider_id) DO UPDATE
        SET point=excluded.point, seen_at=excluded.seen_at, revision=rider_locations.revision+1
        WHERE excluded.seen_at >= rider_locations.seen_at
      RETURNING seen_at`, [actor.id, lng, lat])
    // A newer ping may have won while this statement waited for the row lock.
    if (rows.length) return rows[0]
    const current = await pool.query('SELECT seen_at FROM rider_locations WHERE rider_id=$1', [actor.id])
    return current.rows[0]
  })
}

// Inside a worker transaction the chosen slot stays locked until offer creation commits.
export async function nearestRider(db: Pool | PoolClient, pickup: Point, radiusMetres = 5000, orderId?: string) {
  const result = await db.query<{ rider_id: string, slot_no: number, distance_m: number }>(`
    WITH pickup AS (SELECT ST_SetSRID(ST_MakePoint($1,$2),4326)::geography AS origin)
    SELECT l.rider_id, slot.slot_no, l.point <-> origin AS distance_m
    FROM online_rider_locations l JOIN actors a ON a.id=l.rider_id
    JOIN rider_slots slot ON slot.rider_id=l.rider_id CROSS JOIN pickup
    WHERE a.enabled AND a.role='rider'
      AND ST_DWithin(l.point, origin, $3, false)
      AND (SELECT count(*) FROM rider_slots s WHERE s.rider_id=l.rider_id)
        > (SELECT count(*) FROM orders o WHERE o.rider_id=l.rider_id AND o.status IN ('READY','PICKED_UP'))
      AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.rider_id=l.rider_id
        AND f.slot_no=slot.slot_no AND f.state IN ('PENDING','ASSIGNED'))
      AND NOT EXISTS (SELECT 1 FROM offers f JOIN dispatch_jobs j USING(order_id)
        WHERE f.order_id=$4 AND f.rider_id=l.rider_id AND f.created_at>=j.round_started_at
          AND f.state IN ('EXPIRED','REVOKED'))
    ORDER BY distance_m, l.rider_id, slot.slot_no
    LIMIT 1 FOR UPDATE OF slot SKIP LOCKED`, [pickup.lng, pickup.lat, radiusMetres, orderId])
  return result.rows[0] ?? null
}
