import assert from 'node:assert/strict'
import { test } from 'node:test'
import { audit, latency } from '../scripts/dispatch-report.ts'
import { isolatedDatabase } from './isolated.ts'

test('nearest-rank percentiles include slow outliers and handle empty samples',()=>{
  assert.deepEqual(latency([]),{samples:0})
  assert.deepEqual(latency([99,1,2,3,4]),{samples:5,p50:3,p95:99,p99:99})
})

test('history audit detects a past double booking but allows immediate slot reuse',async()=>{
  const pool=await isolatedDatabase()
  const {rows:[rider]}=await pool.query("INSERT INTO actors(role) VALUES ('rider') RETURNING id")
  await pool.query('INSERT INTO rider_slots VALUES ($1,1)',[rider.id])
  const {rows:[store]}=await pool.query("INSERT INTO actors(role) VALUES ('restaurant') RETURNING id")
  await pool.query('INSERT INTO restaurants VALUES ($1,ST_MakePoint(77,12)::geography)',[store.id])
  const {rows:[customer]}=await pool.query("INSERT INTO actors(role) VALUES ('customer') RETURNING id")
  const {rows:orders}=await pool.query(`INSERT INTO orders(customer_id,restaurant_id,creation_key,request_hash,
    items,pickup,dropoff,total,status,paid_at,ready_at)
    SELECT $1,id,n::text,'test','[]',pickup,pickup,24900,'READY',now(),now()
    FROM restaurants CROSS JOIN generate_series(1,2) n RETURNING id`,[customer.id])
  // Closed reservations leave no active claims. Only the historical check can detect overlap.
  async function closed(index:number,seconds:number) {
    await pool.query(`INSERT INTO offers(order_id,rider_id,slot_no,state,created_at,expires_at,closed_at)
      SELECT $1,$2,1,'EXPIRED',t,t+interval '30 seconds',t+interval '30 seconds'
      FROM (SELECT timestamptz '2026-01-01 00:00:00Z'+make_interval(secs=>$3) AS t) fixture`,
      [orders[index].id,rider.id,seconds])
  }
  await closed(0,0)
  await closed(1,30)
  const ok=await audit(pool)
  assert.equal(ok.peak_slots,1)
  assert.equal(ok.violations.overlapping_slots,0)
  await closed(0,15)
  const bad=await audit(pool)
  assert.equal(bad.peak_slots,2)
  assert.equal(bad.violations.overlapping_orders,1)
  assert.equal(bad.violations.overlapping_slots,2)
  assert.equal(bad.violations.overloaded_riders,1)
})
