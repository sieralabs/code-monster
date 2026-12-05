import { chmod } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'

const result = spawnSync(
  process.execPath,
  ['node_modules/typescript/lib/tsc.js', '--project', 'tsconfig.cli.json'],
  { stdio: 'inherit' }
)

if (result.status !== 0) {
  process.exit(result.status ?? 1)
}

await chmod('dist/monster/cli.js', 0o755)
