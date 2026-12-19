import type { Plugin, ViteDevServer } from 'vite'
import type { ImpoundOptions, ImpoundViolationInfo } from '../src'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'pathe'
import { createServer } from 'vite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ImpoundPlugin } from '../src'

// Record which modules reach the lexer: a dev server should only parse a violation's chain.
const parsed: string[] = []
vi.mock('es-module-lexer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('es-module-lexer')>()
  return {
    ...actual,
    parse: (code: string, id?: string) => {
      parsed.push(id ?? '?')
      return actual.parse(code, id)
    },
  }
})

let server: ViteDevServer | undefined
let root: string | undefined

afterEach(async () => {
  await server?.close()
  server = undefined
  if (root) {
    rmSync(root, { recursive: true, force: true })
    root = undefined
  }
})

/** A plugin that runs after impound and adds an import to a file. */
function append(file: string, code: string): Plugin {
  return {
    name: 'append',
    enforce: 'post',
    transform: (source, id) => id.endsWith(file) ? { code: `${source}\n${code}\n`, map: null } : undefined,
  }
}

async function devServer(files: Record<string, string>, options: Partial<ImpoundOptions> = {}, plugins: Plugin[] = [], aliases: boolean | Record<string, string> = false) {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'impound-dev-')))
  for (const [file, code] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), code)
  }
  const dir = root
  const violations: ImpoundViolationInfo[] = []
  server = await createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    resolve: {
      alias: Object.entries(aliases === true ? { '@': 'src', '~': 'src' } : aliases || {})
        .map(([find, path]) => ({ find, replacement: join(dir, path) })),
    },
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [
      ...plugins,
      ImpoundPlugin.vite({
        cwd: root,
        trace: true,
        error: false,
        warn: 'always',
        patterns: [[/secret/, 'Server-only']],
        onViolation: (info) => {
          violations.push(info)
        },
        ...options,
      } as ImpoundOptions),
    ],
  })
  const env = server.environments.client
  parsed.length = 0
  return {
    violations,
    /** Resolve an import as another plugin or the dependency scanner would, outside a transform. */
    resolve: (specifier: string, importer: string, options?: { scan?: boolean }) => env.pluginContainer.resolveId(specifier, join(dir, importer), options as any),
    /** Request modules in the order a browser would. */
    load: async (...urls: string[]) => {
      for (const url of urls) {
        await env.transformRequest(url)
      }
    },
    /** Rewrite a file and invalidate it, as the watcher would. */
    edit: (file: string, code: string) => {
      writeFileSync(join(dir, file), code)
      for (const mod of env.moduleGraph.getModulesByFile(join(dir, file)) || []) {
        env.moduleGraph.invalidateModule(mod)
      }
    },
  }
}

// Steps carry the ids Vite gave the modules, which are absolute.
const chain = (info: ImpoundViolationInfo | undefined) => info?.trace?.map(step => relative(root!, step.file))
function positions(info: ImpoundViolationInfo | undefined) {
  return info?.trace?.map(step => step.line == null
    ? relative(root!, step.file)
    : `${relative(root!, step.file)}:${step.line}:${step.column}`)
}

