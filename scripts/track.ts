import { watch } from './stream.ts'

const token=process.env.CUSTOMER_TOKEN
const id=process.argv[2]
if (!token || !id) throw new Error('Set CUSTOMER_TOKEN and run npm run track -- <order-id>')
const url='http://127.0.0.1:'+(process.env.PORT || 3000)+'/api/orders/'+encodeURIComponent(id)+'/track'
for await (const {event,data} of watch(url,token)) console.log(event,data)
