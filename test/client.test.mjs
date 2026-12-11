import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

/**
 * The Client half is a module-loader artifact: it registers a lazy factory on
 * `window.__ModuleLoader__` and returns `{ NS, apply, inject }`. This harness loads
 * that artifact with a stub loader and stub React, runs `apply` against a stub
 * context, then renders the registered block with a minimal recursive renderer.
 *
 * The bundle has one purpose and one row, so it must own exactly one
 * configuration surface: `plugins.bundle.config`, keyed by the package name.
 * A `plugins.row.config` registration would add a second "configure" control on
 * the row and show the same settings twice.
 */
function loadClient() {
  const registrations = []
  const dictionaries = []
  const stateUpdates = []
  let factory

  globalThis.window = {
    __ModuleLoader__: {
      load(entry) {
        assert.equal(entry.id, '@local/dsh-turn-limit-flatten')
        factory = entry.factory
      },
    },
  }

  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    // Setters record what a control asks for; the harness renders once and does not
    // re-render, so a test asserts the update a click issues, not its effect.
    useState: (initial) => {
      const value = typeof initial === 'function' ? initial() : initial
      return [value, (next) => { stateUpdates.push(next) }]
    },
    useEffect: () => {},
    useCallback: (fn) => fn,
    useSyncExternalStore: () => undefined,
  }

  const source = new URL('../client.js', import.meta.url)
  const require = (name) => {
    if (name === 'react') return React
    throw new Error(`unexpected require(${name})`)
  }

  return {
    async boot() {
      new Function(readFileSync(source, 'utf8'))()
      assert.equal(typeof factory, 'function', 'the loader received a factory')
      return factory(require)
    },
    registrations,
    dictionaries,
    stateUpdates,
    makeContext() {
      return {
        effect(run) {
          const dispose = run()
          return typeof dispose === 'function' ? dispose : () => {}
        },
        locale: {
          register(ns, dictionary) {
            dictionaries.push({ ns, dictionary })
            return () => {}
          },
        },
        configForms: {
          get: (id) => ({ id, getSnapshot: () => ({}), subscribe: () => () => {}, mutate: async () => true }),
        },
        slots: {
          inject: (name, run) => run(),
          register(options, component) {
            registrations.push({ options, component })
            return () => {}
          },
        },
      }
    },
  }
}

/** Recursively render an element tree, calling function components as React would. */
function render(node) {
  if (node === null || node === undefined || node === false) return null
  if (Array.isArray(node)) return node.map(render)
  if (typeof node !== 'object') return node
  const { type, props, children } = node
  const withChildren = children.length === 0 ? props : { ...props, children }
  if (typeof type === 'function') return render(type(withChildren))
  return { type, props: withChildren, children: children.map(render) }
}

/** Collect every rendered node whose props satisfy a predicate. */
function findAll(tree, predicate, found = []) {
  if (tree === null || typeof tree !== 'object') return found
  if (Array.isArray(tree)) {
    for (const item of tree) findAll(item, predicate, found)
    return found
  }
  if (predicate(tree)) found.push(tree)
  for (const child of tree.children ?? []) findAll(child, predicate, found)
  return found
}

/** The single registration a loaded bundle owns. */
async function booted() {
  const harness = loadClient()
  const plugin = await harness.boot()
  plugin.apply(harness.makeContext())
  return { harness, plugin }
}

test('registers one bundle-level configuration block and no row page', async () => {
  const { harness, plugin } = await booted()
  assert.deepEqual(plugin.inject, ['slots', 'locale', 'configForms'])
  const keys = harness.registrations.map((entry) => `${entry.options.name}:${entry.options.key}`)
  assert.deepEqual(keys, ['plugins.bundle.config:@local/dsh-turn-limit-flatten'])
  assert.notEqual(
    keys.find((key) => key.startsWith('plugins.row.config:')),
    'plugins.row.config:@local/dsh-turn-limit-flatten#turn-limit-flatten',
    'no row-level configuration page duplicates the bundle block',
  )
  for (const entry of harness.registrations) {
    assert.equal(entry.options.locale, 'settings.turnLimitFlatten')
    assert.equal(typeof entry.component, 'function')
    assert.ok(entry.options.inject().fallbackForm !== undefined, 'the shared settings form is injected')
  }
})

test('both locales define the same keys and no page heading copy', async () => {
  const { harness } = await booted()
  assert.equal(harness.dictionaries.length, 1)
  const { ns, dictionary } = harness.dictionaries[0]
  assert.equal(ns, 'settings.turnLimitFlatten')
  assert.deepEqual(Object.keys(dictionary.en).sort(), Object.keys(dictionary.zh).sort())
  for (const key of ['title', 'description']) {
    assert.equal(dictionary.en[key], undefined, `the block must not own a ${key}; the page draws it`)
  }
})

test('the block renders drag-and-drop provider selection without a page title', async () => {
  const { harness } = await booted()
  const block = harness.registrations[0]
  const t = (key) => harness.dictionaries[0].dictionary.en[key] ?? key
  const form = {
    state: { status: 'ready', value: { providers: ['alpha'] }, user: {}, revision: 4, writable: true },
    mutate: async () => true,
  }
  const tree = render({ type: block.component, props: { view: 'page', form, t }, children: [] })

  const headings = findAll(tree, (node) => node.type === 'h1' || node.type === 'h2' || node.type === 'h3')
  assert.equal(headings.length, 0, 'the page owner draws the heading, not the block')

  const zones = findAll(tree, (node) => node.props?.role === 'group')
  assert.equal(zones.length, 2, 'one drop zone per column')
  for (const zone of zones) {
    assert.equal(typeof zone.props.onDrop, 'function')
    assert.equal(typeof zone.props.onDragOver, 'function')
  }

  const rows = findAll(tree, (node) => node.props?.draggable !== undefined)
  assert.ok(rows.some((row) => row.props.draggable === true), 'provider rows are draggable')

  const buttons = findAll(tree, (node) => node.type === 'button')
  assert.ok(buttons.some((button) => button.props.disabled === false), 'a save control is present')

  const toggles = findAll(tree, (node) => node.type === 'input' && node.props?.type === 'checkbox')
  const reasoning = toggles.find((node) => node.props.id === 'plugin-config-turn-limit-reasoning')
  assert.ok(reasoning, 'the reasoning switch is on the page')
  assert.equal(reasoning.props.checked, true, 'keeping reasoning is the default')
  assert.equal(typeof reasoning.props.onChange, 'function', 'the switch writes on its own')
  const all = toggles.find((node) => node.props.id === 'plugin-config-turn-limit-all')
  assert.ok(all, 'the every-provider switch is still there')
})