describe('trace mode on a vite dev server', () => {
  it('does not retain a position from an importer changed by HMR', async () => {
    const { violations } = await devServer({
      'src/e.js': 'import "./c.js"\nimport "@/a"\nimport("@/a")\n',
      'src/c.js': 'export const c = 1\n',
      'src/a.js': '\nimport "./b"\n',
      'src/b.js': 'import "./secret.js"\n',
      'src/secret.js': 'export const secret = true\n',
    }, {}, [], true)
    const ssr = server!.environments.ssr
    for (const url of ['/src/e.js', '/src/a.js', '/src/b.js']) {
      await ssr.transformRequest(url)
    }
    expect(positions(violations[0])).toEqual(['src/e.js:3:7', 'src/a.js:2:8', 'src/b.js'])
    writeFileSync(join(root!, 'src/e.js'), 'export const changed = true\n')
    for (const mod of ssr.moduleGraph.getModulesByFile(join(root!, 'src/e.js')) || []) {
      ssr.moduleGraph.invalidateModule(mod)
    }
    for (const mod of ssr.moduleGraph.getModulesByFile(join(root!, 'src/b.js')) || []) {
      ssr.moduleGraph.invalidateModule(mod)
    }
    await ssr.transformRequest('/src/b.js')

    expect(violations).toHaveLength(2)
    expect(positions(violations[1])).toEqual(['src/e.js', 'src/a.js:2:8', 'src/b.js'])
  })

  it('reports the chain from the requested entry', async () => {
    const { violations, load } = await devServer({
      'e.js': 'import \'./a.js\'\n',
      'a.js': 'import \'./b.js\'\n',
      'b.js': 'import \'./secret.js\'\nexport const b = 1\n',
      'secret.js': 'export const s = 1\n',
    })
    await load('/e.js', '/a.js', '/b.js')

    expect(violations).toHaveLength(1)
    expect(chain(violations[0])).toEqual(['e.js', 'a.js', 'b.js'])
    expect(violations[0]!.message).toContain('1. e.js:1:8 (entry) (import "./a.js")')
    expect(violations[0]!.snippet?.text).toContain('> 1 | import \'./secret.js\'')
  })

  it('follows the chain after an import moves between modules', async () => {
    const { violations, load, edit } = await devServer({
      'e.js': 'import \'./a.js\'\nimport \'./b.js\'\n',
      'a.js': 'export const a = 1\n',
      'b.js': 'import \'./secret.js\'\nexport const b = 1\n',
      'secret.js': 'export const s = 1\n',
    })
    await load('/e.js', '/a.js', '/b.js')
    expect(chain(violations[0])).toEqual(['e.js', 'b.js'])

    edit('e.js', 'import \'./a.js\'\n')
    edit('a.js', 'import \'./b.js\'\nexport const a = 1\n')
    await load('/e.js', '/a.js')
    edit('b.js', 'import \'./secret.js\'\nexport const b = 2\n')
    await load('/b.js')

    expect(chain(violations.at(-1))).toEqual(['e.js', 'a.js', 'b.js'])
  })

  it('follows imports Vite requests before it records their importer', async () => {
    let report: (info: ImpoundViolationInfo) => void
    const reported = new Promise<ImpoundViolationInfo>((resolve) => {
      report = resolve
    })
    // Vite records the imports of a file once all of them are resolved.
    const slow: Plugin = {
      name: 'slow',
      enforce: 'pre',
      async resolveId(id) {
        if (id.includes('slow')) {
          // Let the request end when the report is missing, so that the server can close
          await Promise.race([reported, new Promise(resolve => setTimeout(resolve, 3000))])
        }
      },
    }
    const virtual: Plugin = {
      name: 'virtual',
      resolveId: id => id === 'virtual:b' ? '\0virtual:b' : undefined,
      load: id => id === '\0virtual:b' ? 'import "@/c"\nimport "/src/slow-b.js"' : undefined,
    }
    const { load } = await devServer({
      'src/e.js': 'import "./a"\nimport "./slow-e.js"\n',
      'src/a.js': '\nimport "virtual:b"\nimport "./slow-a.js"\n',
      'src/c.js': 'import "./secret.js"\n',
      'src/slow-a.js': '',
      'src/slow-b.js': '',
      'src/slow-e.js': '',
      'src/secret.js': '',
    }, { onViolation: info => report(info) }, [slow, virtual], true)
    await load('/src/e.js')

    const { trace, message } = await reported
    expect(trace?.map(step => [step.import, step.line])).toEqual([['./a', 1], ['virtual:b', 2], ['@/c', 1], [undefined, undefined]])
    expect(message).toContain('src/e.js:1:8 (entry)')
  })

  it('follows an import a later plugin adds before Vite records it', async () => {
    const { violations, load } = await devServer({
      'src/e.js': 'export {}\n',
      'src/slow.js': '',
      'src/a.js': 'import "./secret.js"\n',
      'src/secret.js': '',
    }, {}, [
      { name: 'slow', enforce: 'pre', resolveId: async id => id.includes('slow') ? void await new Promise(resolve => setTimeout(resolve, 50)) : undefined },
      append('e.js', 'import "./a.js"\nimport "./slow.js"'),
    ])
    await load('/src/e.js')
    await vi.waitFor(() => expect(violations).toHaveLength(1))

    expect(violations[0]!.trace).toEqual([{ file: join(root!, 'src/e.js') }, { file: join(root!, 'src/a.js') }])
  })

  it('follows an import that another plugin resolves', async () => {
    const { violations, load } = await devServer({
      'src/e.js': 'import "#first"\nimport "./refused.js"\n',
      'src/a.js': 'import "./secret.js"\n',
      'src/secret.js': '',
    }, {}, [{
      name: 'resolve',
      enforce: 'pre',
      async resolveId(id) {
        if (id === '#first') {
          return join(root!, 'src/a.js')
        }
        if (id === './refused.js') {
          await new Promise(resolve => setTimeout(resolve, 50))
          throw new Error('Refused')
        }
      },
    }])
    await expect(load('/src/e.js')).rejects.toThrow('Refused')
    await vi.waitFor(() => expect(violations).toHaveLength(1))

    expect(positions(violations[0])).toEqual(['src/e.js:1:8', 'src/a.js'])
  })

  it('reports once when a plugin resolves the denied import again', async () => {
    const { violations, load } = await devServer({
      'src/e.js': 'import "./secret.js"\n',
      'src/secret.js': '',
    }, {}, [{
      name: 'again',
      enforce: 'post',
      resolveId(id) {
        return id.includes('secret') ? this.resolve(id, join(root!, 'src/other.js'), { skipSelf: true }) : undefined
      },
    }])
    await load('/src/e.js')

    expect(violations.map(info => info.importer)).toEqual(['src/e.js'])
  })

  it('reports every pattern an import of a missing file matches', async () => {
    const { violations, load } = await devServer({
      'src/e.js': 'import "@/secret"\n',
    }, { patterns: [[/secret/, 'First'], [/secret/, 'Second']] } as Partial<ImpoundOptions>, [], true)
    await load('/src/e.js')

    expect(violations.map(info => info.message.split(' [')[0])).toEqual(['First', 'Second'])
    expect(violations[0]!.snippet).toMatchObject({ line: 1, column: 8 })
  })

  it('keeps a chain after an entry becomes part of an import cycle', async () => {
    const { violations, load, edit } = await devServer({
      'main.js': 'import \'./router.js\'\nexport const app = {}\n',
      'router.js': 'import \'./page.js\'\n',
      'page.js': 'import { app } from \'./main.js\'\nimport \'./secret.js\'\n',
      'secret.js': 'export const s = 1\n',
    })
    await load('/main.js', '/router.js', '/page.js')
    expect(chain(violations[0])).toEqual(['main.js', 'router.js', 'page.js'])

    edit('page.js', 'import { app } from \'./main.js\'\nimport \'./secret.js\'\n')
    await load('/page.js')
    expect(chain(violations.at(-1))).toEqual(['main.js', 'router.js', 'page.js'])
    expect(violations.at(-1)?.message).not.toContain('(entry)')
  })

  it('maps the snippet back to the original source', async () => {
    const banner: Plugin = {
      name: 'banner',
      enforce: 'pre',
      transform(code, id) {
        if (!id.endsWith('/b.js')) {
          return
        }
        // Two lines prepended, so line 1 of the original is line 3 of the output.
        return {
          code: `// banner\n// banner\n${code}`,
          map: { version: 3, sources: [id], sourcesContent: [code], names: [], mappings: ';;AAAA,OAAO;AACP' },
        }
      },
    }
    const { violations, load } = await devServer({
      'e.js': 'import \'./b.js\'\n',
      'b.js': 'import \'./secret.js\'\nexport const b = 1\n',
      'secret.js': 'export const s = 1\n',
    }, {}, [banner])
    await load('/e.js', '/b.js')

    expect(violations[0]!.snippet).toMatchObject({ line: 1, column: 7 })
    expect(violations[0]!.snippet?.text).toContain('> 1 | import \'./secret.js\'')
    expect(violations[0]!.snippet?.text).not.toContain('banner')
  })

  it('does not report an import the dependency scanner resolves', async () => {
    const { violations, resolve, load } = await devServer({
      'src/e.js': 'import "./secret.js"\n',
      'src/secret.js': '',
    })
    // Vite scans dependencies before the page asks for them, and resolves again then.
    await resolve('./secret.js', 'src/e.js', { scan: true })
    await load('/src/e.js')

    expect(violations).toHaveLength(1)
  })

  it.each([
    ['src/b.js'],
    ['/src/b.js'],
  ])('finds a map source named from the root as %s', async (source) => {
    const banner: Plugin = {
      name: 'banner',
      enforce: 'pre',
      transform(code, id) {
        if (!id.endsWith('/src/b.js')) {
          return
        }
        // Two lines prepended, so line 1 of the original is line 3 of the output.
        return {
          code: `// banner\n// banner\n${code}`,
          map: { version: 3, sources: [source], sourcesContent: [code], names: [], mappings: ';;AAAA,OAAO;AACP' },
        }
      },
    }
    const { violations, load } = await devServer({
      'src/e.js': 'import "./b.js"\n',
      'src/b.js': 'import "./a.js"\n',
      'src/a.js': 'import "./secret.js"\n',
      'src/secret.js': '',
    }, {}, [banner])
    await load('/src/e.js', '/src/b.js', '/src/a.js')

    expect(violations[0]!.trace!.find(step => step.file.endsWith('/src/b.js'))?.line).toBe(1)
  })

  it('uses the map before a later plugin changes the code', async () => {
    const shift: Plugin = {
      name: 'shift',
      enforce: 'post',
      transform(code, id) {
        if (!id.endsWith('/b.js')) {
          return
        }
        return {
          code: `// added\n// added\n${code}`,
          map: { version: 3, sources: [id], sourcesContent: [code], names: [], mappings: ';;AAAA;AACA;AACA' },
        }
      },
    }
    const { violations, load } = await devServer({
      'e.js': 'import \'./b.js\'\n',
      'b.js': 'export const x = 1\nexport const y = 2\nimport \'./secret.js\'\n',
      'secret.js': 'export const s = 1\n',
    }, {}, [shift])
    await load('/e.js', '/b.js')

    expect(violations[0]!.snippet?.line).toBe(3)
    expect(violations[0]!.snippet?.text).toContain('> 3 | import \'./secret.js\'')
  })

  it('walks through modules excluded by the matcher', async () => {
    const { violations, load } = await devServer({
      'e.js': 'import \'./a.js\'\n',
      'a.js': 'import \'./b.js\'\n',
      'b.js': 'import \'./secret.js\'\n',
      'secret.js': 'export const s = 1\n',
    }, { include: [/b\.js$/] })
    await load('/e.js', '/a.js', '/b.js')

    expect(chain(violations[0])).toEqual(['e.js', 'a.js', 'b.js'])
    expect(violations[0]!.snippet?.line).toBe(1)
  })

  it('locates alias and virtual imports in a dev chain', async () => {
    const virtual: Plugin = {
      name: 'virtual-middle',
      resolveId(id) {
        if (id === 'virtual:middle') {
          return '\0virtual:middle'
        }
      },
      load(id) {
        if (id === '\0virtual:middle') {
          return 'import \'/src/a.ts\'\n'
        }
      },
    }
    const { violations, load } = await devServer({
      'src/e.ts': 'import \'virtual:middle\'\n',
      'src/a.ts': 'import \'./helper.ts\'\nimport { b } from \'@/b\'\nexport const a = b\n',
      'src/b.ts': 'export const b = 1\nimport \'./helper.ts\'\nimport \'@/other/secret\'\nimport { s } from \'~/secret\'\nexport const x = s\n',
      'src/helper.ts': 'export const helper = 1\n',
      'src/other/secret.ts': 'export const other = 1\n',
      'src/secret.ts': 'export const s = 1\n',
    }, { patterns: [[/^src\/secret$/, 'Server-only']] }, [virtual], true)
    await load('/src/e.ts', 'virtual:middle', '/src/a.ts', '/src/b.ts')

    expect(violations).toHaveLength(1)
    expect(violations[0]!.trace).toMatchObject([
      { file: join(root!, 'src/e.ts'), import: 'virtual:middle', line: 1 },
      { file: '\0virtual:middle', import: '/src/a.ts', line: 1 },
      { file: join(root!, 'src/a.ts'), import: '@/b', line: 2 },
      { file: join(root!, 'src/b.ts') },
    ])
    expect(violations[0]!.message).toContain('virtual:middle')
    expect(violations[0]!.message).not.toContain('\0')
    expect(violations[0]!.snippet?.text).toContain('> 4 | import { s } from \'~/secret\'')
  })

  it('maps the positions of every step back to the original source', async () => {
    const { violations, load } = await devServer({
      'src/e.ts': 'interface A {\n  x: number\n}\n\nimport "./a"\nexport const v: A = { x: 1 }\n',
      'src/a.ts': 'type B = string\n\nimport "@/b"\nexport const v: B = ""\n',
      'src/b.ts': 'import "./secret"\n',
      'src/secret.ts': 'export const secret = true\n',
    }, {}, [], true)
    await load('/src/e.ts', '/src/a.ts', '/src/b.ts')

    expect(violations[0]?.trace?.map(step => [relative(root!, step.file), step.import, step.line])).toEqual([
      ['src/e.ts', './a', 5],
      ['src/a.ts', '@/b', 3],
      ['src/b.ts', undefined, undefined],
    ])
  })

  it('does not report a compiled position for a step outside the matcher', async () => {
    const { violations, load } = await devServer({
      'src/e.ts': 'interface A {\n  x: number\n}\n\nimport "./a"\nexport const v: A = { x: 1 }\n',
      'src/a.ts': 'import "./secret"\n',
      'src/secret.ts': 'export const secret = true\n',
    }, { include: [/a\.ts$/] } as Partial<ImpoundOptions>)
    await load('/src/e.ts', '/src/a.ts')

    expect(violations[0]?.trace).toEqual([
      { file: join(root!, 'src/e.ts'), import: './a' },
      { file: join(root!, 'src/a.ts') },
    ])
  })

  it('names the right import when a glob makes up for one Vite leaves out', async () => {
    const { violations, load } = await devServer({
      // Both `c` imports are one module in Vite's graph, and the glob adds one of its own.
      'src/e.js': 'import "@/a"\nimport "@/c"\nimport "./c.js"\nexport const all = import.meta.glob("./g/*.js", { eager: true })\n',
      'src/a.js': 'import "./secret.js"\n',
      'src/c.js': 'export const c = 1\n',
      'src/g/z.js': 'export const z = 1\n',
      'src/secret.js': 'export const secret = true\n',
    }, {}, [], true)
    await load('/src/e.js', '/src/a.js')

    expect(positions(violations[0])).toEqual(['src/e.js:1:8', 'src/a.js'])
  })

  it('does not mix up imports with the same name when a later plugin adds one', async () => {
    const { violations, load } = await devServer({
      // Both `left` imports are one module in Vite's graph, and the plugin adds one of its own.
      'src/e.js': 'import "@/left/foo"\nimport "~/left/foo"\nimport "@/right/foo"\n',
      'src/left/foo.js': '',
      'src/right/foo.js': 'import "../secret.js"\n',
      'src/helper.js': '',
      'src/secret.js': '',
    }, {}, [append('e.js', 'import "./helper.js"')], true)
    await load('/src/e.js', '/src/right/foo.js')

    expect(violations[0]?.trace?.[0]).toMatchObject({ import: '@/right/foo', line: 3 })
  })

  it('locates a virtual import when a later plugin adds an import', async () => {
    const virtual: Plugin = {
      name: 'virtual',
      resolveId: id => id === 'virtual:b' ? '\0module/b' : undefined,
      load: id => id === '\0module/b' ? 'import "/src/secret.js"' : undefined,
    }
    const { violations, load } = await devServer({
      'src/e.js': 'import "virtual:b"\n',
      'src/helper.js': '',
      'src/secret.js': '',
    }, {}, [virtual, append('e.js', 'import "./helper.js"')])
    await load('/src/e.js', 'virtual:b')

    expect(violations[0]?.trace).toEqual([{ file: join(root!, 'src/e.js'), import: 'virtual:b', line: 1, column: 8 }, { file: '\0module/b' }])
  })

  it.each([
    ['e.txt', 'src/e.js'],
    ['generated/e.js', 'src/e.js'],
    ['../src/e.js', 'src/e.js:5:0'],
  ])('gives a position only in the file itself when a map points to %s', async (source, step) => {
    const compile: Plugin = {
      name: 'compile',
      enforce: 'pre',
      transform: (code, id) => id.endsWith('e.js')
        ? { code, map: { version: 3, sources: [source], sourcesContent: ['\n\n\n\nimport "./a.js"\n'], names: [], mappings: 'AAIA,gBAAgB' } }
        : undefined,
    }
    const { violations, load } = await devServer({
      'src/e.js': 'import "./a.js"\n',
      'src/a.js': 'import "./secret.js"\n',
      'src/secret.js': '',
    }, {}, [compile])
    await load('/src/e.js', '/src/a.js')

    expect(positions(violations[0])).toEqual([step, 'src/a.js'])
  })

  it.each([
    ['fewer', (code: string) => code.slice(code.indexOf('import'))],
    ['more', (code: string) => `${'// added\n'.repeat(20)}${code}`],
  ])('gives no position after a plugin that returns %s lines without a map', async (_, transform) => {
    const compile: Plugin = {
      name: 'compile',
      enforce: 'pre',
      transform: (code, id) => id.endsWith('e.js') ? transform(code) : undefined,
    }
    const { violations, load } = await devServer({
      'src/e.js': 'const one = 1\nconst two = 2\n\nimport "./a.js"\n',
      'src/a.js': 'import "./secret.js"\n',
      'src/secret.js': '',
    }, {}, [compile])
    await load('/src/e.js', '/src/a.js')

    expect(violations[0]?.trace?.[0]).toEqual({ file: join(root!, 'src/e.js'), import: './a.js' })
  })

  it('checks a module that a plugin has Vite transform to resolve an import', async () => {
    // Vite resolves the import once, and impound once more for the report.
    const registry: Plugin = {
      name: 'registry',
      async resolveId(id) {
        if (id === '#registry') {
          await server!.environments.client.transformRequest('/src/page.js')
          return join(root!, 'src/registry.js')
        }
      },
    }
    const { violations, load } = await devServer({
      'src/e.js': 'import "./secret.js"\nimport "#registry"\n',
      'src/page.js': 'import "./secret.js"\n',
      'src/registry.js': '',
      'src/secret.js': '',
    }, {}, [registry])
    await load('/src/e.js')

    expect(violations.map(violation => violation.importer).sort()).toEqual(['src/e.js', 'src/page.js'])
  })

  it('does not take an import that a failed module no longer has', async () => {
    const { violations, load, edit } = await devServer({
      'src/e.js': 'import "./a.js"\n',
      'src/a.js': 'import "./secret.js"\n',
      'src/b.js': 'import "./a.js"\n',
      'src/secret.js': '',
    }, { error: true })
    await load('/src/e.js')
    await expect(load('/src/a.js')).rejects.toThrow('Server-only')
    expect(chain(violations[0])).toEqual(['src/e.js', 'src/a.js'])

    edit('src/e.js', 'import "./secret.js"\nimport "./b.js"\n')
    await expect(load('/src/e.js')).rejects.toThrow('Server-only')
    await load('/src/b.js')
    await expect(load('/src/a.js')).rejects.toThrow('Server-only')

    expect(positions(violations.at(-1))).toEqual(['src/e.js:2:8', 'src/b.js:1:8', 'src/a.js'])
  })

  it('gives no position in a changed importer while Vite loads it again', async () => {
    let load: (() => void) | undefined
    const pause: Plugin = {
      name: 'pause',
      enforce: 'pre',
      load: id => load && id.endsWith('e.js') ? new Promise<undefined>(resolve => load = () => resolve(undefined)) : undefined,
    }
    const { violations } = await devServer({
      'src/e.js': 'import "./a.js"\n',
      'src/a.js': 'import "./secret.js"\n',
      'src/secret.js': '',
    }, {}, [pause])
    const { moduleGraph, transformRequest } = server!.environments.client
    const request = transformRequest.bind(server!.environments.client)
    await request('/src/e.js')
    await vi.waitFor(() => expect(violations).toHaveLength(1))
    expect(positions(violations[0])).toEqual(['src/e.js:1:8', 'src/a.js'])

    load = () => {}
    writeFileSync(join(root!, 'src/e.js'), '\n\nimport "./a.js"\n')
    for (const file of ['src/a.js', 'src/e.js']) {
      moduleGraph.invalidateModule(moduleGraph.getModuleById(join(root!, file))!)
    }
    const entry = request('/src/e.js')
    await request('/src/a.js')
    load()
    await entry

    expect(positions(violations[1])).toEqual(['src/e.js', 'src/a.js'])
  })

  it('does not take an invalidated module for an importer', async () => {
    const { violations, load } = await devServer({
      'src/e.js': 'import "./foo"\n',
      'src/foo.js': '',
      'src/foo.ts': 'import "./secret.js"\n',
      'src/secret.js': '',
    })
    await load('/src/e.js')
    const graph = server!.environments.client.moduleGraph
    graph.invalidateModule(graph.getModuleById(join(root!, 'src/e.js'))!)
    await load('/src/foo.ts')

    expect(violations).toHaveLength(1)
    expect(violations[0]!.trace).toBeUndefined()
  })

  it('follows an import added to a file that Vite already knows', async () => {
    let added = false
    let report: (info: ImpoundViolationInfo) => void
    const reported = new Promise<ImpoundViolationInfo>((resolve) => {
      report = resolve
    })
    const slow: Plugin = {
      name: 'slow',
      enforce: 'pre',
      async resolveId(id) {
        if (added && id.includes('slow')) {
          await new Promise(resolve => setTimeout(resolve, 50))
        }
      },
    }
    const { load } = await devServer({
      'src/e.js': 'import "./slow.js"\n',
      'src/slow.js': '',
      'src/a.js': 'import "./secret.js"\n',
      'src/secret.js': '',
    }, { onViolation: info => report(info) }, [slow])
    await load('/src/e.js')
    writeFileSync(join(root!, 'src/e.js'), '\nimport "./a.js"\nimport "./slow.js"\n')
    added = true
    const graph = server!.environments.client.moduleGraph
    graph.invalidateModule(graph.getModuleById(join(root!, 'src/e.js'))!, new Set(), Date.now(), true)
    await load('/src/e.js')

    expect(positions(await reported)).toEqual(['src/e.js:2:8', 'src/a.js'])
  })

  it('gives no position when an import could load two modules of a file', async () => {
    const { violations, load } = await devServer({
      'src/e.js': 'import "./foo"\n',
      'src/foo.js': '',
      'src/foo.ts': 'import "./secret.js"\n',
      'src/secret.js': '',
    }, {}, [append('e.js', 'import "./foo.ts"')])
    await load('/src/e.js', '/src/foo.ts')

    expect(positions(violations[0])).toEqual(['src/e.js', 'src/foo.ts'])
  })

  it('omits a snippet when an allowed import has the same path after another alias', async () => {
    const { violations, load } = await devServer({
      'src/e.js': 'import "~/secret"\n',
      'src/secret.js': '',
      'other/secret.js': '',
    }, { patterns: [[/^src\/secret/, 'Denied']] } as Partial<ImpoundOptions>, [append('e.js', 'import "@/secret"')], { '@': 'src', '~': 'other' })
    await load('/src/e.js')

    expect(violations).toHaveLength(1)
    expect(violations[0]!.snippet).toBeUndefined()
  })

  it('shows a denied import when two aliases load the same module', async () => {
    const { violations, load } = await devServer({
      'src/e.ts': 'import \'./b.ts\'\n',
      'src/b.ts': '// Both load the same module\nimport \'~/secret\'\nimport \'@/secret\'\n',
      'src/secret.ts': 'export const s = 1\n',
    }, {}, [], true)
    await load('/src/e.ts', '/src/b.ts')

    expect(violations).toHaveLength(2)
    expect(violations.map(info => info.snippet?.line)).toEqual([2, 2])
  })

  it('locates an alias when a later plugin adds an import', async () => {
    const inject: Plugin = {
      name: 'inject',
      enforce: 'post',
      transform(code, id) {
        return id.endsWith('/a.ts') ? `${code}import './helper.ts'\n` : undefined
      },
    }
    const { violations, load } = await devServer({
      'src/e.ts': 'import \'./a.ts\'\n',
      'src/a.ts': 'import \'@/b\'\n',
      'src/b.ts': 'import \'./secret.ts\'\n',
      'src/helper.ts': 'export const helper = 1\n',
      'src/secret.ts': 'export const s = 1\n',
    }, {}, [inject], true)
    await load('/src/e.ts', '/src/a.ts', '/src/b.ts')

    expect(violations[0]!.trace?.map(step => relative(root!, step.file))).toEqual(['src/e.ts', 'src/a.ts', 'src/b.ts'])
    expect(violations[0]!.trace?.[1]).toEqual({ file: join(root!, 'src/a.ts'), import: '@/b', line: 1, column: 7 })
  })

  it('fails the request with the chain when error is enabled', async () => {
    const { load } = await devServer({
      'e.js': 'import \'./a.js\'\n',
      'a.js': 'import \'./b.js\'\n',
      'b.js': 'import \'./secret.js\'\n',
      'secret.js': 'export const s = 1\n',
    }, { error: true, onViolation: undefined })
    await load('/e.js', '/a.js')

    const error = await load('/b.js').then(() => undefined, (e: Error) => e)
    expect(error?.message).toContain('Server-only [importing `secret.js` from `b.js`]')
    expect(error?.message).toContain('1. e.js')
    expect(error?.message).toContain('3. b.js')
  })

  it('lexes only the chain of a violation', async () => {
    const { violations, load } = await devServer({
      'e.js': 'import \'./a.js\'\nimport \'./c.js\'\n',
      'a.js': 'import \'./b.js\'\n',
      'b.js': 'import \'./secret.js\'\n',
      'c.js': 'export const c = 1\n',
      'secret.js': 'export const s = 1\n',
    })
    await load('/e.js', '/c.js')
    expect(parsed).toEqual([])

    await load('/a.js', '/b.js')
    expect(violations).toHaveLength(1)
    expect(parsed.map(id => relative(root!, id)).sort()).toEqual(['a.js', 'b.js', 'e.js'])
  })

  it('holds a violation resolved before its importer is transformed', async () => {
    const { violations, load, resolve } = await devServer({
      'e.js': 'import \'./a.js\'\n',
      'a.js': 'import \'./b.js\'\n',
      'b.js': 'import \'./secret.js\'\n',
      'secret.js': 'export const s = 1\n',
    })
    await load('/e.js', '/a.js')
    await resolve('./secret.js', 'b.js')
    expect(violations).toHaveLength(0)

    await load('/b.js')
    expect(chain(violations[0])).toEqual(['e.js', 'a.js', 'b.js'])
    expect(violations[0]!.snippet?.text).toContain('> 1 | import \'./secret.js\'')
  })

  it('reports the chain without a snippet when a later plugin adds the import', async () => {
    const inject: Plugin = {
      name: 'inject',
      enforce: 'post',
      transform(code, id) {
        return id.endsWith('/b.js') ? `import './secret.js'\n${code}` : undefined
      },
    }
    const { violations, load } = await devServer({
      'e.js': 'import \'./b.js\'\n',
      'b.js': 'export const b = 1\n',
      'secret.js': 'export const s = 1\n',
    }, {}, [inject])
    await load('/e.js', '/b.js')

    expect(chain(violations[0])).toEqual(['e.js', 'b.js'])
    expect(violations[0]!.snippet).toBeUndefined()
  })

  it('reports a bundledDev violation before the server closes', async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'impound-bundled-')))
    writeFileSync(join(root, 'index.html'), '<script type="module" src="/e.js"></script>\n')
    writeFileSync(join(root, 'e.js'), 'import \'./b.js\'\n')
    writeFileSync(join(root, 'b.js'), 'import \'./secret.js\'\n')
    writeFileSync(join(root, 'secret.js'), 'export const s = 1\n')
    const violations: ImpoundViolationInfo[] = []
    server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      experimental: { bundledDev: true },
      server: { port: 0, ws: false, watch: null },
      plugins: [ImpoundPlugin.vite({
        cwd: root,
        trace: true,
        error: false,
        patterns: [[/secret/, 'Server-only']],
        onViolation: (info) => { violations.push(info) },
      })],
    })
    await server.listen()
    await fetch(server.resolvedUrls!.local[0]!, { headers: { 'sec-fetch-dest': 'document' } })
    await vi.waitFor(() => expect(violations).toHaveLength(1), { timeout: 10_000 })
    expect(chain(violations[0])).toEqual(['index.html', 'e.js', 'b.js'])
  })
})

