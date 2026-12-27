import assert from 'node:assert/strict'
import { randomUUID, createHmac } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { subscribe } from './stream.ts'

const target=new URL(process.env.DEMO_ORIGIN || 'http://127.0.0.1:' + (process.env.PORT || 3000))
assert.equal(target.href,target.origin+'/','Use only the API origin')
assert.ok(target.protocol==='https:' || (target.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(target.hostname)))
const base=target.origin
const secret = process.env.PAYMENT_WEBHOOK_SECRET
if (!secret) throw new Error('Missing PAYMENT_WEBHOOK_SECRET')

async function post(path: string, payload: string, headers: Record<string,string>, expected = 200) {
  const res = await fetch(base + path, {
    method: 'POST', redirect:'error', signal:AbortSignal.timeout(15000), headers: { 'content-type': 'application/json', ...headers }, body: payload
  })
  console.log(res.status, path)
  assert.equal(res.status, expected)
  return res.json()
}

const dispatch = process.argv.includes('--dispatch')
const support = process.argv.includes('--support')
const near = {lat:12.97,lng:support ? 74.5 : dispatch ? 70+Math.random()*8 : 77.59}
const { customers, restaurants, riders } = await post('/api/eval/actors', JSON.stringify({
  riders: dispatch ? 2 : 0, restaurants: 1, customers: 1, near, rider_capacity: 2
}), {})
const store = restaurants[0]
const input = JSON.stringify({ restaurant_id: store.id, items: [{ sku: 'meal', quantity: 1 }],
  delivery_location: { lat: 12.98, lng: near.lng+.02 } })
const headers = { authorization: 'Bearer ' + customers[0].token, 'Idempotency-Key': randomUUID() }
const order = await post('/api/orders', input, headers, 201)
assert.deepEqual(await post('/api/orders', input, headers, 201), order)
const path = '/api/orders/' + order.id
async function ask(question:string, status:string) {
  const response=await post('/api/support/ask',JSON.stringify({order_id:order.id,question}),
    {authorization:headers.authorization})
  assert.equal(response.status,status)
  console.log(question,response.answer,response.delay_reason,response.router,response.tools)
  return response
}
if (support) await ask('Where is my order?','PLACED')
const change = (status: string, expected = 200) => post(path + '/status', JSON.stringify({ status }),
  { authorization: 'Bearer ' + store.token }, expected)
await change('ACCEPTED', 409)
const event = JSON.stringify({ id: randomUUID(), type: 'payment.succeeded',
  data: { order_id: order.id, amount: order.total } })
const time = Math.floor(Date.now()/1000)
const signature = createHmac('sha256', secret).update(time + '.' + event).digest('hex')
const signed = { 'X-Signature': 't=' + time + ',v1=' + signature }
await post('/api/payments/webhook', event, signed)
await post('/api/payments/webhook', event, signed, 409)
await change('ACCEPTED')
type Rider = {id:string,token:string}
const bearer = (r:Rider) => ({authorization:'Bearer '+r.token})
async function ping() {
  await Promise.all(riders.map((r:Rider,i:number) => post('/api/riders/'+r.id+'/location',
    JSON.stringify({...near,lat:near.lat+(i+1)*.001}),bearer(r))))
}
if (dispatch) await ping()
const started = Date.now()
await change('READY')
const current = await fetch(base + path, { redirect:'error', signal:AbortSignal.timeout(10000), headers: { authorization: headers.authorization } })
assert.equal(current.status, 200)
assert.deepEqual(await current.json(), { ...order, paid: true, status: 'READY' })
if (!dispatch) {
  if (support) {
    await ask('Where is my order?','READY')
    console.log('Waiting 61 seconds with no rider in the demo area')
    await wait(61000)
    const delay=await ask('Why is it late?','READY')
    assert.equal(delay.delay_reason,'RIDER_SEARCH')
  }
  console.log('Verified one paid READY order. Cancelling to clear the queue.')
  await change('CANCELLED')
  if (support) await ask('Where is my order?','CANCELLED')
} else {
  const route = (r:Rider) => '/api/riders/'+r.id+'/offers'
  async function waitOffer(r:Rider, timeout:number) {
    const end = Date.now()+timeout
    let nextPing = Date.now()+5000
    while (Date.now()<end) {
      if (Date.now()>=nextPing) { await ping(); nextPing=Date.now()+5000 }
      const response = await fetch(base+route(r),{redirect:'error',signal:AbortSignal.timeout(5000),headers:bearer(r)})
      assert.equal(response.status,200)
      const offer = (await response.json()).offers.find((f:{order_id:string})=>f.order_id===order.id)
      if (offer) return route(r)+'/'+offer.offer_id+'/accept'
      await wait(200)
    }
    throw new Error('No offer received. Check the worker and rider positions.')
  }
  const first = await waitOffer(riders[0],5000)
  console.log('First offer observed after',Date.now()-started,'ms')
  if (process.argv.includes('--track')) {
    const url = base+path+'/track'
    const token = customers[0].token
    let stream = await subscribe(url,token,90000)
    async function expect(event:string) {
      const frame = await stream.next()
      assert.equal(frame?.event,event)
      const data = frame!.data
      console.log(event,data.status,'ETA',data.eta_minutes,'stale',data.stale)
      return data
    }
    const rider = riders[0]
    assert.equal((await expect('snapshot')).location,null)
    await post(first,'{}',bearer(rider))
    assert.equal((await expect('status')).rider_id,rider.id)
    await post(path+'/status',JSON.stringify({status:'PICKED_UP'}),bearer(rider))
    assert.equal((await expect('status')).status,'PICKED_UP')
    await ask('Where is my order?','PICKED_UP')
    const position = (lat:number,lng:number) => post('/api/riders/'+rider.id+'/location',
      JSON.stringify({lat,lng}),bearer(rider))
    await position(12.95,near.lng+.02)
    const far = await expect('location')
    await stream.close()
    await position(12.97,near.lng+.02)
    stream = await subscribe(url,token,90000)
    const closer = await expect('snapshot')
    assert.ok(closer.eta_minutes<far.eta_minutes)
    console.log('Waiting for real GPS expiry')
    const lost = await expect('stale')
    assert.equal(lost.location,null)
    assert.equal(lost.eta_minutes,null)
    const delay=await ask('Why is it late?','PICKED_UP')
    assert.equal(delay.delay_reason,'LOCATION_STALE')
    await position(12.979,near.lng+.02)
    assert.ok((await expect('location')).location)
    await post(path+'/status',JSON.stringify({status:'DELIVERED'}),bearer(rider))
    const final = await expect('status')
    assert.equal(final.status,'DELIVERED')
    assert.equal(final.location,null)
    assert.equal(await stream.next(),null)
    console.log('Verified private tracking, reconnect, GPS expiry, recovery and delivery')
  } else {
    const second = await waitOffer(riders[1],35000)
    console.log('Second offer observed after',Date.now()-started,'ms')
    assert.equal((await post(first,'{}',bearer(riders[0]),409)).error.code,'OFFER_EXPIRED')
    assert.equal((await post(second,'{}',bearer(riders[1]))).rider_id,riders[1].id)
    for (const status of ['PICKED_UP','DELIVERED']) {
      const updated = await post(path+'/status',JSON.stringify({status}),bearer(riders[1]))
      assert.equal(updated.status,status)
    }
    console.log('Verified expiry, reassignment and delivery')
  }
}
