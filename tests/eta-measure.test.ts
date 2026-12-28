import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'

test('ETA measurement compares stream predictions with delivery',async t=>{
  const server=createServer((_request,response)=>{
    response.writeHead(200,{'content-type':'text/event-stream'})
    response.write('event: snapshot\ndata: {"status":"PICKED_UP","eta_minutes":2}\n\n')
    response.end('event: status\ndata: {"status":"DELIVERED","eta_minutes":null}\n\n')
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>server.close())
  const address=server.address()
  assert.ok(address && typeof address!=='string')
  const child=spawn(process.execPath,['scripts/measure-eta.ts'],{
    env:{...process.env,DEMO_ORIGIN:'http://127.0.0.1:'+address.port,
      ETA_ORDER_ID:'00000000-0000-0000-0000-000000000001',ETA_CUSTOMER_TOKEN:'test-token'},
    stdio:['ignore','pipe','pipe']
  })
  let output=''
  let errors=''
  child.stdout.on('data',chunk=>output+=chunk)
  child.stderr.on('data',chunk=>errors+=chunk)
  const [code]=await once(child,'close')
  assert.equal(code,0,errors)
  const result=JSON.parse(output)
  assert.equal(result.samples,1)
  assert.ok(result.first_error_minutes>=1.99 && result.first_error_minutes<=2)
  assert.equal(result.first_error_minutes,result.mean_absolute_error_minutes)
})
