import type { ImpoundOptions, ImpoundViolationInfo } from '../src'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { rspack } from '@rspack/core'
import { dirname, join, relative } from 'pathe'
import { createUnplugin } from 'unplugin'
import { afterEach, describe, expect, it, vi } from 'vitest'
import webpack from 'webpack'
import { ImpoundPlugin } from '../src'

interface StatsLike {
  toJson: (options: object) => { errors?: ({ message: string } & Record<string, unknown>)[] }
  toString: (options: object) => string
}
interface WatchingLike {
  close: (callback: () => void) => void
}

const bundlers = { webpack, rspack } as unknown as Record<'webpack' | 'rspack', (config: object) => {
  hooks: { watchRun: { tap: (name: string, fn: () => void) => void } }
  watch: (options: object, callback: (error: Error | null, stats: StatsLike) => void) => WatchingLike
}>

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

function project(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'impound-native-')))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  for (const [file, code] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), code)
  }
  return root
}

const virtual = createUnplugin(() => ({
  name: 'virtual',
  resolveId: id => id === '#mod' ? '\0virtual:mod' : undefined,
  load: { filter: { id: /virtual:mod$/ }, handler: () => 'import "/secret.js"' },
}))

/** Build `files` from `entry.js`, with `~` aliasing the project root. */
async function build(
  name: 'webpack' | 'rspack',
  files: Record<string, string>,
  options: Partial<ImpoundOptions> | Partial<ImpoundOptions>[] = {},
  config: (root: string) => Record<string, unknown> = () => ({}),
) {
  const root = project(files)
  const violations: ImpoundViolationInfo[] = []
  const { plugins = [], ...rest } = config(root) as { plugins?: unknown[] }
  const compiler = bundlers[name]({
    mode: 'development',
    devtool: false,
    context: root,
    entry: join(root, 'entry.js'),
    output: { path: join(root, 'dist') },
    resolve: { alias: { '~': root }, roots: [root] },
    plugins: [
      ...plugins,
      ...[options].flat().map(instance => ImpoundPlugin[name]({
        cwd: root,
        trace: true,
        patterns: [[/secret/, 'Denied']],
        onViolation: info => void violations.push(info),
        ...instance,
      } as ImpoundOptions)),
    ],
    ...rest,
  })

  let last: StatsLike
  let settle: (errors: string[]) => void
  const next = () => new Promise<string[]>((resolve) => {
    settle = resolve
  })
  const first = next()
  // How many edits were made, and how many of them the running build has seen
  const builds = { edits: 0, seen: 0 }
  compiler.hooks.watchRun.tap('test', () => {
    builds.seen = builds.edits
    if (builds.edits) {
      violations.length = 0
    }
  })
  const watching = compiler.watch({ aggregateTimeout: 10, poll: 50 }, (error, stats) => {
    last = stats
    settle(error ? [String(error)] : stats.toJson({ all: false, errors: true }).errors!.map(error => error.message))
  })
  cleanups.push(() => new Promise(resolve => watching.close(resolve)))

  return {
    errors: await first,
    violations,
    stats: () => last,
    chain: (info = violations[0]) => info?.trace?.map((step) => {
      const file = relative(root, step.file)
      return step.line == null ? file : `${file}:${step.line}:${step.column}`
    }),
    /** Change a file and wait for the incremental build to settle. */
    edit: async (file: string, code: string) => {
      writeFileSync(join(root, file), code)
      builds.edits++
      // A build that started before the change can still finish after it.
      let errors: string[]
      do {
        errors = await next()
      } while (builds.seen !== builds.edits)
      await new Promise(resolve => setTimeout(resolve, 200))
      return errors
    },
  }
}

