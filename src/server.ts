import { buildApp } from './app.ts'
import { database } from './db.ts'

const pool = database()
const app = await buildApp(pool, process.env.ENABLE_EVAL_ACTORS === 'true')
app.addHook('onClose', () => pool.end())
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => { void app.close() })
}
const port = Number(process.env.PORT || 3000)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT')
console.log('Tomato Live', await app.listen({ port, host: process.env.HOST || '127.0.0.1' }))
