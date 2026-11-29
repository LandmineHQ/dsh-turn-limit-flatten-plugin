import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import test from 'node:test'

/**
 * A git dependency is packed with npm-packlist rules, so `files` decides what the
 * installed copy contains. A module that exists in the repository but is missing
 * from `files` produces a plugin that installs cleanly and never activates — the
 * failure only shows up as `failed to import` in the plugin manager.
 *
 * This test walks every local import reachable from the package entry points and
 * asserts `files` covers each one.
 */
const root = new URL('../', import.meta.url)
const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))

/** Entry points the manifest exposes or dsh loads. */
const ENTRY_POINTS = ['index.js', 'client.js']

/** Extract every relative import specifier from a module. */
function relativeImports(source) {
  const specifiers = new Set()
  const patterns = [/from\s+['"](\.[^'"]+)['"]/g, /import\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g, /require\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g]
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) specifiers.add(match[1])
  }
  return specifiers
}

/** Every local module reachable from the entry points. */
function reachableModules() {
  const seen = new Set()
  const queue = [...ENTRY_POINTS]
  while (queue.length > 0) {
    const file = queue.shift()
    if (seen.has(file)) continue
    seen.add(file)
    const source = readFileSync(new URL(file, root), 'utf8')
    for (const specifier of relativeImports(source)) {
      const resolved = specifier.replace(/^\.\//, '')
      if (!resolved.endsWith('.js')) continue
      queue.push(resolved)
    }
  }
  return [...seen]
}

/** Whether a `files` entry covers one repository-relative path. */
function covered(files, target) {
  return files.some((entry) => {
    if (entry === target) return true
    if (entry === '*') return true
    const prefix = entry.replace(/\/\*.*$/, '').replace(/\/$/, '')
    return entry.includes('*') ? target.startsWith(`${prefix}/`) || !prefix : false
  })
}

test('the packaged file list covers every module the entry points import', () => {
  const files = Array.isArray(manifest.files) ? manifest.files : []
  const missing = reachableModules().filter((file) => !covered(files, file))
  assert.deepEqual(missing, [], `files must ship ${missing.join(', ')}`)
})

test('the packaged file list covers the assets dsh reads', () => {
  const files = Array.isArray(manifest.files) ? manifest.files : []
  for (const asset of ['cordis.patch.yml', 'icon.svg', 'locale/en.json', 'locale/zh.json']) {
    assert.ok(covered(files, asset), `${asset} ships with the package`)
  }
})

test('every repository module named in files exists', () => {
  const files = Array.isArray(manifest.files) ? manifest.files : []
  for (const entry of files) {
    if (entry.includes('*')) continue
    assert.doesNotThrow(() => statSync(new URL(entry, root)), `${entry} exists`)
  }
  assert.ok(readdirSync(new URL('.', root)).includes('index.js'))
})