/** A child compilation, as html-webpack-plugin creates for a template. */
function childCompiler(root: string) {
  return {
    apply(compiler: any) {
      compiler.hooks.make.tapAsync('child', (compilation: any, callback: (error?: Error) => void) => {
        const child = compilation.createChildCompiler('child', { filename: 'tpl.out.js' }, [])
        const { EntryPlugin } = compiler.webpack ?? compiler.rspack
        new EntryPlugin(root, './tpl.js', { name: 'tpl' }).apply(child)
        child.runAsChild((error: Error | null, entries: unknown, childCompilation: any) => {
          if (error) {
            return callback(error)
          }
          for (const childError of childCompilation.errors) {
            compilation.errors.push(childError)
          }
          callback()
        })
      })
    },
  }
}

describe.each(['webpack', 'rspack'] as const)('tracing on %s', (name) => {
  const files = {
    'entry.js': 'import { a } from "~/a"\nconsole.log(a)\n',
    'a.js': '\nimport { b } from "./b"\nexport const a = b\n',
    'b.js': 'import secret from "./secret.js"\nexport const b = secret\n',
    'secret.js': 'export default 1\n',
  }

  it.each([
    ['development', true],
    ['development', 'lazy'],
    // Modules are concatenated here, which drops the entry from the graph
    ['production', 'lazy'],
  ] as const)('reports the chain in %s with trace: %s', async (mode, trace) => {
    const { errors, violations, chain } = await build(name, files, { trace }, () => ({ mode }))

    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('Denied [importing `secret.js` from `b.js`]')
    expect(chain()).toEqual(['entry.js:1:19', 'a.js:2:19', 'b.js'])
    expect(violations[0]!.trace!.map(step => step.import)).toEqual(['~/a', './b', undefined])
    expect(violations[0]!.snippet).toMatchObject({ line: 1, column: 20 })
  })

  it('reports every file that repeats a denied import', async () => {
    const { errors } = await build(name, {
      'entry.js': 'import "external"\nimport "./x"\nimport "./y"\nimport "./z"\n',
      'x.js': 'import "./secret.js"\n',
      'y.js': 'import "./secret.js"\n',
      'z.js': 'import "~/secret.js"\n',
      'secret.js': '',
    }, {}, () => ({ externals: { external: 'var {}' } }))
    expect(errors.map(message => message.match(/from `(.+?)`/)![1]).sort()).toEqual(['x.js', 'y.js', 'z.js'])
  })

  it('keeps reporting a violation until it is fixed', async () => {
    const { errors, edit } = await build(name, {
      'entry.js': 'import "./bad"\nimport "./other"\n',
      'bad.js': 'import "./secret.js"\n',
      'other.js': 'export const a = 1\n',
      'secret.js': '',
    })
    expect(errors).toHaveLength(1)
    expect(await edit('other.js', 'export const a = 2\n')).toHaveLength(1)
    expect(await edit('bad.js', '\n\nimport "./secret.js"\n')).toEqual([expect.stringContaining('> 3 | import "./secret.js"')])
    expect(await edit('bad.js', 'export {}\n')).toEqual([])
  })

  it('gives positions in the file as written, whatever its loaders do', async () => {
    const { chain, violations } = await build(name, {
      'entry.js': 'import "./a.js"\n',
      'a.js': '<script setup lang="ts">\n// import "./b"\nimport "./b"\n</script>\n',
      'b.js': 'type A = string\n\nimport "./secret.js"\n',
      'secret.js': '',
      'script.cjs': 'module.exports = code => "\\n\\n\\n" + code.split("\\n").filter(line => line.startsWith("import")).join("\\n")',
    }, {}, root => ({ module: { rules: [{ test: /[ab]\.js$/, use: [join(root, 'script.cjs')] }] } }))

    expect(chain()).toEqual(['entry.js:1:8', 'a.js:3:8', 'b.js'])
    expect(violations[0]!.snippet).toMatchObject({ line: 3, column: 8, text: expect.stringContaining('> 3 | import "./secret.js"') })
  })

  it('does not take an import in a comment for the real one', async () => {
    const { chain } = await build(name, {
      'entry.js': 'import "./a.js"\n',
      'a.js': [
        '<!-- import "./b.js" -->',
        '<script>',
        'const pages = glob("./pages/*")',
        '// import "./b.js"',
        '/*',
        'import "./b.js"',
        '*/',
        'import "./b.js"',
        '</script>',
      ].join('\n'),
      'b.js': 'import "./secret.js"\n',
      'secret.js': '',
      'script.cjs': 'module.exports = code => code.split("\\n").filter(line => line.startsWith("import")).join("\\n")',
    }, {}, root => ({ module: { rules: [{ test: /a\.js$/, use: [join(root, 'script.cjs')] }] } }))

    expect(chain()).toEqual(['entry.js:1:8', 'a.js:8:8', 'b.js'])
  })

  it('does not take an import in a string for the real one', async () => {
    const { chain } = await build(name, {
      'entry.js': 'export const one = \'import "./a.js"\'\nexport const two = `\nimport "./a.js"\n`\n',
      'a.js': '<p title=\'import "./b.js"\'>\n<script>\nimport(/* a comment */ "./b.js")\n</script>\n',
      'b.js': 'import "./secret.js"\n',
      'secret.js': '',
      'add.cjs': 'module.exports = code => "import \\"./a.js\\";" + code',
      'script.cjs': 'module.exports = code => code.split("\\n").filter(line => line.startsWith("import")).join("\\n")',
    }, {}, root => ({ module: { rules: [
      { test: /entry\.js$/, use: [join(root, 'add.cjs')] },
      { test: /a\.js$/, use: [join(root, 'script.cjs')] },
    ] } }))

    expect(chain()).toEqual(['entry.js', 'a.js:3:24', 'b.js'])
  })

  it('follows the importers of the module with the denied import', async () => {
    const { chain } = await build(name, {
      'entry.js': 'import "./a.js?public"\nimport "./middle.js"\n',
      'middle.js': 'import "./a.js?private"\n',
      'a.js': 'export {}\n',
      'secret.js': '',
      'add.cjs': 'module.exports = code => "import \\"./secret.js\\";" + code',
    }, {}, root => ({ module: { rules: [{ resourceQuery: /private/, use: [join(root, 'add.cjs')] }] } }))

    expect(chain()).toEqual(['entry.js:2:8', 'middle.js:1:8', 'a.js'])
  })

  it('follows an import with a variable path', async () => {
    const { chain } = await build(name, {
      'entry.js': 'import("./pages/" + globalThis.page + ".js")\n',
      'pages/a.js': 'import "../secret.js"\n',
      'secret.js': '',
    })

    expect(chain()).toEqual(['entry.js', 'pages/a.js'])
  })

  it('reports every import a global pattern denies', async () => {
    const { violations, edit } = await build(name, {
      'entry.js': 'import "./secret-a.js"\nimport "./secret-b.js"\nimport "./other.js"\n',
      'other.js': '',
      'secret-a.js': '',
      'secret-b.js': '',
    }, { patterns: [[/secret/g, 'Denied']] })
    const denied = () => violations.map(info => info.id).sort()
    expect(denied()).toEqual(['secret-a.js', 'secret-b.js'])

    await edit('other.js', 'export {}\n')
    expect(denied()).toEqual(['secret-a.js', 'secret-b.js'])
  })

  it('asks a pattern about an import once', async () => {
    const asked: string[] = []
    const { violations } = await build(name, { 'entry.js': 'import "./secret.js"\n', 'secret.js': '' }, {
      patterns: [[id => id === 'secret.js' && asked.push(id) === 1, 'Denied']],
    })

    expect(violations).toHaveLength(1)
  })

  it('reports only the importers a pattern denies', async () => {
    const { violations } = await build(name, {
      'entry.js': 'import "./a.js"\nimport "./b.js"\n',
      'a.js': 'import "./secret.js"\n',
      'b.js': 'import "./secret.js"\n',
      'secret.js': '',
    }, { patterns: [[(id, importer) => id.includes('secret') && importer === 'a.js', 'Denied']] })

    expect(violations.map(info => info.importer)).toEqual(['a.js'])
  })

  it('gives no position for an import a loader adds', async () => {
    const { chain, violations } = await build(name, {
      'entry.js': 'export {}\n',
      'a.js': 'export {}\n',
      'secret.js': '',
      'inject.cjs': 'module.exports = function (code) { return (this.resourcePath.endsWith("a.js") ? "import \\"./secret.js\\";" : "import \\"./a.js\\";") + code }',
    }, {}, root => ({ module: { rules: [{ test: /(?:entry|a)\.js$/, use: [join(root, 'inject.cjs')] }] } }))

    expect(chain()).toEqual(['entry.js', 'a.js'])
    expect(violations[0]!.snippet?.text).toContain('import "./secret.js"')
  })

  it('treats the modules of one file as one step', async () => {
    const { chain, errors } = await build(name, {
      'entry.js': 'import "./a.js"\n',
      // As vue-loader splits an SFC, with two modules for the same request
      'a.js': 'import "./b.js"\n',
      'b.js': 'import "./secret.js"\n',
      'secret.js': '',
      'split.cjs': `module.exports = function (code) {
        const self = JSON.stringify('-!' + __filename + '?part!' + this.resourcePath + '?script')
        return this.query === '?part' ? code : 'export * from ' + self
      }`,
    }, {}, root => ({ module: { rules: [{ test: /[ab]\.js$/, use: [join(root, 'split.cjs')] }] } }))

    expect(errors).toHaveLength(1)
    expect(chain()).toEqual(['entry.js:1:8', 'a.js:1:8', 'b.js'])
  })

  it('names a virtual importer by its id', async () => {
    const { errors, chain } = await build(name, {
      'entry.js': 'import "#mod"\n',
      'secret.js': '',
    }, {}, () => ({ plugins: [virtual[name]()] }))

    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('from `\0virtual:mod`')
    expect(chain()?.[0]).toBe('entry.js:1:8')
  })

  it.each([
    true,
    false,
  ])('reports a violation in a child compilation with trace: %s', async (trace) => {
    const { errors, edit } = await build(name, {
      'entry.js': 'console.log(1)\n',
      'tpl.js': 'import "./mid.js"\n',
      'mid.js': 'import "./secret.js"\n',
      'secret.js': '',
    }, { error: true, trace }, root => ({ plugins: [childCompiler(root)] }))

    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('Denied [importing `secret.js` from `mid.js`]')
    // The child runs again on a rebuild, and its mock file is reused
    expect(await edit('tpl.js', 'import "./mid.js"\n// edit\n')).toHaveLength(1)
  })

  // rspack adds a child's errors to the parent itself, and the child plugin forwards them too
  it.skipIf(name === 'rspack')('reports an import in a child compilation and its parent once', async () => {
    const root = project({
      'entry.js': 'import "./mid.js"\n',
      'tpl.js': 'import "./mid.js"\n',
      'mid.js': 'import "./secret.js"\n',
      'secret.js': '',
    })
    const violations: ImpoundViolationInfo[] = []
    const compiler = bundlers[name]({
      mode: 'development',
      devtool: false,
      context: root,
      entry: join(root, 'entry.js'),
      output: { path: join(root, 'dist') },
      plugins: [childCompiler(root), ImpoundPlugin[name]({
        cwd: root,
        trace: true,
        patterns: [[/secret/, 'Denied']],
        onViolation: info => void violations.push(info),
      })],
    }) as any
    const stats = await new Promise<any>((resolve, reject) => compiler.run((error: Error | null, stats: unknown) => error ? reject(error) : resolve(stats)))
    await new Promise(resolve => compiler.close(resolve))

    // rspack adds the child's error to the parent itself, and the child plugin forwards it too
    expect(violations).toHaveLength(1)
    expect(stats.hasErrors()).toBe(true)
  })

  it('reports an import from a module the bundler names differently', async () => {
    const { errors } = await build(name, {
      'entry.js': 'import "./virt.js!=!./id.cjs!./mid.txt"\n',
      'id.cjs': 'module.exports = code => code\n',
      'mid.txt': 'import "./secret.js"\n',
      'secret.js': '',
    }, { include: [/virt\.js$/] })

    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('Denied [importing `secret.js` from `virt.js`]')
  })

  it('reports a cached violation when the instance order changes', async () => {
    const root = project({
      'client.js': 'console.log("client")\n',
      'server.js': 'import "./mid.js"\n',
      'mid.js': 'import "./secret.js"\n',
      'secret.js': '',
    })
    // Fixed cache names, as a real client/server config has
    const cache = (entry: string) => name === 'webpack'
      ? { type: 'filesystem', name: entry, cacheDirectory: join(root, '.cache') }
      : { type: 'persistent', storage: { type: 'filesystem', directory: join(root, '.cache', entry) } }
    const config = (entry: string) => ({
      mode: 'production',
      devtool: false,
      context: root,
      entry: join(root, entry),
      output: { path: join(root, 'out', entry) },
      cache: cache(entry),
      plugins: [ImpoundPlugin[name]({ cwd: root, trace: true, patterns: [[/secret/, 'Denied']] })],
    })
    const build = async (configs: object[]) => {
      const compiler = bundlers[name](configs) as any
      const stats = await new Promise<any>((resolve, reject) => compiler.run((error: Error | null, stats: unknown) => error ? reject(error) : resolve(stats)))
      await new Promise(resolve => compiler.close(resolve))
      const children = stats.stats ?? [stats]
      return {
        errors: children.flatMap((stats: any) => stats.toJson({ all: false, errors: true }).errors!.map((error: any) => error.message)),
        // The instance number in a proxy id must not depend on how many plugins ran before
        proxies: children.flatMap((stats: any) => [...stats.compilation.modules].map((module: any) => module.resource).filter((resource: string) => /impound/.test(resource))),
      }
    }

    // Client and server together, then only the server, as `webpack --config-name server` does
    expect((await build([config('client.js'), config('server.js')])).errors).toHaveLength(1)
    const server = await build([config('server.js')])
    expect(server.errors).toHaveLength(1)
    expect(server.proxies.join()).toContain('%3F0-')
  })

  it('reports a cached import which a matchResource names', async () => {
    const root = project({
      'entry.js': 'import "./virt.js!=!./id.cjs!./mid.txt"\n',
      'id.cjs': 'module.exports = code => code\n',
      'mid.txt': 'import "./secret.js"\n',
      'secret.js': '',
    })
    const cache = name === 'webpack'
      ? { type: 'filesystem', name: 'cached', cacheDirectory: join(root, '.cache') }
      : { type: 'persistent', storage: { type: 'filesystem', directory: join(root, '.cache') } }
    const build = async () => {
      const compiler = bundlers[name]({
        mode: 'development',
        devtool: false,
        context: root,
        entry: join(root, 'entry.js'),
        output: { path: join(root, 'out') },
        cache,
        plugins: [ImpoundPlugin[name]({ cwd: root, trace: true, include: [/virt\.js$/], patterns: [[/secret/, 'Denied']] })],
      }) as any
      const stats = await new Promise<any>((resolve, reject) => compiler.run((error: Error | null, stats: unknown) => error ? reject(error) : resolve(stats)))
      await new Promise(resolve => compiler.close(resolve))
      return stats.toJson({ all: false, errors: true }).errors!.map((error: any) => error.message as string)
    }

    // The third build restores the module from cache, so resolveId does not run for it
    expect(await build()).toHaveLength(1)
    expect(await build()).toHaveLength(1)
    expect(await build()).toHaveLength(1)
  })

  it('reports an import once when two instances deny it', async () => {
    const { errors } = await build(name, files, [{}, {}])
    expect(errors).toHaveLength(1)
  })

  it.each([
    ['lazy'],
    [false],
  ] as const)('keeps an error when another instance only warns, with trace: %s', async (trace) => {
    const { errors } = await build(name, files, [{ error: false, trace }, { error: true, trace }])
    expect(errors).toHaveLength(1)
  })

  it('logs a warning once across rebuilds', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { errors, edit } = await build(name, files, { error: false })
    expect(errors).toEqual([])
    expect(await edit('a.js', `${files['a.js']}console.log(a)\n`)).toEqual([])
    expect(log.mock.calls.filter(([message]) => String(message).includes('Denied'))).toHaveLength(1)
    log.mockRestore()
  })

  describe('structured errors', () => {
    const options = {
      trace: 'lazy',
      structuredErrors: true,
      patterns: [[/secret/, 'Denied', ['Use something else']]],
    } as Partial<ImpoundOptions>

    it('have their fields in the stats, on every build', async () => {
      const { stats, edit, violations } = await build(name, files, options)
      const check = (line: number) => {
        const [error, ...others] = stats().toJson({ all: false, errors: true }).errors!
        expect(others).toEqual([])
        expect(error).toMatchObject({
          name: 'ImpoundError',
          message: expect.stringMatching(/^Denied \[importing `.*secret\.js` from `b\.js`\]$/),
          fix: 'Use something else',
          sources: [`b.js:${line}:21`, 'a.js:2:20', 'entry.js:1:20'],
          trace: violations[0]!.trace,
          snippet: { line },
        })
      }
      check(1)
      await edit('b.js', `\n${files['b.js']}`)
      check(2)
    })

    it('keep the trace for the terminal in their details', async () => {
      const { stats } = await build(name, files, options)
      const output = stats().toString({ preset: 'errors-only', errorDetails: true, colors: false })
      for (const part of ['Trace:', 'Code:', 'Suggestions:']) {
        expect(output.split(part)).toHaveLength(2)
      }
    })

    it('leave other errors alone', async () => {
      const { stats } = await build(name, { ...files, 'entry.js': `${files['entry.js']}import "./missing"\n` }, options)
      const errors = stats().toJson({ all: false, errors: true }).errors!
      expect(errors).toHaveLength(2)
      expect(errors.filter(error => error.sources)).toHaveLength(1)
    })

    it('keep the fields of a child compilation error', async () => {
      const { stats } = await build(name, {
        'entry.js': 'console.log(1)\n',
        'tpl.js': 'import { foo } from "./secret.js"\n',
        'secret.js': '',
      }, { ...options, error: true }, root => ({ plugins: [childCompiler(root)] }))

      const [error] = stats().toJson({ all: false, errors: true }).errors!
      expect(error).toMatchObject({
        name: 'ImpoundError',
        message: 'Denied [importing `secret.js` from `tpl.js`]',
        fix: 'Use something else',
        sources: [expect.stringContaining('tpl.js')],
      })
    })

    it('pair a line with the file it was found in', async () => {
      const { stats } = await build(name, {
        'entry.js': 'import "./virt.js!=!./id.cjs!./mid.txt"\n',
        'id.cjs': 'module.exports = code => code\n',
        'mid.txt': 'import "./secret.js"\n',
        'secret.js': '',
      }, { ...options, include: [/virt\.js$/] })

      const [error] = stats().toJson({ all: false, errors: true }).errors!
      // The import is in mid.txt, which the bundler calls virt.js
      expect((error as { sources?: string[] }).sources![0]).toBe('virt.js')
    })

    it('give no line for an import a loader adds', async () => {
      const { stats } = await build(name, {
        'entry.js': 'console.log(1)\n',
        'secret.js': '',
        'inject.cjs': 'module.exports = code => "import \\"./secret.js\\";" + code',
      }, options, root => ({ module: { rules: [{ test: /entry\.js$/, use: [join(root, 'inject.cjs')] }] } }))
      expect(stats().toJson({ all: false, errors: true }).errors![0]!.sources).toEqual(['entry.js'])
    })
  })

  it('does not report without a denied import', async () => {
    const { errors, violations } = await build(name, { 'entry.js': 'export {}\n' })
    expect(errors).toEqual([])
    expect(violations).toEqual([])
  })
})
