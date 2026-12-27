import { readFileSync } from 'node:fs'
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import type { auth } from './auth.ts'

const html = readFileSync(new URL('./index.html',import.meta.url),'utf8')

export function dashboard(app: FastifyInstance, pool: Pool, jwt: ReturnType<typeof auth>) {
  app.get('/', {schema:{hide:true}}, async (_,reply)=>reply.type('text/html')
    .header('Content-Security-Policy',"default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
    .send(html))
  app.get<{Querystring:{page?:string}}>('/api/board',{
    schema:{summary:'Recent orders for your account, 25 per page',security:[{bearer:[]}],
      querystring:{type:'object',additionalProperties:false,properties:{page:{type:'string',pattern:'^[0-9]{1,5}$'}}}}
  },async(request,reply)=>{
    const {id,role}=await jwt.authenticate(request)
    const scope = {
      admin:'true', customer:'o.customer_id=$1', restaurant:'o.restaurant_id=$1',
      rider:`o.id IN (SELECT order_id FROM offers WHERE rider_id=$1
        AND state IN ('PENDING','ASSIGNED') AND (state='ASSIGNED' OR expires_at>now()))`
    }[role]
    const {rows}=await pool.query(`
      SELECT o.id,o.status,o.total,o.created_at,o.paid_at IS NOT NULL AS paid,
        o.rider_id,ST_X(o.pickup::geometry) AS x,ST_Y(o.pickup::geometry) AS y,
        CASE WHEN $2 IN ('admin','customer') OR o.rider_id=$1 THEN ST_X(o.dropoff::geometry) END AS dx,
        CASE WHEN $2 IN ('admin','customer') OR o.rider_id=$1 THEN ST_Y(o.dropoff::geometry) END AS dy,
        CASE WHEN $2='rider' THEN f.id END AS offer_id, f.expires_at,
        CASE WHEN $2 IN ('admin','rider') THEN o.after_order END AS after_order,
        ST_X(l.point::geometry) AS rx, ST_Y(l.point::geometry) AS ry,l.seen_at,
        CASE WHEN $2='admin' THEN j.surge END AS surge
      FROM orders o LEFT JOIN offers f ON f.order_id=o.id AND f.state='PENDING' AND f.expires_at>now()
      LEFT JOIN dispatch_jobs j ON j.order_id=o.id
      LEFT JOIN online_rider_locations l ON l.rider_id=o.rider_id AND $2 IN ('admin','rider')
        AND o.status IN ('READY','PICKED_UP')
      WHERE ${scope}
      ORDER BY o.created_at DESC,o.id LIMIT 26 OFFSET $3`,[id,role,Number(request.query.page??0)*25])
    reply.header('Cache-Control','no-store')
    return {orders:rows.slice(0,25),more:rows.length>25}
  })
}
