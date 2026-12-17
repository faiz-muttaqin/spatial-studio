import fs from 'node:fs/promises'
import {performance} from 'node:perf_hooks'
import {readBlend} from './pkg/package/dist/src/index.js'
const name=process.argv[2], bytes=await fs.readFile('/tmp/spatial-format-eval/'+name+'.blend'), start=performance.now(), cpu=process.cpuUsage()
try{
 const s=await readBlend(new Uint8Array(bytes));const c=process.cpuUsage(cpu)
 console.log(JSON.stringify({name,seconds:+((performance.now()-start)/1000).toFixed(3),peak_rss_kib:process.resourceUsage().maxRSS,cpu_user_s:c.user/1e6,input_bytes:bytes.length,nodes:s.nodes.length,meshes:s.meshes.length,materials:s.materials.length,images:s.images.length,warnings:s.warnings.map(w=>w.code)}))
}catch(e){console.log(JSON.stringify({name,error:String(e).slice(0,300),seconds:+((performance.now()-start)/1000).toFixed(3),peak_rss_kib:process.resourceUsage().maxRSS}));process.exitCode=1}
