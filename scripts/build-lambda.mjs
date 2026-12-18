// Builds the writer Lambda into dist/lambda/: the bundle dist/lambda/lambda/index.mjs
// (from src/writer/index.ts), the module `lambda/index` that the template's
// Handler `lambda/index.handler` names, with every npm dependency inside it.
// (tsc's own output goes to dist/writer/, so dist/lambda/ holds the bundle only.) The AWS SDK's service clients
// are left out: the nodejs24.x runtime provides them. The deploy copies the
// subjects file into the same directory (`dcc-platform/subjects.json`) and
// the pull-request checks read the handlers from settings.contract.json.
//
//   npm run build:lambda

import { readFileSync, rmSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('..', import.meta.url))
const outdir = `${root}dist/lambda`

// Each handler string the template may name, and the source of its module.
const sources = { 'lambda/index.handler': 'src/writer/index.ts' }

// The handler strings are the settings contract's keys; the two agree.
const contract = JSON.parse(
  readFileSync(`${root}settings.contract.json`, 'utf8')
)
const handlers = Object.keys(contract.functions)
if (
  JSON.stringify([...handlers].sort()) !==
  JSON.stringify(Object.keys(sources).sort())
) {
  throw new Error(
    `settings.contract.json lists ${handlers.join(', ')}; this script builds ${Object.keys(sources).join(', ')}`
  )
}

// "lambda/index.handler" -> "lambda/index"
const modulePath = (handler) => handler.slice(0, handler.lastIndexOf('.'))
const exportName = (handler) => handler.slice(handler.lastIndexOf('.') + 1)

rmSync(outdir, { recursive: true, force: true })
await build({
  absWorkingDir: root,
  entryPoints: Object.fromEntries(
    handlers.map((handler) => [
      modulePath(handler),
      `${root}${sources[handler]}`
    ])
  ),
  outdir,
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  external: ['@aws-sdk/client-*'],
  // Dependencies that call require() for Node's built-in modules need it
  // in an ES module bundle.
  banner: {
    js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);'
  },
  legalComments: 'linked',
  logLevel: 'info'
})

// Every handler loads and is a function. Loading reads no settings.
for (const handler of handlers) {
  const loaded = await import(
    pathToFileURL(`${outdir}/${modulePath(handler)}.mjs`).href
  )
  if (typeof loaded[exportName(handler)] !== 'function') {
    throw new Error(`${handler} is not a function in the bundle`)
  }
}
