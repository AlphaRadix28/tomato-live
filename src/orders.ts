import { createHash } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { Pool, PoolClient } from 'pg'
import { ApiError, requireRole, type Actor, type auth } from './auth.ts'
import { transaction } from './db.ts'

const states = ['PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED'] as const
type Status = typeof states[number]
type Order = {
  id: string, status: Status, total: number, rider_id: string | null, paid: boolean,
  customer_id: string, restaurant_id: string, version: number
}
type Input = {
  restaurant_id: string, items: { sku: string, quantity: number }[],
  delivery_location: { lat: number, lng: number }
}
const id = { type: 'string', format: 'uuid' }
const params = { type: 'object', required: ['id'], properties: { id } }
const security = [{ bearer: [] }]
export const orderOutput = {
  type: 'object', required: ['id','status','total','paid','rider_id'],
  properties: { id, status: { type: 'string', enum: states }, total: { type: 'integer' },
    paid: { type: 'boolean' }, rider_id: { anyOf: [id, { type: 'null' }] } }
}
const input = {
  type: 'object', additionalProperties: false, required: ['restaurant_id','delivery_location','items'],
  properties: {
    restaurant_id: id,
    delivery_location: {
      type: 'object', additionalProperties: false, required: ['lat','lng'],
      properties: { lat: { type: 'number', minimum: -90, maximum: 90 },
        lng: { type: 'number', minimum: -180, maximum: 180 } }
    },
    items: { type: 'array', minItems: 1, maxItems: 50, items: {
      type: 'object', additionalProperties: false, required: ['sku','quantity'],
      properties: { sku: { type: 'string', minLength: 1, maxLength: 80, pattern: '^[^\\x00]+$', examples: ['meal'] },
        quantity: { type: 'integer', minimum: 1, maximum: 99 } }
    } }
  }
}

export async function readOrder(db: Pool | PoolClient, orderId: string, lock = false) {
  const { rows } = await db.query<Order>(`
    SELECT id, status, total, rider_id, customer_id, restaurant_id, version, paid_at IS NOT NULL AS paid
    FROM orders WHERE id=$1 ${lock ? 'FOR UPDATE' : ''}`, [orderId])
  if (!rows[0]) throw new ApiError(404, 'NOT_FOUND', 'Order not found')
  return rows[0]
}

export async function recordEvent(db: PoolClient, orderId: string, version: number,
  event: string, actorId: string | null, reason?: string) {
  await db.query('INSERT INTO order_events(order_id,version,event_type,actor_id,reason) VALUES ($1,$2,$3,$4,$5)',
    [orderId, version, event, actorId, reason])
}

async function create(db: PoolClient, customer: string, key: string, body: Input) {
  const restaurant = body.restaurant_id.toLowerCase()
  const { lat, lng } = body.delivery_location
  const items = body.items.map(({ sku, quantity }) => ({ sku, quantity }))
  const hash = createHash('sha256').update(JSON.stringify([restaurant, lat, lng, items])).digest('hex')
  // Serialize identical retries before looking up mutable menu prices.
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', [customer, key])
  const { rows: [prior] } = await db.query(
    'SELECT id,total,request_hash FROM orders WHERE customer_id=$1 AND creation_key=$2', [customer, key])
  if (prior) {
    if (prior.request_hash !== hash) throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', 'Key already used with different input')
    return { id: prior.id, total: prior.total, status: 'PLACED', paid: false, rider_id: null }
  }
  const kitchen = await db.query(
    "SELECT 1 FROM actors WHERE id=$1 AND role='restaurant' AND enabled FOR SHARE",[restaurant])
  if (!kitchen.rowCount) throw new ApiError(404,'NOT_FOUND','Restaurant unavailable')
  const menu = await db.query<{ sku: string, unit_price: number }>(
    'SELECT sku,unit_price FROM menu WHERE restaurant_id=$1 AND available AND sku=ANY($2::text[])',
    [restaurant, items.map(item => item.sku)])
  const prices = new Map(menu.rows.map(row => [row.sku, row.unit_price]))
  const priced = items.map(item => {
    const unit_price = prices.get(item.sku)
    if (!unit_price) throw new ApiError(400, 'ITEM_UNAVAILABLE', 'Check restaurant and menu items')
    return { ...item, unit_price }
  })
  const total = priced.reduce((sum, item) => sum + item.quantity * item.unit_price, 0)
  if (total > 2147483647) throw new ApiError(400, 'TOTAL_TOO_LARGE', 'Order exceeds maximum total')
  const { rows: [order] } = await db.query(`
    INSERT INTO orders(customer_id,restaurant_id,creation_key,request_hash,items,total,pickup,dropoff)
    SELECT $1, id, $3, $4, $5, $6, pickup, ST_SetSRID(ST_MakePoint($7,$8),4326)::geography
    FROM restaurants WHERE id=$2 RETURNING id,total,status,rider_id,false AS paid`,
    [customer, restaurant, key, hash, JSON.stringify(priced), total, lng, lat])
  await recordEvent(db, order.id, 1, 'PLACED', customer)
  return order
}

