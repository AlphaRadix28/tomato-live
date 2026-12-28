import { createHmac } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import type { Pool } from 'pg'
import { subscribe } from './stream.ts'
import { audit, counts, latency } from './dispatch-report.ts'

const standard={seed:714,riders:100,orders:200,seconds:30,drain:60,acceptMs:100}
export const profiles={
  demo:standard,
  evaluation:{...standard,orders:300,seconds:120},
  saturation:{...standard,orders:300,seconds:25},
  failure:{...standard,riders:10,orders:20,seconds:70,drain:55},
  smoke:{...standard,riders:4,orders:6,seconds:4,drain:30}
}
type Actor={id:string,token:string}
type Point={lat:number,lng:number}
type Trip={id:string,drop:Point,picked:boolean}
const near={lat:12.9716,lng:77.5946}

export async function run(base:string, db:Pool, name:string, config:typeof standard, restart:()=>Promise<void>) {
  const {orders,riders,seconds,drain,acceptMs}=config
  const secret=process.env.PAYMENT_WEBHOOK_SECRET!
  const failure=name==='failure'
  let seed=config.seed
  const random=()=>((seed=Math.imul(1664525,seed)+1013904223>>>0)/4294967296)
  const point=()=>({lat:near.lat+(random()-.5)*.018,lng:near.lng+(random()-.5)*.018})
  const drops=Array.from({length:orders},point)
  const positions=Array.from({length:riders},point)
  const errors:string[]=[]
  const codes:Record<string,number>={}
  const times:number[]=[]
  const gps:number[]=[]
  const etaErrors:number[]=[]
  const streams:Promise<void>[]=[]
  const destinations=new Map<string,Point>()
  const ignored=new Set<string>()
  const skipOrders=new Set<string>()
  let batches=0,terminalStreams=0,pings=0,retries=0,submitted=0,delivered=0
  let restarted=false,offlineObserved=false,stop=false
  let hold=name==='saturation'
  const record=(e:unknown)=>{ errors.push(e instanceof Error?e.message:'unexpected error') }
  async function request(path:string,actor?:Actor,body?:object,extra:Record<string,string>={}) {
    const res=await fetch(base+'/api/'+path,{
      method:body?'POST':'GET',signal:AbortSignal.timeout(10000),
      headers:{...(actor?{authorization:'Bearer '+actor.token}:{}),...(body?{'content-type':'application/json'}:{}),...extra},
      body:body?JSON.stringify(body):undefined
    })
    const data=await res.json()
    const code=res.ok?String(res.status):res.status+' '+data.error?.code
    codes[code]=(codes[code]??0)+1
    if(!res.ok) throw new Error(path.split('/')[0]+' '+code)
    return data
  }
  const actors=await request('eval/actors',undefined,{riders,restaurants:5,customers:orders,near,rider_capacity:2})
  const fleet:Actor[]=actors.riders
  async function ping(r:Actor,p:Point) {
    const before=performance.now()
    await request('riders/'+r.id+'/location',r,p)
    gps.push(performance.now()-before)
    pings++
  }
  if(failure) positions[0]={lat:near.lat+.1,lng:near.lng}
  await Promise.all(fleet.map((r,i)=>ping(r,positions[i])))
  const started=new Date().toISOString()
  const start=performance.now()
  const elapsed=()=>performance.now()-start
  const until=async (ms:number)=>{await wait(Math.max(0,ms-elapsed()))}
  const window=seconds*1000
  const limit=window+drain*1000
  const status=(id:string,user:Actor,state:string)=>request('orders/'+id+'/status',user,{status:state})

  async function place(i:number) {
    await until(window*i/orders)
    submitted++
    const customer=actors.customers[i],store=actors.restaurants[i%5]
    const order=await request('orders',customer,{restaurant_id:store.id,items:[{sku:'meal',quantity:1}],
      delivery_location:drops[i]},{'Idempotency-Key':'sim-'+i})
    const id=order.id
    destinations.set(id,drops[i])
    if(failure && i<2) skipOrders.add(id)
    const event={id:'event-'+i,type:'payment.succeeded',data:{order_id:id,amount:order.total}}
    const t=Math.floor(Date.now()/1000)
    const mac=createHmac('sha256',secret).update(t+'.'+JSON.stringify(event)).digest('hex')
    await request('payments/webhook',undefined,event,{'X-Signature':'t='+t+',v1='+mac})
    await status(id,store,'ACCEPTED')
    const stream=await subscribe(base+'/api/orders/'+id+'/track',customer.token,limit+10000)
    streams.push((async()=>{
      let firstEta: {predicted:number} | undefined
      try {
        while(true) {
          const frame=await stream.next()
          if(!frame) throw new Error('early SSE close')
          if(frame.data.id!==id) throw new Error('wrong stream')
          if(frame.event==='location' && frame.data.seen_at) times.push(Date.now()-Date.parse(frame.data.seen_at))
          if(frame.data.status==='DELIVERED') {
            if(firstEta) etaErrors.push(Math.abs(firstEta.predicted-Date.now())/60000)
            terminalStreams++
            break
          }
          if(!firstEta && typeof frame.data.eta_minutes==='number')
            firstEta={predicted:Date.now()+frame.data.eta_minutes*60000}
        }
      } finally { await stream.close() }
    })().catch(record))
    await status(id,store,'READY')
  }

  async function ride(r:Actor,i:number) {
    const route:Trip[]=[]
    const path='riders/'+r.id
    let tick=0
    while(!stop && elapsed()<limit) {
      await until(tick*1000+i*1000/riders)
      if(stop) return
      const move=tick>0 && tick%5===0
      tick++
      if(failure && i===0 && elapsed()<62000) continue
      if(failure && i===0 && !offlineObserved) {
        offlineObserved=(await request(path,r)).online===false
        positions[i]=near
        await ping(r,near)
      }
      if(move) {
        const pickups=route.filter(t=>!t.picked)
        const delivery=route[0]
        if(pickups.length) {
          positions[i]=near
          await ping(r,near)
          for(const trip of pickups) {
            await status(trip.id,r,'PICKED_UP')
            trip.picked=true
          }
        } else if(delivery && !hold) {
          positions[i]=delivery.drop
          await ping(r,delivery.drop)
          await status(delivery.id,r,'DELIVERED')
          route.shift()
          delivered++
        } else {
          const p=positions[i]
          positions[i]={lat:p.lat+.0001*Math.sin(i+tick),lng:p.lng+.0001*Math.cos(i+tick)}
          await ping(r,positions[i])
        }
      }
      const {offers}=await request(path+'/offers',r)
      for(const {offer_id,order_id} of offers) {
        if(skipOrders.delete(order_id)) ignored.add(offer_id)
        if(ignored.has(offer_id)) continue
        const drop=destinations.get(order_id)
        if(!drop) throw new Error('foreign order in test fleet')
        await wait(acceptMs)
        const accept=()=>request(path+'/offers/'+offer_id+'/accept',r,{})
        const assigned=await accept()
        if(assigned.rider_id!==r.id || assigned.id!==order_id) throw new Error('unexpected assignment')
        if(failure) {await accept();retries++}
        route.push({id:order_id,drop,picked:false})
        if (route.length===2 && process.env.ENABLE_BATCHING==='true') {
          const {orders}=await request('board',r)
          const second=orders.find((o:{after_order:string|null})=>o.after_order)
          if (second) {
            batches++
            if (second.id===route[0].id) route.reverse()
          }
        }
      }
    }
  }

  let lockWaiters=0,oldestDueMs=0
  async function sample() {
    const {rows:[row]}=await db.query(`SELECT
      (SELECT count(*)::int FROM pg_stat_activity WHERE application_name=current_schema()
        AND wait_event_type='Lock') AS waiting,
      coalesce(max(extract(epoch FROM statement_timestamp()-due_at)*1000),0)::float8 AS overdue
      FROM dispatch_jobs WHERE due_at<=statement_timestamp()`)
    lockWaiters=Math.max(lockWaiters,row.waiting)
    oldestDueMs=Math.max(oldestDueMs,row.overdue)
  }
  const drivers=fleet.map((r,i)=>ride(r,i).catch(record))
  const placements=Array.from({length:orders},(_,i)=>place(i).catch(record))
  const recovery=failure?until(10000).then(restart).then(()=>{restarted=true}).catch(record):Promise.resolve()
  for(let sec=1;sec<=seconds;sec++) {
    await until(sec*1000)
    if(sec%15===0) console.log({sec,submitted,delivered,errors:errors.length})
    if(sec<seconds) await sample()
  }
  const atWindow=await counts(db)
  console.log('Window ended',atWindow)
  hold=false
  await Promise.all(placements)
  while(elapsed()<limit && (delivered<orders || terminalStreams<orders)) {
    await wait(250)
    await sample()
  }
  const elapsedSeconds=Number((elapsed()/1000).toFixed(2))
  stop=true
  await Promise.all([...drivers,...streams,recovery])
  const final=await counts(db)
  const history=await audit(db)
  return {started,results:{batching:process.env.ENABLE_BATCHING==='true',surge:process.env.ENABLE_SURGE==='true',batches,submitted,atWindow,final,elapsedSeconds,terminalStreams,pings,
    etaAbsoluteErrorMinutes:latency(etaErrors), pingHttpMs:latency(gps),pingToStreamMs:latency(times),maxSampledLockWaiters:lockWaiters,
    maxSampledOverdueMs:Math.round(oldestDueMs),...history,ignored:ignored.size,retries,
    restarted,offlineObserved,codes,errors}}
}
