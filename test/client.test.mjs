import assert from 'node:assert/strict'
import test from 'node:test'

/**
 * The Client half is a module-loader artifact: it registers a lazy factory on
 * `window.__ModuleLoader__` and returns `{ NS, apply, inject }`. This harness loads
 * that artifact with a stub loader and a stub React, then runs `apply` against a
 * stub context to check the slot wiring without a browser.
 */
function loadClient() {
  const registrations = []
  const dictionaries = []
  const injections = []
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
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useSyncExternalStore: () => undefined,
  }

  const source = new URL('../client.js', import.meta.url)
  // The artifact is plain script, so read and evaluate it with the stub globals in place.
  // eslint-disable-next-line no-undef
  globalThis.__loadClientSource = async () => {
    const { readFileSync } = await import('node:fs')
    const code = readFileSync(source, 'utf8')
    new Function(code)()
  }

  const require = (name) => {
    if (name === 'react') return React
    throw new Error(`unexpected require(${name})`)
  }

  return {
    async boot() {
      await globalThis.__loadClientSource()
      assert.equal(typeof factory, 'function', 'the loader received a factory')
      return factory(require)
    },
    registrations,
    dictionaries,
    injections,
    makeContext() {
      const slots = {
        inject(name, run) {
          injections.push(name)
          return run()
        },
        register(options, component) {
          registrations.push({ options, component })
          return () => {}
        },
      }
      return {
        effect(run, label) {
          const dispose = run()
          return typeof dispose === 'function' ? dispose : () => {}
        },
        locale: {
          register(ns, dictionary) {
            dictionaries.push({ ns, dictionary })
            return () => {}
          },
        },
        configForms: { get: (id) => ({ id, getSnapshot: () => ({}), subscribe: () => () => {}, mutate: async () => true }) },
        slots,
      }
    },
  }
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
  assert.ok(dictionary.en.title.length > 0 && dictionary.zh.title.length > 0, 'both locales are supplied')

  const keys = harness.registrations.map((entry) => `${entry.options.name}:${entry.options.key}`)
  assert.deepEqual(keys, [
    'plugins.bundle.config:@local/dsh-turn-limit-flatten',
    'plugins.row.config:@local/dsh-turn-limit-flatten#turn-limit-flatten',
  ])
  for (const entry of harness.registrations) {
    assert.equal(entry.options.locale, 'settings.turnLimitFlatten')
    assert.equal(typeof entry.component, 'function', 'a component is registered')
    assert.equal(typeof entry.options.inject, 'function', 'the shared form is injected per render')
    const faces = entry.options.inject()
    assert.ok(faces.fallbackForm !== undefined)
  }
})
