# Import chains and violations go missing on webpack and rspack

`npm ci && npm run dev`

`entry.js -> a.js -> b.js` imports `secret.js`, which impound denies. The script builds it on webpack and rspack and prints the import chain impound reports:

- in development with `trace: true`
- in production with `trace: 'lazy'`
- with `trace: 'lazy'` after a rebuild that changed an unrelated file

All of them should print `entry.js -> a.js -> b.js`. The script exits with code 1 if one does not.

To run it against a local build, set `IMPOUND_ENTRY` to the absolute path of its `dist/index.mjs`.
