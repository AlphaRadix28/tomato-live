import { readFile, readdir } from 'node:fs/promises'
import { database } from './db.ts'

const pool = database()
const dir = new URL('../db/migrations/', import.meta.url)
const client = await pool.connect()
try {
  await client.query('BEGIN')
  await client.query('SELECT pg_advisory_xact_lock(851001)')
  await client.query('CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY)')
  for (const name of (await readdir(dir)).filter(n => n.endsWith('.sql')).sort()) {
    const result = await client.query(
      'INSERT INTO migrations VALUES ($1) ON CONFLICT DO NOTHING', [name])
    if (!result.rowCount) continue
    await client.query(await readFile(new URL(name, dir), 'utf8'))
    console.log('Applied', name)
  }
  await client.query('COMMIT')
} catch (error) {
  await client.query('ROLLBACK')
  throw error
} finally {
  client.release()
  await pool.end()
}
