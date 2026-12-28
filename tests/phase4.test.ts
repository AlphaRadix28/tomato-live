import { after, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { buildApp } from '../src/app.ts'
import { dispatchOne } from '../src/dispatch.ts'
import { auth } from '../src/auth.ts'
import { isolatedDatabase } from './isolated.ts'

process.env.JWT_SECRET = randomUUID()
process.env.PAYMENT_WEBHOOK_SECRET = randomUUID()
// Local deployment flags must not silently change the unbatched baseline fixtures.
delete process.env.ENABLE_BATCHING
delete process.env.ENABLE_SURGE
const pool = await isolatedDatabase()
const app = await buildApp(pool,true)
after(async () => { await app.close() })
const near = {lat:12.97,lng:77.59}
const {riders:[a,b],restaurants:[store],customers:[customer]} = (await app.inject({
  method:'POST',url:'/api/eval/actors',payload:{near,riders:2,customers:1,restaurants:1,rider_capacity:2}
})).json()
type User = {id:string,token:string}
const headers = (user:User) => ({authorization:'Bearer '+user.token})
const path = (r:User) => '/api/riders/'+r.id+'/offers'
const list = async (r:User) => (await app.inject({url:path(r),headers:headers(r)})).json().offers
const accept = (r:User, offer:string) => app.inject({method:'POST',url:path(r)+'/'+offer+'/accept',headers:headers(r)})
const move = (r:User,id:string,status:string) => app.inject({
  method:'POST',url:'/api/orders/'+id+'/status',headers:headers(r),payload:{status}})
async function ping(r:User,offset=0) {
  const res = await app.inject({method:'POST',url:'/api/riders/'+r.id+'/location',
    headers:headers(r),payload:{...near,lat:near.lat+offset}})
  assert.equal(res.statusCode,200)
}
async function ready(n=1) {
  const {rows} = await pool.query(`WITH seeded AS (
    INSERT INTO orders(customer_id,restaurant_id,creation_key,request_hash,items,pickup,dropoff,total,status,paid_at)
    SELECT $1,id,gen_random_uuid()::text,'test','[]',pickup,pickup,24900,'READY',now()
    FROM restaurants CROSS JOIN generate_series(1,$2::int) WHERE id=$3 RETURNING id
  ) INSERT INTO dispatch_jobs(order_id) SELECT id FROM seeded RETURNING order_id`,[customer.id,n,store.id])
  return rows[0].order_id
}
beforeEach(async () => {
  await pool.query('DELETE FROM orders')
  await pool.query('DELETE FROM rider_locations')
  await ping(a)
})

test('two workers, one job, private offers and ten duplicate accepts', async () => {
  await ping(b,.002)
  const id = await ready()
  const claims = await Promise.all([dispatchOne(pool),dispatchOne(pool)])
  assert.equal(claims.filter(Boolean).length,1)
  const pending = await list(a)
  assert.equal(pending.length,1)
  assert.equal((await pool.query("SELECT 1 FROM order_events WHERE event_type='OFFERED'")).rowCount,1)
  const [offer] = pending
  assert.deepEqual(offer,{offer_id:offer.offer_id,order_id:id})
  assert.deepEqual(await list(b),[])
  assert.equal((await app.inject({url:path(a),headers:headers(b)})).statusCode,404)
  assert.equal((await app.inject({url:path(a),headers:headers(customer)})).statusCode,403)
  assert.equal((await accept(b,offer.offer_id)).statusCode,404)
  const replies = await Promise.all(Array.from({length:10},()=>accept(a,offer.offer_id)))
  assert.ok(replies.every(r=>r.statusCode===200 && r.json().rider_id===a.id && r.json().status==='READY'))
  assert.equal((await pool.query("SELECT 1 FROM order_events WHERE event_type='ASSIGNED'")).rowCount,1)
  assert.equal((await pool.query('SELECT 1 FROM dispatch_jobs')).rowCount,0)
  assert.deepEqual(await list(a),[])
})

test('20 competing jobs hold at most two slots, release on delivery and cancellation', async () => {
  await ready(20)
  await Promise.all(Array.from({length:20},()=>dispatchOne(pool)))
  const offers = await list(a)
  assert.equal(offers.length,2)
  await Promise.all(offers.map((o:{offer_id:string})=>accept(a,o.offer_id)))
  assert.equal((await pool.query("SELECT 1 FROM offers WHERE state='ASSIGNED'")).rowCount,2)
  assert.equal((await pool.query('SELECT 1 FROM dispatch_jobs')).rowCount,18)
  await move(a,offers[0].order_id,'PICKED_UP')
  await move(a,offers[0].order_id,'DELIVERED')
  await pool.query('UPDATE dispatch_jobs SET due_at=now()')
  await Promise.all([dispatchOne(pool),dispatchOne(pool)])
  const pending = await list(a)
  assert.equal(pending.length,1)
  await move(store,pending[0].order_id,'CANCELLED')
  assert.equal((await accept(a,pending[0].offer_id)).statusCode,409)
  await move(store,offers[1].order_id,'CANCELLED')
  assert.equal((await pool.query('SELECT 1 FROM offers WHERE closed_at IS NULL')).rowCount,0)
})

test('late accept waits behind order lock and fails even without expiry worker', async () => {
  await ping(b,.002)
  const id = await ready()
  await dispatchOne(pool)
  const [offer] = await list(a)
  const db = await pool.connect()
  try {
    await db.query('BEGIN')
    await db.query('SELECT id FROM orders WHERE id=$1 FOR UPDATE',[id])
    await db.query("UPDATE dispatch_jobs SET round_started_at=now()-interval '31 seconds'")
    await db.query(`UPDATE offers SET created_at=statement_timestamp()-interval '29.8 seconds',
      expires_at=statement_timestamp()+interval '0.2 seconds'`)
    const late = accept(a,offer.offer_id)
    await db.query('SELECT pg_sleep(0.3)')
    await db.query('COMMIT')
    assert.equal((await late).json().error.code,'OFFER_EXPIRED')
  } finally { db.release() }
  assert.deepEqual(await list(a),[])
  await dispatchOne(pool)
  const [next] = await list(b)
  assert.equal((await accept(b,next.offer_id)).json().rider_id,b.id)
  assert.equal((await accept(a,offer.offer_id)).statusCode,409)
})

test('worker expires abandoned offer and skips the previous rider', async () => {
  await ping(b,.002)
  await ready()
  await dispatchOne(pool)
  await pool.query(`UPDATE offers SET created_at=now()-interval '30 seconds',expires_at=now()`)
  await pool.query("UPDATE dispatch_jobs SET due_at=now(),round_started_at=now()-interval '31 seconds'")
  await dispatchOne(pool)
  assert.equal((await list(b)).length,1)
})

test('offline rider loses hold, no supply leaves job queued, new rider can claim', async () => {
  await ready()
  await dispatchOne(pool)
  const [offer] = await list(a)
  await pool.query("UPDATE rider_locations SET seen_at=now()-interval '61 seconds'")
  assert.equal((await accept(a,offer.offer_id)).json().error.code,'RIDER_OFFLINE')
  await dispatchOne(pool)
  assert.equal((await pool.query('SELECT 1 FROM dispatch_jobs WHERE attempts=1')).rowCount,1)
  await ping(b)
  await pool.query('UPDATE dispatch_jobs SET due_at=now()')
  await dispatchOne(pool)
  assert.equal((await list(b)).length,1)
})

test('accept and cancellation serialize with no leaked job or held slot', async () => {
  const id = await ready()
  await dispatchOne(pool)
  const [offer] = await list(a)
  const [claim, cancel] = await Promise.all([accept(a,offer.offer_id),move(store,id,'CANCELLED')])
  assert.ok([200,409].includes(claim.statusCode))
  assert.equal(cancel.statusCode,200)
  assert.equal((await pool.query('SELECT 1 FROM dispatch_jobs')).rowCount,0)
  assert.equal((await pool.query('SELECT 1 FROM offers WHERE closed_at IS NULL')).rowCount,0)
})

test('a failed worker rolls back the reservation and another worker can recover the job', async () => {
  const id = await ready()
  // Force a failure after INSERT INTO offers, while recording the order event.
  await pool.query("ALTER TABLE order_events ADD CONSTRAINT simulate_failure CHECK (event_type <> 'OFFERED')")
  try {
    assert.equal(await dispatchOne(pool),true)
    assert.equal((await pool.query('SELECT 1 FROM offers')).rowCount,0)
    assert.equal((await pool.query('SELECT 1 FROM dispatch_jobs WHERE order_id=$1 AND due_at>now() AND attempts=1',[id])).rowCount,1)
    await pool.query("UPDATE dispatch_jobs SET due_at=now(),first_failed_at=now()-interval '45 seconds' WHERE order_id=$1",[id])
    assert.equal(await dispatchOne(pool),true)
    const {rows:[admin]}=await pool.query("INSERT INTO actors(role) VALUES ('admin') RETURNING id,role")
    try {
      const url='/api/admin/dispatch-health'
      assert.equal((await app.inject({url})).statusCode,401)
      assert.equal((await app.inject({url,headers:headers(customer)})).statusCode,403)
      const token=await auth(pool).sign(admin)
      const response=await app.inject({url,headers:{authorization:'Bearer '+token}})
      assert.equal(response.statusCode,200)
      const stats=response.json()
      assert.equal(stats.failing_jobs,1)
      assert.equal(stats.repeatedly_failing_jobs,1)
      assert.equal(stats.max_failures,2)
      assert.ok(stats.oldest_failure_seconds>=45)
    } finally { await pool.query('DELETE FROM actors WHERE id=$1',[admin.id]) }
  } finally {
    await pool.query('ALTER TABLE order_events DROP CONSTRAINT simulate_failure')
  }
  const next = await ready()
  assert.equal(await dispatchOne(pool),true)
  assert.equal((await list(a))[0].order_id,next)
  await pool.query('UPDATE dispatch_jobs SET due_at=now() WHERE order_id=$1',[id])
  assert.equal(await dispatchOne(pool),true)
  assert.ok((await list(a)).some((offer:{order_id:string})=>offer.order_id===id))
})

test('board scopes, private offer coordinates, parallel batch and ordered release',async()=>{
  process.env.ENABLE_BATCHING='true'
  try {
    await ready(2)
    await Promise.all([dispatchOne(pool),dispatchOne(pool)])
    const board=async(user:User)=>(await app.inject({url:'/api/board',headers:headers(user)})).json().orders
    assert.equal((await app.inject('/api/board')).statusCode,401)
    assert.deepEqual(await board(b),[])
    assert.equal((await board(store))[0].dx,null)
    const pending=await board(a)
    assert.equal(pending.length,2)
    assert.equal(pending[0].dx,null)
    const accepts=await Promise.all(pending.map((o:{offer_id:string})=>accept(a,o.offer_id)))
    assert.ok(accepts.every(r=>r.statusCode===200))
    const route=await board(a)
    const second=route.find((o:{after_order:string})=>o.after_order)
    assert.ok(second)
    const first=second.after_order
    assert.ok((await board(customer)).every((o:{after_order:null,rx:null})=>!o.after_order&&!o.rx))
    for(const id of [first,second.id]) assert.equal((await move(a,id,'PICKED_UP')).statusCode,200)
    assert.equal((await move(a,second.id,'DELIVERED')).json().error.code,'STOP_SEQUENCE')
    assert.equal((await move(a,first,'DELIVERED')).statusCode,200)
    const remaining=await board(a)
    assert.deepEqual(remaining.map((o:{id:string})=>o.id),[second.id])
    assert.equal(remaining[0].after_order,null)
    assert.equal((await move(a,second.id,'DELIVERED')).statusCode,200)
  } finally {delete process.env.ENABLE_BATCHING}
})

test('opposite directions fail five-minute detour budget',async()=>{
  process.env.ENABLE_BATCHING='true'
  try {
    const id=await ready(2)
    await pool.query(`UPDATE orders SET dropoff=ST_SetSRID(ST_MakePoint(
      CASE WHEN id=$1 THEN 77.62 ELSE 77.56 END,12.97),4326)`,[id])
    for(let i=0;i<2;i++){
      await dispatchOne(pool)
      const [offer]=await list(a)
      assert.equal((await accept(a,offer.offer_id)).statusCode,200)
    }
    assert.equal((await pool.query('SELECT FROM orders WHERE after_order IS NOT NULL')).rowCount,0)
  } finally {delete process.env.ENABLE_BATCHING}
})

test('sustained shortage expands search to a rider beyond five km',async()=>{
  process.env.ENABLE_SURGE='true'
  try {
    await ping(a,.055)
    await ready()
    await dispatchOne(pool)
    assert.deepEqual(await list(a),[])
    const result=await pool.query(`UPDATE dispatch_jobs SET due_at=now(),pressure_since=now()-interval '121 seconds'
      WHERE pressure_since IS NOT NULL AND NOT surge`)
    assert.equal(result.rowCount,1)
    await dispatchOne(pool)
    assert.equal((await list(a)).length,1)
  } finally {delete process.env.ENABLE_SURGE}
})

test('location quota is per rider and separate from offer reads',async()=>{
  const {riders:[limited]}=(await app.inject({method:'POST',url:'/api/eval/actors',
    payload:{near,riders:1,customers:0,restaurants:0,rider_capacity:1}})).json()
  const send=(user:User)=>app.inject({method:'POST',url:'/api/riders/'+user.id+'/location',
    headers:headers(user),payload:near})
  let response=await send(limited)
  for(let i=0;i<90 && response.statusCode===200;i++) response=await send(limited)
  assert.equal(response.statusCode,429)
  assert.equal(response.json().error.code,'RATE_LIMITED')
  assert.ok(Number(response.headers['retry-after'])>0)
  assert.equal((await send(b)).statusCode,200)
  assert.deepEqual(await list(limited),[])
})

test('surge returns to normal after sustained spare capacity',async()=>{
  process.env.ENABLE_SURGE='true'
  try {
    await ready()
    await pool.query("UPDATE dispatch_jobs SET surge=true, pressure_since=now()-interval '121 seconds'")
    await dispatchOne(pool)
    const job=(await pool.query('SELECT surge,pressure_since FROM dispatch_jobs')).rows[0]
    assert.equal(job.surge,false)
    assert.equal(job.pressure_since,null)
    assert.equal((await list(a)).length,1)
  } finally {delete process.env.ENABLE_SURGE}
})

test('paired rider must collect both orders before leaving the shared pickup', async () => {
  process.env.ENABLE_BATCHING='true'
  try {
    await ready(2)
    for(let i=0;i<2;i++){
      await dispatchOne(pool)
      const [offer]=await list(a)
      assert.equal((await accept(a,offer.offer_id)).statusCode,200)
    }
    const {rows:[pair]}=await pool.query('SELECT id,after_order FROM orders WHERE after_order IS NOT NULL')
    assert.equal((await move(a,pair.after_order,'PICKED_UP')).statusCode,200)
    const early=await move(a,pair.after_order,'DELIVERED')
    assert.equal(early.statusCode,409)
    assert.equal(early.json().error.code,'BATCH_PICKUP_PENDING')
    assert.equal((await move(store,pair.id,'CANCELLED')).statusCode,200)
    assert.equal((await move(a,pair.after_order,'DELIVERED')).statusCode,200)
    assert.equal((await pool.query('SELECT FROM offers WHERE closed_at IS NULL')).rowCount,0)
  } finally {delete process.env.ENABLE_BATCHING}
})
