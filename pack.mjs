import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const root = fileURLToPath(new URL('.', import.meta.url))
const packageEntries = [
  'main.js',
  'manifest.json',
  'lib',
  'renderer',
  'README.md',
  'README.en.md',
  'CHANGELOG.md',
  'LICENSE',
]

const { values } = parseArgs({
  options: {
    devkit: { type: 'string' },
    'temp-dir': { type: 'string', default: tmpdir() },
    'out-dir': { type: 'string', default: join(root, 'dist') },
    check: { type: 'boolean', default: false },
  },
})

if (!values.devkit) {
  throw new Error('Use --devkit <PI-Desktop source directory> to select the official plugin devkit.')
}

const devkitEntry = join(resolve(values.devkit), 'packages/plugin-devkit/dist/index.js')
const { check, pack } = await import(pathToFileURL(devkitEntry).href)
const temporaryRoot = resolve(values['temp-dir'])
mkdirSync(temporaryRoot, { recursive: true })
const stagingDirectory = mkdtempSync(join(temporaryRoot, 'pi-wtq-pool-pack-'))

try {
  for (const entry of packageEntries) {
    cpSync(join(root, entry), join(stagingDirectory, entry), { recursive: true })
  }
  const result = values.check
    ? { check: await check(stagingDirectory) }
    : await pack(stagingDirectory, { outDir: resolve(values['out-dir']) })
  for (const issue of result.check.warnings) console.warn(`warn ${issue.code}: ${issue.message}`)
  for (const issue of result.check.errors) console.error(`error ${issue.code}: ${issue.message}`)
  if (!result.check.ok) {
    process.exitCode = 1
  } else if (values.check) {
    console.log(`Package staging passed (${result.check.fileCount} files).`)
  } else {
    writeFileSync(`${result.packagePath}.sha256`, `${result.shasum}  ${result.fileName}\n`)
    console.log(`Packed ${result.fileName} (${result.fileCount} files).`)
    console.log(result.packagePath)
    console.log(`SHA-256 ${result.shasum}`)
  }
} finally {
  rmSync(stagingDirectory, { recursive: true, force: true })
}
