import { setTimeout as wait } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { database } from '../src/db.ts'
import { nearestRider } from '../src/locations.ts'

const url = 'http://127.0.0.1:' + (process.env.PORT || 3000)
const near = { lat: 12.9716, lng: 77.5946 }
const pool = database()
const setup = await fetch(url+'/api/eval/actors', {
  method:'POST', headers:{'content-type':'application/json'},
  body:JSON.stringify({riders:1000,customers:0,restaurants:0,rider_capacity:2,near})
})
assert.equal(setup.status,200)
const { riders } = await setup.json() as { riders: {id:string, token:string}[] }
const ids = riders.map(r=>r.id)
const durations: number[] = []
const searches: number[] = []
function stats(samples: number[]) {
  samples.sort((a,b)=>a-b)
  const percentile = (p:number) => Number(samples[Math.ceil(samples.length*p)-1].toFixed(2))
  return { count:samples.length, p50_ms:percentile(.5), p95_ms:percentile(.95), p99_ms:percentile(.99) }
}
try {
  assert.equal((await pool.query('SELECT id FROM actors WHERE id=ANY($1::uuid[])',[ids])).rowCount,1000)
  const start = performance.now()
  for (let tick=0; tick<600; tick++) {
    await wait(Math.max(0,start+tick*100-performance.now()))
    const offset = tick%50*20
    await Promise.all(riders.slice(offset,offset+20).map(async (rider,i) => {
      const before = performance.now()
      const response = await fetch(url+'/api/riders/'+rider.id+'/location',{
        method:'POST',headers:{authorization:'Bearer '+rider.token,'content-type':'application/json'},
        body:JSON.stringify({ lat:near.lat+((offset+i)*37%1000-500)*.00015, lng:near.lng+tick*.00001 })
      })
      await response.text()
      assert.equal(response.status,200)
      durations.push(performance.now()-before)
    }))
    if (tick%10===9) {
      const before = performance.now()
      assert.ok(await nearestRider(pool,near))
      searches.push(performance.now()-before)
    }
  }
  const result = await pool.query(`SELECT count(*)::int AS rows, min(revision)::int AS min_updates
    FROM rider_locations WHERE rider_id=ANY($1::uuid[])`, [ids])
  console.log({seconds:(performance.now()-start)/1000,writes:stats(durations),lookups:stats(searches),...result.rows[0]})
  assert.deepEqual(result.rows[0],{rows:1000,min_updates:12})
} finally {
  await pool.query('DELETE FROM actors WHERE id=ANY($1::uuid[]) AND role=\'rider\'',[ids])
  await pool.end()
}
