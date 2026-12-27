import { createHmac, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { ApiError } from './auth.ts'
import { transaction } from './db.ts'
import { readOrder, recordEvent } from './orders.ts'

type Payment = { id: string, type: 'payment.succeeded', data: { order_id: string, amount: number } }

function verify(raw: Buffer | string, header: unknown, secret: string) {
  const parts = typeof header === 'string' && /^t=(\d{1,12}),v1=([a-fA-F0-9]{64})$/.exec(header)
  const denied = new ApiError(401, 'INVALID_SIGNATURE', 'Invalid or stale payment signature')
  if (!parts || Math.abs(Math.floor(Date.now()/1000) - Number(parts[1])) > 300) throw denied
  const expected = createHmac('sha256', secret).update(parts[1] + '.').update(raw).digest()
  if (!timingSafeEqual(expected, Buffer.from(parts[2], 'hex'))) throw denied
}

export async function payments(app: FastifyInstance, pool: Pool) {
  const secret = process.env.PAYMENT_WEBHOOK_SECRET
  if (!secret) throw new Error('PAYMENT_WEBHOOK_SECRET is required')
  // Scope raw-body handling to this plugin. Other routes keep Fastify's JSON parser.
  await app.register(async scoped => {
    scoped.removeAllContentTypeParsers()
    const parse = scoped.getDefaultJsonParser('error', 'error')
    scoped.addContentTypeParser('application/json', { parseAs: 'buffer' }, (request, raw, done) => {
      try {
        verify(raw, request.headers['x-signature'], secret)
      } catch (error) {
        return done(error as Error)
      }
      parse(request, raw.toString('utf8'), done)
    })
    scoped.post<{ Body: Payment }>('/api/payments/webhook', {
      onRequest: async request => {
        if (!request.headers['x-signature']) throw new ApiError(401, 'INVALID_SIGNATURE', 'Payment signature required')
      },
      schema: {
        summary: 'Record signed payment once',
        description: 'X-Signature uses t=<unix seconds>,v1=<hex HMAC-SHA256 of timestamp, dot and original body>. Allow 300 seconds of skew.',
        headers: { type: 'object', required: ['x-signature'], properties: { 'x-signature': { type: 'string' } } },
        body: { type: 'object', additionalProperties: false, required: ['id','type','data'], properties: {
          id: { type: 'string', minLength: 1, maxLength: 200, pattern: '^[^\\x00]+$' },
          type: { type: 'string', const: 'payment.succeeded' },
          data: { type: 'object', additionalProperties: false, required: ['order_id','amount'], properties: {
            order_id: { type: 'string', format: 'uuid' },
            amount: { type: 'integer', minimum: 1, maximum: 2147483647 }
          } }
        } },
        response: { 200: { type: 'object', required: ['received'], properties: { received: { type: 'boolean' } } } }
      }
    }, async request => {
      const { id, data } = request.body
      return transaction(pool, async db => {
        const order = await readOrder(db, data.order_id, true)
        if (order.paid || order.status !== 'PLACED')
          throw new ApiError(409, 'PAYMENT_CONFLICT', 'Order already paid or closed')
        if (order.total !== data.amount) throw new ApiError(409, 'AMOUNT_MISMATCH', 'Payment does not match total')
        const result = await db.query(`INSERT INTO payment_events(provider_event_id, order_id, amount)
          VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [id, order.id, data.amount])
        if (!result.rowCount) throw new ApiError(409, 'PAYMENT_CONFLICT', 'Payment already processed')
        // A valid capture must remain auditable even if the kitchen closed after checkout.
        const {rows:[kitchen]}=await db.query('SELECT enabled FROM actors WHERE id=$1 FOR SHARE',[order.restaurant_id])
        await db.query(`UPDATE orders SET paid_at=clock_timestamp(),
          status=CASE WHEN $2 THEN 'PLACED' ELSE 'CANCELLED' END,
          refund_review=NOT $2, version=version+CASE WHEN $2 THEN 1 ELSE 2 END
          WHERE id=$1`,[order.id,kitchen.enabled])
        await recordEvent(db, order.id, order.version + 1, 'PAID', null)
        if (!kitchen.enabled)
          await recordEvent(db,order.id,order.version+2,'CANCELLED',null,'Restaurant disabled at payment')
        return { received: true }
      })
    })
  })
}
