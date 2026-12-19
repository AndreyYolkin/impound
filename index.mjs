import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { build } from 'vite'

const { ImpoundPlugin } = await import(process.env.IMPOUND_ENTRY ? pathToFileURL(process.env.IMPOUND_ENTRY).href : 'impound')

const cases = {
  'extension left out': {
    files: { 'src/entry.js': 'import "./a"\n', 'src/a.js': 'import "./secret.js"\n' },
    expected: 'src/entry.js:1:8 (./a) -> src/a.js',
  },
  'alias': {
    files: { 'src/entry.js': 'import "~/a"\n', 'src/a.js': 'import "./secret.js"\n' },
    expected: 'src/entry.js:1:8 (~/a) -> src/a.js',
  },
  'directory': {
    files: { 'src/entry.js': 'import "./a"\n', 'src/a/index.js': 'import "../secret.js"\n' },
    expected: 'src/entry.js:1:8 (./a) -> src/a/index.js',
  },
  'typescript': {
    files: { 'src/entry.ts': 'interface A {\n  a: string\n}\n\nimport "./a.js"\nexport const a: A = { a: "" }\n', 'src/a.js': 'import "./secret.js"\n' },
    expected: 'src/entry.ts:5:8 (./a.js) -> src/a.js',
  },
}

for (const [name, { files, expected }] of Object.entries(cases)) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'impound-')))
  for (const [file, code] of Object.entries({ ...files, 'src/secret.js': '' })) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), code)
  }

  let trace
  await build({
    root,
    configFile: false,
    logLevel: 'silent',
    resolve: { alias: { '~': join(root, 'src') } },
    plugins: [ImpoundPlugin.vite({
      cwd: root,
      trace: 'lazy',
      error: false,
      patterns: [[/secret/, 'Denied']],
      onViolation: (info) => {
        trace = info.trace
        return false
      },
    })],
    build: { write: false, rollupOptions: { input: join(root, Object.keys(files)[0]) } },
  })

  const chain = trace?.map(({ file, line, column, import: specifier }) =>
    relative(root, file) + (line == null ? '' : `:${line}:${column} (${specifier})`)).join(' -> ')
  const ok = chain === expected
  process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${chain}${ok ? '' : `\n     expected ${expected}`}\n`)
  if (!ok) {
    process.exitCode = 1
  }
  rmSync(root, { recursive: true, force: true })
}
