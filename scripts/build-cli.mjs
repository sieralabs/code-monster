import { chmod, mkdir } from 'node:fs/promises'
import { build } from 'esbuild'

await mkdir('dist/monster', { recursive: true })
await build({
  entryPoints: ['src/monster/cli.ts'],
  outfile: 'dist/monster/cli.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  sourcemap: true,
  logLevel: 'silent',
})
await chmod('dist/monster/cli.js', 0o755)
