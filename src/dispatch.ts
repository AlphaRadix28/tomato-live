import type { Pool, PoolClient } from 'pg'
import { transaction } from './db.ts'
import { searchRadius } from './routes.ts'
import { nearestRider } from './locations.ts'
import { recordEvent } from './orders.ts'

// Caller holds the order lock. Keep the history and version in the same transaction.
export async function dispatchEvent(db: PoolClient, id: string, event: string, rider: string) {
  const { rows: [order] } = await db.query(
    'UPDATE orders SET version=version+1 WHERE id=$1 RETURNING version', [id])
  await recordEvent(db, id, order.version, event, rider)
}

export function dispatchOne(pool: Pool) {
  return transaction(pool, async db => {
    const { rows: [order] } = await db.query(`
      SELECT o.id,o.status,o.rider_id,ST_X(o.pickup::geometry) AS lng,ST_Y(o.pickup::geometry) AS lat
      FROM dispatch_jobs j JOIN orders o ON o.id=j.order_id
      WHERE j.due_at<=statement_timestamp() ORDER BY j.due_at,j.order_id
      LIMIT 1 FOR UPDATE OF o SKIP LOCKED`)
    if (!order) return false
    await db.query('SAVEPOINT dispatch_attempt')
    try {
      const result=await processOrder(db,order)
      await db.query('UPDATE dispatch_jobs SET failure_count=0,first_failed_at=NULL WHERE order_id=$1 AND first_failed_at IS NOT NULL',[order.id])
      return result
    } catch (error) {
      // Keep the order lock while undoing partial offers and scheduling the retry.
      await db.query('ROLLBACK TO SAVEPOINT dispatch_attempt')
      await db.query(`UPDATE dispatch_jobs SET attempts=attempts+1,last_reason='DISPATCH_ERROR',
        failure_count=failure_count+1,first_failed_at=COALESCE(first_failed_at,clock_timestamp()),
        due_at=clock_timestamp()+make_interval(secs=>1<<LEAST(attempts,6)) WHERE order_id=$1`,[order.id])
      console.error('Dispatch job deferred',order.id,(error as {code?:string}).code)
      return true
    }
  })
}

async function processOrder(db:PoolClient,order:{id:string,status:string,rider_id:string|null,lat:number,lng:number}) {
  const id = order.id
  // Recheck the job after acquiring the same lock used by accept and cancellation.
  const due = await db.query('SELECT 1 FROM dispatch_jobs WHERE order_id=$1 AND due_at<=clock_timestamp()', [id])
  if (!due.rowCount) return false
  if (order.status !== 'READY' || order.rider_id) {
    await db.query('DELETE FROM dispatch_jobs WHERE order_id=$1', [id])
    return true
  }
  const { rows: [expired] } = await db.query(`
    UPDATE offers SET state='EXPIRED',closed_at=clock_timestamp()
    WHERE order_id=$1 AND state='PENDING' AND expires_at<=clock_timestamp() RETURNING rider_id`, [id])
  if (expired) await dispatchEvent(db,id,'OFFER_EXPIRED',expired.rider_id)
  const radius = process.env.ENABLE_SURGE==='true' ? await searchRadius(db,id) : 5000
  const slot = await nearestRider(db, order, radius, id)
  if (!slot) {
    await db.query(`UPDATE dispatch_jobs SET attempts=attempts+1,last_reason='NO_CANDIDATE',
      round_started_at=clock_timestamp(),
      due_at=clock_timestamp()+make_interval(secs=>LEAST($2::int,1<<LEAST(attempts,3)))
      WHERE order_id=$1`, [id,radius>5000 ? 1 : 2])
    return true
  }
  const offer = await db.query(`
    INSERT INTO offers(order_id,rider_id,slot_no)
    SELECT $1,$2,$3 FROM online_rider_locations l JOIN actors a ON a.id=l.rider_id
    WHERE l.rider_id=$2 AND a.enabled
      AND ST_DWithin(l.point,(SELECT pickup FROM orders WHERE id=$1),$4,false)
    ON CONFLICT DO NOTHING RETURNING id`, [id,slot.rider_id,slot.slot_no,radius])
  if (offer.rowCount) await dispatchEvent(db,id,'OFFERED',slot.rider_id)
  // Preserve PostgreSQL timestamp precision when scheduling the expiry.
  await db.query(`UPDATE dispatch_jobs SET due_at=COALESCE(
    (SELECT expires_at FROM offers WHERE order_id=$1 AND state='PENDING'),
    clock_timestamp()+interval '100 milliseconds'), attempts=0,last_reason=NULL WHERE order_id=$1`, [id])
  return true
}
