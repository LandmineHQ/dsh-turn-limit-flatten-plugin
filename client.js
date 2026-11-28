/**
 * Browser half of the turn-limit folding bundle: the configuration card on the
 * Plugins page.
 *
 * The plugin refuses to guess which providers need folding, so the only setting
 * that matters is the provider selection — and a schema-driven form cannot offer
 * that choice, because the Plugins page renders a third-party bundle's
 * configuration only through this slot. The card therefore lists the provider
 * routes the Host reports and writes the selection straight into the row's
 * config.
 *
 * Two pages show this card and pass their form differently. `plugins.row.config`
 * hands the entry's form in its own props; `plugins.bundle.config` hands none, so
 * the card reads the entry's shared form and follows it live. Both are reduced
 * here to `{ state, write }`: accepted values, the override ledger, writability,
 * and one atomic write per user action. Nothing imports another client package.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-turn-limit-flatten',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Profile entry id of the Host row this page configures. */
    const ENTRY_ID = 'turn-limit-flatten'
    /** Package name of the bundle whose pages carry this card. */
    const PACKAGE_NAME = '@local/dsh-turn-limit-flatten'
    /** Dictionary namespace owned by this card. */
    const NS = 'settings.turnLimitFlatten'
    /** Host route that reports the provider routes this deployment offers. */
    const PROVIDERS_ROUTE = 'api/dsh-turn-limit-flatten/providers'

    /** English copy. */
    const en = {
      title: 'Turn-limit folding',
      description: 'Fold older turns into text before a provider reaches its model-turn cap.',
      providersLabel: 'Providers to fold',
      providersHint:
        'The plugin carries no provider knowledge. Tick the providers whose conversations may reach a turn cap; each selected provider is folded, others reach the model unchanged.',
      allLabel: 'Every provider',
      allHint: 'Fold any provider that reaches the threshold, including ones added later.',
      extraLabel: 'Additional provider ids',
      extraHint:
        'Comma-separated ids for providers this deployment has not registered yet, such as a route you plan to add.',
      extraPlaceholder: 'provider-id, another-provider',
      emptyWarning: 'No provider is selected, so the plugin stays inactive. Tick at least one, or choose every provider.',
      loadingProviders: 'Reading the provider list…',
      providersFailed: 'The provider list could not be read. You can still type ids below.',
      unsupported:
        'This dsh version does not expose the provider directory to the page; type provider ids below instead.',
      overridden: 'configured',
      reset: 'Restore defaults',
      readOnly: 'This deployment stores settings read-only.',
      loading: 'Loading the current settings…',
      unavailable:
        'This plugin is not loaded, so it cannot be configured right now. Check that its row is switched on and that this dsh version satisfies the range the bundle declares in engines.dsh.',
      save: 'Save',
      saving: 'Saving…',
      saveFailed: 'The deployment did not accept these values; they were left for you to correct.',
      currentSummary: 'Active for',
      summaryAll: 'every provider',
      summaryNone: 'no provider',
    }

    /** Simplified Chinese copy. */
    const zh = {
      title: '轮数上限折叠',
      description: '在提供方触达模型轮数上限之前，把较早轮次折叠为文本。',
      providersLabel: '需要折叠的提供方',
      providersHint:
        '插件不内置任何 provider。勾选可能触及轮数上限的提供方：选中的才折叠，其余请求原样发往模型。',
      allLabel: '所有提供方',
      allHint: '任何达到阈值的提供方都折叠，包括之后新增的。',
      extraLabel: '额外 provider id',
      extraHint: '用逗号分隔尚未注册的 provider id，例如你计划稍后添加的路由。',
      extraPlaceholder: 'provider-id, another-provider',
      emptyWarning: '未选择任何 provider，插件不会生效。请至少勾选一个，或选择“所有提供方”。',
      loadingProviders: '正在读取提供方列表…',
      providersFailed: '无法读取提供方列表，仍可在下方手动填写 id。',
      unsupported: '当前 dsh 版本未向页面提供 provider 目录，请在下方手动填写 provider id。',
      overridden: '已配置',
      reset: '恢复默认',
      readOnly: '本部署的设置为只读。',
      loading: '正在读取当前设置…',
      unavailable:
        '该插件当前未加载，暂时无法配置：请确认该行已启用，并确认本 dsh 版本满足 bundle 在 engines.dsh 中声明的范围。',
      save: '保存',
      saving: '保存中…',
      saveFailed: '本部署没有接受这些值，已保留供你修改。',
      currentSummary: '生效范围',
      summaryAll: '所有提供方',
      summaryNone: '未选择',
    }

    const labelStyle = {
      display: 'block',
      color: 'var(--dsw-alias-label-primary)',
      fontSize: '13px',
      lineHeight: '1.5',
      fontWeight: 600,
      marginBottom: '4px',
    }

    const hintStyle = {
      color: 'var(--dsw-alias-label-secondary)',
      fontSize: '12px',
      lineHeight: '1.5',
      margin: '4px 0 0',
    }

    const rowStyle = { display: 'grid', gap: '0', marginBottom: '14px' }

    /** @param {unknown} value @returns {string[]} the configured provider ids. */
    function idsOf(value) {
      if (!Array.isArray(value)) return []
      const seen = new Set()
      const ids = []
      for (const entry of value) {
        if (typeof entry !== 'string') continue
        const id = entry.trim()
        if (id.length === 0 || seen.has(id)) continue
        seen.add(id)
        ids.push(id)
      }
      return ids
    }

    /**
     * Whether the user layer carries this field, which is what marks it configured.
     * @param {unknown} user - the raw user layer of the settings section.
     * @param {string} field - the field name.
     * @returns {boolean} true when clearing the field restores an inherited value.
     */
    function overridden(user, field) {
      return user !== null && typeof user === 'object' && Object.hasOwn(user, field)
    }

    const listStyle = {
      display: 'grid',
      gap: '2px',
      margin: '2px 0 0',
      padding: '6px 8px',
      borderRadius: '6px',
      border: '1px solid var(--dsw-alias-border-l1)',
      background: 'var(--dsw-alias-bg-layer-2)',
      maxHeight: '220px',
      overflowY: 'auto',
    }

    const optionStyle = (disabled) => ({
      display: 'flex',
      alignItems: 'baseline',
      gap: '8px',
      padding: '3px 2px',
      cursor: disabled ? 'default' : 'pointer',
      opacity: disabled ? 0.6 : 1,
    })

    const optionIdStyle = {
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
      fontSize: '12px',
      color: 'var(--dsw-alias-label-primary)',
    }

    const optionNameStyle = {
      fontSize: '12px',
      color: 'var(--dsw-alias-label-secondary)',
    }

    /** @param {boolean} disabled @returns {Record<string, string>} one input's style. */
    function inputStyle(disabled) {
      return {
        boxSizing: 'border-box',
        width: '100%',
        padding: '6px 8px',
        borderRadius: '6px',
        border: '1px solid var(--dsw-alias-border-l1)',
        background: disabled ? 'var(--dsw-alias-bg-layer-1)' : 'var(--dsw-alias-bg-layer-2)',
        color: disabled ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-label-primary)',
        fontSize: '13px',
        lineHeight: '1.5',
        fontFamily: 'inherit',
      }
    }

    const actionsStyle = {
      display: 'flex',
      alignItems: 'center',
      gap: '10px',
      flexWrap: 'wrap',
      marginTop: '4px',
    }

    const buttonStyle = (primary, disabled) => ({
      padding: '5px 12px',
      borderRadius: '6px',
      fontSize: '13px',
      lineHeight: '1.5',
      fontFamily: 'inherit',
      cursor: disabled ? 'default' : 'pointer',
      border: primary ? '1px solid var(--dsw-alias-brand-primary)' : '1px solid var(--dsw-alias-border-l2)',
      background: primary ? 'var(--dsw-alias-brand-primary)' : 'transparent',
      color: primary ? 'var(--dsw-alias-bg-base)' : 'var(--dsw-alias-label-primary)',
      opacity: disabled ? 0.5 : 1,
    })

    const warningStyle = {
      margin: '6px 0 0',
      fontSize: '12px',
      lineHeight: '1.5',
      color: 'var(--dsw-alias-state-warning-primary)',
    }

    /**
     * Read the provider routes this deployment offers.
     * @returns {{ status: string, items: { id: string, name?: string }[] }} the directory state.
     */
    function useProviderDirectory() {
      const [state, setState] = React.useState({ status: 'loading', items: [] })
      React.useEffect(() => {
        let cancelled = false
        const load = async () => {
          try {
            const response = await fetch(new URL(PROVIDERS_ROUTE, document.baseURI))
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const body = await response.json()
            const items = Array.isArray(body?.providers)
              ? body.providers
                  .filter((entry) => entry && typeof entry.id === 'string' && entry.id.length > 0)
                  .map((entry) => ({ id: entry.id, name: typeof entry.name === 'string' ? entry.name : undefined }))
              : []
            if (!cancelled) setState({ status: 'ready', items })
          } catch {
            if (!cancelled) setState({ status: 'failed', items: [] })
          }
        }
        load()
        return () => {
          cancelled = true
        }
      }, [])
      return state
    }

    /**
     * The editable provider selection: a directory list, an "every provider" switch,
     * and a free-text row for routes the directory does not know yet.
     * @param {{ t: (key: string) => string, state: Record<string, unknown>, write: (ops: object[]) => Promise<boolean> }} props
     *   - locale reader and the entry's form face.
     * @returns {unknown} the form.
     */
    function ProviderForm(props) {
      const { t, state, write } = props
      const directory = useProviderDirectory()
      const accepted = idsOf(state.value?.providers)
      const acceptedWildcard = accepted.includes('*')
      const acceptedText = accepted.join('\u0000')

      const [ticked, setTicked] = React.useState(() => accepted.filter((id) => id !== '*'))
      const [wildcard, setWildcard] = React.useState(acceptedWildcard)
      const [extra, setExtra] = React.useState('')
      const [dirty, setDirty] = React.useState(false)
      const [saving, setSaving] = React.useState(false)
      const [failed, setFailed] = React.useState(false)

      React.useEffect(() => {
        if (dirty) return
        const ids = idsOf(state.value?.providers)
        setWildcard(ids.includes('*'))
        setTicked(ids.filter((id) => id !== '*'))
        // acceptedText changes whenever the Host accepts a different section.
      }, [acceptedText, dirty])

      if (state.status === 'unavailable') return h('p', { style: hintStyle }, t('unavailable'))
      if (state.status === 'loading') return h('p', { style: hintStyle }, t('loading'))

      const writable = state.writable === true
      const busy = !writable || saving
      const known = new Set(directory.items.map((entry) => entry.id))
      // Ids the user selected that the directory does not list stay visible, so a
      // hand-written route survives a reload of this page.
      const listed = [
        ...directory.items,
        ...ticked.filter((id) => !known.has(id)).map((id) => ({ id, name: undefined })),
      ]

      /** Every id this form would write, in a stable order. */
      const desired = () => {
        if (wildcard) return ['*']
        const ids = [...ticked]
        for (const raw of extra.split(',')) {
          const id = raw.trim()
          if (id.length > 0 && !ids.includes(id)) ids.push(id)
        }
        return ids
      }

      /** Write the selection as one mutation of the `providers` field. */
      const save = async () => {
        setSaving(true)
        setFailed(false)
        try {
          const acceptedAll = await write([{ op: 'set', path: ['providers'], value: desired() }])
          setDirty(false)
          setFailed(!acceptedAll)
        } catch {
          setFailed(true)
        } finally {
          setSaving(false)
        }
      }

      /** Clear the override so the composition layer's selection applies again. */
      const reset = async () => {
        setSaving(true)
        setFailed(false)
        try {
          const acceptedAll = await write([{ op: 'unset', path: ['providers'] }])
          setDirty(false)
          setFailed(!acceptedAll)
        } catch {
          setFailed(true)
        } finally {
          setSaving(false)
        }
      }

      const options = []
      options.push(
        h(
          'label',
          { key: '__all__', style: optionStyle(busy) },
          h('input', {
            type: 'checkbox',
            checked: wildcard,
            disabled: busy,
            onChange: () => {
              setDirty(true)
              setWildcard((current) => !current)
            },
          }),
          h('span', null, h('span', { style: optionIdStyle }, t('allLabel')), wildcard ? h('span', { style: optionNameStyle }, ` · ${t('allHint')}`) : null),
        ),
      )
      for (const entry of listed) {
        const isTicked = ticked.includes(entry.id)
        options.push(
          h(
            'label',
            { key: entry.id, style: optionStyle(busy || wildcard) },
            h('input', {
              type: 'checkbox',
              checked: wildcard ? true : isTicked,
              disabled: busy || wildcard,
              onChange: () => {
                setDirty(true)
                setTicked((current) =>
                  current.includes(entry.id) ? current.filter((id) => id !== entry.id) : [...current, entry.id],
                )
              },
            }),
            h(
              'span',
              null,
              h('span', { style: optionIdStyle }, entry.id),
              entry.name !== undefined && entry.name !== entry.id ? h('span', { style: optionNameStyle }, ` · ${entry.name}`) : null,
            ),
          ),
        )
      }

      let directoryNote = null
      if (directory.status === 'loading') directoryNote = h('p', { style: hintStyle }, t('loadingProviders'))
      else if (directory.status === 'failed') directoryNote = h('p', { style: hintStyle }, t('providersFailed'))

      const pending = desired()
      const nothingSelected = pending.length === 0
      const summary =
        pending.length === 0
          ? t('summaryNone')
          : pending.length === 1 && pending[0] === '*'
            ? t('summaryAll')
            : pending.join(', ')

      return h(
        'div',
        null,
        h('p', { style: hintStyle }, `${t('currentSummary')}：${summary}`),
        h(
          'div',
          { style: rowStyle },
          h(
            'span',
            { style: labelStyle },
            t('providersLabel'),
            overridden(state.user, 'providers')
              ? h('span', { style: { ...hintStyle, display: 'inline', marginLeft: '6px' } }, `(${t('overridden')})`)
              : null,
          ),
          h('div', { style: listStyle, role: 'group', 'aria-label': t('providersLabel') }, options),
          directoryNote,
          h('p', { style: hintStyle }, t('providersHint')),
          nothingSelected ? h('p', { style: warningStyle }, t('emptyWarning')) : null,
        ),
        h(
          'div',
          { style: rowStyle },
          h('label', { htmlFor: 'plugin-config-turn-limit-extra', style: labelStyle }, t('extraLabel')),
          h('input', {
            id: 'plugin-config-turn-limit-extra',
            type: 'text',
            value: extra,
            disabled: busy || wildcard,
            spellCheck: false,
            autoComplete: 'off',
            placeholder: t('extraPlaceholder'),
            style: inputStyle(busy || wildcard),
            onChange: (event) => {
              setDirty(true)
              setExtra(event.target.value)
            },
          }),
          h('p', { style: hintStyle }, t('extraHint')),
        ),
        h(
          'div',
          { style: actionsStyle },
          h('button', { type: 'button', style: buttonStyle(true, busy), disabled: busy, onClick: save }, saving ? t('saving') : t('save')),
          overridden(state.user, 'providers')
            ? h('button', { type: 'button', style: buttonStyle(false, busy), disabled: busy, onClick: reset }, t('reset'))
            : null,
          failed ? h('span', { style: { ...hintStyle, color: 'var(--dsw-alias-state-error-primary)' } }, t('saveFailed')) : null,
          writable ? null : h('span', { style: hintStyle }, t('readOnly')),
        ),
      )
    }

    /**
     * The face of a form the page owner passed in.
     * @param {{ state: Record<string, unknown>, mutate: Function }} form - the entry's page-owner face.
     * @returns {{ state: Record<string, unknown>, write: (ops: object[]) => Promise<boolean> }} the card's face.
     */
    function ownerFace(form) {
      return {
        state: form.state,
        write: (ops) => form.mutate(ops, form.state.revision),
      }
    }

    /**
     * The face of the entry's shared form, for a page the owner supplies no form to.
     * @param {{ getSnapshot: Function, subscribe: Function, mutate: Function }} form - the entry's shared form.
     * @returns {{ state: Record<string, unknown>, write: (ops: object[]) => Promise<boolean> }} the card's face.
     */
    function useServiceFace(form) {
      const subscribe = React.useCallback((listener) => form.subscribe(listener), [form])
      const getSnapshot = React.useCallback(() => form.getSnapshot(), [form])
      const state = React.useSyncExternalStore(subscribe, getSnapshot)
      const write = React.useCallback((ops) => form.mutate(ops, state.revision), [form, state.revision])
      return { state, write }
    }

    /**
     * The form over a page owner's face.
     * @param {{ t: (key: string) => string, form: object }} props - locale reader and the owner's form.
     * @returns {unknown} the form.
     */
    function OwnerProviderForm(props) {
      const face = ownerFace(props.form)
      return h(ProviderForm, { t: props.t, state: face.state, write: face.write })
    }

    /**
     * The form over the entry's shared form.
     * @param {{ t: (key: string) => string, form: object }} props - locale reader and the entry's shared form.
     * @returns {unknown} the form.
     */
    function ServiceProviderForm(props) {
      const face = useServiceFace(props.form)
      return h(ProviderForm, { t: props.t, state: face.state, write: face.write })
    }

    /**
     * Render the card's one-liner or its form, as the Plugins page asks.
     * @param {{ view: 'summary' | 'page', t: (key: string) => string, form?: object, fallbackForm?: object }} props
     *   - the requested view and the forms this page carries.
     * @returns {unknown} the one-liner, or the form.
     */
    function TurnLimitCard(props) {
      const { t } = props
      if (props.view === 'summary') return t('description')
      if (props.form !== undefined) return h(OwnerProviderForm, { t, form: props.form })
      if (props.fallbackForm !== undefined) return h(ServiceProviderForm, { t, form: props.fallbackForm })
      return h('p', { style: hintStyle }, t('unavailable'))
    }

    /** Required services (cordis fiber inject). */
    const inject = ['slots', 'locale', 'configForms']

    /**
     * Mount the card on the bundle's page and on the row's page.
     * @param ctx - the browser plugin context.
     */
    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'turn-limit-flatten: dictionaries')
      const sharedForm = ctx.configForms.get(ENTRY_ID)
      const faces = () => ({ fallbackForm: sharedForm })
      const pages = [
        ['plugins.bundle.config', PACKAGE_NAME],
        ['plugins.row.config', `${PACKAGE_NAME}#${ENTRY_ID}`],
      ]
      ctx.effect(() => {
        const disposers = pages.map(([name, key]) =>
          ctx.slots.inject(name, () => ctx.slots.register({ name, key, locale: NS, inject: faces }, TurnLimitCard)),
        )
        return () => {
          for (const dispose of disposers) dispose()
        }
      }, 'turn-limit-flatten: page')
    }

    return { NS, apply, inject }
  },
})
