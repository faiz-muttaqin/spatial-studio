// Disposable measurements only. The fixed token and in-memory state are not production auth.
import http from 'node:http'
import fs from 'node:fs'
import { open, unlink, stat, mkdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { Server } from '@tus/server'
import { FileStore } from '@tus/file-store'

const dir = process.env.LAB_DIR || '/work/data'
const max = 300 * 1024 * 1024
await mkdir(dir, { recursive: true })
const tus = new Server({ path: '/tus', datastore: new FileStore({ directory: `${dir}/tus` }), maxSize: max, relativeLocation: true })
let active=0, peakRss=0
const timer=setInterval(()=>{peakRss=Math.max(peakRss,process.memoryUsage().rss)},10);timer.unref()
function send(res,status,payload) { res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(payload)) }
http.createServer(async(req,res)=>{
 const url = new URL(req.url,'http://localhost')
 if (url.pathname==='/stats') {
  let peak=null
  try { peak=Number(fs.readFileSync('/sys/fs/cgroup/memory.peak','utf8').trim()) } catch {}
  return send(res,200,{rss:process.memoryUsage().rss,peakRss,cgroupPeak:peak,active})
 }
 // All benchmark endpoints authenticate before any application-level body read.
 if(req.headers.authorization!=='Bearer lab-only-token') { res.writeHead(401);res.end();return }
 if(url.pathname.startsWith('/tus')) { await tus.handle(req,res);return }
 if(req.method!=='PUT'||!/^\/native\/[a-f0-9]{16}$/.test(url.pathname)) {res.writeHead(404);res.end();return}
 const target=`${dir}/${url.pathname.slice(8)}.part`
 const expected=req.headers['x-sha256']
 const length=Number(req.headers['content-length'])
 if(!/^[a-f0-9]{64}$/.test(expected??'') || !Number.isInteger(length) || length<0 || length>max) {res.writeHead(400);res.end();return}
 let file
 try {file=await open(target,'wx',0o600)} catch(e){res.writeHead(e.code==='EEXIST'?409:500);res.end();return}
 active++
 const digest=createHash('sha256');let bytes=0
 const counter=new Transform({transform(chunk,encoding,callback){bytes+=chunk.length;if(bytes>max||bytes>length)return callback(new Error('too large'));digest.update(chunk);callback(null,chunk)}})
 try {
  await pipeline(req,counter,file.createWriteStream())
  const completed=await open(target,'r');await completed.sync();await completed.close()
  const hash=digest.digest('hex')
  if(bytes!==length||hash!==expected){await unlink(target);return send(res,422,{error:'hash_or_length'})}
  return send(res,201,{bytes,hash})
 } catch(e) {
  console.error('lab write failure',e.code||e.message)
  try{await file.close()}catch{}
  try{await unlink(target)}catch{}
  if(!res.destroyed)send(res,400,{error:'interrupted'})
 } finally {active--}
}).listen(3000,'0.0.0.0',()=>console.log('ready'))
