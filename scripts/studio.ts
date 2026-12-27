import { randomUUID } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { Pool } from 'pg'
import { buildApp } from '../src/app.ts'
import { auth } from '../src/auth.ts'

const url=new URL(process.env.DATABASE_URL!)
if (!['localhost','127.0.0.1','[::1]'].includes(url.hostname)) throw Error('Local PostGIS required')
const admin=new Pool({connectionString:url.href})
const schema='studio_'+randomUUID().replaceAll('-','')
url.searchParams.set('options','-c search_path='+schema+',public')
Object.assign(process.env,{DATABASE_URL:url.href,JWT_SECRET:randomUUID(),PAYMENT_WEBHOOK_SECRET:randomUUID(),
  ENABLE_BATCHING:'true',ENABLE_SURGE:'true',MODEL_URL:''})
const pool=new Pool({connectionString:url.href})
const app=await buildApp(pool,true)
let worker: ReturnType<typeof spawn> | undefined
const keys:Record<string,string>={}
const host='127.0.0.1:3080'
app.get('/studio',{schema:{hide:true}},async(request,reply)=>{
  if (request.headers.host!==host || request.headers['sec-fetch-site']!=='same-origin') return reply.code(403).send()
  return reply.header('Cache-Control','no-store').send(keys)
})
await admin.query('CREATE SCHEMA '+schema)
try {
  execFileSync(process.execPath,['src/migrate.ts'])
  const near={lat:12.9716,lng:77.5946}
  const {customers:[customer],restaurants:[store],riders:[rider]}=(await app.inject({
    method:'POST',url:'/api/eval/actors',payload:{customers:1,restaurants:1,riders:1,rider_capacity:2,near}
  })).json()
  const {rows:[ops]}=await pool.query("INSERT INTO actors(role) VALUES ('admin') RETURNING id,role")
  Object.assign(keys,{riderId:rider.id,admin:await auth(pool).sign(ops),restaurant:store.token,rider:rider.token,customer:customer.token})
  // Synthetic paid tickets. All subsequent transitions use the normal HTTP and worker paths.
  for (const [i,status] of ['PLACED','ACCEPTED','PLACED','READY','READY'].entries()) {
    const res=await app.inject({method:'POST',url:'/api/orders',
      headers:{authorization:'Bearer '+customer.token,'idempotency-key':randomUUID()},
      payload:{restaurant_id:store.id,items:[{sku:'meal',quantity:i%3+1}],
        delivery_location:{lat:near.lat+.004+i*.001,lng:near.lng+.008+i*.003}}})
    if(res.statusCode!==201) throw Error(res.body)
    const id=res.json().id
    await pool.query('UPDATE orders SET paid_at=now() WHERE id=$1',[id])
    for(const next of status==='READY'?['ACCEPTED','READY']:status==='ACCEPTED'?['ACCEPTED']:[]) {
      const change=await app.inject({method:'POST',url:'/api/orders/'+id+'/status',
        headers:{authorization:'Bearer '+store.token},payload:{status:next}})
      if(change.statusCode!==200) throw Error(change.body)
    }
  }
  await app.listen({host:'127.0.0.1',port:3080})
  worker=spawn(process.execPath,['src/worker.ts'],{stdio:'inherit'})
  console.log('Synthetic dashboard http://'+host)
  await new Promise<void>(resolve=>{
    process.once('SIGTERM',resolve)
    process.once('SIGINT',resolve)
    worker!.once('exit',()=>resolve())
  })
} finally {
  if(worker && worker.exitCode===null && !worker.signalCode) {
    const exited=once(worker,'exit')
    worker.kill('SIGTERM')
    await exited
  }
  await app.close()
  await pool.end()
  await admin.query('DROP SCHEMA '+schema+' CASCADE')
  await admin.end()
}
