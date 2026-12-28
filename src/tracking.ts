import { Client, type Pool } from 'pg'
import type { FastifyInstance } from 'fastify'
import { ApiError, requireRole, type auth } from './auth.ts'

function etaSetting(name:string, fallback:number, min:number, max:number) {
  const raw=process.env[name]
  if (raw === undefined || raw === '') return fallback
  const value=Number(raw)
  if (!Number.isFinite(value) || value<min || value>max) throw new Error('Invalid '+name)
  return value
}

const roadFactor=etaSetting('ETA_ROAD_FACTOR',1.25,1,4)
const speed=etaSetting('ETA_SPEED_METERS_PER_MINUTE',250,25,1500)
const pickupMinutes=etaSetting('ETA_PICKUP_MINUTES',3,0,60)
const handoffMinutes=etaSetting('ETA_HANDOFF_MINUTES',1,0,60)

type Row = {
  id: string, customer_id:string, status: string, total: number, paid: boolean, rider_id: string | null,
  seen_at: Date | null, remaining_ms: number | null, revision: string | null,
  lat: number | null, lng: number | null, metres: number | null, has_prior: boolean
  as_of: Date, promised_at: Date | null, ready_at: Date | null,
  accepted_at: Date | null, assigned_at: Date | null
}

async function readRows(pool: Pool, ids: string[], customers: string[], evidence: boolean) {
  const { rows } = await pool.query<Row>(`
    SELECT o.id,o.customer_id,o.status,o.total,o.paid_at IS NOT NULL AS paid,
      statement_timestamp() AS as_of,o.promised_at,o.ready_at,
      CASE WHEN $3 AND o.status='ACCEPTED' THEN (SELECT recorded_at FROM order_events
        WHERE order_id=o.id AND event_type='ACCEPTED' ORDER BY version DESC LIMIT 1) END AS accepted_at,
      CASE WHEN $3 AND o.status='READY' THEN (SELECT accepted_at FROM offers
        WHERE order_id=o.id AND state='ASSIGNED') END AS assigned_at,
      CASE WHEN o.status IN ('READY','PICKED_UP') THEN o.rider_id END AS rider_id,
      (prior.id IS NOT NULL) AS has_prior,
      l.seen_at,l.revision,ST_Y(l.point::geometry) AS lat,ST_X(l.point::geometry) AS lng,
      greatest(0,ceil(extract(epoch FROM l.seen_at + interval '60 seconds' - statement_timestamp())*1000))::int AS remaining_ms,
      CASE WHEN EXISTS (SELECT FROM orders other WHERE other.rider_id=o.rider_id
             AND other.status IN ('READY','PICKED_UP') AND other.id<>o.id
             AND other.id IS DISTINCT FROM o.after_order AND other.after_order IS DISTINCT FROM o.id)
             THEN NULL
           WHEN prior.id IS NOT NULL THEN
             (CASE WHEN o.status='READY' OR prior.status='READY'
               THEN ST_Distance(l.point,o.pickup,false)+ST_Distance(o.pickup,prior.dropoff,false)
               ELSE ST_Distance(l.point,prior.dropoff,false) END)
             +ST_Distance(prior.dropoff,o.dropoff,false)
           WHEN o.status='READY' THEN ST_Distance(l.point,o.pickup,false)+ST_Distance(o.pickup,o.dropoff,false)
           ELSE ST_Distance(l.point,o.dropoff,false) END AS metres
    FROM orders o JOIN actors a ON a.id=o.customer_id AND a.enabled AND a.role='customer'
    LEFT JOIN orders prior ON prior.id=o.after_order AND prior.status IN ('READY','PICKED_UP')
    LEFT JOIN rider_locations l ON l.rider_id=o.rider_id AND o.status IN ('READY','PICKED_UP')
    JOIN unnest($1::uuid[], $2::uuid[]) AS requested(order_id,customer_id)
      ON o.id=requested.order_id AND o.customer_id=requested.customer_id`,[ids,customers,evidence])
  return rows
}

