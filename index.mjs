import { appendFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const { ImpoundPlugin } = await import(process.env.IMPOUND_ENTRY ? pathToFileURL(process.env.IMPOUND_ENTRY).href : 'impound')
const bundlers = { webpack: require('webpack'), rspack: require('@rspack/core').rspack }

// entry.js -> a.js -> b.js -> secret.js, which is denied
const files = {
  'entry.js': 'import "./a"\nimport "./unrelated"\n',
  'a.js': 'import "./b"\n',
  'b.js': 'import "./secret.js"\n',
  'unrelated.js': 'console.log(1)\n',
  'secret.js': 'export const secret = true\n',
}

const cases = [
  { name: 'development, trace: true', mode: 'development', trace: true },
  { name: 'production, trace: \'lazy\'', mode: 'production', trace: 'lazy' },
  { name: 'rebuild, trace: \'lazy\'', mode: 'development', trace: 'lazy', edit: 'unrelated.js' },
]

for (const [bundler, create] of Object.entries(bundlers)) {
  for (const { name, mode, trace, edit } of cases) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'impound-')))
    for (const [file, code] of Object.entries(files)) {
      writeFileSync(join(root, file), code)
    }

    let reports = []
    let built
    const compiler = create({
      mode,
      context: root,
      entry: join(root, 'entry.js'),
      output: { path: join(root, 'dist') },
      plugins: [ImpoundPlugin[bundler]({
        cwd: root,
        trace,
        patterns: [[/secret/, 'Denied']],
        onViolation: info => void reports.push(info),
      })],
    })
    const watching = compiler.watch({ aggregateTimeout: 10, poll: 50 }, () => built())
    await new Promise(resolve => built = resolve)

    if (edit) {
      await new Promise(resolve => setTimeout(resolve, 300))
      reports = []
      const rebuilt = new Promise(resolve => built = resolve)
      appendFileSync(join(root, edit), 'console.log(2)\n')
      await rebuilt
      await new Promise(resolve => setTimeout(resolve, 200))
    }

    const chain = reports[0]?.trace?.map(step => relative(root, step.file)).join(' -> ')
    const ok = chain === 'entry.js -> a.js -> b.js'
    process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${bundler} ${name}: ${reports.length ? chain ?? 'reported without a chain' : 'not reported'}\n`)
    if (!ok) {
      process.exitCode = 1
    }
    await new Promise(resolve => watching.close(resolve))
    rmSync(root, { recursive: true, force: true })
  }
}
