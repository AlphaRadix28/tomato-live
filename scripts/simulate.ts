import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { Pool } from 'pg'
import { buildApp } from '../src/app.ts'
import { run, profiles } from './traffic.ts'

const name=process.argv[2] ?? 'demo'
if (!Object.hasOwn(profiles,name)) throw new Error('Choose '+Object.keys(profiles).join(', '))
const profile=profiles[name as keyof typeof profiles]
// Each run gets private, ephemeral signing material independent of the developer API.
process.env.JWT_SECRET=randomUUID()
process.env.PAYMENT_WEBHOOK_SECRET=randomUUID()
const url=new URL(process.env.DATABASE_URL!)
assert.ok(['localhost','127.0.0.1','[::1]'].includes(url.hostname),'Use local PostGIS only')
const schema='sim_'+randomUUID().replaceAll('-','')
const admin=new Pool({connectionString:url.href})
await admin.query('CREATE SCHEMA '+schema)
url.searchParams.set('options','-c search_path='+schema+',public -c application_name='+schema)
const db=new Pool({connectionString:url.href,max:10})
const env={...process.env,DATABASE_URL:url.href}
const startWorker=()=>spawn(process.execPath,['src/worker.ts'],{env,stdio:'inherit'})
const workers:ReturnType<typeof startWorker>[]=[]
async function stop(index:number) {
  const worker=workers[index]
  if (worker.exitCode!==null || worker.signalCode!==null) return
  const exited=once(worker,'exit')
  worker.kill('SIGTERM')
  await exited
}
async function restart() {
  await stop(0)
  workers[0]=startWorker()
}
const app=await buildApp(db,true)
try {
  assert.equal((await db.query('SELECT current_schema() AS name')).rows[0].name,schema)
  execFileSync(process.execPath,['src/migrate.ts'],{env})
  const base=await app.listen({host:'127.0.0.1',port:0})
  workers.push(startWorker(),startWorker())
  const report=await run(base,db,name,profile,restart)
  const output={run:name,seed:profile.seed,started:report.started,profile,...report.results}
  await mkdir("docs",{recursive:true})
  const file='docs/run-'+name+'.json'
  await writeFile(file,JSON.stringify(output,null,2)+'\n')
  console.log(file,JSON.stringify(output))
  assert.equal(workers.every(w=>w.exitCode===null && w.signalCode===null),true)
  assert.equal(output.final.delivered,profile.orders)
  assert.equal(output.final.created,profile.orders)
  assert.equal(output.final.held+output.final.queued,0)
  assert.equal(output.terminalStreams,profile.orders)
  assert.ok(output.pingToStreamMs.samples>0)
  assert.ok(Object.values(output.violations).every(n=>n===0),'Assignment invariant failed')
  assert.equal(output.errors.length,0)
  if(name==='saturation') {
    assert.equal(output.atWindow.held,profile.riders*2)
    assert.equal(output.atWindow.queued,profile.orders-profile.riders*2)
  }
  if(name==='failure') {
    assert.ok(output.expired>0 && output.retries>0 && output.offlineObserved && output.restarted)
  }
} finally {
  await Promise.all(workers.map((_,i)=>stop(i)))
  await app.close()
  await db.end()
  await admin.query('DROP SCHEMA '+schema+' CASCADE')
  await admin.end()
}
