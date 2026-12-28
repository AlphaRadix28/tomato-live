import { setTimeout as wait } from 'node:timers/promises'
import { Client } from 'pg'
import { database } from './db.ts'
import { dispatchOne } from './dispatch.ts'

const pool = database()
let running = true
let pending = false
let wake: (()=>void) | undefined
let listener: Client | undefined
let retryAt = 0
let heartbeatDue = 0

// Notifications shorten the wait. The durable queue and timed poll still handle
// missed signals, delayed retries, expirations and database reconnections.
async function listen() {
  const client = new Client({connectionString:process.env.DATABASE_URL,connectionTimeoutMillis:3000})
  listener=client
  function disconnected() {
    if (listener===client) {
      listener=undefined
      retryAt=Date.now()+5000
    }
  }
  client.on('error',disconnected)
  client.on('end',disconnected)
  client.on('notification',()=>{
    pending=true
    wake?.()
  })
  try {
    await client.connect()
    await client.query('LISTEN tomato_dispatch')
  } catch {
    disconnected()
    await client.end().catch(()=>{})
  }
}

function idle() {
  return new Promise<void>(resolve=>{
    const timer=setTimeout(done,250)
    function done(){
      clearTimeout(timer)
      wake=undefined
      resolve()
    }
    wake=done
  })
}

for (const signal of ['SIGTERM','SIGINT']) process.once(signal, () => {
  running=false
  wake?.()
})
console.log('Tomato Live dispatch worker started')
while (running) {
  try {
    if (!listener && Date.now()>=retryAt) void listen()
    pending=false
    const worked = await dispatchOne(pool)
    if (Date.now() >= heartbeatDue) {
      await pool.query('UPDATE worker_health SET last_poll=clock_timestamp() WHERE singleton')
      heartbeatDue = Date.now() + 5000
      const {rows:[failures]} = await pool.query(`SELECT count(*)::int AS jobs,
        COALESCE(floor(extract(epoch FROM clock_timestamp()-min(first_failed_at))),0)::int AS oldest_seconds
        FROM dispatch_jobs WHERE failure_count>=2`)
      if (failures.jobs) console.error(JSON.stringify({event:'dispatch_failures',...failures}))
    }
    if (!worked && running && !pending) await idle()
  } catch (error) {
    console.error('Dispatch transaction rolled back',(error as {code?:string}).code)
    await wait(500)
  }
}
await listener?.end()
await pool.end()
