/**
 * Browser half of the turn-limit folding bundle: the configuration card on the
 * Plugins page.
 *
 * The plugin refuses to guess which providers need folding, so the only setting
 * that matters is the provider selection — and a schema-driven form cannot offer
 * that choice, because the Plugins page renders a third-party bundle's
 * configuration only through this slot. The card therefore lists the provider
 * routes the Host reports, lets the user drag a route into the folded set (or
 * click Add), and writes the selection straight into the row's config.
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
      selectionTitle: 'Providers to fold',
      selectionHint:
        'Drag a provider into the folded set, or use Add. Drag it back or use Remove to leave it untouched. The plugin carries no provider knowledge; only the folded set is rewritten.',
      availableTitle: 'Available providers',
      availableCount: 'available',
      foldedTitle: 'Folded set',
      foldedCount: 'folded',
      availableEmpty: 'Every provider in this deployment is already folded.',
      foldedEmpty: 'Drag a provider here to fold it.',
      dropHere: 'Drop to fold',
      dropToRemove: 'Drop here to remove',
      allLabel: 'Every provider',
      allHint: 'Fold any provider that reaches the threshold, including ones added later.',
      extraLabel: 'Additional provider ids',
      extraHint:
        'Comma-separated ids for providers this deployment has not registered yet, such as a route you plan to add.',
      extraPlaceholder: 'provider-id, another-provider',
      unknownRoute: 'not registered yet',
      add: 'Add',
      remove: 'Remove',
      dragHint: 'Drag into the folded set',
      emptyWarning: 'No provider is selected, so the plugin stays inactive. Fold at least one, or choose every provider.',
      loadingProviders: 'Reading the provider list…',
      providersFailed: 'The provider list could not be read. You can still type ids below.',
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
      selectionTitle: '需要折叠的提供方',
      selectionHint:
        '把 provider 拖进折叠集合，或点“添加”；拖回左侧或点“移除”即恢复为不处理。插件不内置任何 provider，只有折叠集合内的请求会被改写。',
      availableTitle: '可用的提供方',
      availableCount: '可用',
      foldedTitle: '折叠集合',
      foldedCount: '已折叠',
      availableEmpty: '本部署的所有 provider 都已加入折叠集合。',
      foldedEmpty: '把 provider 拖到这里即可折叠。',
      dropHere: '松开即可折叠',
      dropToRemove: '拖回此处可移除',
      allLabel: '所有提供方',
      allHint: '任何达到阈值的提供方都折叠，包括之后新增的。',
      extraLabel: '额外 provider id',
      extraHint: '用逗号分隔尚未注册的 provider id，例如你计划稍后添加的路由。',
      extraPlaceholder: 'provider-id, another-provider',
      unknownRoute: '尚未注册',
      add: '添加',
      remove: '移除',
      dragHint: '拖入折叠集合',
      emptyWarning: '未选择任何 provider，插件不会生效。请至少折叠一个，或选择“所有提供方”。',
      loadingProviders: '正在读取提供方列表…',
      providersFailed: '无法读取提供方列表，仍可在下方手动填写 id。',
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

    const columnsStyle = {
      display: 'grid',
      gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)',
      gap: '10px',
      margin: '4px 0 0',
    }

    const columnStyle = { display: 'grid', gap: '4px', minWidth: 0 }

    const columnHeadStyle = {
      display: 'flex',
      alignItems: 'baseline',
      justifyContent: 'space-between',
      gap: '8px',
      fontSize: '12px',
      lineHeight: '1.5',
      color: 'var(--dsw-alias-label-secondary)',
    }

    const columnTitleStyle = { fontWeight: 600, color: 'var(--dsw-alias-label-primary)' }

    /** @param {boolean} over @param {boolean} disabled @returns {Record<string, string>} the drop zone style. */
    function dropZoneStyle(over, disabled) {
      return {
        display: 'grid',
        gap: '4px',
        alignContent: 'start',
        minHeight: '96px',
        padding: '6px',
        borderRadius: '6px',
        border: over && !disabled ? '1px dashed var(--dsw-alias-brand-primary)' : '1px dashed var(--dsw-alias-border-l1)',
        background: over && !disabled ? 'var(--dsw-alias-bg-layer-3)' : 'var(--dsw-alias-bg-layer-2)',
        opacity: disabled ? 0.6 : 1,
      }
    }

    /** @param {boolean} draggable @param {boolean} dragging @returns {Record<string, string>} one row style. */
    function itemStyle(draggable, dragging) {
      return {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        padding: '4px 6px',
        borderRadius: '5px',
        border: '1px solid var(--dsw-alias-border-l1)',
        background: dragging ? 'var(--dsw-alias-bg-layer-3)' : 'var(--dsw-alias-bg-base)',
        cursor: draggable ? 'grab' : 'default',
        opacity: dragging ? 0.6 : 1,
      }
    }

    const gripStyle = {
      color: 'var(--dsw-alias-label-secondary)',
      fontSize: '12px',
      lineHeight: 1,
      userSelect: 'none',
    }

    const itemBodyStyle = { display: 'grid', gap: '0', minWidth: 0, flex: '1 1 auto' }

    const itemIdStyle = {
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
      fontSize: '12px',
      color: 'var(--dsw-alias-label-primary)',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
    }

    const itemNameStyle = { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' }

    const emptyStyle = {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: '76px',
      padding: '0 6px',
      textAlign: 'center',
      fontSize: '12px',
      lineHeight: '1.5',
      color: 'var(--dsw-alias-label-secondary)',
    }

    /** @param {boolean} disabled @returns {Record<string, string>} one small button's style. */
    function smallButtonStyle(disabled) {
      return {
        padding: '1px 8px',
        borderRadius: '5px',
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '12px',
        lineHeight: '1.6',
        fontFamily: 'inherit',
        cursor: disabled ? 'default' : 'pointer',
        opacity: disabled ? 0.5 : 1,
      }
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

    const warningBoxStyle = {
      margin: '6px 0 0',
      padding: '6px 8px',
      borderRadius: '6px',
      fontSize: '12px',
      lineHeight: '1.5',
      border: '1px solid var(--dsw-alias-state-warning-primary)',
      color: 'var(--dsw-alias-state-warning-primary)',
    }

    /**
     * Read the provider routes this deployment offers.
     * @returns {{ status: string, items: { id: string, name?: string }[] }} the directory state.
     */
    function useProviderDirectory() {
      const [state, setState] = React.useState({ status: 'loading', items: [], detail: undefined })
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
            if (!cancelled) setState({ status: 'ready', items, detail: undefined })
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error)
            if (!cancelled) setState({ status: 'failed', items: [], detail })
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
     * One provider row: a grip, its id and display name, and one action button.
     * @param {{ t: Function, entry: { id: string, name?: string }, draggable: boolean, dragging: boolean,
     *   actionLabel: string, disabled: boolean, onAction: Function, onDragStart?: Function, onDragEnd?: Function }} props
     *   - the row's data and handlers.
     * @returns {unknown} the row.
     */
    function ProviderRow(props) {
      const { t, entry, draggable, dragging, actionLabel, disabled, onAction } = props
      const name = entry.name === undefined || entry.name === entry.id ? t('unknownRoute') : entry.name
      return h(
        'div',
        {
          style: itemStyle(draggable, dragging),
          draggable: draggable,
          title: draggable ? t('dragHint') : undefined,
          onDragStart: (event) => {
            if (!draggable) {
              event.preventDefault()
              return
            }
            event.dataTransfer.setData('text/plain', entry.id)
            event.dataTransfer.effectAllowed = 'move'
            if (typeof props.onDragStart === 'function') props.onDragStart(entry.id)
          },
          onDragEnd: () => {
            if (typeof props.onDragEnd === 'function') props.onDragEnd()
          },
        },
        h('span', { style: gripStyle, 'aria-hidden': 'true' }, draggable ? '⠿' : '·'),
        h(
          'div',
          { style: itemBodyStyle },
          h('span', { style: itemIdStyle, title: entry.id }, entry.id),
          h('span', { style: itemNameStyle }, name),
        ),
        h('button', { type: 'button', style: smallButtonStyle(disabled), disabled, onClick: onAction }, actionLabel),
      )
    }

    /**
     * The provider selection: a draggable directory on the left, the folded set on
     * the right, an "every provider" switch, and a free-text row for routes the
     * directory does not know yet.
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

      const [folded, setFolded] = React.useState(() => accepted.filter((id) => id !== '*'))
      const [wildcard, setWildcard] = React.useState(acceptedWildcard)
      const [extra, setExtra] = React.useState('')
      const [dragging, setDragging] = React.useState(null)
      const [over, setOver] = React.useState(null)
      const [dirty, setDirty] = React.useState(false)
      const [saving, setSaving] = React.useState(false)
      const [failed, setFailed] = React.useState(false)

      React.useEffect(() => {
        if (dirty) return
        const ids = idsOf(state.value?.providers)
        setWildcard(ids.includes('*'))
        setFolded(ids.filter((id) => id !== '*'))
        // acceptedText changes whenever the Host accepts a different section.
      }, [acceptedText, dirty])

      if (state.status === 'unavailable') return h('p', { style: hintStyle }, t('unavailable'))
      if (state.status === 'loading') return h('p', { style: hintStyle }, t('loading'))

      const writable = state.writable === true
      const busy = !writable || saving
      const locked = busy || wildcard
      const known = new Map(directory.items.map((entry) => [entry.id, entry]))
      const foldedEntries = folded.map((id) => known.get(id) ?? { id, name: undefined })
      const availableEntries = directory.items.filter((entry) => !folded.includes(entry.id))

      const fold = (id) => {
        if (typeof id !== 'string' || id.length === 0) return
        setDirty(true)
        setFolded((current) => (current.includes(id) ? current : [...current, id]))
      }
      const unfold = (id) => {
        setDirty(true)
        setFolded((current) => current.filter((entry) => entry !== id))
      }

      /** Every id this form would write, in a stable order. */
      const desired = () => {
        if (wildcard) return ['*']
        const ids = [...folded]
        for (const raw of extra.split(',')) {
          const id = raw.trim()
          if (id.length > 0 && !ids.includes(id)) ids.push(id)
        }
        return ids
      }

      const persist = async (ops) => {
        setSaving(true)
        setFailed(false)
        try {
          const acceptedAll = await write(ops)
          setDirty(false)
          setFailed(!acceptedAll)
        } catch {
          setFailed(true)
        } finally {
          setSaving(false)
        }
      }

      const settle = (handler) => (event) => {
        event.preventDefault()
        if (locked) return
        const id = dragging ?? event.dataTransfer.getData('text/plain')
        setOver(null)
        setDragging(null)
        if (typeof id === 'string' && id.length > 0) handler(id)
      }

      const rowProps = (entry, actionLabel, onAction) => ({
        key: entry.id,
        t,
        entry,
        draggable: !locked,
        dragging: dragging === entry.id,
        actionLabel,
        disabled: locked,
        onAction,
        onDragStart: setDragging,
        onDragEnd: () => {
          setDragging(null)
          setOver(null)
        },
      })

      const availableBody =
        availableEntries.length === 0
          ? h('p', { style: emptyStyle }, t('availableEmpty'))
          : availableEntries.map((entry) => h(ProviderRow, rowProps(entry, t('add'), () => fold(entry.id))))

      const foldedBody =
        foldedEntries.length === 0
          ? h('p', { style: emptyStyle }, t('foldedEmpty'))
          : foldedEntries.map((entry) => h(ProviderRow, rowProps(entry, t('remove'), () => unfold(entry.id))))

      let directoryNote = null
      if (directory.status === 'loading') directoryNote = h('p', { style: hintStyle }, t('loadingProviders'))
      else if (directory.status === 'failed') {
        const detail = typeof directory.detail === 'string' && directory.detail !== '' ? ` (${directory.detail})` : ''
        directoryNote = h('p', { style: hintStyle }, `${t('providersFailed')}${detail}`)
      }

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
            t('selectionTitle'),
            overridden(state.user, 'providers')
              ? h('span', { style: { ...hintStyle, display: 'inline', marginLeft: '6px' } }, `(${t('overridden')})`)
              : null,
          ),
          h('p', { style: hintStyle }, t('selectionHint')),
          h(
            'div',
            { style: columnsStyle },
            h(
              'div',
              { style: columnStyle },
              h(
                'div',
                { style: columnHeadStyle },
                h('span', { style: columnTitleStyle }, t('availableTitle')),
                h('span', null, `${availableEntries.length} ${t('availableCount')}`),
              ),
              h(
                'div',
                {
                  style: dropZoneStyle(over === 'available', locked),
                  role: 'group',
                  'aria-label': t('availableTitle'),
                  title: dragging === null ? undefined : t('dropToRemove'),
                  onDragOver: (event) => {
                    if (locked || dragging === null) return
                    event.preventDefault()
                    event.dataTransfer.dropEffect = 'move'
                    setOver('available')
                  },
                  onDragLeave: () => setOver(null),
                  onDrop: settle(unfold),
                },
                availableBody,
              ),
            ),
            h(
              'div',
              { style: columnStyle },
              h(
                'div',
                { style: columnHeadStyle },
                h('span', { style: columnTitleStyle }, t('foldedTitle')),
                h('span', null, `${foldedEntries.length} ${t('foldedCount')}`),
              ),
              h(
                'div',
                {
                  style: dropZoneStyle(over === 'folded', locked),
                  role: 'group',
                  'aria-label': t('foldedTitle'),
                  title: dragging === null ? undefined : t('dropHere'),
                  onDragOver: (event) => {
                    if (locked || dragging === null) return
                    event.preventDefault()
                    event.dataTransfer.dropEffect = 'move'
                    setOver('folded')
                  },
                  onDragLeave: () => setOver(null),
                  onDrop: settle(fold),
                },
                foldedBody,
              ),
            ),
          ),
          directoryNote,
          nothingSelected ? h('p', { style: warningBoxStyle }, t('emptyWarning')) : null,
        ),
        h(
          'div',
          { style: rowStyle },
          h(
            'label',
            { htmlFor: 'plugin-config-turn-limit-all', style: { ...labelStyle, display: 'flex', alignItems: 'center', gap: '8px' } },
            h('input', {
              id: 'plugin-config-turn-limit-all',
              type: 'checkbox',
              checked: wildcard,
              disabled: busy,
              onChange: () => {
                setDirty(true)
                setWildcard((current) => !current)
              },
            }),
            t('allLabel'),
          ),
          h('p', { style: hintStyle }, t('allHint')),
        ),
        h(
          'div',
          { style: rowStyle },
          h('label', { htmlFor: 'plugin-config-turn-limit-extra', style: labelStyle }, t('extraLabel')),
          h('input', {
            id: 'plugin-config-turn-limit-extra',
            type: 'text',
            value: extra,
            disabled: locked,
            spellCheck: false,
            autoComplete: 'off',
            placeholder: t('extraPlaceholder'),
            style: inputStyle(locked),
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
          h(
            'button',
            {
              type: 'button',
              style: buttonStyle(true, busy),
              disabled: busy,
              onClick: () => void persist([{ op: 'set', path: ['providers'], value: desired() }]),
            },
            saving ? t('saving') : t('save'),
          ),
          overridden(state.user, 'providers')
            ? h(
                'button',
                {
                  type: 'button',
                  style: buttonStyle(false, busy),
                  disabled: busy,
                  onClick: () => void persist([{ op: 'unset', path: ['providers'] }]),
                },
                t('reset'),
              )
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
