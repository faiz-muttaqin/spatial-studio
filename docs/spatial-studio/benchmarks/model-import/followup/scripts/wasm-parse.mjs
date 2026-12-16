import fs from 'node:fs'
import createModule from './package/wasm/libredwg-web.js'
const bytes = fs.readFileSync(process.argv[2])
const lib = await createModule({ locateFile: (p) => '/wasm/package/wasm/' + p })
lib.FS.writeFile('/test.dwg', bytes)
const r = lib.dwg_read_file('/test.dwg')
console.log(JSON.stringify({ error: r.error }))
if (r.data) lib.dwg_free(r.data)
