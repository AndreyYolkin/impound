# Import chain is missing from violations in Vite dev

`npm ci && npm run dev`

`entry.js -> a.js -> b.js` imports `secret.js`, which impound denies with `trace: true`. The script requests these files from a Vite dev server and prints the import chain impound reports.

It should print `entry.js -> a.js -> b.js`. The script exits with code 1 if it does not.

To check the fix, build its branch and run the script against it:

```sh
git clone -b AndreyYolkin/impound-vite-dev-graph https://github.com/AndreyYolkin/impound.git fix
(cd fix && pnpm install && pnpm build)
IMPOUND_ENTRY="$PWD/fix/dist/index.mjs" npm run dev
```
