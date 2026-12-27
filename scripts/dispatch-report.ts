import type { Pool } from 'pg'

export function latency(values: number[]) {
  if (!values.length) return { samples:0 }
  const sorted = [...values].sort((a,b)=>a-b)
  const pct = (p:number)=>Number(sorted[Math.ceil(p*sorted.length)-1].toFixed(2))
  return { samples:values.length, p50:pct(.5), p95:pct(.95), p99:pct(.99) }
}

export async function counts(db: Pool) {
  const { rows:[row] } = await db.query(`
    SELECT count(*)::int AS created, count(paid_at)::int AS paid, count(ready_at)::int AS ready,
      (SELECT count(DISTINCT order_id)::int FROM offers) AS offered,
      count(rider_id)::int AS assigned,
      count(*) FILTER(WHERE status IN ('PICKED_UP','DELIVERED'))::int AS picked_up,
      count(*) FILTER(WHERE status='DELIVERED')::int AS delivered,
      count(*) FILTER(WHERE status='CANCELLED')::int AS cancelled,
      count(*) FILTER(WHERE status NOT IN ('DELIVERED','CANCELLED'))::int AS outstanding,
      (SELECT count(*)::int FROM dispatch_jobs) AS queued,
      (SELECT count(*)::int FROM offers WHERE closed_at IS NULL) AS held
    FROM orders`)
  return row
}

// Half-open claim intervals include PENDING time. Calculate peaks inside PostgreSQL
// so sub-millisecond release and reuse cannot be reordered by JavaScript timestamps.
export async function audit(db: Pool) {
  const { rows:[row] } = await db.query(`
    WITH edges AS (
      SELECT rider_id,created_at AS at,1 AS delta FROM offers
      UNION ALL SELECT rider_id,closed_at,-1 FROM offers WHERE closed_at IS NOT NULL
    ), loads AS (
      SELECT rider_id, sum(delta) OVER(PARTITION BY rider_id ORDER BY at,delta ROWS UNBOUNDED PRECEDING) AS load
      FROM edges
    ), peaks AS (
      SELECT rider_id,max(load) AS peak FROM loads GROUP BY rider_id
    ), pairs AS (
      SELECT a.order_id=b.order_id AS same_order, (a.rider_id,a.slot_no)=(b.rider_id,b.slot_no) AS same_slot
      FROM offers a JOIN offers b ON a.id<b.id
       AND (a.order_id=b.order_id OR (a.rider_id,a.slot_no)=(b.rider_id,b.slot_no))
       AND tstzrange(a.created_at,a.closed_at,'[)') && tstzrange(b.created_at,b.closed_at,'[)')
    )
    SELECT
      (SELECT count(*)::int FROM pairs WHERE same_order) AS overlapping_orders,
      (SELECT count(*)::int FROM pairs WHERE same_slot) AS overlapping_slots,
      (SELECT count(*)::int FROM peaks p WHERE peak>(SELECT count(*) FROM rider_slots s WHERE s.rider_id=p.rider_id)) AS overloaded_riders,
      (SELECT count(*)::int FROM (SELECT order_id FROM offers WHERE accepted_at IS NOT NULL
        GROUP BY order_id HAVING count(*)>1) winners) AS duplicate_winners,
      (SELECT count(*)::int FROM offers WHERE accepted_at>=expires_at) AS late_accepts,
      (SELECT count(*)::int FROM orders o WHERE o.status='DELIVERED' AND
        (NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id=o.id AND f.rider_id=o.rider_id AND f.state='COMPLETED')
         OR (SELECT count(*) FROM order_events e WHERE e.order_id=o.id AND e.event_type='ASSIGNED')<>1)) AS broken_deliveries,
      (SELECT coalesce(max(peak),0)::int FROM peaks) AS peak_slots,
      (SELECT count(*)::int FROM offers WHERE state='EXPIRED') AS expired,
      (SELECT count(*)::int FROM offers) AS offers`)
  const {peak_slots,expired,offers,...violations}=row
  const {rows}=await db.query(`SELECT
    extract(epoch FROM min(f.created_at)-o.ready_at)::float8*1000 AS first_ms,
    max(extract(epoch FROM f.accepted_at-f.created_at))::float8*1000 AS accept_ms
    FROM orders o JOIN offers f ON f.order_id=o.id GROUP BY o.id`)
  return {peak_slots,expired,offers,violations,readyToOfferMs:latency(rows.map(r=>r.first_ms)),
    offerToAcceptMs:latency(rows.map(r=>r.accept_ms).filter(Number.isFinite))}
}
