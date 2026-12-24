import {readFileSync} from 'node:fs'
import {gzipSync} from 'node:zlib'

const read = path => readFileSync(new URL('../dist/' + path, import.meta.url))
const manifest = JSON.parse(read('.vite/manifest.json'))

for (const route of ['User']) {
  const files = new Set(['index.html'])
  const seen = new Set()
  function visit(key) {
    if (seen.has(key)) return
    seen.add(key)
    const chunk = manifest[key]
    files.add(chunk.file)
    for (const css of chunk.css ?? []) files.add(css)
    for (const dep of chunk.imports ?? []) visit(dep)
  }
  const entry = Object.keys(manifest).find(key => manifest[key].name === route)
  if (!entry) throw new Error('Missing route chunk ' + route)
  visit(entry)
  const buffers = [...files].map(read)
  const bytes = buffers.reduce((sum, buffer) => sum + buffer.length, 0)
  const gzip = buffers.reduce((sum, buffer) => sum + gzipSync(buffer).length, 0)
  console.log(route + ' initial HTML/JS/CSS: ' + bytes + ' B raw, ' + gzip + ' B gzip')
}