function checkAccess(actor: Actor, order: Order) {
  if (actor.role === 'admin') return
  const owner = { customer: order.customer_id, restaurant: order.restaurant_id, rider: order.rider_id }
  if (owner[actor.role] !== actor.id) throw new ApiError(404, 'NOT_FOUND', 'Order not found')
}

function checkTransition(actor: Actor, order: Order, next: Status) {
  checkAccess(actor, order)
  const from = order.status
  if (next === 'CANCELLED') {
    if (actor.role === 'rider' || (actor.role === 'customer' && from !== 'PLACED'))
      throw new ApiError(403, 'FORBIDDEN', 'Cancellation not permitted')
    if (['PLACED','ACCEPTED','READY'].includes(from)) return
  } else {
    requireRole(actor, next === 'ACCEPTED' || next === 'READY' ? 'restaurant' : 'rider')
    if (from === 'PLACED' && next === 'ACCEPTED' && !order.paid)
      throw new ApiError(409, 'PAYMENT_REQUIRED', 'Payment must succeed before acceptance')
    const transitions: Partial<Record<Status, Status>> = {
      PLACED: 'ACCEPTED', ACCEPTED: 'READY', READY: 'PICKED_UP', PICKED_UP: 'DELIVERED'
    }
    if (transitions[from] === next) return
  }
  throw new ApiError(409, 'INVALID_TRANSITION', 'Order cannot move to that status')
}

export function orders(app: FastifyInstance, pool: Pool, jwt: ReturnType<typeof auth>) {
  app.post<{ Body: Input }>('/api/orders', {
    schema: { summary: 'Create order using menu prices in paise', security, body: input,
      headers: { type: 'object', required: ['idempotency-key'], properties: {
        'idempotency-key': { type: 'string', pattern: '^[!-~]{1,128}$' }
      } }, response: { 201: orderOutput } }
  }, async (request, reply) => {
    const actor = await jwt.authenticate(request)
    requireRole(actor, 'customer')
    const key = request.headers['idempotency-key'] as string
    const order = await transaction(pool, db => create(db, actor.id, key, request.body))
    return reply.code(201).send(order)
  })

  app.get<{ Params: { id: string } }>('/api/orders/:id', {
    schema: { summary: 'Read the current order', security, params, response: { 200: orderOutput } }
  }, async request => {
    const actor = await jwt.authenticate(request)
    const order = await readOrder(pool, request.params.id)
    checkAccess(actor, order)
    return order
  })

  app.post<{ Params: { id: string }, Body: { status: Status, reason?: string } }>('/api/orders/:id/status', {
    schema: { summary: 'Advance or cancel an order', security, params, response: { 200: orderOutput },
      body: { type: 'object', additionalProperties: false, required: ['status'], properties: {
        status: { type: 'string', enum: states.slice(1) }, reason: { type: 'string', maxLength: 240, pattern: '^[^\\x00]*$' }
      } } }
  }, async request => {
    const actor = await jwt.authenticate(request)
    const { status, reason } = request.body
    return transaction(pool, async db => {
      const order = await readOrder(db, request.params.id, true)
      checkTransition(actor, order, status)
      if (status==='DELIVERED') {
        const {rows:[route]}=await db.query(`
          SELECT after_order, EXISTS(SELECT FROM orders WHERE after_order=$1 AND status='READY') AS waiting
          FROM orders WHERE id=$1`,[order.id])
        if (route.after_order) throw new ApiError(409,'STOP_SEQUENCE','Complete the first drop-off first')
        if (route.waiting) throw new ApiError(409,'BATCH_PICKUP_PENDING','Collect the second order before delivery')
      }
      await db.query(`UPDATE orders SET status=$2, version=version+1,
        after_order=CASE WHEN $2='CANCELLED' THEN NULL ELSE after_order END,
        promised_at=CASE WHEN $2='ACCEPTED' THEN clock_timestamp()+interval '30 minutes' ELSE promised_at END,
        ready_at=CASE WHEN $2='READY' THEN clock_timestamp() ELSE ready_at END,
        refund_review=($2='CANCELLED' AND paid_at IS NOT NULL) WHERE id=$1`, [order.id, status])
      if (status === 'READY') await db.query(
        "INSERT INTO dispatch_jobs(order_id) VALUES ($1) RETURNING pg_notify('tomato_dispatch','')", [order.id])
      if (status === 'CANCELLED') await db.query('DELETE FROM dispatch_jobs WHERE order_id=$1', [order.id])
      if (status === 'CANCELLED' || status === 'DELIVERED') {
        await db.query('UPDATE orders SET after_order=NULL WHERE after_order=$1',[order.id])
        await db.query(`UPDATE offers SET closed_at=clock_timestamp(),
          state=CASE WHEN state='PENDING' THEN 'REVOKED'
                     WHEN $2='DELIVERED' THEN 'COMPLETED' ELSE 'CANCELLED_AFTER_ACCEPT' END
          WHERE order_id=$1 AND state IN ('PENDING','ASSIGNED')`, [order.id, status])
      }
      await recordEvent(db, order.id, order.version + 1, status, actor.id, reason)
      return { ...order, status }
    })
  })
}
