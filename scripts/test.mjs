import { build } from 'esbuild'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const directory = await mkdtemp(join(tmpdir(), 'viewer-gdt-tests-'))
try {
  const outfile = join(directory, 'tests.mjs')
  const tests = (await readdir('src')).filter(name => name.endsWith('.test.ts'))
  await build({ stdin: { contents: tests.map(name => `import './src/${name}'`).join('\n'), resolveDir: process.cwd() }, bundle: true, platform: 'node', format: 'esm', outfile })
  const result = spawnSync(process.execPath, ['--test', outfile], { stdio: 'inherit' })
  process.exitCode = result.status ?? 1
} finally {
  await rm(directory, { recursive: true, force: true })
}
