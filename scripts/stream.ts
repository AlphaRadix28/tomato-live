import { setTimeout as wait } from 'node:timers/promises'

// Consume the named, single-data-line events emitted by the tracking route.
export async function subscribe(url: string, token: string, timeoutMs = 10000) {
  const response = await fetch(url, {
    headers: {authorization:'Bearer '+token,accept:'text/event-stream'},
    redirect:'error',signal:AbortSignal.timeout(timeoutMs)
  })
  if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('text/event-stream'))
    throw Object.assign(new Error('Tracking unavailable: HTTP '+response.status),{status:response.status})
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let pending = ''
  async function next() {
    while (true) {
      const end = pending.indexOf('\n\n')
      if (end<0) {
        const chunk = await reader.read()
        if (chunk.done) return null
        pending += chunk.value
        continue
      }
      const frame = pending.slice(0,end)
      pending = pending.slice(end+2)
      if (frame.startsWith(':')) continue
      const [event,data] = frame.split('\n')
      return {event:event.slice(7),data:JSON.parse(data.slice(6))}
    }
  }
  return { next, close:()=>reader.cancel() }
}

// A new connection starts from current state. Stop on terminal events or a rejected token.
export async function* watch(url:string, token:string) {
  let retries=0
  while (true) {
    let stream
    try {
      stream=await subscribe(url,token,2*60*60*1000)
      while (true) {
        const frame=await stream.next()
        if (!frame) break
        if (frame.event!=='snapshot') retries=0
        yield frame
        if (['DELIVERED','CANCELLED'].includes(frame.data.status)) return
      }
    } catch (error) {
      const status=(error as {status?:number}).status
      if (status && status<500) throw error
    } finally {
      await stream?.close().catch(()=>{})
    }
    await wait(Math.min(5000,250*2**Math.min(5,retries++)))
  }
}
