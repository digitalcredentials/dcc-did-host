#!/usr/bin/env node
import { runReconcileCli } from './reconcile.js'

process.exitCode = await runReconcileCli(process.argv.slice(2), {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line)
})
