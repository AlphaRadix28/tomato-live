import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

const password = randomBytes(24).toString('hex')
const config = readFileSync('.env.example', 'utf8')
  .replace('POSTGRES_PASSWORD=', 'POSTGRES_PASSWORD=' + password)
  .replace('REPLACE_ME', password)
  .replace('JWT_SECRET=', 'JWT_SECRET=' + randomBytes(32).toString('hex'))
  .replace('PAYMENT_WEBHOOK_SECRET=', 'PAYMENT_WEBHOOK_SECRET=' + randomBytes(32).toString('hex'))
  .replace('ENABLE_EVAL_ACTORS=false', 'ENABLE_EVAL_ACTORS=true')
writeFileSync('.env', config, { flag: 'wx', mode: 0o600 })
