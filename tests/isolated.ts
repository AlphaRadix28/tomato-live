import { randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { Pool } from 'pg'
import { after } from 'node:test'

// Live workers must never consume jobs created by a test.
export async function isolatedDatabase() {
  const schema = 'test_' + randomUUID().replaceAll('-','')
  const pool = new Pool({connectionString:process.env.DATABASE_URL, options:'-c search_path='+schema+',public'})
  await pool.query('CREATE SCHEMA '+schema)
  after(async () => {
    try { await pool.query('DROP SCHEMA '+schema+' CASCADE') }
    finally { await pool.end() }
  })
  const dir = new URL('../db/migrations/', import.meta.url)
  for (const file of (await readdir(dir)).filter(name=>name.endsWith('.sql')).sort()) {
    await pool.query(await readFile(new URL(file,dir),'utf8'))
  }
  return pool
}
