import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { buildApp } from '../src/app.ts'
import { isolatedDatabase } from './isolated.ts'
import { nearestRider } from '../src/locations.ts'

process.env.JWT_SECRET = randomUUID()
process.env.PAYMENT_WEBHOOK_SECRET = randomUUID()
const pool = await isolatedDatabase()
const app = await buildApp(pool, true)
const origin = { lat: -33.91, lng: 151.18 }
const { riders, customers: [customer], restaurants: [store] } = (await app.inject({
  method: 'POST', url: '/api/eval/actors', payload: {
    riders: 3, restaurants: 1, customers: 1, near: origin, rider_capacity: 2
  }
})).json()
const [a,b,c] = riders
after(async () => { await app.close() })
const ping = (rider: {id:string, token:string}, payload: object, token = rider.token) =>
  app.inject({method:'POST',url:'/api/riders/'+rider.id+'/location',payload,headers:{authorization:'Bearer '+token}})
const online = async () => (await app.inject({
  url:'/api/riders/'+a.id,headers:{authorization:'Bearer '+a.token}
})).json().online
const nearest = async () => (await nearestRider(pool,origin))?.rider_id

test('rider-only location writes reject cross-account, invalid and spoofed pings', async () => {
  assert.equal((await ping(a,origin,customer.token)).statusCode,403)
  assert.equal((await ping(a,origin,b.token)).statusCode,404)
  assert.equal((await ping(a,origin,'bad')).statusCode,401)
  for (const input of [{lat:1},{...origin,lat:91},{...origin,lng:-181},{...origin,lat:'1'},
    {...origin,seen_at:'2030-01-01'}]) assert.equal((await ping(a,input)).statusCode,400)
  assert.equal(await online(),false)
})

test('parallel updates keep one row, server time, correct coordinate order and latest revision', async () => {
  const batch = await Promise.all(Array.from({length:30},(_,i)=>ping(c,{...origin,lat:origin.lat+i/100})))
  assert.ok(batch.every(r=>r.statusCode===200))
  const last = await ping(c,{...origin,lat:-33})
  assert.ok(Number.isFinite(Date.parse(last.json().seen_at)))
  const result = await pool.query(`SELECT ST_X(point::geometry) AS lng, ST_Y(point::geometry) AS lat,
    revision::int FROM rider_locations WHERE rider_id=$1`,[c.id])
  assert.equal(result.rowCount,1)
  assert.equal(result.rows[0].lng,origin.lng)
  assert.equal(result.rows[0].lat,-33)
  assert.ok(result.rows[0].revision>=2)
})

test('search applies radius, tie break, freshness, reconnect and disabled accounts', async () => {
  await ping(a,{...origin,lat:-33.909})
  await ping(b,{...origin,lat:-33.908})
  assert.equal(await online(),true)
  assert.equal(await nearestRider(pool,origin,100),null)
  const first = await nearestRider(pool,origin,120)
  assert.equal(first?.rider_id,a.id)
  assert.ok(first && Math.abs(first.distance_m-111)<1)
  await ping(b,{...origin,lat:-33.909})
  assert.equal(await nearest(),[a.id,b.id].sort()[0])
  await ping(b,{...origin,lat:-33.908})
  await pool.query("UPDATE rider_locations SET seen_at=statement_timestamp()-interval '59 seconds' WHERE rider_id=$1",[a.id])
  assert.equal(await nearest(),a.id)
  await pool.query("UPDATE rider_locations SET seen_at=statement_timestamp()-interval '60 seconds' WHERE rider_id=$1",[a.id])
  assert.equal(await online(),false)
  assert.equal(await nearest(),b.id)
  await ping(a,origin)
  assert.equal(await nearest(),a.id)
  await pool.query('UPDATE actors SET enabled=false WHERE id=$1',[a.id])
  assert.equal(await nearest(),b.id)
  await pool.query('UPDATE actors SET enabled=true WHERE id=$1',[a.id])
})

test('one remaining slot is available, full rider skipped, delivery restores availability', async () => {
  await ping(a,origin)
  await ping(b,{...origin,lat:-33.908})
  for (const status of ['READY','PICKED_UP']) {
    await pool.query(`INSERT INTO orders(customer_id,restaurant_id,creation_key,request_hash,items,
      pickup,dropoff,total,status,paid_at,rider_id)
      SELECT $1,id,$2,'fixture','[]',pickup,pickup,24900,$2,now(),$3 FROM restaurants WHERE id=$4`,
      [customer.id,status,a.id,store.id])
    assert.equal(await nearest(),status==='READY'?a.id:b.id)
  }
  await pool.query("UPDATE orders SET status='DELIVERED' WHERE customer_id=$1 AND status='PICKED_UP'",[customer.id])
  assert.equal(await nearest(),a.id)
})
