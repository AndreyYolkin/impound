import type { Import } from 'es-module-lexer'
import type { SourceMap } from 'rollup'
import type { UnpluginBuildContext, UnpluginContext, UnpluginOptions } from 'unplugin'
import { AsyncLocalStorage } from 'node:async_hooks'
import { Buffer } from 'node:buffer'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { readFile as readDiskFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { originalPositionFor, sourceContentFor, TraceMap } from '@jridgewell/trace-mapping'
import { init, parse } from 'es-module-lexer'
import { isAbsolute, join, relative, resolve } from 'pathe'
import { createUnplugin } from 'unplugin'
import { createFilter } from 'unplugin-utils'

const PROXY_ID = '\0impound:proxy'
const PROXY_ID_RE = /^\0impound:proxy(?:\?|$)/
// `\0impound:proxy?<instance>-<denied id>` as unplugin names it on webpack and rspack,
// or the file a child compilation gets instead, which does not inherit virtual modules
const NATIVE_PROXY_RE = /(?:%00impound%3Aproxy%3F|impound-proxy-)(\d+)-([\w-]+)(?:\.cjs)?$/
// The directories unplugin keeps virtual modules in on webpack and on rspack
const NATIVE_VIRTUAL_RE = /[\\/](?:_virtual_|node_modules[\\/]\.virtual[\\/](?:\d+[\\/])?)([^\\/]+)$/

// based on https://github.com/unjs/mocked-exports
const PROXY_FACTORY_CODE = `
function createMock(name, overrides = {}) {
  const proxyFn = function () {};
  proxyFn.prototype.name = name;
  const props = {};
  const proxy = new Proxy(proxyFn, {
    get(_target, prop) {
      if (prop === "caller") return null;
      if (prop === "__createMock__") return createMock;
      if (prop === "__mock__") return true;
      if (prop in overrides) return overrides[prop];
      if (prop === "then") return (fn) => Promise.resolve(fn());
      if (prop === "catch") return (_fn) => Promise.resolve();
      if (prop === "finally") return (fn) => Promise.resolve(fn());
      return (props[prop] = props[prop] || createMock(\`\${name}.\${prop.toString()}\`));
    },
    apply(_target, _this, _args) { return createMock(\`\${name}()\`); },
    construct(_target, _args, _newT) { return createMock(\`[\${name}]\`); },
  });
  return proxy;
}
`.trim()
const PROXY_CODE = `${PROXY_FACTORY_CODE}\nexport default createMock("mock");`
const NATIVE_PROXY_CODE = `${PROXY_FACTORY_CODE}\nmodule.exports = createMock("mock");`

/**
 * A real mock module for rspack's child compilers, which do not inherit the virtual modules
 * a proxy lives in, so it would not resolve there. The name carries what was denied, as the
 * proxy's does, and unplugin only keeps an id virtual when the file itself does not exist.
 */
let nativeStubDir: string | undefined
const nativeStubs = new Set<string>()
function nativeStub(name?: string): string {
  if (!nativeStubDir) {
    nativeStubDir = mkdtempSync(join(tmpdir(), 'impound-'))
    /* v8 ignore next -- runs when the process exits */
    process.once('exit', () => rmSync(nativeStubDir!, { recursive: true, force: true }))
  }
  const file = join(nativeStubDir, `impound-proxy${name ? `-${name}` : ''}.cjs`)
  if (!nativeStubs.has(file)) {
    nativeStubs.add(file)
    writeFileSync(file, NATIVE_PROXY_CODE)
  }
  return file
}

export interface ImpoundTraceStep {
  /** The file path in this step of the import chain. */
  file: string
  /** The import specifier used (if not entry). */
  import?: string
  /** Line number of the import statement (1-indexed, if available). */
  line?: number
  /** Column number of the import statement (0-indexed, if available). */
  column?: number
}

export interface ImpoundSnippet {
  /** Formatted code snippet with line numbers, `>` marker, and `^` caret. */
  text: string
  /** The line number of the offending import (1-indexed). */
  line: number
  /** The column number of the offending import (0-indexed). */
  column: number
}

export interface ImpoundViolationInfo {
  /** The resolved import specifier that was denied. */
  id: string
  /** The file that contains the denied import. */
  importer: string
  /** The formatted error message. */
  message: string
  /** Import chain from entry to violation (when trace is enabled). */
  trace?: ImpoundTraceStep[]
  /** Source code snippet around the offending import (when trace is enabled). */
  snippet?: ImpoundSnippet
}

export interface ImpoundMatcherOptions {
  /** An array of patterns of importers to apply the import protection rules to. */
  include?: Array<string | RegExp>
  /** An array of patterns of importers where the import protection rules explicitly do not apply. */
  exclude?: Array<string | RegExp>
  /** Whether to throw an error or not. if set to `false`, an error will be logged to console instead. */
  error?: boolean
  /**
   * Controls whether duplicate warnings are logged when `error` is `false`.
   * - `'once'` (default): each unique violation is logged only once.
   * - `'always'`: every violation is logged, even if repeated.
   *
   * This has no effect when `error` is `true` (the default), since the build fails on the first violation.
   */
  warn?: 'once' | 'always'
  /**
   * Callback invoked on every violation. Receives the violation details.
   *
   * Return `false` to allow the import and suppress the default error/warning. When
   * `trace` is enabled the hook runs after the import has already been replaced by the
   * proxy, so `false` only suppresses the report.
   */
  onViolation?: (info: ImpoundViolationInfo) => boolean | void
  /**
   * An array of patterns matching resolved import targets that should be excluded from pattern checks.
   * Useful for skipping false positives from third-party packages, e.g. node_modules.
   */
  excludeFiles?: Array<string | RegExp>
  /** An array of patterns to prevent being imported, along with an optional warning and suggestions to display.  */
  patterns: [importPattern: string | RegExp | ((id: string, importer: string) => boolean | string), warning?: string, suggestions?: string[]][]
}

export interface ImpoundSharedOptions {
  cwd?: string
  /**
   * Enable import tracing and code snippets in violation reports.
   *
   * `true` parses every module and materialises its sourcemap, so snippets point at
   * original source. On a Vite dev server it retains transform output and materialises
   * sourcemaps for included modules, but only parses imports when a violation happens.
   * It walks Vite's module graph for the chain. `'lazy'` collects nothing and reads the
   * bundler's own graph at `buildEnd` instead.
   *
   * On webpack and rspack both modes read the compilation's graph once its modules are
   * built, on every build and rebuild, and report every violation.
   *
   * Elsewhere, use `'lazy'` for builds and keep `true` for a dev server: a dev server only
   * calls `buildEnd` when it shuts down, and reports nothing then. With `error: true`, lazy
   * reports the first violation and fails the build there, so later ones stay unreported
   * until it is fixed.
   *
   * Lazy needs a module graph, which every bundler but esbuild exposes; there it
   * reports the plain message.
   */
  trace?: boolean | 'lazy'
  /**
   * Keep the error message to the violation and expose its trace, snippet and suggestions
   * as fields for an overlay to render. Supported by Vite, Rollup, Rolldown, webpack and
   * rspack when tracing is enabled; other bundlers retain the full text message.
   */
  structuredErrors?: boolean
  /**
   * Maximum depth for import traces. Only used when `trace` is enabled.
   * @default 20
   */
  maxTraceDepth?: number
}

export type ImpoundOptions = (ImpoundSharedOptions & ImpoundMatcherOptions) | (ImpoundSharedOptions & { matchers: ImpoundMatcherOptions[] })

const RELATIVE_IMPORT_RE = /^\.\.?\//
const STRUCTURED_FRAMEWORKS = new Set(['vite', 'rollup', 'rolldown', 'webpack', 'rspack'])
const VIRTUAL_ID_RE = /^(?:\0|[a-z][\w+.-]*:(?![\\/]))/i

const BINARY_ASSET_RE = /\.(?:png|jpe?g|gif|webp|avif|bmp|ico|woff2?|[ot]tf|eot|mp[34]|webm|ogg|wav|flac|pdf|zip|gz|wasm)(?:\?.*)?$/i

interface ImportLocation {
  line: number
  column: number
  statementStart: number
  statementEnd: number
  /** Set when the file imports the same specifier more than once, so one location cannot tell them apart. */
  repeated?: boolean
}

interface ModuleSource {
  code: string
  originalCode?: string
  sourceMap?: unknown
}

function stripQuery(id: string): string {
  const queryIndex = id.indexOf('?')
  return queryIndex === -1 ? id : id.slice(0, queryIndex)
}

/** `details` is the part of the report a structured error leaves out of its message. */
type ErrorFn = (error: string | Error, details?: string) => void

function toError(error: string | Error): Error {
  return typeof error === 'string' ? new Error(error) : error
}

interface PendingViolation {
  id: string
  rawId: string
  importer: string
  relativeImporter: string
  message: string
  suggestions?: string[]
  options: ImpoundMatcherOptions
  /** Set when the violation is reported from `resolveId`; unset when reporting is deferred to `buildEnd`. */
  errorFn?: ErrorFn
  useConsoleError: boolean
  structuredErrors: boolean
  /** The snippet shows code made from the file or another one, so its line is not one in the file. */
  generatedSnippet?: boolean
  warnedMessages: Set<string> | undefined
}

/** Map imports to 1-indexed lines and 0-indexed UTF-16 columns. */
function getImportLocations(code: string, imports: readonly Import[]): Map<string, ImportLocation> {
  const locations = new Map<string, ImportLocation>()
  let line = 1
  let lastNewline = -1
  let offset = 0

  for (const imp of imports) {
    if (!imp.specifier || (imp.type !== 'dynamic' && imp.typeOnly))
      continue

    /* v8 ignore start -- es-module-lexer emits source-ordered imports; a reset only if that changes */
    if (imp.start < offset) {
      line = 1
      lastNewline = -1
      offset = 0
    }
    /* v8 ignore stop */

    while (offset < imp.start && offset < code.length) {
      if (code[offset] === '\n') {
        line++
        lastNewline = offset
      }
      offset++
    }

    const previous = locations.get(imp.specifier)
    locations.set(imp.specifier, {
      line,
      column: imp.start - lastNewline - 1,
      statementStart: imp.importStart,
      statementEnd: imp.importEnd,
      // Only the last one is kept, so a repeat is marked rather than silently preferred.
      ...previous && { repeated: true },
    })
  }

  return locations
}

/** Generate a code snippet with context lines, a `>` marker, and a `^` caret. */
function generateSnippet(code: string, line: number, column: number, context = 2): string {
  const lines = code.split('\n')
  const start = Math.max(0, line - 1 - context)
  const end = Math.min(lines.length, line + context)
  const gutterWidth = String(end).length

  const result: string[] = []
  for (let i = start; i < end; i++) {
    const lineNum = i + 1
    const gutter = String(lineNum).padStart(gutterWidth)
    const marker = lineNum === line ? '>' : ' '
    result.push(`${marker} ${gutter} | ${lines[i]}`)
    if (lineNum === line) {
      result.push(`  ${' '.repeat(gutterWidth)} | ${' '.repeat(column)}^`)
    }
  }
  return result.join('\n')
}

/** Locate a denied specifier's import statement, by raw specifier then by resolved target. */
function findImportLocation(
  imports: Map<string, ImportLocation>,
  rawId: string,
  id: string,
  importer: string,
  cwd?: string,
): { specifier: string, loc: ImportLocation } | undefined {
  const direct = imports.get(rawId)
  if (direct) {
    return { specifier: rawId, loc: direct }
  }
  const importerBase = stripQuery(importer)
  for (const [specifier, specLoc] of imports) {
    const resolved = RELATIVE_IMPORT_RE.test(specifier) ? join(importerBase, '..', specifier) : specifier
    let normalizedResolved = resolved
    if (cwd && isAbsolute(resolved)) {
      normalizedResolved = relative(cwd, resolved)
    }
    // The suffix match needs a path boundary, or `./data.js` matches a step for `a.js`.
    if (normalizedResolved === id || resolved === rawId || specifier === id || specifier.endsWith(`/${id}`)) {
      return { specifier, loc: specLoc }
    }
  }
}

/** The graph accessors a backwards walk needs, whoever is supplying the graph. */
interface TraceGraph {
  parents: (id: string) => Iterable<string>
  isEntry: (id: string) => boolean
  /** The specifier `file` uses to import `next`, and where it appears. */
  importOf: (file: string, next: string) => { specifier: string, line?: number, column?: number } | undefined
}

/** Build an import trace from entry to the importer via BFS backwards through the graph. */
function buildTrace(graph: TraceGraph, importer: string, maxDepth: number, useFarthestAncestor = false): ImpoundTraceStep[] {
  // `cameFrom` maps each visited ancestor to the module that imports it, so the chain is
  // rebuilt by walking forwards from whichever entry is reached.
  const cameFrom = new Map<string, string | undefined>([[importer, undefined]])
  const queue = [importer]
  const depths = [1]
  let found: string | undefined
  let farthest = importer

  for (let cursor = 0; cursor < queue.length && found === undefined; cursor++) {
    const current = queue[cursor]!
    const depth = depths[cursor]!
    if (depth > maxDepth) {
      continue
    }
    if (graph.isEntry(current)) {
      found = current
      break
    }
    for (const parent of graph.parents(current)) {
      if (cameFrom.has(parent)) {
        continue
      }
      cameFrom.set(parent, current)
      if (graph.isEntry(parent)) {
        found = parent
        break
      }
      queue.push(parent)
      depths.push(depth + 1)
      if (depth < maxDepth) {
        farthest = parent
      }
    }
  }

  // A path that never reached an entry is a truncated middle, and its first step must
  // not be presented as the entry.
  if (found === undefined) {
    if (!useFarthestAncestor || farthest === importer) {
      return [{ file: importer }]
    }
    found = farthest
  }

  const chain: string[] = []
  for (let node: string | undefined = found; node !== undefined; node = cameFrom.get(node)) {
    chain.push(node)
  }

  return chain.map((file, i) => {
    const next = chain[i + 1]
    const edge = next === undefined ? undefined : graph.importOf(file, next)
    if (!edge) {
      return { file }
    }
    const step: ImpoundTraceStep = { file, import: edge.specifier }
    if (edge.line != null) {
      step.line = edge.line
      step.column = edge.column
    }
    return step
  })
}

/** Read the graph collected during transform, for `trace: true`. */
function eagerGraph(
  moduleImports: Map<string, Map<string, ImportLocation>>,
  resolvedImports: Map<string, Map<string, string>>,
  entries: Set<string>,
  cwd?: string,
): TraceGraph {
  const normalize = (p: string) => isAbsolute(p) && cwd ? relative(cwd, p) : p

  const importersOf = new Map<string, string[]>()
  for (const [moduleId, imports] of resolvedImports) {
    if (!moduleImports.has(moduleId)) {
      continue
    }
    for (const resolvedId of imports.values()) {
      const existing = importersOf.get(resolvedId)
      if (existing) {
        existing.push(moduleId)
      }
      else {
        importersOf.set(resolvedId, [moduleId])
      }
    }
  }

  return {
    parents: id => importersOf.get(id) || importersOf.get(normalize(id)) || [],
    isEntry: id => entries.has(id) || entries.has(normalize(id)),
    importOf(file, next) {
      // Importers are stored relative to cwd when it is set, while the walk uses module ids.
      const target = normalize(next)
      /* v8 ignore next -- the walk only reaches files that have resolved imports */
      for (const [specifier, resolvedId] of resolvedImports.get(file) || []) {
        if (resolvedId === target) {
          const loc = moduleImports.get(file)?.get(specifier)
          return { specifier, line: loc?.line, column: loc?.column }
        }
      }
    },
  }
}

function formatTrace(trace: ImpoundTraceStep[], cwd?: string, markEntry = true): string {
  return trace.map((step, i) => {
    const displayFile = step.file.replace(/^(\/?)\0/, '$1')
    const file = cwd && isAbsolute(displayFile) ? relative(cwd, displayFile) : displayFile
    const loc = step.line != null ? `:${step.line}:${step.column}` : ''
    const entry = i === 0 && markEntry ? ' (entry)' : ''
    const imp = step.import ? ` (import "${step.import}")` : ''
    return `  ${i + 1}. ${file}${loc}${entry}${imp}`
  }).join('\n')
}

/** Render the snippet for an import, reverse-mapped to original source when a sourcemap is held. */
function snippetFor(source: ModuleSource, loc: ImportLocation, specifier: string): ImpoundSnippet {
  let snippetCode = source.code
  let snippetLine = loc.line
  let snippetColumn = loc.column

  if (source.sourceMap) {
    try {
      const tracer = new TraceMap(source.sourceMap as ConstructorParameters<typeof TraceMap>[0])
      const original = originalPositionFor(tracer, { line: loc.line, column: loc.column })
      if (original.line != null) {
        /* v8 ignore start -- originalPositionFor always returns column and source when line is non-null */
        const column = original.column ?? 0
        const originalSource = original.source != null ? sourceContentFor(tracer, original.source) : null
        /* v8 ignore stop */
        // A map can point at a line which does not have the import, when a plugin changed
        // the code without a map of its own: the transformed code is shown instead.
        if (originalSource?.split('\n')[original.line - 1]?.includes(specifier) !== false) {
          snippetLine = original.line
          snippetColumn = column
          if (originalSource != null) {
            snippetCode = originalSource
          }
          else if (source.originalCode) {
            snippetCode = source.originalCode
          }
        }
      }
    }
    catch {
      // Fall back to transformed code positions
    }
  }

  return { text: generateSnippet(snippetCode, snippetLine, snippetColumn), line: snippetLine, column: snippetColumn }
}

/** Read a combined sourcemap, keeping it only when it carries mappings. */
function readSourceMap(getCombinedSourcemap: () => unknown): Pick<ModuleSource, 'sourceMap' | 'originalCode'> {
  try {
    const map = getCombinedSourcemap() as { mappings?: string, sourcesContent?: (string | null)[] } | undefined
    if (map?.mappings) {
      return { sourceMap: map, originalCode: map.sourcesContent?.[0] || undefined }
    }
  }
  catch {
    // getCombinedSourcemap may throw; fall back to transformed code
  }
  return {}
}

function enrichAndReport(
  violation: PendingViolation,
  moduleImports: Map<string, Map<string, ImportLocation>>,
  moduleSources: Map<string, ModuleSource>,
  graph: TraceGraph,
  maxTraceDepth: number,
  cwd: string | undefined,
  warnedMessages: Set<string> | undefined,
): void {
  const { id, rawId, importer, errorFn } = violation

  // A step's position is in the code the bundler holds, as a module's is, so map it back the
  // same way, and leave it out when the map does not put the import there.
  const trace = buildTrace(graph, importer, maxTraceDepth).map((step) => {
    const source = step.line == null ? undefined : moduleSources.get(step.file)
    if (!source?.sourceMap || !step.import) {
      return step
    }
    const position = originalPosition(source.sourceMap, step.file, step.import, { line: step.line!, column: step.column! })
    if (position) {
      return { ...step, ...position }
    }
    const { column, line, ...rest } = step
    return rest
  })

  let snippet: ImpoundSnippet | undefined
  const importerImports = moduleImports.get(importer)
  const importerSource = moduleSources.get(importer)
  /* v8 ignore start -- always defined: the importer was transformed and matched a matcher, so its source is retained */
  if (importerImports && importerSource) {
  /* v8 ignore stop */
    const found = findImportLocation(importerImports, rawId, id, importer, cwd)
    if (found) {
      snippet = snippetFor(importerSource, found.loc, found.specifier)
      violation.generatedSnippet = !originalPosition(importerSource.sourceMap, importer, found.specifier, found.loc)
    }
  }

  // Only the lazy path leaves errorFn unset, and it does not call this.
  reportViolation(violation, trace, snippet, cwd, errorFn!, warnedMessages)
}

/** Assemble the final message, run the `onViolation` hook, de-duplicate, and report. */
function reportViolation(
  violation: PendingViolation,
  trace: ImpoundTraceStep[],
  snippet: ImpoundSnippet | undefined,
  cwd: string | undefined,
  errorFn: ErrorFn,
  warnedMessages: Set<string> | undefined,
  { markEntry = true, viteDev = false }: { markEntry?: boolean, viteDev?: boolean } = {},
): void {
  const { id, relativeImporter, options, suggestions } = violation

  const details: string[] = []
  if (trace.length > 1) {
    details.push(`Trace:\n${formatTrace(trace, cwd, markEntry)}`)
  }
  if (snippet) {
    details.push(`Code:\n${snippet.text}`)
  }
  if (suggestions?.length) {
    details.push(`Suggestions:\n${suggestions.map(s => `  - ${s}`).join('\n')}`)
  }
  const message = [violation.message, ...details].join('\n\n')

  const violationInfo: ImpoundViolationInfo = {
    id,
    importer: relativeImporter,
    message,
    trace: trace.length > 1 ? trace : undefined,
    snippet,
  }

  if (options.onViolation?.(violationInfo) === false) {
    return
  }
  // A stable key: the message holds the snippet, which changes with edits around the import.
  const key = `${id}\0${stripQuery(relativeImporter)}`
  if (!warnedMessages || !warnedMessages.has(key)) {
    warnedMessages?.add(key)
    if (violation.useConsoleError || !violation.structuredErrors) {
      errorFn(message)
    }
    else {
      errorFn(violationError(violation, violationInfo, cwd, viteDev), details.join('\n\n'))
    }
  }
}

/** Build an overlay-ready error while keeping the full report in onViolation. */
function violationError(violation: PendingViolation, info: ImpoundViolationInfo, cwd: string | undefined, viteDev: boolean): Error {
  const message = violation.message
  const { snippet, trace = [] } = info
  const importer = stripQuery(violation.importer)
  const relativeImporter = stripQuery(violation.relativeImporter)
  const sources = VIRTUAL_ID_RE.test(importer)
    ? []
    : [snippet && !violation.generatedSnippet ? `${relativeImporter}:${snippet.line}:${snippet.column + 1}` : relativeImporter]
  for (const step of trace.slice(0, -1).reverse()) {
    if (VIRTUAL_ID_RE.test(step.file)) {
      continue
    }
    const file = cwd && isAbsolute(step.file) ? relative(cwd, step.file) : step.file
    sources.push(step.line == null ? file : `${file}:${step.line}:${step.column! + 1}`)
  }
  const error = Object.assign(new Error(message), {
    name: 'ImpoundError',
    ...violation.suggestions?.length && { fix: violation.suggestions.join('\n') },
    sources,
    ...info.trace && { trace: info.trace },
    ...snippet && { snippet },
  })
  // Vite would otherwise attach a second location in generated import-analysis code.
  if (viteDev) {
    Object.assign(error, { plugin: 'impound', pluginCode: 'IMPOUND_VIOLATION', id: importer })
  }
  error.stack = `${error.name}: ${message}`
  return error
}

/** The slice of a rollup-style plugin context the lazy trace path needs. */
interface LazyModuleInfo {
  code?: string | null
  importers?: readonly string[]
  dynamicImporters?: readonly string[]
  isEntry?: boolean
}
/** Marks a resolve by impound itself, which an alias plugin passes on when it resolves again. */
interface ResolveOptions {
  isEntry?: boolean
  custom?: { impound?: { locate: boolean } }
}

interface LazyGraphContext {
  getModuleInfo: (id: string) => LazyModuleInfo | null | undefined
  resolve: (specifier: string, importer: string, options: ResolveOptions & { skipSelf: boolean }) => Promise<{ id: string } | null>
  fs?: { readFile: (path: string, options: { encoding: 'utf8' }) => Promise<string> }
}

interface NativeModule {
  identifier: () => string
  matchResource?: string
  resource?: string
  originalSource?: () => { source: () => string | { toString: () => string } } | null
}
interface NativeConnection {
  originModule?: NativeModule | null
  dependency?: { request?: string } | null
}
interface NativeCompilation {
  errors: Error[]
  modules: Iterable<NativeModule>
  moduleGraph: { getIncomingConnections: (module: NativeModule) => Iterable<NativeConnection> }
  hooks: {
    finishModules: { tapPromise: (name: string, fn: () => Promise<void>) => void }
    statsFactory: {
      tap: (name: string, fn: (factory: {
        hooks: { extract: { for: (type: 'error') => { tap: (options: { name: string, stage: number }, fn: (object: object, error: string | Error) => void) => void } } }
      }) => void) => void
    }
  }
}
interface NativeCompiler {
  // `compilation`, unlike `thisCompilation`, is also tapped in child compilers, which a
  // plugin such as html-webpack-plugin creates.
  hooks: { compilation: { tap: (name: string, fn: (compilation: NativeCompilation) => void) => void } }
  inputFileSystem?: { readFileSync?: (path: string) => string | { toString: () => string } } | null
}

/** The slice of rsbuild's plugin API which reaches the rspack compiler underneath. */
interface RsbuildApi {
  modifyRspackConfig: (fn: (config: { plugins: { apply: (compiler: unknown) => void }[] }) => void) => void
}

/** An import webpack or rspack resolved to the proxy. */
interface DeniedImport {
  importer: string
  /** What the bundler calls the importer when matching rules, which a `matchResource` can change. */
  named?: string
  module: NativeModule
  /** The id impound denied, which an alias can make differ from the specifier. */
  rawId: string
  specifier: string
}

let lexerReady = false

/** Resolve once, then stay synchronous: a per-module `await` costs a microtask each. */
function whenLexerReady(): Promise<void> | undefined {
  if (lexerReady) {
    return
  }
  return init().then(() => {
    lexerReady = true
  })
}

/** Locations by specifier, and whether the code could be parsed as JavaScript at all. */
interface ImportMap extends Map<string, ImportLocation> {
  parsed: boolean
}
type ImportCache = Map<string, ImportMap>

/** Lex a module's imports once per reporting pass. Only modules on a violation's chain are read. */
function lexImports(cache: ImportCache, id: string, code: string): ImportMap {
  const cached = cache.get(id)
  if (cached) {
    return cached
  }
  let locations: ImportMap
  try {
    const [imports] = parse(code, id)
    locations = Object.assign(getImportLocations(code, imports), { parsed: true })
  }
  catch {
    // Not parseable as ESM (a raw asset, an SFC, or already-compiled output). The compiled
    // code is located instead, rather than guessing in a file which is not JavaScript.
    locations = Object.assign(new Map<string, ImportLocation>(), { parsed: false })
  }
  cache.set(id, locations)
  return locations
}

/** Read the bundler's own graph, for `trace: 'lazy'`. Only modules on a chain are lexed. */
function lazyGraph(ctx: LazyGraphContext): Omit<TraceGraph, 'importOf'> {
  return {
    parents(id) {
      const info = ctx.getModuleInfo(id)
      return [...info?.importers || [], ...info?.dynamicImporters || []]
    },
    isEntry: id => ctx.getModuleInfo(id)?.isEntry === true,
  }
}

/**
 * The file a webpack or rspack module comes from, or the id of a virtual one, undoing the
 * path unplugin stores it at. The parts of an SFC are modules of their own with the same file.
 */
function nativeFile(module: NativeModule | null | undefined): string | undefined {
  const resource = module?.resource && stripQuery(module.resource)
  const virtual = resource && NATIVE_VIRTUAL_RE.exec(resource)?.[1]
  return virtual ? stripQuery(decodeURIComponent(virtual)) : resource
}

/** What precedes the specifier of an import. A dynamic one can have a comment there. */
const IMPORT_START_RE = /\b(?:from|import)\s*(?:\(\s*)?(?:\/\*[^*]*\*\/\s*)?$/

/** Blank everything outside `<script>` blocks, keeping line breaks, for markup such as an SFC. */
function scriptBlocksOnly(code: string): string {
  const blocks = [...code.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
  const blank = (text: string) => text.replace(/[^\n]/g, ' ')
  if (!blocks.length) {
    // No script block, so nothing in the markup can be an import.
    return blank(code)
  }
  let result = ''
  let cursor = 0
  for (const block of blocks) {
    const start = block.index! + block[0].indexOf('>') + 1
    const end = block.index! + block[0].length - '</script>'.length
    result += blank(code.slice(cursor, start)) + code.slice(start, end)
    cursor = end
  }
  return result + blank(code.slice(cursor))
}

/** Find an import in a file as it was written, which may not be plain JavaScript. */
function locateInSource(code: string, imports: ImportMap, specifier: string): { line: number, column: number, repeated?: boolean } | undefined {
  const loc = imports.get(specifier)
  if (loc) {
    return loc
  }
  if (!imports.parsed) {
    // Markup such as an SFC: only an import inside a script block can be real, and blanking
    // the rest keeps the line numbers.
    code = scriptBlocksOnly(code)
  }
  const statement = new RegExp(`\\b(?:from|import)\\s*\\(?\\s*(["'])${specifier.replace(/[|\\{}()[\]^$+*?.]/g, '\\$&')}\\1`)
  // Blank out comments, and strings other than the one an import ends with.
  const lines = code
    .replace(/(["'])(?:\\.|(?!\1)[^\\\n])*\1|`(?:\\[\s\S]|[^\\`])*`|\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->|\/\/.*/g, (match, quote, offset) =>
      quote && IMPORT_START_RE.test(code.slice(Math.max(0, offset - 100), offset)) ? match : match.replace(/./g, ' '))
    .split('\n')
  for (const [index, line] of lines.entries()) {
    const match = statement.exec(line)
    if (match) {
      return { line: index + 1, column: match.index + match[0].length - specifier.length - 1 }
    }
  }
}

interface LocatedImport {
  code: string
  line: number
  column: number
  /** Whether the position is one in the file, and not in code that was made from it. */
  original: boolean
}

/**
 * Locate an import of `file` in `original`, the file as it is on disk, or else in the code
 * that was `compiled` from it for module `id`.
 */
function locateImport(
  cache: ImportCache,
  file: string,
  id: string,
  specifier: string,
  original: string | undefined,
  compiled: () => string | null | undefined,
): LocatedImport | undefined {
  // A specifier imported twice cannot be told apart in the original, where a transform may
  // have removed the one the bundler kept, so the compiled code is used instead.
  const loc = original && locateInSource(original, lexImports(cache, `original:${file}`, original), specifier)
  if (loc && !loc.repeated) {
    return { code: original, line: loc.line, column: loc.column, original: true }
  }
  // A virtual module, or an import the file does not have because a plugin or loader added it
  const code = compiled()
  const added = code && locateInSource(code, lexImports(cache, id, code), specifier)
  if (added) {
    return { code, line: added.line, column: added.column, original: original === undefined }
  }
}

/**
 * webpack's and rspack's module graph, by module id. The parts of an SFC are modules of one
 * file that import each other, so a module's importers are those of the part that others
 * import. Two modules of a file that do not, such as with another query, stay apart.
 */
function nativeGraph({ moduleGraph }: NativeCompilation, readFile: (file: string) => string | undefined) {
  const modulesById = new Map<string, NativeModule>()
  const connections = new Map<string, NativeConnection[]>()
  const imports = new Map() as ImportCache

  const idOf = (module: NativeModule) => {
    const id = module.identifier()
    modulesById.set(id, module)
    return id
  }

  /** The connections to a module from other files. */
  function incoming(id: string): NativeConnection[] {
    let found = connections.get(id)
    if (!found) {
      found = []
      const module = modulesById.get(id)!
      const file = nativeFile(module)
      const parts = new Map([[id, module]])
      for (const part of parts.values()) {
        for (const connection of moduleGraph.getIncomingConnections(part)) {
          const { originModule } = connection
          // Nor is the module behind `import(`./pages/${name}`)` a file.
          if (originModule && [file, undefined].includes(nativeFile(originModule))) {
            parts.set(idOf(originModule), originModule)
          }
          else {
            found.push(connection)
          }
        }
      }
      connections.set(id, found)
    }
    return found
  }

  /** Where a module has an import, and the code to show for it. */
  function locate(module: NativeModule, specifier: string): LocatedImport | undefined {
    const file = nativeFile(module)!
    return locateImport(imports, file, module.identifier(), specifier, readFile(file), () => module.originalSource?.()?.source()?.toString())
  }

  const graph: TraceGraph = {
    * parents(id) {
      for (const { originModule } of incoming(id)) {
        yield idOf(originModule!)
      }
    },
    // A connection with no origin is an entry dependency.
    isEntry: id => incoming(id).some(({ originModule }) => !originModule),
    importOf(id, next) {
      for (const { originModule, dependency } of incoming(next)) {
        /* v8 ignore next -- an import always has a request, other dependency types may not */
        if (dependency?.request && originModule?.identifier() === id) {
          const loc = locate(originModule, dependency.request)
          return { specifier: dependency.request, ...loc?.original && { line: loc.line, column: loc.column } }
        }
      }
    },
  }

  const trace = (module: NativeModule, maxDepth: number): ImpoundTraceStep[] =>
    buildTrace(graph, idOf(module), maxDepth).map(step => ({ ...step, file: nativeFile(modulesById.get(step.file))! }))

  return { trace, locate }
}

/**
 * The imports of a compilation that resolve to the proxy. Reading them from the graph finds
 * those the bundler did not ask impound about: webpack answers from its resolver cache when
 * a second file in a directory repeats an import, and neither bundler resolves the imports
 * of a module an incremental build leaves alone.
 */
function* deniedImports({ moduleGraph, modules }: NativeCompilation, instance: number): Generator<DeniedImport> {
  for (const proxy of modules) {
    const match = proxy.resource && NATIVE_PROXY_RE.exec(proxy.resource)
    if (!match || Number(match[1]) !== instance) {
      continue
    }
    const rawId = Buffer.from(match[2]!, 'base64url').toString()
    // One import statement is several connections.
    const seen = new Set<string>()
    for (const { originModule, dependency } of moduleGraph.getIncomingConnections(proxy)) {
      const importer = nativeFile(originModule)
      if (importer && dependency?.request && originModule !== proxy && !seen.has(importer)) {
        seen.add(importer)
        // A `matchResource` is what the bundler passes as the importer.
        const named = originModule!.matchResource
        yield { importer, named: named ? stripQuery(named) : undefined, module: originModule!, rawId, specifier: dependency.request }
      }
    }
  }
}

/** Whether the last name in a specifier (`~/a`, `./dir`, `virtual:x`) is also in the module id. */
function sharesName(specifier: string, id: string): boolean {
  const name = stripQuery(specifier).replace(/\.\w+$/, '').match(/[\w-]+$/)?.[0]
  return !!name && stripQuery(id).split(/[^\w-]+/).includes(name)
}

/** The specifier in `file` that resolves to `target`, which an alias or a left out extension can hide. */
async function findSpecifier(ctx: LazyGraphContext, imports: Map<string, ImportLocation>, file: string, target: string | undefined, caches: LazyCaches): Promise<string | undefined> {
  const key = `${file}\0${target}`
  if (caches.located.has(key)) {
    return caches.located.get(key)
  }
  // Resolving runs the other plugins, so start with the likeliest.
  const specifiers = target ? [...imports.keys()].sort((a, b) => Number(sharesName(b, target)) - Number(sharesName(a, target))) : []
  for (const specifier of specifiers) {
    if ((await resolveId(ctx, specifier, file, caches.resolved)) === target) {
      caches.located.set(key, specifier)
      return specifier
    }
  }
}

/** Resolutions by importer and specifier, for one `buildEnd`: a chain repeats across violations. */
type ResolvedImports = Map<string, string | undefined>

async function resolveId(ctx: LazyGraphContext, specifier: string, importer: string, resolved: ResolvedImports): Promise<string | undefined> {
  const key = `${importer}\0${specifier}`
  if (!resolved.has(key)) {
    // Another plugin can refuse the import, which leaves it unlocated.
    resolved.set(key, await ctx.resolve(specifier, importer, { skipSelf: true, custom: { impound: { locate: true } } }).then(result => result?.id, () => undefined))
  }
  return resolved.get(key)
}

/** What one `buildEnd` shares between violations: their chains and files overlap. */
interface LazyCaches {
  imports: ImportCache
  resolved: ResolvedImports
  located: Map<string, string>
  files: Map<string, Promise<string | undefined>>
}

/** Enrich a held violation once the bundler's graph is complete. Nothing was collected earlier. */
async function enrichAndReportLazy(
  ctx: LazyGraphContext,
  violation: PendingViolation,
  maxTraceDepth: number,
  cwd: string | undefined,
  errorFn: ErrorFn,
  caches: LazyCaches,
): Promise<void> {
  await whenLexerReady()

  const { importer, rawId } = violation
  const codeOf = (id: string) => ctx.getModuleInfo(id)?.code
  const importsOf = (id: string) => lexImports(caches.imports, id, codeOf(id) || '')
  const readFile = (file: string) => {
    let read = caches.files.get(file)
    if (!read) {
      // this.fs only exists in rollup 4.43 and later
      read = (ctx.fs?.readFile(file, { encoding: 'utf8' }) ?? readDiskFile(file, 'utf8')).catch(() => undefined)
      caches.files.set(file, read)
    }
    return read
  }
  const locate = async (id: string, specifier: string) => {
    const original = await readFile(stripQuery(id))
    return locateImport(caches.imports, stripQuery(id), id, specifier, original, () => codeOf(id))
  }

  const trace: ImpoundTraceStep[] = []
  const chain = buildTrace({ ...lazyGraph(ctx), importOf: () => undefined }, importer, maxTraceDepth)
  for (const [index, { file }] of chain.entries()) {
    const next = chain[index + 1]?.file
    const previous = chain[index - 1]?.file
    // The script of an SFC can be a module of its own, imported by the one for the file.
    if (next && stripQuery(next) === stripQuery(file)) {
      continue
    }
    const step: ImpoundTraceStep = { file: previous && stripQuery(previous) === stripQuery(file) ? stripQuery(file) : file }
    const specifier = next && await findSpecifier(ctx, importsOf(file), file, next, caches)
    if (specifier) {
      const loc = await locate(file, specifier)
      Object.assign(step, { import: specifier }, loc?.original && { line: loc.line, column: loc.column })
    }
    trace.push(step)
  }

  const imports = importsOf(importer)
  let specifier: string | undefined = rawId
  if (!imports.has(rawId)) {
    // Vite resolves an alias before impound sees the import.
    const target = await resolveId(ctx, rawId, importer, caches.resolved)
    specifier = await findSpecifier(ctx, imports, importer, target, caches)
  }
  let snippet: ImpoundSnippet | undefined
  const loc = specifier ? await locate(importer, specifier) : undefined
  if (loc) {
    snippet = { text: generateSnippet(loc.code, loc.line, loc.column), line: loc.line, column: loc.column }
    violation.generatedSnippet = !loc.original
  }

  reportViolation(violation, trace, snippet, cwd, errorFn, violation.warnedMessages)
}

/** The slice of a Vite dev environment the eager path reads. */
interface DevModuleNode {
  id: string | null
  importers: Set<DevModuleNode>
  transformResult?: object | null
  invalidationState?: object | 'HARD_INVALIDATED'
}
interface DevEnvironment {
  mode?: string
  moduleGraph: {
    getModuleById: (id: string) => DevModuleNode | undefined
    idToModuleMap: Map<string, DevModuleNode>
  }
  pluginContainer: {
    resolveId: (id: string, importer: string) => Promise<{ id: string } | null>
  }
}

/** What a transform leaves behind for a module, so a violation can be traced and shown. */
interface DevSource extends ModuleSource {
  /** The imports Vite asked impound about, which a later plugin can have added to the code. */
  requested: Set<string>
  /** Where the imports in the code are, once a violation needs them. */
  locations?: Map<string, ImportLocation>
  /** The module each import loads, once a violation needs it. */
  targets: Map<string, Promise<string | undefined>>
}

/** A Vite dev server keeps a live module graph, which the eager path reads instead of its own. */
function devEnvironment(ctx: unknown): DevEnvironment | undefined {
  const environment = (ctx as { environment?: DevEnvironment } | undefined)?.environment
  return environment?.mode === 'dev' && environment.moduleGraph ? environment : undefined
}

/**
 * The module whose imports impound is resolving for a report, also in the plugins which that
 * runs. Such a plugin can have Vite transform another module, whose imports are checked.
 */
const locating = new AsyncLocalStorage<string>()

/** How long a report waits for other imports. One can itself wait for the importer's request. */
const RESOLVE_TIMEOUT = 1000

function locationsOf(file: string, source: DevSource): Map<string, ImportLocation> {
  return source.locations ??= lexImports(new Map(), file, source.code)
}

/**
 * Map the position of an import in transformed code back to the original source. Without a
 * sourcemap there is no position to give, since the transformed one can point at an unrelated
 * line. Neither is there one when the code came from another file, such as one a plugin
 * compiled, or when the import is not on that line, as after a plugin that returned no map.
 */
function originalPosition(sourceMap: unknown, file: string, specifier: string, { line, column }: { line: number, column: number }): { line: number, column: number } | undefined {
  if (!sourceMap) {
    return
  }
  try {
    const tracer = new TraceMap(sourceMap as ConstructorParameters<typeof TraceMap>[0])
    const original = originalPositionFor(tracer, { line, column })
    if (original.source == null) {
      return
    }
    const path = stripQuery(file)
    const text = sourceContentFor(tracer, original.source)?.split('\n')[original.line - 1]
    // A map can name a source from the project root or relative to somewhere else, as Vite
    // does, rather than next to the file: its last segments are what can be compared.
    const tail = original.source.split('/').filter(part => part && part !== '..' && part !== '.').join('/')
    const sameFile = original.source === path
      || resolve(path, '..', original.source) === resolve(path)
      || (tail !== '' && path.endsWith(`/${tail}`))
    if (sameFile && text?.includes(specifier) !== false) {
      return { line: original.line, column: original.column }
    }
  }
  /* v8 ignore next 3 -- Vite has already combined the map, so it parses */
  catch {
    // Leave the step unlocated
  }
}

/**
 * Report a violation against Vite's dev graph. The importer's request waits for it, so that
 * `error: true` fails that request.
 */
async function enrichAndReportDev(
  environment: DevEnvironment,
  sources: WeakMap<DevModuleNode, DevSource>,
  source: DevSource,
  violation: PendingViolation,
  maxTraceDepth: number,
  cwd: string | undefined,
): Promise<void> {
  const { importer, rawId } = violation
  const { idToModuleMap } = environment.moduleGraph
  const deadline = delay(RESOLVE_TIMEOUT, undefined, { ref: false })

  // Only Vite and its plugins know which module an import loads.
  const targetOf = (file: string, source: DevSource, specifier: string) => {
    let target = source.targets.get(specifier)
    if (!target) {
      target = locating.run(file, () => environment.pluginContainer.resolveId(specifier, file))
        .then(resolved => resolved?.id, () => undefined)
      source.targets.set(specifier, target)
    }
    return Promise.race([target, deadline])
  }

  const findImport = async (file: string, source: DevSource, id: string) => {
    const imports = [...locationsOf(file, source)]
    const targets = await Promise.all(imports.map(([specifier]) => targetOf(file, source, specifier)))
    return imports[targets.indexOf(id)]
  }

  // The graph can still contain an old edge until Vite transforms a changed importer
  // again. Its previous source must not supply a location for it.
  const currentSource = (node: DevModuleNode | undefined) => {
    const source = node && sources.get(node)
    return node?.invalidationState === 'HARD_INVALIDATED' ? undefined : source
  }

  // Vite requests an import before it records the importer, so a module can be in the graph
  // without its importers. The source of one still being transformed tells what it imports.
  const pending = new Map<string, Set<string>>()
  const settled = new Set<string>()
  await Promise.all(Array.from(idToModuleMap, async ([file, node]) => {
    const source = node.transformResult ? undefined : currentSource(node)
    if (!source) {
      return
    }
    const specifiers = new Set([...locationsOf(file, source).keys(), ...source.requested])
    const targets = await Promise.all(Array.from(specifiers, specifier => targetOf(file, source, specifier)))
    for (const target of targets) {
      if (target) {
        pending.set(target, (pending.get(target) ?? new Set()).add(file))
      }
    }
    if (!node.invalidationState && targets.every(Boolean)) {
      settled.add(file)
    }
  }))

  // Vite rewrites a module's importers on every successful transform, so the chain follows
  // edits, and a module nothing imports is where the browser or runner started. Until then,
  // or after a failed one, the graph still has what a changed module used to import.
  const parents = (id: string) => {
    const importers = new Set(pending.get(id))
    for (const node of idToModuleMap.get(id)!.importers) {
      if (!settled.has(node.id!)) {
        importers.add(node.id!)
      }
    }
    return importers
  }
  const isEntry = (id: string) => parents(id).size === 0
  const chain = buildTrace({ parents, isEntry, importOf: () => undefined }, importer, maxTraceDepth, true)
  const markEntry = isEntry(chain[0]!.file)

  const trace = await Promise.all(chain.map(async ({ file }, index): Promise<ImpoundTraceStep> => {
    const next = chain[index + 1]?.file
    const source = currentSource(idToModuleMap.get(file))
    const found = next && source ? await findImport(file, source, next) : undefined
    if (!found) {
      return { file }
    }
    const [specifier, location] = found
    return { file, import: specifier, ...originalPosition(source!.sourceMap, file, specifier, location) }
  }))

  let loc = locationsOf(importer, source).get(rawId)
  let specifier = rawId
  if (!loc) {
    // Vite replaces an alias before impound sees the import, also when no such file exists.
    const target = await targetOf(importer, source, rawId) ?? rawId
    const found = await findImport(importer, source, target)
    loc = found?.[1]
    specifier = found?.[0] ?? target
  }

  violation.generatedSnippet = !loc || !originalPosition(source.sourceMap, importer, specifier, loc)

  // Only the lazy path leaves errorFn unset.
  reportViolation(violation, trace, loc && snippetFor(source, loc, specifier), cwd, violation.errorFn!, violation.warnedMessages, {
    markEntry,
    viteDev: true,
  })
}

/**
 * Copy the fields of structured errors to `stats.toJson()`, which leaves them out. rspack
 * does not keep them on `compilation.errors` either, so this is where both have them.
 */
function exposeInStats(compilation: NativeCompilation, structured: Map<string, Error>): void {
  compilation.hooks.statsFactory.tap('impound', (factory) => {
    // After the bundler's own, which sets the message. rspack adds a mark and colors to it.
    factory.hooks.extract.for('error').tap({ name: 'impound', stage: 100 }, (object, error) => {
      // A plugin can also report a string, which has no stack.
      const found = structured.get((error as Error).stack!)
      if (found) {
        const { name, message, fix, sources, trace, snippet } = found as Error & Record<string, unknown>
        Object.assign(object, { name, message, fix, sources, trace, snippet })
      }
    })
  })
}

// One counter per compiler, so a proxy id is the same when a build is restored from its
// cache in another process. Without a compiler, as on rsbuild, the order of instances is used.
const instances = new WeakMap<object, number>()
let unattachedInstances = 0
// Whether an instance on a compiler reports errors, so a warning of another cannot hide it.
// Keyed like `instances`.
const strictByCompiler = new WeakMap<object, boolean>()

export const ImpoundPlugin = createUnplugin<ImpoundOptions>((globalOptions, meta) => {
  const matchers = 'matchers' in globalOptions ? globalOptions.matchers : [globalOptions]
  // 'eager' collects the graph during transform, 'lazy' reads the bundler's at buildEnd.
  // webpack and rspack have their graph ready on every build, in watch mode too, so both
  // modes read it there. rsbuild runs rspack underneath.
  const nativeBuilder = meta.framework === 'webpack' || meta.framework === 'rspack' || meta.framework === 'rsbuild'
  const traceMode: 'off' | 'eager' | 'lazy' = globalOptions.trace === 'lazy' || (nativeBuilder && globalOptions.trace === true)
    ? 'lazy'
    : globalOptions.trace === true ? 'eager' : 'off'
  const traceEnabled = traceMode !== 'off'
  const nativeTrace = traceEnabled && nativeBuilder
  // The compiler a build is restored from cache shares, so the ids in it stay the same.
  // A unit test can call the factory without one.
  const { webpack, rspack } = meta as { webpack?: { compiler: object }, rspack?: { compiler: object } }
  const compiler = meta.framework === 'webpack' ? webpack?.compiler : meta.framework === 'rspack' ? rspack?.compiler : undefined
  const instance = compiler ? (instances.get(compiler) ?? 0) : unattachedInstances++
  if (compiler) {
    instances.set(compiler, instance + 1)
  }
  const maxTraceDepth = globalOptions.maxTraceDepth ?? 20
  const structuredErrors = !!globalOptions.structuredErrors && STRUCTURED_FRAMEWORKS.has(meta.framework)

  const moduleImports = new Map<string, Map<string, ImportLocation>>()
  // Only modules a matcher includes can be the importer in a violation, so only those
  // need their code and sourcemap kept alive for a snippet.
  const moduleSources = new Map<string, ModuleSource>()
  // Maps moduleId -> Map<rawSpecifier, resolvedAbsoluteId>
  const resolvedImports = new Map<string, Map<string, string>>()
  const entries = new Set<string>()
  // Violations waiting for the importer's transform (eager) or for the graph (lazy)
  const pendingViolations = new Map<string, PendingViolation[]>()
  // Keys already held, so a dev server resolving the same import on every reload does not
  // accumulate violations that would all collapse to one message at report time.
  const heldMessages = new Set<string>()
  // On a Vite dev server, each module's latest transform output, tied to Vite's own graph
  // node so a re-transform replaces it and a dropped module takes it with it.
  const devSources = new WeakMap<DevModuleNode, DevSource>()

  const cwd = globalOptions.cwd

  /** webpack and rspack violations are held by import, and stay for the next rebuild. */
  const nativeKey = (importer: string, rawId: string) => `${stripQuery(importer)}\0${rawId}`

  function hold(violation: PendingViolation): void {
    const { importer, rawId, warnedMessages } = violation
    if (warnedMessages && !nativeTrace) {
      // A stable key: the message holds the snippet, which changes with edits around the import.
      const key = `${importer}\0${violation.id}`
      if (heldMessages.has(key)) {
        return
      }
      heldMessages.add(key)
    }
    const key = nativeTrace ? nativeKey(importer, rawId) : importer
    let pending = pendingViolations.get(key)
    if (!pending) {
      pending = []
      pendingViolations.set(key, pending)
    }
    // A rebuild can resolve the same import again, for example after a failed build, but
    // `warn: 'always'` reports every occurrence.
    else if (!nativeTrace && !(violation.options.error === false && violation.options.warn === 'always') && pending.some(held => held.rawId === rawId)) {
      return
    }
    pending.push(violation)
  }

  interface MatcherState {
    options: ImpoundMatcherOptions
    filter: (id: string) => boolean
    filterCache: Map<string, boolean>
    excludeFilter?: (id: string) => boolean
    warnedMessages?: Set<string>
  }

  const matcherStates: MatcherState[] = matchers.map(options => ({
    options,
    filter: createFilter(options.include, options.exclude, { resolve: cwd }),
    filterCache: new Map(),
    excludeFilter: options.excludeFiles?.length
      ? createFilter(options.excludeFiles, undefined, { resolve: cwd })
      : undefined,
    // Deduplicate warnings only. Every denied request must still fail when error is enabled.
    warnedMessages: options.error === false && options.warn !== 'always' ? new Set<string>() : undefined,
  }))

  if (compiler && matcherStates.some(matcher => matcher.options.error !== false)) {
    strictByCompiler.set(compiler, true)
  }

  function includes(matcher: MatcherState, id: string): boolean {
    let included = matcher.filterCache.get(id)
    if (included === undefined) {
      // createFilter rejects null bytes; strip only known virtual-module prefixes.
      let filterId = id
      if (id.startsWith('\0')) {
        filterId = id.slice(1)
      }
      else if (id.startsWith('/\0')) {
        filterId = `/${id.slice(2)}`
      }
      included = matcher.filter(filterId)
      matcher.filterCache.set(id, included)
    }
    return included
  }

  function includedByAny(id: string): boolean {
    for (const matcher of matcherStates) {
      if (includes(matcher, id)) {
        return true
      }
    }
    return false
  }

  const relativeImporterCache = new Map<string, string>()

  // Inverting `resolvedImports` is proportional to the whole graph, so it is done once
  // and reused until the graph changes.
  let cachedEagerGraph: TraceGraph | undefined
  function getEagerGraph(): TraceGraph {
    return (cachedEagerGraph ??= eagerGraph(moduleImports, resolvedImports, entries, cwd))
  }

  // In rsbuild, unplugin does not call the plugin's rspack hook, so the compiler is reached
  // through the config it builds.
  const reportNative: Omit<UnpluginOptions, 'name'> = meta.framework === 'rsbuild'
    ? {
        rsbuild: {
          setup(api: RsbuildApi) {
            api.modifyRspackConfig((config) => {
              config.plugins.push({ apply: reportNativeViolations })
            })
          },
        },
      }
    : { webpack: reportNativeViolations, rspack: reportNativeViolations }

  const plugins: UnpluginOptions[] = [{
    name: 'impound',
    enforce: 'pre' as const,
    // Reports any violation still held once the build's graph is complete. In rsbuild the
    // rspack hook is not called, so the compiler is reached through its config.
    ...(nativeTrace ? reportNative : traceEnabled ? { buildEnd: reportHeldViolations } : {}),
    load: {
      filter: { id: PROXY_ID_RE },
      handler(id: string) {
        if (PROXY_ID_RE.test(id)) {
          // Named imports from the proxy would fail the bundler's export check, and that
          // error names `impound:proxy` instead of the offending import. Rollup avoids it
          // with `syntheticNamedExports`, webpack and rspack when the proxy is CommonJS.
          // rolldown and esbuild have neither.
          return { code: nativeTrace ? NATIVE_PROXY_CODE : PROXY_CODE, syntheticNamedExports: 'default' } as unknown as string
        }
      },
    },
    resolveId(this: UnpluginBuildContext & UnpluginContext, id: string, importer: string | undefined, resolveOptions?: ResolveOptions) {
      if (PROXY_ID_RE.test(id)) {
        return id
      }
      if ((importer && locating.getStore() === importer) || resolveOptions?.custom?.impound?.locate) {
        return
      }
      if (!importer) {
        if (traceMode === 'eager' && resolveOptions?.isEntry) {
          entries.add(id)
          cachedEagerGraph = undefined
        }
        return
      }

      const rawId = id
      if (nativeTrace) {
        pendingViolations.delete(nativeKey(importer, rawId))
      }
      // Lazily computed once per call and shared across matchers
      let resolvedId: string | undefined
      let relativeId: string | undefined
      let relativeImporter: string | undefined
      const dev = traceMode === 'eager' ? devEnvironment(this) : undefined
      const devNode = dev?.moduleGraph.getModuleById(importer)
      const devSource = devNode && devSources.get(devNode)
      devSource?.requested.add(rawId)
      let reported: Promise<void> | undefined

      // The backwards walk crosses ancestors that no matcher includes, so every edge
      // is recorded and not only those from included importers. A dev server's own
      // graph already has them.
      if (traceMode === 'eager' && !dev) {
        resolvedId = RELATIVE_IMPORT_RE.test(rawId)
          ? join(stripQuery(importer), '..', rawId)
          : rawId
        relativeId = isAbsolute(resolvedId) && cwd ? relative(cwd, resolvedId) : resolvedId
        let importerResolved = resolvedImports.get(importer)
        if (!importerResolved) {
          importerResolved = new Map()
          resolvedImports.set(importer, importerResolved)
        }
        if (importerResolved.get(rawId) !== relativeId) {
          importerResolved.set(rawId, relativeId)
          cachedEagerGraph = undefined
        }
      }

      // Every matcher is checked: one can suppress its own report without hiding another's.
      let matched = false
      for (const matcher of matcherStates) {
        if (!includes(matcher, importer)) {
          continue
        }

        resolvedId ??= RELATIVE_IMPORT_RE.test(rawId)
          ? join(stripQuery(importer), '..', rawId)
          : rawId

        if (matcher.excludeFilter?.(resolvedId)) {
          continue
        }

        relativeId ??= isAbsolute(resolvedId) && cwd ? relative(cwd, resolvedId) : resolvedId
        const id = relativeId

        if (relativeImporter === undefined) {
          relativeImporter = relativeImporterCache.get(importer)
          if (relativeImporter === undefined) {
            relativeImporter = isAbsolute(importer) && cwd ? relative(cwd, importer) : importer
            relativeImporterCache.set(importer, relativeImporter)
          }
        }

        const { options, warnedMessages } = matcher
        let formattedImporter: string | undefined

        for (const [pattern, warning, suggestions] of options.patterns) {
          if (pattern instanceof RegExp) {
            // A global or sticky pattern goes on from its last match.
            pattern.lastIndex = 0
          }
          const usesImport = pattern instanceof RegExp
            ? pattern.test(id)
            : typeof pattern === 'string'
              ? pattern === id
              : pattern(id, relativeImporter)

          if (usesImport) {
            if ((resolveOptions as { scan?: boolean } | undefined)?.scan) {
              // Vite's dependency scan resolves the import again for the page, so nothing is
              // reported or held now.
              matched = true
              break
            }
            formattedImporter ??= stripQuery(relativeImporter)
            const baseMessage = `${typeof usesImport === 'string' ? usesImport : (warning || 'Invalid import')} [importing \`${id}\` from \`${formattedImporter}\`]`

            if (traceEnabled) {
              const useConsoleError = options.error === false
              const violation: PendingViolation = {
                id,
                rawId,
                importer,
                relativeImporter,
                message: baseMessage,
                suggestions,
                options,
                // The lazy path reports from buildEnd and binds its own error there.
                errorFn: traceMode === 'lazy' ? undefined : (useConsoleError ? console.error : this.error.bind(this)),
                useConsoleError,
                structuredErrors,
                warnedMessages,
              }

              if (dev && devSource) {
                const report = () => enrichAndReportDev(dev, devSources, devSource, violation, maxTraceDepth, cwd)
                reported = reported ? reported.then(report) : report()
              }
              else if (!dev && traceMode === 'eager' && moduleImports.has(importer)) {
                enrichAndReport(violation, moduleImports, moduleSources, getEagerGraph(), maxTraceDepth, cwd, warnedMessages)
              }
              else {
                // Held until the importer is transformed (eager) or the graph is
                // complete (lazy).
                hold(violation)
              }
            }
            else {
              let message = baseMessage
              if (suggestions?.length) {
                message += `\n\nSuggestions:\n${suggestions.map(s => `  - ${s}`).join('\n')}`
              }
              if (options.onViolation?.({ id, importer: relativeImporter, message }) === false) {
                continue
              }
              if (!warnedMessages || !warnedMessages.has(`${id}\0${stripQuery(relativeImporter)}`)) {
                warnedMessages?.add(`${id}\0${stripQuery(relativeImporter)}`)
                const logError = options.error === false && !(compiler && strictByCompiler.get(compiler)) ? console.error : this.error.bind(this)
                logError(message)
              }
            }
            matched = true
          }
        }
      }

      if (matched) {
        // The id carries what was denied, for `deniedImports` to read back from the graph.
        // rspack's child compilers, unlike webpack's, do not inherit virtual modules, so the
        // proxy would not resolve there: a real mock file stands in.
        const context = (this as UnpluginBuildContext | undefined)?.getNativeBuildContext?.()
        const child = context?.framework === 'rspack'
          && (context.compilation.compiler as { isChild?: () => boolean }).isChild?.()
        const proxyId = child
          ? nativeStub(nativeTrace ? `${instance}-${Buffer.from(rawId).toString('base64url')}` : undefined)
          : nativeTrace ? `${PROXY_ID}?${instance}-${Buffer.from(rawId).toString('base64url')}` : PROXY_ID
        return reported ? reported.then(() => proxyId) : proxyId
      }
    },
  }]

  if (traceMode === 'eager') {
    function registerModule(code: string, id: string, getCombinedSourcemap?: () => unknown): void {
      // Snippets are only ever rendered for a violation's importer, which by definition
      // passed a matcher's filter, so nothing else needs its code or sourcemap retained.
      const tracked = includedByAny(id)
      let importMap = new Map<string, ImportLocation>()
      let originalCode: string | undefined
      let sourceMap: unknown

      try {
        const [imports] = parse(code, id)
        importMap = getImportLocations(code, imports)

        // The combined source map is what lets snippets point at original source.
        if (tracked && getCombinedSourcemap) {
          ({ sourceMap, originalCode } = readSourceMap(getCombinedSourcemap))
        }
      }
      catch {
        // A module that does not parse (a raw SFC, an asset) is still registered below,
        // so resolveId can report against it immediately.
        importMap = new Map()
      }

      const source: ModuleSource | undefined = tracked ? { code, originalCode, sourceMap } : undefined
      const register = (key: string) => {
        moduleImports.set(key, importMap)
        if (source) {
          moduleSources.set(key, source)
        }
      }

      register(id)
      // resolveId and transform can see the same module under different id forms.
      /* v8 ignore start -- defensive normalization for framework-specific virtual module IDs */
      const bareId = stripQuery(id)
      if (bareId !== id)
        register(bareId)
      if (isAbsolute(id) && cwd) {
        const relId = relative(cwd, id)
        register(relId)
        const relBareId = stripQuery(relId)
        if (relBareId !== relId)
          register(relBareId)
      }
      /* v8 ignore stop */
      cachedEagerGraph = undefined

      if (pendingViolations.size === 0) {
        return
      }

      // Flush violations that were waiting for this module's transform, under every id
      // form resolveId may have keyed them by.
      const relativeId = isAbsolute(id) && cwd ? relative(cwd, id) : id
      const candidateKeys = new Set([id, relativeId, bareId, stripQuery(relativeId)])
      for (const key of candidateKeys) {
        const pending = pendingViolations.get(key)
        if (pending) {
          pendingViolations.delete(key)
          for (const violation of pending) {
            enrichAndReport(violation, moduleImports, moduleSources, getEagerGraph(), maxTraceDepth, cwd, violation.warnedMessages)
          }
        }
      }
    }

    /**
     * On a dev server, parse imports only for violations. A matched module's sourcemap
     * must be read now, before later plugins add their maps to this transform context.
     */
    async function rememberDevModule(dev: DevEnvironment, code: string, id: string, getCombinedSourcemap?: () => unknown): Promise<void> {
      const node = dev.moduleGraph.getModuleById(id)
      // bundledDev has no node here; its pending violations are reported at buildEnd.
      if (!node) {
        return
      }
      // Only an included module can be a violation's importer, so only it needs a sourcemap.
      const source: DevSource = { code, requested: new Set(), targets: new Map() }
      if (includedByAny(id) && getCombinedSourcemap) {
        Object.assign(source, readSourceMap(getCombinedSourcemap))
      }
      devSources.set(node, source)

      // Resolved before its transform, e.g. by the dependency scanner.
      const pending = pendingViolations.get(id)
      if (pending) {
        pendingViolations.delete(id)
        for (const violation of pending) {
          await enrichAndReportDev(dev, devSources, source, violation, maxTraceDepth, cwd)
        }
      }
    }

    function traceTransform(code: string, id: string, getCombinedSourcemap?: () => unknown, dev?: DevEnvironment): Promise<void> | void {
      if (BINARY_ASSET_RE.test(id))
        return

      const record = dev
        ? () => rememberDevModule(dev, code, id, getCombinedSourcemap)
        : () => registerModule(code, id, getCombinedSourcemap)
      const pending = whenLexerReady()
      if (pending) {
        return pending.then(record)
      }
      return record()
    }

    const transformWithSourceMap = {
      transform(this: { getCombinedSourcemap?: () => SourceMap }, code: string, id: string) {
        return traceTransform(code, id, this.getCombinedSourcemap?.bind(this), devEnvironment(this))
      },
    }

    const filteredTransformWithSourceMap = {
      transform: {
        filter: { id: { exclude: BINARY_ASSET_RE } },
        handler: transformWithSourceMap.transform,
      },
    }

    const tracePlugin: UnpluginOptions = {
      name: 'impound:trace',
      transform: {
        filter: { id: { exclude: BINARY_ASSET_RE } },
        handler: traceTransform,
      },
      rollup: transformWithSourceMap,
      vite: {
        ...filteredTransformWithSourceMap,
        load: {
          // Vite is about to transform the module again, so what is known about it is outdated.
          // Before other plugins, since one that loads the module ends the hook.
          order: 'pre',
          handler(id: string) {
            const node = devEnvironment(this)?.moduleGraph.getModuleById(id)
            if (node) {
              devSources.delete(node)
            }
          },
        },
      },
      rolldown: filteredTransformWithSourceMap,
    }
    plugins.push(tracePlugin)
  }

  async function reportHeldViolations(this: UnpluginBuildContext, buildError?: unknown): Promise<void> {
    // The build is already failing, and the graph it left behind is incomplete.
    // Reporting here would replace the root cause in the surfaced output.
    if (buildError || pendingViolations.size === 0) {
      pendingViolations.clear()
      // Otherwise the next build would take a repeated violation for an already reported one.
      heldMessages.clear()
      return
    }

    const held: PendingViolation[] = []
    for (const violations of pendingViolations.values()) {
      for (const violation of violations) {
        held.push(violation)
      }
    }
    pendingViolations.clear()
    heldMessages.clear()

    // `getModuleInfo` and `error` are not part of unplugin's build context, but the
    // underlying context supplies both on rollup, vite and rolldown.
    const ctx = this as UnpluginBuildContext & Partial<LazyGraphContext> & { error?: (msg: string) => never }
    const graph = typeof ctx.getModuleInfo === 'function' ? ctx as LazyGraphContext : undefined
    // Violations cluster in the same files, so their chains overlap.
    const caches: LazyCaches = { imports: new Map(), resolved: new Map(), located: new Map(), files: new Map() }

    for (const violation of held) {
      const errorFn = violation.useConsoleError
        ? console.error
        : typeof ctx.error === 'function'
          ? ctx.error.bind(ctx)
          : (error: string | Error) => { throw toError(error) }

      if (graph) {
        await enrichAndReportLazy(graph, violation, maxTraceDepth, cwd, errorFn, caches)
      }
      else {
        // esbuild exposes no module graph, so there is no chain or snippet to add.
        reportViolation(violation, [{ file: violation.relativeImporter }], undefined, cwd, errorFn, violation.warnedMessages)
      }
    }
  }

  /**
   * Structured errors by stack, for `exposeInStats`. It belongs to the instance, not to one
   * compilation: a child compilation's error is forwarded to its parent, whose stats must
   * still find the fields.
   */
  const structured = new Map<string, Error>()

  /** Report from webpack's and rspack's graph, before they concatenate modules in it. */
  function reportNativeViolations(compiler: unknown): void {
    const { hooks, inputFileSystem } = compiler as NativeCompiler
    hooks.compilation.tap('impound', (compilation) => {
      if (structuredErrors) {
        exposeInStats(compilation, structured)
      }
      compilation.hooks.finishModules.tapPromise('impound', async () => {
        const denied = [...deniedImports(compilation, instance)]
        if (denied.length === 0) {
          return
        }
        await whenLexerReady()

        const files = new Map<string, string | undefined>()
        const { trace, locate } = nativeGraph(compilation, (file) => {
          if (!files.has(file)) {
            let code: string | undefined
            try {
              code = inputFileSystem?.readFileSync?.(file).toString()
            }
            catch {
              // A virtual module
            }
            files.set(file, code)
          }
          return files.get(file)
        })
        const check = plugins[0]!.resolveId as (rawId: string, importer: string) => void

        for (const { importer, named, module, rawId, specifier } of denied) {
          // A `matchResource` is what the bundler passed as the importer, so the violation is
          // held under that name, while the module itself is the real file.
          const name = named ?? importer
          let key = [importer, named]
            .filter((name): name is string => !!name)
            .map(name => nativeKey(name, rawId))
            .find(key => pendingViolations.has(key))
          if (!key) {
            // The bundler did not ask about this one, as after a cache restore, so match it
            // now, under the name it would have passed.
            check(rawId, name)
            key = nativeKey(name, rawId)
          }

          const loc = locate(module, specifier)
          const snippet = loc && { text: generateSnippet(loc.code, loc.line, loc.column), line: loc.line, column: loc.column }
          for (const violation of pendingViolations.get(key) ?? []) {
            // Another instance on this compiler can report errors, and this one only warns:
            // its report is still an error, or the build would pass.
            const strict = strictByCompiler.get(compiler as object)
            // A child compilation can forward its error to the parent, which holds the same
            // violation in its own graph: report it once. rspack prefixes the forwarded text.
            if (!violation.useConsoleError && compilation.errors.some(error => error.message.includes(violation.message))) {
              continue
            }
            const errorFn: ErrorFn = violation.useConsoleError && !strict
              ? console.error
              : (error, details) => {
                  if (typeof error !== 'string') {
                    // Printed after the message when `stats.errorDetails` is on.
                    Object.assign(error, { details })
                    structured.set(error.stack!, error)
                  }
                  compilation.errors.push(toError(error))
                }
            // The importer's own line is only paired with its name when both come from the
            // same file: a `matchResource` names another one.
            reportViolation({ ...violation, generatedSnippet: !loc?.original || (!!named && named !== importer) }, trace(module, maxTraceDepth), snippet, cwd, errorFn, strict ? undefined : violation.warnedMessages)
          }
        }
      })
    })
  }

  return plugins
})
