import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { ApiError, requireRole, type auth } from './auth.ts'
import { readOrder } from './orders.ts'
import { snapshot } from './tracking.ts'
import { selectTool } from './support-router.ts'

type Facts = Awaited<ReturnType<typeof snapshot>>
const reasons = ['CLOSED','LOCATION_STALE','PREP_WAIT','RIDER_SEARCH','PICKUP_WAIT','DELIVERY_OVERRUN','ON_TRACK','UNKNOWN'] as const

export function classifyDelay({data,evidence}:Facts): typeof reasons[number] {
  const {as_of,promised_at,accepted_at,ready_at,assigned_at}=evidence
  const elapsed=(start:Date|null)=>start ? as_of.getTime()-start.getTime() : 0
  if (['CANCELLED','DELIVERED'].includes(data.status)) return 'CLOSED'
  if (data.stale) return 'LOCATION_STALE'
  if (data.status==='ACCEPTED' && elapsed(accepted_at)>900000) return 'PREP_WAIT'
  if (data.status==='READY') {
    if (!data.rider_id && elapsed(ready_at)>60000) return 'RIDER_SEARCH'
    if (data.rider_id && elapsed(assigned_at)>300000) return 'PICKUP_WAIT'
  }
  if (promised_at && data.eta_minutes!==null) {
    if (as_of.getTime()+data.eta_minutes*60000<=promised_at.getTime()) return 'ON_TRACK'
    if (data.status==='PICKED_UP') return 'DELIVERY_OVERRUN'
  }
  return 'UNKNOWN'
}

function progress({data}:Facts) {
  let text:string
  switch (data.status) {
    case 'PLACED': text=data.paid?'Payment received. Waiting for restaurant acceptance.':'Order placed. Waiting for payment.'; break
    case 'ACCEPTED': text='The restaurant accepted your order. It has not marked the food ready yet.'; break
    case 'READY': text=data.rider_id?'Your food is ready. A rider is assigned and pickup is pending.':'Your food is ready. Waiting for a rider to accept.'; break
    case 'PICKED_UP': text='Your rider has picked up the food. Delivery is pending.'; break
    case 'DELIVERED': return 'Your order was delivered.'
    case 'CANCELLED': return 'Your order was cancelled.'
    default: return 'The order status is unavailable.'
  }
  if (data.stale) return text+' The rider location is out of date. A current ETA is unavailable.'
  if (data.eta_minutes!==null) text+=' Estimated delivery in '+data.eta_minutes+(data.eta_minutes===1?' minute.':' minutes.')
  return text
}

const explanations = {
  CLOSED:'',
  LOCATION_STALE:' The cause of any delay is unknown.',
  PREP_WAIT:' More than 15 minutes have passed since acceptance.',
  RIDER_SEARCH:' The order has been waiting for a rider for over a minute.',
  PICKUP_WAIT:' More than five minutes have passed since rider assignment.',
  DELIVERY_OVERRUN:' The estimated arrival is later than promised. The cause is unconfirmed.',
  ON_TRACK:' The current estimate is within the promised time.',
  UNKNOWN:' There is no confirmed reason for a delay yet.'
}

export function support(app:FastifyInstance,pool:Pool,jwt:ReturnType<typeof auth>) {
  app.post<{Body:{order_id:string,question:string}}>('/api/support/ask',{
    schema:{
      summary:'Ask about your order progress or a delay',security:[{bearer:[]}],
      body:{type:'object',additionalProperties:false,required:['order_id','question'],properties:{
        order_id:{type:'string',format:'uuid'}, question:{type:'string',pattern:'\\S',minLength:1,maxLength:500}
      }},
      response:{200:{type:'object',required:['answer','status','delay_reason','as_of','fallback','eta_minutes','tools','router'],properties:{
        answer:{type:'string'}, status:{type:'string'}, delay_reason:{type:'string',enum:reasons},
        as_of:{type:'string',format:'date-time'},fallback:{type:'boolean'},
        eta_minutes:{anyOf:[{type:'integer'},{type:'null'}]},
        tools:{type:'array',items:{type:'string'}},router:{type:'string',enum:['local','model']}
      }}}
    }
  },async request=>{
    const actor=await jwt.authenticate(request)
    requireRole(actor,'customer')
    const {order_id,question}=request.body
    const order=await readOrder(pool,order_id)
    if (order.customer_id!==actor.id) throw new ApiError(404,'NOT_FOUND','Order not found')
    const route=await selectTool(question)
    // Bind both IDs on the server. Refresh after routing so a slow model cannot freeze the status.
    const tools:string[]=[]
    async function get_order_snapshot() {
      tools.push('get_order_snapshot')
      return snapshot(pool,order.id,actor.id,true)
    }
    const facts=await get_order_snapshot()
    function get_delay_evidence(current:Facts) {
      tools.push('get_delay_evidence')
      const reason=classifyDelay(current)
      return {reason,explanation:explanations[reason]}
    }
    const delay=route.name==='get_delay_evidence' ? get_delay_evidence(facts) : null
    const reason=delay?.reason ?? classifyDelay(facts)
    let answer=progress(facts)
    if (delay) answer+=delay.explanation
    if (route.name==='unsupported') answer='I can help with your order status or a possible delay.'
    const {router,fallback}=route
    console.info(JSON.stringify({event:'support',request_id:request.id,router,fallback,selection:route.name,tools,delay_reason:reason}))
    return {answer,status:facts.data.status,eta_minutes:facts.data.eta_minutes,delay_reason:reason,
      as_of:facts.evidence.as_of,fallback,router,tools}
  })
}
