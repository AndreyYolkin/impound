# impound

[![npm version][npm-version-src]][npm-version-href]
[![npm downloads][npm-downloads-src]][npm-downloads-href]
[![Github Actions][github-actions-src]][github-actions-href]
[![Codecov][codecov-src]][codecov-href]

> Build plugin to restrict import patterns in certain parts of your code-base.

This package is an [unplugin](https://unplugin.unjs.io/) which provides support for a wide range of bundlers.

## Usage

Install package:

```sh
# npm
npm install impound
```

```js
// rollup.config.js
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ImpoundPlugin } from 'impound'

export default {
  plugins: [
    ImpoundPlugin.rollup({
      cwd: dirname(fileURLToPath(import.meta.url)),
      include: [/src\/*/],
      patterns: [
        [/^node:.*/], // disallows all node imports
        ['@nuxt/kit', 'Importing from @nuxt/kit is not allowed in your src/ directory'], // custom error message
        [(id, importer) => id.endsWith('.server') && `Server-only import in ${importer}`] // functional pattern with importer context
      ]
    }),
  ],
}
```

### Import Tracing

Enable `trace: true` to get violation diagnostics with import chains and code snippets.
With Vite's dev module graph, a violation is reported during the module request; other
bundlers may report it after the importer is transformed or at `buildEnd` if it is still pending.

```js
ImpoundPlugin.rollup({
  cwd: dirname(fileURLToPath(import.meta.url)),
  trace: true,
  patterns: [
    [/\.server$/, 'Server-only import', ['Use a server function instead', 'Move this import to a .server.ts file']]
  ]
})
```

Example output:

```text
Invalid import [importing `secret` from `middle.js`]

Trace:
  1. src/routes/index.tsx:2:34 (entry) (import "../features/auth/session")
  2. src/features/auth/session.ts

Code:
  1 | import { logger } from '../utils/logger'
  2 |
> 3 | import { getUsers } from '../db/queries.server'
    |                           ^
  4 |
  5 | export function loadAuth() {

Suggestions:
  - Use a server function instead
  - Move this import to a .server.ts file
```

#### Choosing a trace mode

On rollup, rolldown, esbuild and Vite builds, `trace: true` parses transformed modules to record import edges.
Modules covered by an `include` pattern also retain their transformed source and any
available sourcemap, so snippets can point at original source when the map provides it.

A narrow `include` limits source and sourcemap retention; import edges are still
collected from other modules so traces can reach the entry point.

On a Vite dev server, `trace: true` reads Vite's module graph instead of recording a
separate graph. It keeps transformed source for modules in that graph, reads available
sourcemaps for modules covered by `include`, and parses the import chain only when a
violation is reported. It then asks Vite to resolve the imports in that chain, so aliases
and other plugins are followed. Vite refreshes graph edges when affected modules are requested
and transformed after an edit. If an importer is hard-invalidated, its old import
position is omitted from the trace until it is transformed again. Positions in the chain
point at original source, so a step outside `include`, which has no sourcemap, is listed
without one. Vite's experimental
`bundledDev` mode does not populate the dev module graph, so violations there are
reported at the bundle's `buildEnd`, before the server closes.

On webpack and rspack both modes read the compilation's module graph, on every build and
every rebuild in watch mode. Nothing is collected during transforms. The parts of an SFC
count as one step, and positions come from the file as it is on disk, so neither needs a
sourcemap. An import that a loader added has no position.

Without tracing, webpack answers a repeated import from its resolver cache, so when two
files in one directory import the same denied module, only the first is reported. Enable
`trace` to read them all from the graph.

Elsewhere, `trace: 'lazy'` does not collect a separate graph during transforms. It holds
violations until `buildEnd`, then reads the bundler's graph and parses the reported
import chains where that graph is available.

|  | `true` | `'lazy'` |
|---|---|---|
| Import chain | yes | yes when the bundler exposes a graph, including dynamic imports |
| Code snippet | when the import position is available | when the graph and source are available |
| Snippet shows | original source on webpack and rspack, or when available from a sourcemap, otherwise transformed source | original source, or the bundler's code for a virtual module or an import a plugin added |
| During transform | nothing on webpack and rspack; in Vite dev, retain source for graph modules; elsewhere parse modules; read sourcemaps within `include` | no separate graph collection |
| Bundlers | all | all except esbuild |

Outside webpack and rspack, lazy reports from `buildEnd`. In regular Vite dev mode
`buildEnd` runs only when the server shuts down, and nothing is reported there, so keep
`true` for dev:

```js
ImpoundPlugin.vite({
  trace: isDev ? true : 'lazy',
  patterns: [[/\.server$/, 'Server-only import']]
})
```

Lazy reads the graph through `getModuleInfo` on rollup, vite and rolldown, and through
`compilation.moduleGraph` on webpack and rspack. esbuild exposes no module graph to a
plugin, so there lazy reports the plain message with no chain or snippet.

On rollup, vite and rolldown, lazy resolves the imports of the files in a chain again to
tell which one leads to the next file, so `resolveId` hooks of other plugins run for them
once more. It only does so for a violation.

With `error: true`, a reported lazy violation fails the build. webpack and rspack report
every violation first; elsewhere, later ones can stay unreported until the first is fixed. With either mode, `onViolation` returning
`false` suppresses the report but no longer allows the import: by the time the hook
runs, the import has already been replaced by the proxy.

#### Structured errors

An error overlay that lays out a report itself, such as a framework's dev error page, gets
more from the parts than from one long message. With `structuredErrors: true`, the error
impound raises keeps its message to the violation, and carries the rest as fields:

```js
ImpoundPlugin.vite({
  trace: true,
  structuredErrors: true,
  patterns: [[/\.server$/, 'Server-only import', ['Use a server function instead']]]
})
```

| Field | Holds |
|---|---|
| `name` | `'ImpoundError'` |
| `message` | `Server-only import [importing \`db.server\` from \`src/session.ts\`]` |
| `fix` | the suggestions, one per line |
| `sources` | `file:line:column` of the violation, then of each import above it, innermost first; a step with no known position is listed as its file, and virtual modules are left out |
| `trace`, `snippet` | as `onViolation` receives them |

On a Vite dev server the error is marked as already formatted, so Vite does not also point
it at the import in its generated code. `error: false` still logs the full message, and
without the option the bundler gets the full message as before.

The option applies on Vite, rollup, rolldown, webpack and rspack, when tracing is enabled.
esbuild and the others get an error rebuilt from its message alone, so there it is ignored
and the message keeps the trace.

Vite and rolldown builds wrap the errors of a build in one, which has them in `errors`.

On webpack and rspack, read the fields from `stats.toJson()`; rspack does not keep them on
`stats.compilation.errors`. The trace, code and suggestions are also in `details`, which both
print in the terminal when `stats.errorDetails` is on.

### Named imports from a denied module

A denied import is replaced by a proxy module that has only a default export.
`syntheticNamedExports` papers over that on Rollup, and on webpack and rspack the proxy is
CommonJS when tracing is enabled. rolldown and esbuild have neither, and webpack and rspack
do not without tracing. So there, a named import from a denied module can fail with an
error naming `impound:proxy` before impound reports the real violation. It shows up only
when the build is allowed to continue past a violation, which means `error: false` or
lazy tracing.

## 💻 Development

- Clone this repository
- Enable [Corepack](https://github.com/nodejs/corepack) using `corepack enable`
- Install dependencies using `pnpm install`
- Run interactive tests using `pnpm dev`

## Acknowledgements

Some features in impound were inspired by [TanStack Start's import protection](https://tanstack.com/start/latest/docs/framework/react/guide/import-protection).

## License

Made with ❤️

Published under [MIT License](./LICENCE).

<!-- Badges -->

[npm-version-src]: https://npmx.dev/api/registry/badge/version/impound
[npm-version-href]: https://npmx.dev/package/impound
[npm-downloads-src]: https://npmx.dev/api/registry/badge/downloads/impound
[npm-downloads-href]: https://npm.chart.dev/impound
[github-actions-src]: https://img.shields.io/github/actions/workflow/status/unjs/impound/ci.yml?branch=main&style=flat-square
[github-actions-href]: https://github.com/unjs/impound/actions?query=workflow%3Aci
[codecov-src]: https://img.shields.io/codecov/c/gh/unjs/impound/main?style=flat-square
[codecov-href]: https://codecov.io/gh/unjs/impound
