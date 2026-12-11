import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

/**
 * Only `volatile()` fields are projected into the Plugins page's settings form and
 * accepted as live edits (harness cookbook: "live configuration forms"; the
 * settings controller "projects volatile Config fields from active profile
 * entries"). A plain field is therefore unselectable in the UI — the exact defect
 * this test guards against.
 *
 * The check reads the source because `@deepseek-ai/schemastery` is a peer provided
 * by the harness installation and does not resolve from this package alone.
 */
const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')

/** The `Config = z.object({ ... })` block, without the fields' closing brace. */
function configBlock() {
  const start = source.indexOf('export const Config = z.object({')
  assert.notEqual(start, -1, 'the plugin exports a Config schema')
  const end = source.indexOf('\n})', start)
  assert.notEqual(end, -1, 'the Config schema block is closed')
  return source.slice(start, end)
}

test('every configurable field is declared volatile', () => {
  const block = configBlock()
  // Field keys appear at the start of a line inside the object literal.
  const fields = [...block.matchAll(/^\s{2}([A-Za-z][A-Za-z0-9]*):/gm)].map((match) => match[1])
  assert.ok(fields.includes('providers'), 'providers is a configurable field')
  for (const field of fields) {
    const fieldStart = block.search(new RegExp(`^\\s{2}${field}:`, 'm'))
    const nextStart = block.slice(fieldStart + field.length).search(/^\s{2}[A-Za-z][A-Za-z0-9]*:/m)
    const fieldSource = nextStart === -1 ? block.slice(fieldStart) : block.slice(fieldStart, fieldStart + field.length + nextStart)
    assert.match(fieldSource, /\.volatile\(\)/, `${field} must call .volatile() so the settings card can edit it`)
  }
})

test('the request path reads live values instead of the raw config object', () => {
  assert.match(source, /function readSettings\(config\)/, 'a snapshot helper exists')
  assert.match(source, /typeof value\.get === 'function'/, 'it unwraps volatile fields through get()')
  assert.doesNotMatch(
    source,
    /const settings = \{ \.\.\.DEFAULTS, \.\.\.\(config/,
    'the raw spread would copy Volatile references into the request settings',
  )
})

test('the live field list matches the documented defaults', () => {
  const defaults = source.slice(source.indexOf('const DEFAULTS = {'), source.indexOf('\n}', source.indexOf('const DEFAULTS = {')))
  for (const field of ['enabled', 'providers', 'flattenAtSteps', 'keepRecentSteps', 'keepReasoning', 'retryOnLimitError', 'retryUpstreamErrors', 'upstreamRetries', 'upstreamRetryDelayMs', 'upstreamRetryMaxDelayMs', 'maxTextChars', 'maxToolChars', 'maxFlatChars', 'tracePath']) {
    assert.match(defaults, new RegExp(`${field}:`), `${field} has a documented default`)
  }
})

test('the install patch does not silently enable archive clipping', () => {
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  for (const field of ['maxTextChars', 'maxToolChars', 'maxFlatChars']) {
    assert.match(patch, new RegExp(`^\\s+${field}: 0\\s*$`, 'm'), `${field} defaults to no clipping when installed`)
  }
})

test('the provider directory route declares the fields ConnectionFetchRoute requires', () => {
  const start = source.indexOf('connection.fetch.register({')
  assert.notEqual(start, -1, 'the plugin registers a fetch route')
  const route = source.slice(start, source.indexOf('})\n', start) + 3)
  assert.match(route, /path: PROVIDERS_ROUTE/, 'the route names its path')
  assert.match(route, /methods: \['GET'\]/, 'the directory is readable with GET')
  // ConnectionFetchRoute types requestBody as a required 'buffered' | 'streaming'
  // mode; a registration without it throws and leaves the card with no list.
  assert.match(route, /requestBody: '(buffered|streaming)'/, 'the route declares its body mode')
  assert.match(route, /listProviders\(\)/, 'it reports the llm provider routes')
})
