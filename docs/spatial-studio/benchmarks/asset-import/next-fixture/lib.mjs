import fs from 'node:fs'
import {open,unlink} from 'node:fs/promises'
import {createHash} from 'node:crypto'
import {Readable,Transform} from 'node:stream'
import {pipeline} from 'node:stream/promises'
export async function upload(req,{params}){
 if(req.headers.get('authorization')!=='Bearer lab-only-token')return Response.json({error:'unauthorized'},{status:401})
 const {id}=await params
 if(!/^[a-f0-9]{16}$/.test(id))return Response.json({error:'id'},{status:400})
 const expected=req.headers.get('x-sha256'),n=Number(req.headers.get('content-length'))
 if(!expected||!Number.isSafeInteger(n)||n<=0||n>300*1024*1024)return Response.json({error:'limit'},{status:400})
 const dest='/work/next-data/'+id;const f=await open(dest,'wx');let bytes=0;const h=createHash('sha256')
 const measure=new Transform({transform(c,e,cb){bytes+=c.length;h.update(c);cb(null,c)}})
 try{await pipeline(Readable.fromWeb(req.body),measure,f.createWriteStream());const actual=h.digest('hex');if(bytes!==n||actual!==expected){await unlink(dest);return Response.json({error:'mismatch',bytes},{status:422})}return Response.json({bytes,hash:actual},{status:201})}catch(e){try{await f.close()}catch{};try{await unlink(dest)}catch{};return Response.json({error:String(e)},{status:400})}
}
