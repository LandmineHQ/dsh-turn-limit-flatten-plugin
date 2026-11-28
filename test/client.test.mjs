import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

/**
 * The Client half is a module-loader artifact: it registers a lazy factory on
 * `window.__ModuleLoader__` and returns `{ NS, apply, inject }`. This harness loads
 * that artifact with a stub loader and a stub React, runs `apply` against a stub
 * context, then renders the registered card with a minimal recursive renderer so
 * the provider drag-and-drop wiring is checked without a browser.
 */
function loadClient() {
  const registrations = []
  const dictionaries = []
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
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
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

test('the client module declares its services and registers both config pages', async () => {
  const harness = loadClient()
  const plugin = await harness.boot()
  assert.deepEqual(plugin.inject, ['slots', 'locale', 'configForms'])
  assert.equal(typeof plugin.apply, 'function')

  plugin.apply(harness.makeContext())
  assert.equal(harness.dictionaries.length, 1, 'one dictionary namespace')
  const { ns, dictionary } = harness.dictionaries[0]
  assert.equal(ns, 'settings.turnLimitFlatten')
  assert.deepEqual(
    Object.keys(dictionary.en).sort(),
    Object.keys(dictionary.zh).sort(),
    'both locales define the same keys',
  )

  const keys = harness.registrations.map((entry) => `${entry.options.name}:${entry.options.key}`)
  assert.deepEqual(keys, [
    'plugins.bundle.config:@local/dsh-turn-limit-flatten',
    'plugins.row.config:@local/dsh-turn-limit-flatten#turn-limit-flatten',
  ])
  for (const entry of harness.registrations) {
    assert.equal(entry.options.locale, 'settings.turnLimitFlatten')
    assert.equal(typeof entry.component, 'function', 'a component is registered')
    assert.equal(typeof entry.options.inject, 'function', 'the shared form is injected per render')
    assert.ok(entry.options.inject().fallbackForm !== undefined)
  }
})

test('the row card renders a draggable directory and a drop target for the folded set', async () => {
  const harness = loadClient()
  const plugin = await harness.boot()
  plugin.apply(harness.makeContext())

  const rowPage = harness.registrations.find((entry) => entry.options.name === 'plugins.row.config')
  const form = {
    state: {
      status: 'ready',
      value: { providers: ['alpha'] },
      user: {},
      revision: 4,
      writable: true,
    },
    mutate: async () => true,
  }
  const t = (key) => harness.dictionaries[0].dictionary.en[key] ?? key
  const tree = render({ type: rowPage.component, props: { view: 'page', form, t }, children: [] })

  const zones = findAll(tree, (node) => node.props?.role === 'group')
  assert.equal(zones.length, 2, 'one zone per column')
  for (const zone of zones) {
    assert.equal(typeof zone.props.onDrop, 'function', 'each zone accepts a drop')
    assert.equal(typeof zone.props.onDragOver, 'function', 'each zone accepts a drag over')
  }

  const rows = findAll(tree, (node) => node.props?.draggable !== undefined)
  assert.ok(rows.length > 0, 'provider rows are rendered')
  assert.ok(
    rows.some((row) => row.props.draggable === true),
    'at least the selected provider row is draggable',
  )

  const summary = findAll(tree, (node) =>
    (node.children ?? []).some((child) => typeof child === 'string' && child.includes('alpha')),
  )
  assert.ok(summary.length > 0, 'the active selection is summarised')

  const buttons = findAll(tree, (node) => node.type === 'button')
  assert.ok(
    buttons.some((button) => button.props.disabled === false && button.props.onClick !== undefined),
    'a save control is present',
  )
})

test('an empty selection warns instead of failing silently', async () => {
  const harness = loadClient()
  const plugin = await harness.boot()
  plugin.apply(harness.makeContext())
  const rowPage = harness.registrations.find((entry) => entry.options.name === 'plugins.row.config')
  const t = (key) => harness.dictionaries[0].dictionary.en[key] ?? key
  const tree = render({
    type: rowPage.component,
    props: { view: 'page', form: { state: { status: 'ready', value: { providers: [] }, user: {}, revision: 1, writable: true }, mutate: async () => true }, t },
    children: [],
  })
  const warning = findAll(tree, (node) => node.type === 'p' && (node.children ?? []).includes(t('emptyWarning')))
  assert.equal(warning.length, 1, 'the inactive warning is shown')
})
