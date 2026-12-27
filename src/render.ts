import { spawn } from 'node:child_process'

const children: ReturnType<typeof spawn>[] = []
let stopping = false

function stop(code = 0) {
  if (stopping) return
  stopping = true
  for (const child of children) child.kill('SIGTERM')
  setTimeout(() => process.exit(code), 8_000).unref()
}

for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => stop())

const migration = spawn(process.execPath, ['src/migrate.ts'], { stdio: 'inherit' })
const migrationCode = await new Promise<number>(resolve => migration.once('exit', code => resolve(code ?? 1)))
if (migrationCode !== 0) stop(migrationCode)
else {
  for (const entry of ['src/server.ts', 'src/worker.ts']) {
    const child = spawn(process.execPath, [entry], { stdio: 'inherit' })
    children.push(child)
    child.once('exit', code => { if (!stopping && code !== 0) stop(code ?? 1) })
  }
}

await new Promise<void>(resolve => {
  if (stopping) resolve()
  else process.once('SIGTERM', resolve)
})
