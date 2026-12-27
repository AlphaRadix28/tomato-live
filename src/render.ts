import { spawn, type ChildProcess } from 'node:child_process'

const children = new Set<ChildProcess>()
let stopping = false

function stop(code = 0) {
  if (stopping) return
  stopping = true
  process.exitCode = code
  for (const child of children) child.kill('SIGTERM')
  setTimeout(() => process.exit(code), 8_000).unref()
}

for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => stop())

function launch(entry:string, onExit:(code:number)=>void) {
  const child = spawn(process.execPath, [entry], {stdio:'inherit'})
  children.add(child)
  child.once('error', error => { console.error(entry,error.message); stop(1) })
  child.once('close', code => {
    children.delete(child)
    if (!stopping) onExit(code ?? 1)
  })
}

launch('src/migrate.ts', code => {
  if (code) return stop(code)
  for (const entry of ['src/server.ts','src/worker.ts']) {
    launch(entry, code => { console.error(entry,'exited',code); stop(code || 1) })
  }
})
