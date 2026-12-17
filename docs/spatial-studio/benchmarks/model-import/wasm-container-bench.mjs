import fs from 'node:fs'
import {performance} from 'node:perf_hooks'
import createModule from './package/wasm/libredwg-web.js'
const f=process.argv[2],bytes=fs.readFileSync(f),start=performance.now()
const lib=await createModule({locateFile:(p)=>'/bench/package/wasm/'+p})
lib.FS.writeFile('/test.dwg',bytes)
const r=lib.dwg_read_file('/test.dwg')
console.log(JSON.stringify({name:f,seconds:+((performance.now()-start)/1000).toFixed(5),peak_rss_kib:process.resourceUsage().maxRSS,input_bytes:bytes.length,error:r.error}))
if(r.data)lib.dwg_free(r.data)
