// Disposable tests of SQLite leases, quota and scoped token semantics.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { open,makeJob,issue,authorize,revoke,rotate,enqueue,claim,heartbeat,finish,cancel,acknowledgeStopped,cleanup } from './queue-lab.mjs'
function setup(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'asset-queue-'));const dbpath=path.join(dir,'q.db');const db=open(dbpath);t.after(()=>{db.close();fs.rmSync(dir,{recursive:true,force:true})});return {db,dbpath}}

test('capabilities are scoped, hashed, expiring and revocable',t=>{
 const {db}=setup(t);makeJob(db,'a',5);makeJob(db,'b',5)
 const a=issue(db,'a','upload',100),b=issue(db,'a','download',100)
 assert.equal(authorize(db,a,'a','upload',99),true)
 assert.equal(authorize(db,a,'b','upload',99),false)
 assert.equal(authorize(db,a,'a','download',99),false)
 assert.equal(authorize(db,b,'a','download',99),true)
 assert.equal(authorize(db,a,'a','upload',100),false)
 assert.equal(db.prepare('SELECT count(*) AS n FROM caps WHERE hash=?').get(a).n,0)
 assert.equal(revoke(db,a),1);assert.equal(authorize(db,a,'a','upload',99),false)
})
test('quota reservation is atomic and released only with safe terminal cleanup',t=>{
 const {db}=setup(t);makeJob(db,'a',80)
 assert.throws(()=>makeJob(db,'b',21),/quota/)
 assert.equal(db.prepare('SELECT used FROM quota').get().used,80)
 assert.equal(cleanup(db,'a'),false);assert.equal(cancel(db,'a'),1)
 assert.equal(cleanup(db,'a'),true);assert.equal(db.prepare('SELECT used FROM quota').get().used,0)
})
test('expired lease can be reclaimed; old fencing token cannot finish',t=>{
 const {db,dbpath}=setup(t);makeJob(db,'a',1);enqueue(db,'a')
 const other=open(dbpath);t.after(()=>other.close())
 const a=claim(db,'worker-a',0,10);assert.equal(a.fence,1)
 assert.equal(claim(other,'worker-b',9,10),undefined)
 const b=claim(other,'worker-b',10,10);assert.equal(b.fence,2)
 assert.equal(finish(db,'a','worker-a',a.fence,11,'bad'),0)
 assert.equal(finish(other,'a','worker-b',b.fence,11,'ok'),1)
 assert.equal(cleanup(db,'a'),false)
})
test('concurrent claims on separate processes produce one owner',async t=>{
 const {db,dbpath}=setup(t);makeJob(db,'a',1);enqueue(db,'a')
 const code=`import {open,claim} from ${JSON.stringify(new URL('./queue-lab.mjs',import.meta.url).href)};const d=open(process.argv[1]);console.log(JSON.stringify(claim(d,process.argv[2],10,30)??null));d.close()`
 const run=(w)=>new Promise((resolve,reject)=>{let out='';const c=spawn(process.execPath,['--input-type=module','-e',code,dbpath,w]);c.stdout.on('data',x=>out+=x);c.on('error',reject);c.on('exit',n=>n===0?resolve(JSON.parse(out.trim())):reject(Error('worker exit '+n)))})
 const r=await Promise.all([run('a'),run('b')]);assert.equal(r.filter(Boolean).length,1)
})
test('running job cannot be cleaned and cancellation invalidates a late finish',t=>{
 const {db}=setup(t);makeJob(db,'a',1);enqueue(db,'a');const c=claim(db,'w',0,10)
 assert.equal(cleanup(db,'a'),false);assert.equal(cancel(db,'a'),1)
 assert.equal(finish(db,'a','w',c.fence,1,'late'),0)
 assert.equal(cleanup(db,'a'),false)
 assert.equal(acknowledgeStopped(db,'a','other',c.fence+1),0)
 assert.equal(acknowledgeStopped(db,'a','w',c.fence+1),1)
 assert.equal(cleanup(db,'a'),true)
})
test('abandoned claim is recovered across database reopen',t=>{
 const {db,dbpath}=setup(t);makeJob(db,'a',1);enqueue(db,'a');claim(db,'old',0,10)
 const reopened=open(dbpath);t.after(()=>reopened.close())
 assert.equal(claim(reopened,'new',11,10).lease_owner,'new')
})
test('converter process group can be terminated',async t=>{
 const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'})
 t.after(()=>{try{process.kill(-c.pid,'SIGKILL')}catch{}})
 process.kill(-c.pid,'SIGTERM');const [code,signal]=await once(c,'exit')
 assert.equal(code,null);assert.equal(signal,'SIGTERM')
})
test('termination reaches a converter descendant in the same process group',async t=>{
 const code=`const {spawn}=require('node:child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});console.log(c.pid);setInterval(()=>{},1000)`
 const parent=spawn(process.execPath,['-e',code],{detached:true,stdio:['ignore','pipe','ignore']})
 t.after(()=>{try{process.kill(-parent.pid,'SIGKILL')}catch{}})
 let text='';for await(const chunk of parent.stdout){text+=chunk;if(text.includes('\n'))break}
 const descendant=Number(text.trim());assert.ok(descendant>1)
 const ended=once(parent,'exit');process.kill(-parent.pid,'SIGTERM');await ended
 let stopped=false
 for(let i=0;i<50;i++){
  try{const info=fs.readFileSync(`/proc/${descendant}/stat`,'utf8');if(info.slice(info.lastIndexOf(')')+2).startsWith('Z')){stopped=true;break}}catch{stopped=true;break}
  await new Promise(r=>setTimeout(r,20))
 }
 assert.equal(stopped,true,'descendant still running')
})

test('rotation revokes old capability atomically and respects original scope',t=>{
 const {db}=setup(t);makeJob(db,'a',5);makeJob(db,'b',5)
 const old=issue(db,'a','upload',100)
 assert.throws(()=>rotate(db,old,'b','upload',10,200),/unauthorized/)
 assert.equal(authorize(db,old,'a','upload',10),true)
 const next=rotate(db,old,'a','upload',10,200)
 assert.equal(authorize(db,old,'a','upload',10),false)
 assert.equal(authorize(db,next,'a','upload',10),true)
})
test('heartbeat refuses stale owners and expired leases',t=>{
 const {db}=setup(t);makeJob(db,'a',5);enqueue(db,'a')
 const c=claim(db,'worker',10,5)
 assert.equal(heartbeat(db,'a','other',c.fence,11,5),0)
 assert.equal(heartbeat(db,'a','worker',c.fence,11,5),1)
 assert.equal(heartbeat(db,'a','worker',c.fence,16,5),0)
})
test('invalid reservations and repeated enqueue do not duplicate state',t=>{
 const {db}=setup(t);assert.throws(()=>makeJob(db,'x',-4),/invalid_size/)
 makeJob(db,'a',5);assert.equal(enqueue(db,'a'),1);assert.equal(enqueue(db,'a'),0)
 assert.equal(db.prepare('SELECT used FROM quota').get().used,5)
})
