import type { PoolClient } from 'pg'

// Accepts serialize on the rider before locking the new order. Only pair unpicked stops.
export async function pairStops(db: PoolClient, id: string) {
  const {rows:[pair]} = await db.query(`
    SELECT b.id, ST_Distance(a.pickup,a.dropoff,false) AS da,
      ST_Distance(a.pickup,b.dropoff,false) AS db, ST_Distance(a.dropoff,b.dropoff,false) AS leg
    FROM orders a JOIN orders b ON b.restaurant_id=a.restaurant_id AND b.rider_id=a.rider_id
    WHERE a.id=$1 AND b.id<>a.id AND b.status='READY' AND b.after_order IS NULL
      AND NOT EXISTS (SELECT 1 FROM orders c WHERE c.after_order=b.id)
    ORDER BY b.created_at LIMIT 1 FOR UPDATE OF b`,[id])
  if (!pair) return
  // 250 road metres/minute, 1.25 road factor, one minute for the first handoff.
  if (1 + (pair.leg - Math.abs(pair.da-pair.db))/200 > 5) return
  const [first,second] = pair.da < pair.db ? [id,pair.id] : [pair.id,id]
  await db.query('UPDATE orders SET after_order=$1 WHERE id=$2',[first,second])
}

// Each waiting job samples its own 5 km pickup zone. Neutral readings reset the timer.
export async function searchRadius(db: PoolClient, id: string) {
  const {rows:[zone]} = await db.query(`
    WITH counts AS (
      SELECT (SELECT count(*) FROM orders o JOIN dispatch_jobs j ON j.order_id=o.id
        WHERE o.status='READY' AND o.rider_id IS NULL AND ST_DWithin(o.pickup,p.pickup,5000,false)
        AND NOT EXISTS (SELECT FROM offers f WHERE f.order_id=o.id AND f.state='PENDING')) AS waiting,
        (SELECT count(*) FROM online_rider_locations l JOIN rider_slots s USING(rider_id)
        JOIN actors a ON a.id=l.rider_id AND a.enabled
        WHERE ST_DWithin(l.point,p.pickup,5000,false) AND NOT EXISTS
          (SELECT FROM offers f WHERE f.rider_id=s.rider_id AND f.slot_no=s.slot_no
           AND f.state IN ('PENDING','ASSIGNED'))) AS free
      FROM orders p WHERE p.id=$1
    ), pressure AS (
      SELECT CASE WHEN j.surge THEN waiting<free ELSE waiting>2*free END AS flip
      FROM counts,dispatch_jobs j WHERE j.order_id=$1
    )
    UPDATE dispatch_jobs SET
      surge=CASE WHEN flip AND pressure_since<=now()-interval '2 minutes' THEN NOT surge ELSE surge END,
      pressure_since=CASE WHEN flip AND (pressure_since IS NULL OR pressure_since>now()-interval '2 minutes')
        THEN coalesce(pressure_since,now()) END
    FROM pressure WHERE order_id=$1 RETURNING surge`,[id])
  return zone.surge ? 7500 : 5000
}
