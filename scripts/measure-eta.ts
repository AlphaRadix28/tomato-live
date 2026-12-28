import { subscribe } from './stream.ts'

const origin=process.env.DEMO_ORIGIN
const order=process.env.ETA_ORDER_ID
const token=process.env.ETA_CUSTOMER_TOKEN
if (!origin || !order || !token) {
  throw new Error('Set DEMO_ORIGIN, ETA_ORDER_ID and ETA_CUSTOMER_TOKEN')
}
const url=new URL(origin)
if (url.protocol!=='https:' && !(url.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname))) {
  throw new Error('Use HTTPS or a local HTTP origin')
}
if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(order)) {
  throw new Error('ETA_ORDER_ID must be a UUID')
}
url.pathname='/api/orders/'+order+'/track'
url.search=''
url.hash=''
const stream=await subscribe(url.href,token,2*60*60*1000)
const predictions:number[]=[]
try {
  for (;;) {
    const frame=await stream.next()
    if (!frame) throw new Error('Stream ended before delivery')
    if (frame.data.status==='CANCELLED') throw new Error('Order cancelled before delivery')
    if (frame.data.status==='DELIVERED') {
      const delivered=Date.now()
      const errors=predictions.map(predicted=>Math.abs(predicted-delivered)/60000)
      console.log(JSON.stringify({
        samples:errors.length,
        first_error_minutes:errors.length ? Number(errors[0].toFixed(2)) : null,
        mean_absolute_error_minutes:errors.length
          ? Number((errors.reduce((sum,value)=>sum+value,0)/errors.length).toFixed(2)) : null,
        measured_at:new Date(delivered).toISOString()
      },null,2))
      break
    }
    if (typeof frame.data.eta_minutes==='number' && Number.isFinite(frame.data.eta_minutes)) {
      predictions.push(Date.now()+frame.data.eta_minutes*60000)
    }
  }
} finally {
  await stream.close().catch(()=>{})
}
