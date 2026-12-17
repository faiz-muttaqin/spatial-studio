// Uses one sparse, zero-filled local fixture and streaming readers. Never uses real user data.
import fs from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
const [mode,sizeArg,conArg,base='http://127.0.0.1:43870'] = process.argv.slice(2)
const labBase = new URL(base)
if (!['localhost', '127.0.0.1'].includes(labBase.hostname) || !['43870', '43871', '43872', '43874', '43876'].includes(labBase.port)) throw new Error('Only the disposable localhost lab is permitted')
const size=Number(sizeArg)*1024*1024, concurrency=Number(conArg), file=process.env.LAB_FILE
const token='Bearer lab-only-token'
const prefix=process.env.LAB_PREFIX||'/native'
const statsPath=process.env.LAB_STATS||'/stats'
const tusPath=process.env.LAB_TUS_PREFIX||'/tus'
const digest=createHash('sha256');for await(const c of fs.createReadStream(file,{end:size-1}))digest.update(c)
const hash=digest.digest('hex')
async function putOne(){
 if(mode==='native'){
  const id=randomBytes(8).toString('hex')
  const r=await fetch(`${base}${prefix}/${id}`,{method:'PUT',headers:{authorization:token,'content-length':String(size),'x-sha256':hash},body:fs.createReadStream(file,{end:size-1}),duplex:'half'})
  const result=await r.json();return {status:r.status,bytes:result.bytes,hashMatches:result.hash===hash}
 }
 const start=await fetch(`${base}${tusPath}`,{method:'POST',headers:{authorization:token,'tus-resumable':'1.0.0','upload-length':String(size)}})
 if(start.status!==201)return {status:start.status,error:await start.text()}
 const url=new URL(start.headers.get('location'),base);if(url.origin!==labBase.origin)throw new Error('non-local upload location');let offset=0
 while(offset<size){
  const n=Math.min(8*1024*1024,size-offset)
  const r=await fetch(url,{method:'PATCH',headers:{authorization:token,'tus-resumable':'1.0.0','upload-offset':String(offset),'content-type':'application/offset+octet-stream','content-length':String(n)},body:fs.createReadStream(file,{start:offset,end:offset+n-1}),duplex:'half'})
  if(r.status!==204)return {status:r.status,error:await r.text(),offset}
  offset=Number(r.headers.get('upload-offset'))
 }
 const h=await fetch(url,{method:'HEAD',headers:{authorization:token,'tus-resumable':'1.0.0'}})
 return {status:h.status,offset:Number(h.headers.get('upload-offset')),fileId:url.pathname.split('/').pop()}
}
const start=performance.now();const result=await Promise.all(Array.from({length:concurrency},putOne));const elapsed=(performance.now()-start)/1000
const stats=await (await fetch(`${base}${statsPath}`)).json()
console.log(JSON.stringify({mode,sizeBytes:size,concurrency,seconds:+elapsed.toFixed(3),aggregateMiBs:+(size*concurrency/1048576/elapsed).toFixed(2),result,stats}))
