# Import chains and violations go missing on webpack and rspack

`npm ci && npm run dev`

`entry.js -> a.js -> b.js` imports `secret.js`, which impound denies. The script builds it on webpack and rspack and prints the import chain impound reports:

- in development with `trace: true`
- in production with `trace: 'lazy'`
- with `trace: 'lazy'` after a rebuild that changed an unrelated file

All of them should print `entry.js -> a.js -> b.js`. The script exits with code 1 if one does not.

To check the fix, build its branch and run the script against it:

```sh
git clone -b AndreyYolkin/impound-native-eager-traces https://github.com/AndreyYolkin/impound.git fix
(cd fix && pnpm install && pnpm build)
IMPOUND_ENTRY="$PWD/fix/dist/index.mjs" npm run dev
```
