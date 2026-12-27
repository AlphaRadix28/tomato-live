import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { SignJWT } from 'jose'
import { buildApp } from '../src/app.ts'
import { isolatedDatabase } from './isolated.ts'
import { subscribe, watch } from '../scripts/stream.ts'

process.env.JWT_SECRET = randomUUID()
process.env.PAYMENT_WEBHOOK_SECRET = randomUUID()
process.env.JWT_ISSUER = 'tomato-live'
process.env.JWT_AUDIENCE = 'tomato-api'
const pool = await isolatedDatabase()
const app = await buildApp(pool,true)
const base = await app.listen({host:'127.0.0.1',port:0})
after(async ()=>{ await app.close() })
const {customers:[owner,other],riders:[rider],restaurants:[store]} = (await app.inject({
  method:'POST',url:'/api/eval/actors',payload:{
    customers:2,riders:1,restaurants:1,near:{lat:0,lng:0},rider_capacity:2
  }
})).json()
const headers = (token:string)=>({authorization:'Bearer '+token})
async function order() {
  const result = await app.inject({method:'POST',url:'/api/orders',
    headers:{...headers(owner.token),'idempotency-key':randomUUID()},
    payload:{restaurant_id:store.id,items:[{sku:'meal',quantity:1}],delivery_location:{lat:0,lng:.02}}})
  assert.equal(result.statusCode,201)
  const id = result.json().id
  return { id, url:base+'/api/orders/'+id+'/track' }
}
async function ping(lng:number) {
  const r = await app.inject({method:'POST',url:'/api/riders/'+rider.id+'/location',
    headers:headers(rider.token),payload:{lat:0,lng}})
  assert.equal(r.statusCode,200)
}

test('stream rejects unauthenticated, wrong-role and other-customer requests before streaming', async ()=>{
  const {url}=await order()
  for (const [token,status] of [[null,401],[rider.token,403],[store.token,403],[other.token,404]]) {
    const res=await fetch(url,{headers:token?headers(token):{},signal:AbortSignal.timeout(3000)})
    assert.equal(res.status,status)
    assert.ok((await res.json()).error.request_id)
  }
})

test('two subscribers see assignment, movement, fresh reconnect, stale, recovery and terminal redaction', async t=>{
  const {id,url}=await order()
  const first=await subscribe(url,owner.token)
  const second=await subscribe(url,owner.token)
  t.after(async()=>{ await first.close(); await second.close() })
  for (const stream of [first,second]) {
    const snapshot=await stream.next()
    assert.equal(snapshot?.event,'snapshot')
    assert.equal(snapshot?.data.location,null)
    assert.equal(snapshot?.data.eta_minutes,null)
  }
  await ping(-.01)
  await pool.query("UPDATE orders SET status='READY',paid_at=now(),rider_id=$2 WHERE id=$1",[id,rider.id])
  for (const stream of [first,second]) {
    const event=await stream.next()
    assert.equal(event?.event,'status')
    assert.equal(event?.data.rider_id,rider.id)
    assert.equal(event?.data.eta_minutes,20)
  }
  await second.close()
  await pool.query("UPDATE orders SET status='PICKED_UP' WHERE id=$1",[id])
  assert.equal((await first.next())?.data.eta_minutes,18)
  const start=performance.now()
  await ping(.01)
  const moved=await first.next()
  assert.equal(moved?.event,'location')
  assert.equal(moved?.data.eta_minutes,7)
  assert.ok(performance.now()-start<3000,'expected notification before periodic refresh')
  const reconnect=await subscribe(url,owner.token)
  t.after(async()=>{ await reconnect.close() })
  assert.deepEqual((await reconnect.next())?.data,moved?.data)
  await reconnect.close()
  await pool.query("UPDATE rider_locations SET seen_at=now()-interval '60 seconds' WHERE rider_id=$1",[rider.id])
  const stale=await first.next()
  assert.equal(stale?.event,'stale')
  assert.equal(stale?.data.location,null)
  assert.equal(stale?.data.eta_minutes,null)
  await ping(.019)
  assert.equal((await first.next())?.data.eta_minutes,2)
  await pool.query("UPDATE orders SET status='DELIVERED' WHERE id=$1",[id])
  const final=await first.next()
  assert.equal(final?.data.status,'DELIVERED')
  assert.equal(final?.data.rider_id,null)
  assert.equal(final?.data.location,null)
  assert.equal(final?.data.seen_at,null)
  assert.equal(await first.next(),null)
})