test('an empty selection warns instead of failing silently', async () => {
  const { harness } = await booted()
  const block = harness.registrations[0]
  const t = (key) => harness.dictionaries[0].dictionary.en[key] ?? key
  const tree = render({
    type: block.component,
    props: {
      view: 'page',
      form: { state: { status: 'ready', value: { providers: [] }, user: {}, revision: 1, writable: true }, mutate: async () => true },
      t,
    },
    children: [],
  })
  const warning = findAll(tree, (node) => node.type === 'p' && (node.children ?? []).includes(t('emptyWarning')))
  assert.equal(warning.length, 1, 'the inactive warning is shown')
})

test('the bundle declares a single-image detail document and no README fallback', async () => {
  const root = new URL('../', import.meta.url)
  const read = (path) => readFileSync(new URL(path, root), 'utf8')
  for (const [locale, doc] of [
    ['locale/en.json', 'docs/DETAIL.md'],
    ['locale/zh.json', 'docs/DETAIL.zh.md'],
  ]) {
    const meta = JSON.parse(read(locale)).meta
    assert.equal(meta.detail, doc, `${locale} declares its detail document`)
    assert.ok(meta.description.split('. ').length <= 4, `${locale} description stays short`)
    const lines = read(doc).trim().split('\n').filter((line) => line.trim().length > 0)
    assert.equal(lines.length, 1, `${doc} holds exactly one line`)
    assert.match(lines[0], /^!\[[^\]]+\]\(preview\.svg\)$/, `${doc} is one image reference`)
    const svg = read('docs/preview.svg')
    assert.match(svg, /width="640" height="300"/, 'the preview is 640x300')
    assert.doesNotMatch(svg, /<text|<script|<foreignObject/, 'the preview is text-free and self-contained')
  }
})

test('renders a per-provider remote compact checkbox on folded provider cards and writes compactProviders', async () => {
  const { harness } = await booted()
  const block = harness.registrations[0]
  const t = (key) => harness.dictionaries[0].dictionary.en[key] ?? key
  const writes = []
  const form = {
    state: {
      status: 'ready',
      value: { providers: ['openai-gw', 'claude-gw'], compactProviders: ['openai-gw'] },
      user: {},
      revision: 2,
      writable: true,
    },
    mutate: async (ops) => {
      writes.push(ops)
      return true
    },
  }
  const tree = render({ type: block.component, props: { view: 'page', form, t }, children: [] })
  const toggles = findAll(tree, (node) => node.type === 'input' && node.props?.type === 'checkbox')
  const openaiToggle = toggles.find((node) => node.props.id === 'plugin-config-turn-limit-compact-openai-gw')
  const claudeToggle = toggles.find((node) => node.props.id === 'plugin-config-turn-limit-compact-claude-gw')
  assert.ok(openaiToggle, 'openai-gw card shows a remote compact checkbox')
  assert.ok(claudeToggle, 'claude-gw card shows a remote compact checkbox')
  assert.equal(openaiToggle.props.checked, true)
  assert.equal(claudeToggle.props.checked, false)

  claudeToggle.props.onChange()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(writes[0], [{ op: 'set', path: ['compactProviders'], value: ['openai-gw', 'claude-gw'] }])
})

test('offers a manual re-read of the provider list with an icon and a tooltip', async () => {
  const { harness } = await booted()
  const block = harness.registrations[0]
  const t = (key) => harness.dictionaries[0].dictionary.en[key] ?? key
  const form = {
    state: { status: 'ready', value: { providers: ['alpha'] }, user: {}, revision: 3, writable: true },
    mutate: async () => true,
  }
  const tree = render({ type: block.component, props: { view: 'page', form, t }, children: [] })

  const refresh = findAll(tree, (node) => node.type === 'button' && node.props?.['data-plugin-refresh'] === 'providers')
  assert.equal(refresh.length, 1, 'one refresh control sits beside the available providers')
  const button = refresh[0]
  assert.equal(button.props.title, t('refreshProviders'), 'the tooltip says when to use it')
  assert.equal(button.props['aria-label'], t('refreshProviders'), 'the control is named for assistive technology')
  assert.equal(typeof button.props.onClick, 'function', 'no automatic refresh: the control waits for a click')

  const icons = findAll(button, (node) => node.type === 'svg')
  assert.equal(icons.length, 1, 'the control is an icon, not a text button')
  assert.equal(icons[0].props['aria-hidden'], 'true', 'the icon alone would be unlabeled, so it hides')

  // The first read has not answered in this harness, so the control waits for it.
  assert.equal(button.props.disabled, true)

  button.props.onClick()
  assert.equal(harness.stateUpdates.length, 1, 'one click asks for exactly one more read')
  const bump = harness.stateUpdates[0]
  assert.equal(typeof bump, 'function', 'the click bumps the read revision')
  assert.equal(bump(4), 5, 'the revision moves forward')
})
