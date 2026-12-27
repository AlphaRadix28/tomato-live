import assert from 'node:assert/strict'

const target = new URL(process.argv[2] ?? 'http://127.0.0.1:'+(process.env.PORT || 3000))
const local = ['127.0.0.1','localhost','[::1]'].includes(target.hostname)
assert.ok(target.protocol==='https:' || (local && target.protocol==='http:'),'Use HTTPS outside loopback')
assert.equal(target.href,target.origin+'/','Provide only the origin, without credentials or a path')
const base = target.origin
for(const path of ['/','/docs/','/health/live','/health/ready','/openapi.json','/api/board','/studio']){
  const response=await fetch(base+path,{signal:AbortSignal.timeout(10000),redirect:'error'})
  assert.equal(response.status,path==='/studio'?404:path==='/api/board'?401:200,path)
  if(path==='/') assert.match(await response.text(),/Tomato Live/)
  if(path==='/docs/') assert.match(await response.text(),/swagger-ui/i)
  if(path==='/health/live') assert.equal((await response.json()).status,'ok')
  if(path==='/health/ready') assert.equal((await response.json()).status,'ready')
  if(path==='/openapi.json'){
    const {paths}=await response.json()
    for(const route of ['/orders','/orders/{id}/status','/riders/{id}/location',
      '/riders/{id}/offers/{offerId}/accept','/payments/webhook','/support/ask']){
      assert.ok(paths['/api'+route]?.post,route)
    }
    for(const route of ['/orders/{id}','/orders/{id}/track','/riders/{id}/offers','/board']){
      assert.ok(paths['/api'+route]?.get,route)
    }
    assert.equal(!!paths['/api/eval/actors']?.post,process.env.ENABLE_EVAL_ACTORS==='true')
    assert.ok(paths['/api/orders/{id}/track'].get.responses[200].content['text/event-stream'])
  }
  console.log(response.status,path)
}
