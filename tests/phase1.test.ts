import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { SignJWT } from 'jose'
import { buildApp } from '../src/app.ts'
import { auth } from '../src/auth.ts'
import { isolatedDatabase } from './isolated.ts'

process.env.JWT_SECRET = randomBytes(32).toString('hex')
process.env.PAYMENT_WEBHOOK_SECRET = randomBytes(32).toString('hex')
process.env.JWT_ISSUER = 'tomato-live'
process.env.JWT_AUDIENCE = 'tomato-api'
const pool = await isolatedDatabase()
const app = await buildApp(pool, true)
const url = '/api/eval/actors'
const payload = { riders: 2, restaurants: 1, customers: 1, near: { lat: 12.97, lng: 77.59 }, rider_capacity: 2 }
const get = (url: string, token: string) =>
  app.inject({ url, headers: { authorization: 'Bearer ' + token } })
after(async () => {
  await app.close()
})

test('docs expose only active routes and hide the disabled hook', async () => {
  const safe = await buildApp(pool)
  try {
    assert.equal((await safe.inject({ method: 'POST', url, payload })).statusCode, 404)
    assert.equal(safe.swagger().paths?.[url], undefined)
    assert.equal((await app.inject('/docs/')).statusCode, 200)
    const spec = (await app.inject('/openapi.json')).json()
    assert.equal(spec.openapi, '3.1.0')
    assert.ok(spec.paths[url].post)
    assert.ok(spec.paths['/api/orders'].post)
  } finally { await safe.close() }
})

test('reject malformed or privileged inputs with matching request IDs', async () => {
  for (const bad of [{ riders: '2' }, { customers: -1 }, { admins: 1 }, { rider_capacity: 0 },
    { near: { lat: 91, lng: 0 } }, { riders: 1001 }, { restaurants: 0.5 }]) {
    const response = await app.inject({ method: 'POST', url, payload: { ...payload, ...bad } })
    assert.equal(response.statusCode, 400)
    assert.equal(response.json().error.code, 'INVALID_REQUEST')
    assert.equal(response.json().error.request_id, response.headers['x-request-id'])
  }
})

test('missing and malformed JWTs are rejected', async () => {
  assert.equal((await app.inject('/api/me')).statusCode, 401)
  assert.equal((await get('/api/me', 'broken')).statusCode, 401)
})

test('readiness requires a recent dispatch poll', async () => {
  assert.equal((await app.inject('/health/live')).statusCode, 200)
  for (const [age,status] of [[null,503],[21,503],[0,200]]) {
    await pool.query("UPDATE worker_health SET last_poll=now()-make_interval(secs=>$1)",[age])
    assert.equal((await app.inject('/health/ready')).statusCode,status)
  }
})

test('real actors, menu, coordinates, slot counts and account boundaries', async t => {
  const response = await app.inject({ method: 'POST', url, payload })
  assert.equal(response.statusCode, 200, response.body.slice(0, 70))
  const { riders, restaurants, customers } = response.json()
  const ids = [...riders, ...restaurants, ...customers].map(a => a.id)
  t.after(async () => { await pool.query('DELETE FROM actors WHERE id=ANY($1::uuid[])', [ids]) })
  assert.deepEqual([riders.length, restaurants.length, customers.length], [2,1,1])
  assert.equal(new Set(ids).size, 4)
  assert.equal(riders[0].capacity, 2)
  for (const [role, actor] of [['rider', riders[0]], ['customer', customers[0]], ['restaurant', restaurants[0]]]) {
    assert.deepEqual((await get('/api/me', actor.token)).json(), { id: actor.id, role })
  }
  const route = '/api/riders/' + riders[0].id
  assert.deepEqual((await get(route, riders[0].token)).json(), { id: riders[0].id, capacity: 2, online: false })
  assert.equal((await get(route, riders[1].token)).statusCode, 404)
  assert.equal((await get(route, customers[0].token)).statusCode, 403)
  const meal = await pool.query(`SELECT ST_X(pickup::geometry) AS lng, ST_Y(pickup::geometry) AS lat, unit_price
    FROM restaurants JOIN menu ON restaurants.id=menu.restaurant_id WHERE restaurants.id=$1`, [restaurants[0].id])
  assert.deepEqual(meal.rows[0], { ...payload.near, unit_price: 24900 })
  const fake = await auth(pool).sign({ id: riders[0].id, role: 'admin' })
  assert.equal((await get('/api/me', fake)).statusCode, 401)
  for (const [expiry, audience, issuer, key] of [
    [0, 'tomato-api', 'tomato-live', process.env.JWT_SECRET!],
    ['1h', 'other', 'tomato-live', process.env.JWT_SECRET!],
    ['1h', 'tomato-api', 'other', process.env.JWT_SECRET!],
    ['1h', 'tomato-api', 'tomato-live', randomBytes(32).toString('hex')]
  ] as const) {
    const token = await new SignJWT({ role: 'rider' }).setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(issuer).setAudience(audience).setSubject(riders[0].id)
      .setExpirationTime(expiry).sign(Buffer.from(key))
    assert.equal((await get('/api/me', token)).statusCode, 401)
  }
  await pool.query('UPDATE actors SET enabled=false WHERE id=$1', [riders[0].id])
  assert.equal((await get(route, riders[0].token)).statusCode, 401)
})

test('private admin provisioned outside the public hook', async t => {
  const { rows: [admin] } = await pool.query("INSERT INTO actors(role) VALUES ('admin') RETURNING id, role")
  t.after(async () => { await pool.query('DELETE FROM actors WHERE id=$1', [admin.id]) })
  assert.deepEqual((await get('/api/me', await auth(pool).sign(admin))).json(), admin)
})

test('reviewer entry page loads without credentials and protected data is never cached',async()=>{
  const home=await app.inject('/')
  assert.equal(home.statusCode,200)
  assert.match(home.body,/href="\/docs\/"/)
  assert.equal((await app.inject('/studio')).statusCode,404)
  const denied=await app.inject('/api/board')
  assert.equal(denied.statusCode,401)
  assert.match(String(denied.headers['cache-control']),/no-store/)
  assert.equal(denied.json().error.request_id,denied.headers['x-request-id'])
})