describe('structured errors', () => {
  const files = {
    'e.js': 'import \'./a.js\'\n',
    'a.js': '\nimport \'./b.js\'\n',
    'b.js': 'import \'./secret.js\'\nexport const b = 1\n',
    'secret.js': 'export const s = 1\n',
  }
  // `warn` left at its default, as a framework raising errors in the browser leaves it
  const options: Partial<ImpoundOptions> = { error: true, warn: undefined, onViolation: undefined, patterns: [[/secret/, 'Server-only', ['Import it on the server']]] }

  it('keeps the message to the violation and hands the rest over as fields', async () => {
    const { load } = await devServer(files, { ...options, structuredErrors: true })
    await load('/e.js', '/a.js')

    const error = await load('/b.js').then(() => undefined, (e: Record<string, unknown>) => e)
    expect(error).toMatchObject({
      name: 'ImpoundError',
      message: 'Server-only [importing `secret.js` from `b.js`]',
      stack: 'ImpoundError: Server-only [importing `secret.js` from `b.js`]',
      fix: 'Import it on the server',
      // innermost first, as a stack lists its frames
      sources: ['b.js:1:9', 'a.js:2:9', 'e.js:1:9'],
      id: join(root!, 'b.js'),
      plugin: 'impound',
    })
    expect(error?.trace).toHaveLength(3)
    expect(error?.snippet).toMatchObject({ line: 1, column: 8 })
    // Vite would otherwise point the error at the import in its generated code.
    expect(error?.loc).toBeUndefined()
    expect(error?.frame).toBeUndefined()
  })

  it('lists a step it has no position for by its file', async () => {
    // Steps outside `include` have no sourcemap
    const { load } = await devServer(files, { ...options, structuredErrors: true, include: [/b\.js$/] } as Partial<ImpoundOptions>)
    await load('/e.js', '/a.js')

    const error = await load('/b.js').then(() => undefined, (e: Record<string, unknown>) => e)
    expect(error?.sources).toEqual(['b.js:1:9', 'a.js', 'e.js'])
  })

  it('gives no line for a snippet that comes from another file', async () => {
    const compile: Plugin = {
      name: 'compile',
      enforce: 'pre',
      transform: (code, id) => id.endsWith('b.js')
        ? { code, map: { version: 3, sources: ['b.txt'], sourcesContent: ['\n\n\n\nimport "./secret.js"\n'], names: [], mappings: 'AAIA' } }
        : undefined,
    }
    const { load } = await devServer(files, { ...options, structuredErrors: true }, [compile])
    await load('/e.js', '/a.js')

    const error = await load('/b.js').then(() => undefined, (e: Record<string, unknown>) => e)
    expect(error?.snippet).toMatchObject({ line: 5 })
    expect(error?.sources).toEqual(['b.js', 'a.js:2:9', 'e.js:1:9'])
  })

  it('leaves virtual modules out of the sources', async () => {
    const virtual: Plugin = {
      name: 'virtual',
      resolveId: id => id === 'virtual:entry' ? '\0virtual:entry' : undefined,
      load: id => id === '\0virtual:entry' ? 'import \'/a.js\'\n' : undefined,
    }
    const { load } = await devServer(files, { ...options, structuredErrors: true }, [virtual])
    await load('virtual:entry', '/a.js')

    const error = await load('/b.js').then(() => undefined, (e: Record<string, unknown>) => e)
    expect((error?.trace as { file: string }[]).map(step => step.file)[0]).toBe('\0virtual:entry')
    expect(error?.sources).toEqual(['b.js:1:9', 'a.js:2:9'])
  })

  it('leaves the importing module out of sources when it is virtual', async () => {
    const virtual: Plugin = {
      name: 'virtual',
      resolveId: id => id === 'virtual:entry' ? '\0virtual:entry' : undefined,
      load: id => id === '\0virtual:entry' ? 'import \'/secret.js\'\n' : undefined,
    }
    const { load } = await devServer(files, { ...options, structuredErrors: true }, [virtual])

    const error = await load('virtual:entry').then(() => undefined, (e: Record<string, unknown>) => e)
    expect(error?.sources).toEqual([])
  })

  it('keeps the full message without the option', async () => {
    const { load } = await devServer(files, options)
    await load('/e.js', '/a.js')

    const error = await load('/b.js').then(() => undefined, (e: Record<string, unknown>) => e)
    expect(error?.message).toContain('Trace:\n  1. e.js:1:8 (entry) (import "./a.js")')
    expect(error?.message).toContain('Suggestions:\n  - Import it on the server')
    expect(error?.sources).toBeUndefined()
  })
})
