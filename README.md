# Positions are missing or wrong in lazy traces

`npm ci && npm run dev`

`entry -> a` imports `secret.js`, which impound denies with `trace: 'lazy'`. The script builds it with Vite, importing `a` without its extension, through an alias, as a directory, and from a TypeScript file.

Each trace should say where `entry` imports `a`, in the file as written. The script exits with code 1 if one does not.

To check the fix, build its branch and run the script against it:

```sh
git clone -b AndreyYolkin/impound-lazy-trace-positions https://github.com/AndreyYolkin/impound.git fix
(cd fix && pnpm install && pnpm build)
IMPOUND_ENTRY="$PWD/fix/dist/index.mjs" npm run dev
```