test('cancel closes the connection and reconnect sends one terminal snapshot', async ()=>{
  const {id,url}=await order()
  const stream=await subscribe(url,owner.token)
  await stream.next()
  const result=await app.inject({method:'POST',url:'/api/orders/'+id+'/status',
    headers:headers(owner.token),payload:{status:'CANCELLED'}})
  assert.equal(result.statusCode,200)
  assert.equal((await stream.next())?.data.status,'CANCELLED')
  assert.equal(await stream.next(),null)
  const reconnect=await subscribe(url,owner.token)
  assert.equal((await reconnect.next())?.data.status,'CANCELLED')
  assert.equal(await reconnect.next(),null)
})

test('watch reconnects after socket loss and stops at a terminal snapshot', {timeout:5000}, async ()=>{
  const {url,id}=await order()
  const frames=watch(url,owner.token)
  assert.equal((await frames.next()).value?.event,'snapshot')
  app.server.closeAllConnections()
  await pool.query("UPDATE orders SET status='CANCELLED' WHERE id=$1",[id])
  const resumed=(await frames.next()).value
  assert.equal(resumed?.event,'snapshot')
  assert.equal(resumed?.data.status,'CANCELLED')
  assert.equal((await frames.next()).done,true)
  await assert.rejects(watch(url,other.token).next(),/HTTP 404/)
})

test('active stream closes at JWT expiry',async ()=>{
  const {url}=await order()
  const token=await new SignJWT({role:'customer'}).setProtectedHeader({alg:'HS256',typ:'JWT'})
    .setSubject(owner.id).setIssuer('tomato-live').setAudience('tomato-api')
    .setExpirationTime(Math.floor(Date.now()/1000)+2).sign(Buffer.from(process.env.JWT_SECRET!))
  const stream=await subscribe(url,token,4500)
  assert.equal((await stream.next())?.event,'snapshot')
  assert.equal(await stream.next(),null)
})

test('seventh stream from one customer is throttled before the SSE handshake and six tabs share one update query',async t=>{
  const {id,url}=await order()
  const streams=[]
  for(let i=0;i<6;i++){
    const stream=await subscribe(url,owner.token)
    streams.push(stream)
    assert.equal((await stream.next())?.event,'snapshot')
  }
  const res=await fetch(url,{headers:headers(owner.token),signal:AbortSignal.timeout(3000)})
  assert.equal(res.status,429)
  assert.equal(res.headers.get('retry-after'),'5')
  assert.equal((await res.json()).error.code,'RATE_LIMITED')
  const queries=t.mock.method(pool,'query')
  await pool.query("UPDATE orders SET status='CANCELLED' WHERE id=$1",[id])
  for(const stream of streams){
    assert.equal((await stream.next())?.data.status,'CANCELLED')
    assert.equal(await stream.next(),null)
  }
  assert.equal(queries.mock.calls.filter(call=>String(call.arguments[0]).includes('JOIN unnest')).length,1)
})

test('paired route changes update ETA without a GPS ping or another customer address',async()=>{
  const first=await order()
  const second=await order()
  await ping(0)
  await pool.query(`UPDATE orders SET paid_at=now(),status='PICKED_UP',rider_id=$1
    WHERE id=ANY($2::uuid[])`,[rider.id,[first.id,second.id]])
  await pool.query(`UPDATE orders SET customer_id=$1,
    dropoff=ST_SetSRID(ST_MakePoint(.01,0),4326) WHERE id=$2`,[other.id,first.id])
  const stream=await subscribe(second.url,owner.token,6500)
  try {
    const direct=(await stream.next())!.data
    await pool.query('UPDATE orders SET after_order=$1 WHERE id=$2',[first.id,second.id])
    const paired=(await stream.next())!.data
    assert.equal(direct.eta_minutes,null)
    assert.ok(direct.location)
    assert.equal(paired.eta_minutes,14)
    assert.equal(paired.seen_at,direct.seen_at)
    assert.equal(JSON.stringify(paired).includes(first.id),false)
    assert.equal('dropoff' in paired,false)
    await pool.query('UPDATE orders SET after_order=NULL WHERE id=$1',[second.id])
    assert.equal((await stream.next())!.data.eta_minutes,direct.eta_minutes)
    await pool.query("UPDATE orders SET status='DELIVERED' WHERE id=$1",[first.id])
    assert.equal((await stream.next())!.data.eta_minutes,13)
    await pool.query("UPDATE orders SET status='DELIVERED' WHERE id=$1",[second.id])
    assert.equal((await stream.next())!.data.location,null)
    assert.equal(await stream.next(),null)
  } finally {await stream.close()}
})

test('a HEAD probe cannot open a long-lived tracking subscription',async()=>{
  const {url}=await order()
  const response=await fetch(url,{method:'HEAD',headers:headers(owner.token),signal:AbortSignal.timeout(1500)})
  assert.equal(response.status,404)
})
