import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Pool } from 'pg'
import { ApiError, requireOwner, requireRole, type auth } from './auth.ts'
import { pairStops } from './routes.ts'
import { transaction } from './db.ts'
import { dispatchEvent } from './dispatch.ts'
import { orderOutput, readOrder } from './orders.ts'

const id = { type: 'string', format: 'uuid' }
const security = [{ bearer: [] }]
const path = '/api/riders/:id/offers'

export function offers(app: FastifyInstance, pool: Pool, jwt: ReturnType<typeof auth>) {
  async function authorize(request: FastifyRequest, riderId: string) {
    const actor = await jwt.authenticate(request)
    requireRole(actor, 'rider')
    requireOwner(actor, riderId)
  }

  app.get<{ Params: {id:string} }>(path, {
    schema: { summary: 'List your unexpired offers', security,
      params: { type: 'object', required: ['id'], properties: { id } },
      response: { 200: { type: 'object', required: ['offers'], properties: {
        offers: { type: 'array', items: { type: 'object', required: ['offer_id','order_id'],
          properties: { offer_id: id, order_id: id } } }
      } } }
    }
  }, async request => {
    const { id } = request.params
    await authorize(request,id)
    const { rows } = await pool.query(`SELECT id AS offer_id,order_id FROM offers
      WHERE rider_id=$1 AND state='PENDING' AND expires_at>clock_timestamp() ORDER BY expires_at`, [id])
    return { offers: rows }
  })

  app.post<{ Params: {id:string,offerId:string} }>(path+'/:offerId/accept', {
    schema: { summary: 'Accept a pending offer within 30 seconds', security,
      params: { type: 'object', required: ['id','offerId'], properties: { id, offerId: id } },
      response: { 200: orderOutput }
    }
  }, async request => {
    const { id, offerId } = request.params
    await authorize(request,id)
    const result = await transaction(pool, async db => {
      const { rows: [owned] } = await db.query(
        'SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2', [offerId,id])
      if (!owned) throw new ApiError(404,'NOT_FOUND','Offer not found')
      const batch = process.env.ENABLE_BATCHING==='true'
      if (batch) await db.query('SELECT pg_advisory_xact_lock(82,hashtext($1))',[id])
      const order = await readOrder(db,owned.order_id,true)
      const { rows: [offer] } = await db.query('SELECT state FROM offers WHERE id=$1',[offerId])
      if (offer.state === 'ASSIGNED' && order.rider_id === id) return order
      if (offer.state === 'EXPIRED') throw new ApiError(409,'OFFER_EXPIRED','Offer expired')
      if (offer.state !== 'PENDING' || order.status !== 'READY' || order.rider_id)
        throw new ApiError(409,'OFFER_CLOSED','Offer no longer available')

      // Decide once, after lock acquisition. A delayed worker cannot extend the deadline.
      const { rows: [decision] } = await db.query(`
        WITH instant AS MATERIALIZED (SELECT clock_timestamp() AS t),
        verdict AS (
          SELECT t, CASE WHEN t>=expires_at THEN 'EXPIRED'
            WHEN EXISTS (SELECT 1 FROM rider_locations WHERE rider_id=$2
              AND seen_at>t-interval '60 seconds') THEN 'ASSIGNED'
            ELSE 'REVOKED' END AS outcome FROM instant,offers WHERE id=$1
        )
        UPDATE offers SET state=outcome, accepted_at=CASE WHEN outcome='ASSIGNED' THEN t END,
          closed_at=CASE WHEN outcome<>'ASSIGNED' THEN t END
        FROM verdict WHERE id=$1 AND state='PENDING' RETURNING state`,[offerId,id])
      if (decision.state !== 'ASSIGNED') {
        await db.query('UPDATE dispatch_jobs SET due_at=clock_timestamp() WHERE order_id=$1',[order.id])
        await dispatchEvent(db,order.id,'OFFER_'+decision.state,id)
        return decision.state === 'EXPIRED'
          ? new ApiError(409,'OFFER_EXPIRED','Offer expired')
          : new ApiError(409,'RIDER_OFFLINE','Send a fresh location before accepting offers')
      }
      await db.query('UPDATE orders SET rider_id=$2 WHERE id=$1',[order.id,id])
      await db.query('DELETE FROM dispatch_jobs WHERE order_id=$1',[order.id])
      if (batch) await pairStops(db,order.id)
      await dispatchEvent(db,order.id,'ASSIGNED',id)
      return { ...order, rider_id:id }
    })
    // Commit expiry and requeue before sending the conflict.
    if (result instanceof ApiError) throw result
    return result
  })
}