function formatSnapshot(row:Row | undefined) {
  if (!row) throw new ApiError(404,'NOT_FOUND','Order not found')
  const fresh = (row.remaining_ms ?? 0)>0
  const data = {
    id:row.id, status:row.status, total:row.total, paid:row.paid, rider_id:row.rider_id,
    seen_at:row.seen_at, stale:!!row.rider_id && !fresh,
    location:fresh ? {lat:row.lat,lng:row.lng} : null,
    eta_minutes:fresh && row.metres !== null
      ? Math.ceil(row.metres * roadFactor / speed + (row.status==='READY' ? pickupMinutes : handoffMinutes) + (row.has_prior ? handoffMinutes : 0)) : null
  }
  const {as_of,promised_at,ready_at,accepted_at,assigned_at}=row
  return {data, revision:row.revision, remaining:row.remaining_ms,
    evidence:{as_of,promised_at,ready_at,accepted_at,assigned_at}}
}

export async function snapshot(pool: Pool, id: string, customer: string, evidence = false) {
  const [row]=await readRows(pool,[id],[customer],evidence)
  return formatSnapshot(row)
}

type Subscription = { refresh:()=>void, close:()=>void }

export function tracking(app: FastifyInstance, pool: Pool, jwt: ReturnType<typeof auth>) {
  const streams = new Set<Subscription>()
  // Index by the same keys used in NOTIFY payloads, including both orders on a paired ride.
  const topics = new Map<string,Set<Subscription>>()
  function join(key:string, stream:Subscription) {
    let members=topics.get(key)
    if (!members) topics.set(key,members=new Set())
    members.add(stream)
    return () => {
      members.delete(stream)
      if (!members.size) topics.delete(key)
    }
  }
  let listener: Client | undefined
  let stopping = false

  // One dedicated connection per API process. Periodic reads recover missed notifications.
  async function listen() {
    if (listener || stopping || !streams.size) return
    const client = new Client({connectionString:process.env.DATABASE_URL,connectionTimeoutMillis:3000})
    listener = client
    function disconnected() {
      if (listener === client) listener = undefined
    }
    client.on('error',disconnected)
    client.on('end',disconnected)
    client.on('notification', ({payload}) => {
      if (payload) topics.get(payload)?.forEach(stream=>stream.refresh())
    })
    try {
      await client.connect()
      await client.query('LISTEN tomato_tracking')
      for (const stream of streams) stream.refresh()
    } catch {
      disconnected()
      await client.end().catch(()=>{})
    }
  }
  // Batch synchronous notification fan-out. Each order/customer pair is authorized in SQL.
  type PendingRead = {id:string,customer:string,result:ReturnType<typeof snapshot>,
    resolve:(row:Row)=>void,reject:(error:unknown)=>void}
  const reads = new Map<string,PendingRead>()
  async function flushReads() {
    const batch=[...reads.values()]
    reads.clear()
    try {
      const rows=await readRows(pool,batch.map(r=>r.id),batch.map(r=>r.customer),false)
      const byId=new Map(rows.map(row=>[row.id+':'+row.customer_id,row]))
      for (const read of batch) {
        const row=byId.get(read.id+':'+read.customer)
        if (row) read.resolve(row)
        else read.reject(new ApiError(404,'NOT_FOUND','Order not found'))
      }
    } catch (error) {
      for (const read of batch) read.reject(error)
    }
  }
  function read(id:string,customer:string) {
    const key=id+':'+customer
    const current=reads.get(key)
    if (current) return current.result
    const {promise,resolve,reject}=Promise.withResolvers<Row>()
    const result=promise.then(formatSnapshot)
    if (!reads.size) queueMicrotask(flushReads)
    reads.set(key,{id,customer,result,resolve,reject})
    return result
  }
  let ticks=0
  const reconcile = setInterval(()=>{
    if (!listener || ++ticks%6===0) for (const stream of streams) stream.refresh()
    void listen()
  },5000).unref()
  app.addHook('preClose',async ()=>{
    stopping = true
    clearInterval(reconcile)
    for (const stream of streams) stream.close()
    await listener?.end()
  })

  app.get<{Params:{id:string}}>('/api/orders/:id/track',{
    exposeHeadRoute:false,
    schema:{
      summary:'Subscribe to your order via Server-Sent Events',
      description:'Bearer-authenticated stream. Each connection starts with a snapshot. Status, location and stale events carry the current order, location, seen_at, stale and eta_minutes. ETA is an estimate using distance and configured speed, with no live traffic data. Reconnect for a fresh snapshot. Terminal orders close the stream.',
      security:[{bearer:[]}],
      params:{type:'object',required:['id'],properties:{id:{type:'string',format:'uuid'}}},
      response:{200:{description:'Private order stream',content:{'text/event-stream':{schema:{type:'string'}}}}}
    }
  },async (request,reply)=>{
    const { actor,expiresAt } = await jwt.session(request)
    requireRole(actor,'customer')
    const id = request.params.id.toLowerCase()
    const load = ()=>read(id,actor.id)
    let previous = await load()
    if (reply.raw.destroyed || stopping) return
    const customerKey='customer:'+actor.id
    if ((topics.get(customerKey)?.size ?? 0)>=6) {
      reply.header('Retry-After','5')
      throw new ApiError(429,'RATE_LIMITED','Close another tracking tab')
    }
    reply.hijack()
    const res = reply.raw
    res.writeHead(200,{
      'Content-Type':'text/event-stream; charset=utf-8',
      'Cache-Control':'private, no-store, no-transform',
      'X-Accel-Buffering':'no',
      'X-Request-Id':request.id
    })
    let busy = false
    let dirty = false
    let staleTimer: NodeJS.Timeout | undefined
    const stream: Subscription = {refresh,close}
    const leaveCustomer=join(customerKey,stream)
    const leaveOrder=join('order:'+id,stream)
    let leaveRider=previous.data.rider_id ? join('rider:'+previous.data.rider_id,stream) : undefined
    const expiry = setTimeout(close,Math.max(0,expiresAt-Date.now()))
    const heartbeat = setInterval(()=>write(': keep-alive\n\n'),15000)
    streams.add(stream)
    res.once('close',close)
    res.once('error',close)

    function close() {
      if (!streams.delete(stream)) return
      leaveRider?.()
      leaveOrder()
      leaveCustomer()
      clearTimeout(expiry)
      clearInterval(heartbeat)
      clearTimeout(staleTimer)
      if (!res.destroyed) res.end()
    }
    function write(frame:string) {
      if (!streams.has(stream)) return
      if (Date.now()>=expiresAt || res.destroyed || !res.write(frame)) close()
    }
    function send(event:string) {
      const {data,remaining} = previous
      clearTimeout(staleTimer)
      write('event: '+event+'\ndata: '+JSON.stringify(data)+'\n\n')
      if (!streams.has(stream)) return
      if (data.status==='DELIVERED'||data.status==='CANCELLED') return close()
      if (remaining && remaining>0) staleTimer=setTimeout(refresh,remaining)
    }
    async function refresh() {
      if (!streams.has(stream)) return
      if (busy) { dirty=true; return }
      busy=true
      try {
        do {
          dirty=false
          const current = await load()
          if (!streams.has(stream)) return
          const before=previous.data, after=current.data
          const statusChanged = before.status!==after.status || before.paid!==after.paid ||
            before.rider_id!==after.rider_id
          const moved = previous.revision!==current.revision || before.stale!==after.stale || before.eta_minutes!==after.eta_minutes
          previous=current
          if (before.rider_id!==after.rider_id) {
            leaveRider?.()
            leaveRider=after.rider_id ? join('rider:'+after.rider_id,stream) : undefined
            // Recover a ping committed while changing subscriptions.
            dirty=!!after.rider_id
          }
          if (statusChanged) send('status')
          else if (moved) send(after.stale?'stale':'location')
        } while (dirty)
      } catch { close() }
      finally { busy=false }
    }
    send('snapshot')
    // Catch commits between the authorized read and subscription registration.
    if (streams.has(stream)) {
      void listen()
      void refresh()
    }
  })
}
