import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { buildApp } from '../src/app.ts'
import { isolatedDatabase } from './isolated.ts'
import { auth } from '../src/auth.ts'

const secret = randomUUID()
process.env.JWT_SECRET = randomUUID()
process.env.PAYMENT_WEBHOOK_SECRET = secret
const pool = await isolatedDatabase()
const app = await buildApp(pool, true)
const actors = (await app.inject({ method: 'POST', url: '/api/eval/actors',
  payload: { riders: 2, customers: 2, restaurants: 2, rider_capacity: 2, near: {lat: 12, lng: 77} }
})).json()
const [customer, other] = actors.customers
const [store, otherStore] = actors.restaurants
const [rider, otherRider] = actors.riders
const { rows: [admin] } = await pool.query("INSERT INTO actors(role) VALUES ('admin') RETURNING id, role")
admin.token = await auth(pool).sign(admin)
after(async () => {
  await app.close()
})

const body = { restaurant_id: store.id, items: [{ sku: 'meal', quantity: 2 }], delivery_location: { lat: 12.1, lng: 77 } }
const bearer = (actor: { token: string }) => ({ authorization: 'Bearer ' + actor.token })
const create = (key: string = randomUUID(), actor = customer, payload: object = body) =>
  app.inject({ method: 'POST', url: '/api/orders', headers: { ...bearer(actor), 'Idempotency-Key': key }, payload })
const read = (id: string, actor = customer) => app.inject({ url: '/api/orders/' + id, headers: bearer(actor) })
const move = (id: string, status: string, actor = store) => app.inject({
  method: 'POST', url: '/api/orders/' + id + '/status', headers: bearer(actor), payload: { status } })
function raw(id: string, amount = 49800, event = randomUUID()) {
  return JSON.stringify({ id: event, type: 'payment.succeeded', data: {order_id: id, amount} }, null, 2)
}
function pay(payload: string, signed = payload, offset = 0) {
  const time = Math.floor(Date.now()/1000) + offset
  const signature = createHmac('sha256', secret).update(time + '.' + signed).digest('hex')
  return app.inject({ method: 'POST', url: '/api/payments/webhook', payload,
    headers: { 'content-type': 'application/json', 'X-Signature': 't=' + time + ',v1=' + signature } })
}
async function queued(id: string) {
  return (await pool.query('SELECT 1 FROM dispatch_jobs WHERE order_id=$1', [id])).rowCount
}

test('50 parallel creates, immutable replay, customer scope and price validation', async () => {
  const responses = await Promise.all(Array.from({length: 50}, () => create('same')))
  assert.ok(responses.every(r => r.statusCode === 201), responses[0].body)
  assert.equal(new Set(responses.map(r => r.body)).size, 1)
  const order = responses[0].json()
  assert.equal(order.total, 49800)
  assert.equal((await pay(raw(order.id))).statusCode, 200)
  assert.deepEqual((await create('same')).json(), order)
  assert.equal((await read(order.id)).json().paid, true)
  assert.notEqual((await create('same', other)).json().id, order.id)
  assert.equal((await create('same', customer, {...body, items: [{sku:'meal', quantity:1}]})).statusCode, 409)
  assert.equal((await create('invalid', customer, {...body, total: 1})).statusCode, 400)
  assert.equal((await create('invalid', customer, {...body, items: [{sku:'missing',quantity:1}]})).statusCode, 400)
  assert.equal((await create('invalid')).statusCode, 201)
  assert.equal((await create('wrong', rider)).statusCode, 403)
  assert.equal((await app.inject({method:'POST',url:'/api/orders',headers:bearer(customer),payload:body})).statusCode,400)
})

test('signed raw bytes, stale timestamps, mismatched amount, replay and event reuse', async () => {
  const {id} = (await create()).json()
  const event = randomUUID()
  const payload = raw(id, 49800, event)
  assert.equal((await pay(payload + ' ', payload)).statusCode, 401)
  for (const skew of [-600,600]) assert.equal((await pay(payload, payload, skew)).statusCode, 401)
  assert.equal((await pay(raw(id, 1))).statusCode, 409)
  assert.equal((await move(id,'ACCEPTED')).statusCode, 409)
  const results = await Promise.all(Array.from({length: 10}, () => pay(payload)))
  assert.deepEqual(results.map(r => r.statusCode).sort(), [200,...Array(9).fill(409)])
  const second = (await create()).json()
  assert.equal((await pay(raw(second.id,49800,event))).statusCode, 409)
  assert.equal((await read(second.id)).json().paid, false)
  assert.equal((await read(id)).json().status, 'PLACED')
})

