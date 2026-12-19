# Positions are missing or wrong in lazy traces

`npm ci && npm run dev`

`entry -> a` imports `secret.js`, which impound denies with `trace: 'lazy'`. The script builds it with Vite, importing `a` without its extension, through an alias, as a directory, and from a TypeScript file.

Each trace should say where `entry` imports `a`, in the file as written. The script exits with code 1 if one does not.

To run it against a local build, set `IMPOUND_ENTRY` to the absolute path of its `dist/index.mjs`.
