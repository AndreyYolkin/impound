import type { Plugin } from 'vite'
import type { ImpoundOptions, ImpoundViolationInfo } from '../src'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'pathe'
import { build } from 'vite'
import { afterEach, describe, expect, it } from 'vitest'
import { ImpoundPlugin } from '../src'

let root: string | undefined
afterEach(() => {
  if (root) {
    rmSync(root, { recursive: true, force: true })
    root = undefined
  }
})

/** Build `files` from the first one, with `~` aliasing `src`, and return the first violation. */
async function violationOf(files: Record<string, string>, plugins: Plugin[] = [], options: Partial<ImpoundOptions> = {}) {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'impound-build-')))
  for (const [file, code] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), code)
  }
  const violations: ImpoundViolationInfo[] = []
  await build({
    root,
    configFile: false,
    logLevel: 'silent',
    resolve: { alias: { '~': join(root, 'src') } },
    plugins: [
      ImpoundPlugin.vite({
        cwd: root,
        trace: 'lazy',
        patterns: [[/secret/, 'Denied']],
        onViolation: (info) => {
          violations.push(info)
          return false
        },
        ...options,
      } as ImpoundOptions),
      ...plugins,
    ],
    build: { write: false, rollupOptions: { input: join(root, Object.keys(files)[0]!) } },
  })
  const [info] = violations
  return {
    info,
    chain: info?.trace?.map((step) => {
      const file = relative(root!, step.file)
      return step.line == null ? file : `${file}:${step.line}:${step.column} ${step.import}`
    }),
  }
}

describe('lazy tracing in a vite build', () => {
  const secret = { 'src/secret.ts': 'export const secret = true\n' }

  it.each([
    ['an alias', '~/a', 'src/a.ts'],
    ['an extension left out', './a', 'src/a.ts'],
    ['a directory', './a', 'src/a/index.ts'],
  ])('locates an import through %s', async (_name, specifier, file) => {
    const { chain } = await violationOf({
      'src/e.ts': `import "${specifier}"\n`,
      [file]: 'import "~/secret"\n',
      ...secret,
    })
    expect(chain).toEqual([`src/e.ts:1:8 ${specifier}`, file])
  })

  it('names the import that leads to the violation, not one that looks like it', async () => {
    const { chain } = await violationOf({
      'src/e.ts': 'import "./a"\nimport "~/a.ts"\n',
      'src/a.js': 'console.log(1)\n',
      'src/a.ts': 'import "./secret"\n',
      ...secret,
    })
    expect(chain).toEqual(['src/e.ts:2:8 ~/a.ts', 'src/a.ts'])
  })

  it('gives positions in the file as written', async () => {
    const { chain, info } = await violationOf({
      'src/e.ts': 'interface A {\n  a: string\n}\n\nimport "./a"\nexport const a: A = { a: "" }\n',
      'src/a.ts': 'type B = string\n\nimport "~/secret"\nexport const b: B = ""\n',
      ...secret,
    })
    expect(chain).toEqual(['src/e.ts:5:8 ./a', 'src/a.ts'])
    expect(info!.snippet).toMatchObject({ line: 3, column: 8, text: expect.stringContaining('> 3 | import "~/secret"') })
  })

  it('gives no position for an import a plugin adds', async () => {
    const inject: Plugin = {
      name: 'inject',
      transform: (code, id) => id.endsWith('e.ts') ? `import "./a";${code}` : undefined,
    }
    const { chain, info } = await violationOf({ 'src/e.ts': 'console.log(1)\n', 'src/a.ts': 'import "./secret"\n', ...secret }, [inject])
    expect(chain).toEqual(['src/e.ts', 'src/a.ts'])
    expect(info!.trace![0]!.import).toBe('./a')
  })

  it('treats the script module of an SFC as part of its file', async () => {
    const script = (code: string) => code.match(/<script>\n([\s\S]*)<\/script>/)![1]!
    const sfc: Plugin = {
      name: 'sfc',
      transform(code, id) {
        if (id.endsWith('.sfc')) {
          return `import ${JSON.stringify(`${id}?script`)}`
        }
        if (id.endsWith('.sfc?script')) {
          return script(code)
        }
      },
    }
    const { chain, info } = await violationOf({
      'src/e.ts': 'import "./App.sfc"\n',
      'src/App.sfc': '<template />\n\n<script>\nimport "~/Child.sfc"\n</script>\n',
      'src/Child.sfc': '<template />\n\n<script>\nimport "./secret"\n</script>\n',
      ...secret,
    }, [sfc])
    expect(chain).toEqual(['src/e.ts:1:8 ./App.sfc', 'src/App.sfc:4:8 ~/Child.sfc', 'src/Child.sfc'])
    expect(info!.snippet).toMatchObject({ line: 4 })
  })

  it('leaves a step unlocated when another plugin refuses to resolve its import', async () => {
    let built = false
    const refuse: Plugin = {
      name: 'refuse',
      enforce: 'pre',
      resolveId() {
        if (built) {
          throw new Error('done')
        }
      },
      buildEnd: { order: 'pre', handler: () => void (built = true) },
    }
    const { chain, info } = await violationOf({ 'src/e.ts': 'import "./a"\n', 'src/a.ts': 'import "~/secret"\n', ...secret }, [refuse])
    expect(chain).toEqual(['src/e.ts', 'src/a.ts'])
    expect(info!.snippet).toBeUndefined()
  })
})