test('role checks, one READY job, assigned rider only and terminal delivery', async () => {
  const {id} = (await create()).json()
  for (const actor of [other,otherStore,rider]) assert.equal((await read(id,actor)).statusCode,404)
  assert.equal((await read(id,admin)).statusCode,200)
  assert.equal((await move(id,'READY')).statusCode,409)
  await pay(raw(id))
  assert.equal((await move(id,'ACCEPTED', customer)).statusCode,403)
  assert.equal((await move(id,'ACCEPTED')).statusCode,200)
  assert.equal((await move(id,'CANCELLED',customer)).statusCode,403)
  const ready = await Promise.all([move(id,'READY'), move(id,'READY')])
  assert.deepEqual(ready.map(r=>r.statusCode).sort(),[200,409])
  assert.equal(await queued(id),1)
  assert.equal((await move(id,'PICKED_UP',rider)).statusCode,404)
  // Isolate the status rules from dispatch, which has its own race tests.
  await pool.query('UPDATE orders SET rider_id=$2 WHERE id=$1',[id,rider.id])
  await pool.query('DELETE FROM dispatch_jobs WHERE order_id=$1',[id])
  assert.equal((await move(id,'PICKED_UP',otherRider)).statusCode,404)
  assert.equal((await move(id,'DELIVERED',rider)).statusCode,409)
  assert.equal((await move(id,'PICKED_UP',rider)).statusCode,200)
  assert.equal((await move(id,'CANCELLED',admin)).statusCode,409)
  assert.equal((await move(id,'DELIVERED',rider)).statusCode,200)
  assert.equal((await move(id,'READY')).statusCode,409)
  const history = await pool.query('SELECT event_type FROM order_events WHERE order_id=$1 ORDER BY version',[id])
  assert.deepEqual(history.rows.map(r=>r.event_type), ['PLACED','PAID','ACCEPTED','READY','PICKED_UP','DELIVERED'])
})

test('cancellation serializes with payment and READY, removes jobs and flags paid closures', async () => {
  const {id} = (await create()).json()
  const [payment, cancel] = await Promise.all([pay(raw(id)),move(id,'CANCELLED',customer)])
  assert.equal(cancel.statusCode,200)
  assert.ok([200,409].includes(payment.statusCode))
  assert.equal((await read(id)).json().paid, payment.statusCode === 200)
  assert.equal((await pay(raw(id))).statusCode,409)
  for (const race of [false,true]) {
    const order = (await create()).json()
    await pay(raw(order.id))
    await move(order.id,'ACCEPTED')
    if (!race) await move(order.id,'READY')
    const [closed] = await Promise.all([move(order.id,'CANCELLED',admin),move(order.id,'READY')])
    assert.equal(closed.statusCode,200)
    assert.equal(await queued(order.id),0)
    const result = await pool.query('SELECT status,refund_review FROM orders WHERE id=$1',[order.id])
    assert.deepEqual(result.rows[0],{status:'CANCELLED',refund_review:true})
  }
})

test('disabled kitchen cannot take new orders, existing idempotency key still replays', async()=>{
  const key=randomUUID()
  const placed=await create(key)
  await pool.query('UPDATE actors SET enabled=false WHERE id=$1',[store.id])
  try {
    assert.deepEqual((await create(key)).json(),placed.json())
    assert.equal((await create()).statusCode,404)
  } finally {await pool.query('UPDATE actors SET enabled=true WHERE id=$1',[store.id])}
})

test('payment after restaurant closure is recorded once and flagged for refund review',async()=>{
  const {id}=(await create()).json()
  const event=raw(id)
  await pool.query('UPDATE actors SET enabled=false WHERE id=$1',[store.id])
  try {
    assert.equal((await pay(event)).statusCode,200)
    const order=(await read(id)).json()
    assert.equal(order.paid,true)
    assert.equal(order.status,'CANCELLED')
    assert.equal((await pool.query('SELECT refund_review FROM orders WHERE id=$1',[id])).rows[0].refund_review,true)
    assert.equal((await pay(event)).statusCode,409)
    assert.equal(await queued(id),0)
  } finally {await pool.query('UPDATE actors SET enabled=true WHERE id=$1',[store.id])}
})
