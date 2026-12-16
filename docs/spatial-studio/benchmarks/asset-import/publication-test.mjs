// Test real existing workspace publication against a throwaway database directory.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {WorkspaceItems} from '../../../../packages/mcp/dist/storage/index.js'
const fixture=new URL('../../../../apps/editor/public/items/sofa/model.glb',import.meta.url)

test('failed publication is retryable and unlisting retains referenced bytes',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'asset-publication-'))
 try{
  const library=new WorkspaceItems(join(dir,'scene.db'))
  const glb=await readFile(fixture),sha=createHash('sha256').update(glb).digest('hex')
  const data={name:'Lab chair',dimensions:[1,1,1],scale:1,offset:[0,0,0]}
  const picture=new Uint8Array([255,216,255,217])
  const put=library.artifacts.put.bind(library.artifacts);let writes=0
  library.artifacts.put=async(...args)=>{writes++;if(writes===2)throw Error('simulated failure');return put(...args)}
  await assert.rejects(library.save(data,glb,picture),/simulated failure/)
  assert.equal((await library.list()).length,0)
  assert.deepEqual(await library.artifacts.read(sha),glb)
  library.artifacts.put=put
  const a=await library.save(data,glb,picture),b=await library.save(data,glb,picture)
  assert.equal(a.id,b.id);assert.equal((await library.list()).length,1)
  assert.equal(await library.unlist(a.id),true)
  assert.deepEqual(await library.artifacts.read(sha),glb)
 }finally{await rm(dir,{recursive:true,force:true})}
})
