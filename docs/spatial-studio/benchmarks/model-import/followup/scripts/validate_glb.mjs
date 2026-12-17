// Khronos glTF Validator summary, one JSON object per file.
// Run inside spatial-import-followup:gltf with NODE_PATH pointing at /tools/node_modules.
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

const validator = createRequire('/tools/package.json')('gltf-validator')
for (const file of process.argv.slice(2)) {
  try {
    const report = await validator.validateBytes(new Uint8Array(fs.readFileSync(file)), {
      maxIssues: 50,
    })
    const { numErrors, numWarnings, messages } = report.issues
    const codes = (severity) => [
      ...new Set(messages.filter((m) => m.severity === severity).map((m) => m.code)),
    ]
    console.log(
      JSON.stringify({
        file: path.basename(file),
        errors: numErrors,
        warnings: numWarnings,
        error_codes: codes(0),
        warning_codes: codes(1),
      }),
    )
  } catch (error) {
    console.log(JSON.stringify({ file: path.basename(file), exception: String(error).slice(0, 300) }))
  }
}
