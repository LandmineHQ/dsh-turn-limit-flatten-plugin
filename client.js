/**
 * Browser half of the turn-limit folding bundle: the configuration block on the
 * bundle's page.
 *
 * The Plugins page draws the header, the description and the detail document
 * itself, and renders a third-party bundle's configuration only through a slot.
 * This bundle has one purpose and one row, so it registers `plugins.bundle.config`
 * alone, keyed by the package name: the form sits directly on the bundle page and
 * no per-row configuration page exists to duplicate it. The component therefore
 * renders no title or introduction — it starts at the provider selection.
 *
 * The page hands no form to a bundle-config entry, so the values come from the
 * entry's shared settings form and follow it live. The provider directory comes
 * from a Host route, which returns 404 while the row is switched off; that state
 * is reported with a re-read control instead of an empty list.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-turn-limit-flatten',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Profile entry id of the Host row this block configures. */
    const ENTRY_ID = 'turn-limit-flatten'
    /** Package name of the bundle whose page carries this block. */
    const PACKAGE_NAME = '@local/dsh-turn-limit-flatten'
    /** Dictionary namespace owned by this block. */
    const NS = 'settings.turnLimitFlatten'
    /** Host route that reports the provider routes this deployment offers. */
    const PROVIDERS_ROUTE = 'api/dsh-turn-limit-flatten/providers'

    /** English copy. */
    const en = {
      selectionTitle: 'Providers to fold',
      selectionHint:
        'Drag a provider into the folded set, or use Add. Drag it back or use Remove to leave it untouched. Only the folded set is rewritten.',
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
      remoteCompact: 'Remote compact',
      remoteCompactHint:
        'Use OpenAI /responses/compact for this provider; when unchecked, encrypted reasoning is stripped safely with user-boundary alignment and full-reset fallback.',
      remoteCompactAllLabel: 'Enable remote compact for every provider',
      remoteCompactAllHint: 'Use OpenAI /responses/compact for all providers; leave off for non-OpenAI models.',
      reasoningLabel: 'Keep reasoning in the fold',
      reasoningHint: 'Archived plaintext reasoning is regrouped verbatim (encrypted blocks are always stripped safely). Turn this off to skip reasoning blocks entirely.',
      reasoningSaving: 'Saving the reasoning setting…',
      extraLabel: 'Additional provider ids',
      extraHint: 'Comma-separated ids for providers this deployment has not registered yet.',
      extraPlaceholder: 'provider-id, another-provider',
      unknownRoute: 'not registered yet',
      add: 'Add',
      remove: 'Remove',
      dragHint: 'Drag into the folded set',
      emptyWarning: 'No provider is selected, so the plugin stays inactive. Fold at least one, or choose every provider.',
      loadingProviders: 'Reading the provider list…',
      refreshProviders: 'Read the provider list again (after the model configuration changed)',
      providersFailed: 'The provider list could not be read.',
      rowDisabled:
        'The plugin row is not running, so its provider list is unavailable. Switch the row on below, then read the list again.',
      reread: 'Read again',
      overridden: 'configured',
      reset: 'Restore defaults',
      readOnly: 'This deployment stores settings read-only.',
      loading: 'Loading the current settings…',
      unavailable:
        'The settings for this row are not available to the page. Check that the row below is switched on and that this dsh version satisfies engines.dsh.',
      save: 'Save',
      saving: 'Saving…',
      saveFailed: 'The deployment did not accept these values; they were left for you to correct.',
      currentSummary: 'Active for',
      summaryAll: 'every provider',
      summaryNone: 'no provider',
    }

    /** Simplified Chinese copy. */
    const zh = {
      selectionTitle: '需要折叠的提供方',
      selectionHint:
        '把 provider 拖进折叠集合，或点“添加”；拖回左侧或点“移除”即恢复为不处理。只有折叠集合内的请求会被改写。',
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
      remoteCompact: '远程 compact',
      remoteCompactHint:
        '对该 provider 启用 OpenAI 远程 /responses/compact；未勾选时自动按剥离加密推理 + user 边界对齐与全量重置折叠。',
      remoteCompactAllLabel: '为所有提供方开启远程 compact',
      remoteCompactAllHint: '对所有提供方启用 OpenAI /responses/compact；若包含非 OpenAI 模型建议保持关闭。',
      reasoningLabel: '打组时保留推理',
      reasoningHint: '归档会保留明文推理（加密推理块始终安全剥离）；关闭后打组时直接跳过全部推理块。',
      reasoningSaving: '正在保存推理设置…',
      extraLabel: '额外 provider id',
      extraHint: '用逗号分隔尚未注册的 provider id。',
      extraPlaceholder: 'provider-id, another-provider',
      unknownRoute: '尚未注册',
      add: '添加',
      remove: '移除',
      dragHint: '拖入折叠集合',
      emptyWarning: '未选择任何 provider，插件不会生效。请至少折叠一个，或选择“所有提供方”。',
      loadingProviders: '正在读取提供方列表…',
      refreshProviders: '重新读取提供方列表（模型配置改动后使用）',
      providersFailed: '无法读取提供方列表。',
      rowDisabled: '该插件行未运行，因此拿不到 provider 列表。请在下方启用该行，然后重新读取。',
      reread: '重新读取',
      overridden: '已配置',
      reset: '恢复默认',
      readOnly: '本部署的设置为只读。',
      loading: '正在读取当前设置…',
      unavailable: '该行的设置未向页面开放。请确认下方该行已启用，并确认本 dsh 版本满足 engines.dsh。',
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

    /** @param {boolean} disabled @returns {Record<string, string>} inline remote-compact toggle style. */
    function compactToggleStyle(disabled) {
      return {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '4px',
        fontSize: '11px',
        lineHeight: '1.4',
        color: 'var(--dsw-alias-label-secondary)',
        whiteSpace: 'nowrap',
        cursor: disabled ? 'default' : 'pointer',
        opacity: disabled ? 0.5 : 1,
        userSelect: 'none',
      }
    }

    /** @param {boolean} disabled @returns {Record<string, string>} the icon-only refresh control's style. */
    function iconButtonStyle(disabled) {
      return {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: '18px',
        height: '18px',
        padding: '0',
        border: 'none',
        borderRadius: '4px',
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        lineHeight: 1,
        cursor: disabled ? 'default' : 'pointer',
        opacity: disabled ? 0.4 : 1,
        flex: '0 0 auto',
      }
    }

    /** A circular arrow, drawn from the current color so it follows the theme. */
    function RefreshIcon() {
      return h(
        'svg',
        {
          width: '13',
          height: '13',
          viewBox: '0 0 16 16',
          fill: 'none',
          'aria-hidden': 'true',
          focusable: 'false',
        },
        h('path', {
          d: 'M12.9 8a4.9 4.9 0 1 1-1.44-3.47',
          stroke: 'currentColor',
          strokeWidth: '1.6',
          strokeLinecap: 'round',
        }),
        h('path', {
          d: 'M12.9 2.3v3.1H9.8',
          stroke: 'currentColor',
          strokeWidth: '1.6',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )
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
     * @param {number} revision - bump to re-read the directory after the row starts
     *   or after the model configuration changed.
     * @returns {{ status: string, items: { id: string, name?: string }[], detail?: string }} the directory state.
     */
    function useProviderDirectory(revision) {
      const [state, setState] = React.useState({ status: 'loading', items: [], detail: undefined })
      React.useEffect(() => {
        let cancelled = false
        // A re-read keeps the list on screen so the columns do not flash empty while
        // the route answers; only the first read has nothing to show yet.
        setState((current) => ({
          status: current.items.length > 0 ? 'refreshing' : 'loading',
          items: current.items,
          detail: undefined,
        }))
        const load = async () => {
          try {
            const response = await fetch(new URL(PROVIDERS_ROUTE, document.baseURI))
            // A disabled row takes its route with it; that is a state, not a failure.
            if (response.status === 404) {
              if (!cancelled) setState({ status: 'disabled', items: [], detail: '404' })
              return
            }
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
            // A failed re-read keeps what is already listed; the note below reports the failure.
            if (!cancelled) setState((current) => ({ status: 'failed', items: current.items, detail }))
          }
        }
        load()
        return () => {
          cancelled = true
        }
      }, [revision])
      return state
    }

    /**
     * One provider row: a grip, its id and display name, an optional remote-compact
     * checkbox (on folded cards), and one action button.
     */
    function ProviderRow(props) {
      const {
        t,
        entry,
        draggable,
        dragging,
        actionLabel,
        disabled,
        onAction,
        showCompact,
        compactChecked,
        compactDisabled,
        onToggleCompact,
      } = props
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
        showCompact
          ? h(
              'label',
              {
                htmlFor: `plugin-config-turn-limit-compact-${entry.id}`,
                title: t('remoteCompactHint'),
                style: compactToggleStyle(compactDisabled),
                onClick: (event) => event.stopPropagation(),
              },
              h('input', {
                id: `plugin-config-turn-limit-compact-${entry.id}`,
                type: 'checkbox',
                checked: compactChecked,
                disabled: compactDisabled,
                onChange: onToggleCompact,
              }),
              t('remoteCompact'),
            )
          : null,
        h('button', { type: 'button', style: smallButtonStyle(disabled), disabled, onClick: onAction }, actionLabel),
      )
    }

    /**
     * The provider selection: a draggable directory on the left, the folded set on
     * the right (each card with a per-provider Remote compact checkbox), an
     * "every provider" switch, and a free-text row for unregistered ids.
     */
    function ProviderForm(props) {
      const { t, state, write } = props
      const [directoryRevision, setDirectoryRevision] = React.useState(0)
      const directory = useProviderDirectory(directoryRevision)
      const accepted = idsOf(state.value?.providers)
      const acceptedWildcard = accepted.includes('*')
      const acceptedText = accepted.join('\u0000')
      const compactIds = idsOf(state.value?.compactProviders)
      const compactAll = compactIds.includes('*')

      const [folded, setFolded] = React.useState(() => accepted.filter((id) => id !== '*'))
      const [wildcard, setWildcard] = React.useState(acceptedWildcard)
      const [extra, setExtra] = React.useState('')
      const [dragging, setDragging] = React.useState(null)
      const [over, setOver] = React.useState(null)
      const [dirty, setDirty] = React.useState(false)
      const [saving, setSaving] = React.useState(false)
      const [failed, setFailed] = React.useState(false)
      const [reasoningBusy, setReasoningBusy] = React.useState(false)
      const [compactBusy, setCompactBusy] = React.useState(false)
      const keepReasoning = state.value?.keepReasoning !== false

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

      const writeCompact = (nextIds) => {
        setCompactBusy(true)
        void (async () => {
          try {
            await write([{ op: 'set', path: ['compactProviders'], value: nextIds }])
          } catch {
            setFailed(true)
          } finally {
            setCompactBusy(false)
          }
        })()
      }

      const toggleCompactFor = (id) => {
        const base = compactIds.filter((entry) => entry !== '*')
        const next = base.includes(id) ? base.filter((entry) => entry !== id) : [...base, id]
        writeCompact(next)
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

      const rowProps = (entry, actionLabel, onAction, withCompact) => ({
        key: entry.id,
        t,
        entry,
        draggable: !locked,
        dragging: dragging === entry.id,
        actionLabel,
        disabled: locked,
        onAction,
        showCompact: withCompact,
        compactChecked: compactAll || compactIds.includes(entry.id),
        compactDisabled: busy || compactBusy || compactAll,
        onToggleCompact: () => toggleCompactFor(entry.id),
        onDragStart: setDragging,
        onDragEnd: () => {
          setDragging(null)
          setOver(null)
        },
      })

      const availableBody =
        availableEntries.length === 0
          ? h('p', { style: emptyStyle }, directory.status === 'loading' ? t('loadingProviders') : t('availableEmpty'))
          : availableEntries.map((entry) => h(ProviderRow, rowProps(entry, t('add'), () => fold(entry.id), false)))

      const foldedBody =
        foldedEntries.length === 0
          ? h('p', { style: emptyStyle }, t('foldedEmpty'))
          : foldedEntries.map((entry) => h(ProviderRow, rowProps(entry, t('remove'), () => unfold(entry.id), true)))

      let directoryNote = null
      if (directory.status === 'disabled') {
        directoryNote = h(
          'div',
          { style: { ...hintStyle, display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('span', null, t('rowDisabled')),
          h(
            'button',
            { type: 'button', style: smallButtonStyle(false), onClick: () => setDirectoryRevision((value) => value + 1) },
            t('reread'),
          ),
        )
      } else if (directory.status === 'failed') {
        const detail = typeof directory.detail === 'string' && directory.detail !== '' ? ` (${directory.detail})` : ''
        directoryNote = h(
          'div',
          { style: { ...hintStyle, display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('span', null, `${t('providersFailed')}${detail}`),
          h(
            'button',
            { type: 'button', style: smallButtonStyle(false), onClick: () => setDirectoryRevision((value) => value + 1) },
            t('reread'),
          ),
        )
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
                h(
                  'span',
                  { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } },
                  h('span', null, `${availableEntries.length} ${t('availableCount')}`),
                  h(
                    'button',
                    {
                      type: 'button',
                      title: t('refreshProviders'),
                      'aria-label': t('refreshProviders'),
                      'data-plugin-refresh': 'providers',
                      disabled: directory.status === 'loading' || directory.status === 'refreshing',
                      onClick: () => setDirectoryRevision((value) => value + 1),
                      style: iconButtonStyle(directory.status === 'loading' || directory.status === 'refreshing'),
                    },
                    h(RefreshIcon),
                  ),
                ),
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
            {
              htmlFor: 'plugin-config-turn-limit-all',
              style: { ...labelStyle, display: 'flex', alignItems: 'center', gap: '8px' },
            },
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
          wildcard
            ? h(
                'div',
                { style: { marginTop: '8px', paddingLeft: '20px' } },
                h(
                  'label',
                  {
                    htmlFor: 'plugin-config-turn-limit-compact-all',
                    style: { ...labelStyle, display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 500 },
                  },
                  h('input', {
                    id: 'plugin-config-turn-limit-compact-all',
                    type: 'checkbox',
                    checked: compactAll,
                    disabled: busy || compactBusy,
                    onChange: () => writeCompact(compactAll ? [] : ['*']),
                  }),
                  t('remoteCompactAllLabel'),
                ),
                h('p', { style: hintStyle }, t('remoteCompactAllHint')),
              )
            : null,
        ),
        h(
          'div',
          { style: rowStyle },
          h(
            'label',
            {
              htmlFor: 'plugin-config-turn-limit-reasoning',
              style: { ...labelStyle, display: 'flex', alignItems: 'center', gap: '8px' },
            },
            h('input', {
              id: 'plugin-config-turn-limit-reasoning',
              type: 'checkbox',
              checked: keepReasoning,
              disabled: busy || reasoningBusy,
              onChange: () => {
                const next = !keepReasoning
                setReasoningBusy(true)
                void (async () => {
                  try {
                    // The switch saves on its own so flipping it never needs a second click.
                    await write([{ op: 'set', path: ['keepReasoning'], value: next }])
                  } catch {
                    setFailed(true)
                  } finally {
                    setReasoningBusy(false)
                  }
                })()
              },
            }),
            t('reasoningLabel'),
          ),
          h('p', { style: hintStyle }, t('reasoningHint')),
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
          failed
            ? h('span', { style: { ...hintStyle, color: 'var(--dsw-alias-state-error-primary)' } }, t('saveFailed'))
            : null,
          writable ? null : h('span', { style: hintStyle }, t('readOnly')),
        ),
      )
    }

    /**
     * Follow the entry's shared settings form.
     * @param {{ getSnapshot: Function, subscribe: Function, mutate: Function }} form - the entry's form.
     * @returns {{ state: Record<string, unknown>, write: (ops: object[]) => Promise<boolean> }} the block's face.
     */
    function useServiceFace(form) {
      const subscribe = React.useCallback((listener) => form.subscribe(listener), [form])
      const getSnapshot = React.useCallback(() => form.getSnapshot(), [form])
      const state = React.useSyncExternalStore(subscribe, getSnapshot)
      const write = React.useCallback((ops) => form.mutate(ops, state.revision), [form, state.revision])
      return { state, write }
    }

    /**
     * The block the bundle's page renders: no heading and no introduction, because
     * the page owner draws both from the locale metadata.
     * @param {{ t: (key: string) => string, form?: object, fallbackForm?: object }} props
     *   - locale reader and the forms this page carries.
     * @returns {unknown} the block.
     */
    function BundleConfig(props) {
      const { t } = props
      if (props.form !== undefined) {
        return h(ProviderForm, { t, state: props.form.state, write: (ops) => props.form.mutate(ops, props.form.state.revision) })
      }
      if (props.fallbackForm === undefined) return h('p', { style: hintStyle }, t('unavailable'))
      const face = useServiceFace(props.fallbackForm)
      return h(ProviderForm, { t, state: face.state, write: face.write })
    }

    /** Required services (cordis fiber inject). */
    const inject = ['slots', 'locale', 'configForms']

    /**
     * Mount the block on the bundle's page.
     * @param ctx - the browser plugin context.
     */
    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'turn-limit-flatten: dictionaries')
      const sharedForm = ctx.configForms.get(ENTRY_ID)
      const faces = () => ({ fallbackForm: sharedForm })
      ctx.effect(
        () =>
          ctx.slots.inject('plugins.bundle.config', () =>
            ctx.slots.register({ name: 'plugins.bundle.config', key: PACKAGE_NAME, locale: NS, inject: faces }, BundleConfig),
          ),
        'turn-limit-flatten: bundle configuration',
      )
    }

    return { NS, apply, inject }
  },
})
