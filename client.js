window.__ModuleLoader__.load({
  id: 'dsh-mermind-bridge',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const PRESENCE_PATH = 'plugin/mermind-bridge/presence'
    const HEARTBEAT_MS = 20_000
    const NS = 'mermindBridge'
    const BUNDLE_KEY = 'dsh-mermind-bridge'
    const ROW_ID = 'mermind-bridge'
    const CONFIG_ROW_KEY = `${BUNDLE_KEY}#${ROW_ID}`
    const DEFAULT_OUTPUT_DIR = '~/DSH_Output'
    const DEFAULT_SEPARATOR = '---\n---\n---'

    const zh = {
      'config.summary': '回复文件保存位置、写入内容与分割线',
      'config.heading': 'Mermind 桥接设置',
      'config.intro': '从 Mermind 发起的对话，其回复会写入下面文件夹中与会话标题同名的 Markdown 文件。',
      'config.outputDir': '回复文件保存位置',
      'config.outputDirHint': '更改后立即生效：之后的回复写到新位置；旧位置里已有的文件保持不动。支持 ~ 表示用户主目录。',
      'config.pick': '选择文件夹…',
      'config.content': '写入内容',
      'config.contentFinal': '只写每轮最后一条回复（推荐）',
      'config.contentAll': '写入本轮全部回复文字（含中间过程说明）',
      'config.separator': '段与段之间的分割线',
      'config.separatorHint': '默认是三层 Markdown 分割线（三行 ---）。',
      'config.showProgress': 'DSH 处理中时显示提示',
      'config.showProgressHint': '回复完成前，在该段写入「⏳ DSH erstellt die Antwort …」。',
      'config.save': '保存',
      'config.reset': '还原',
      'config.saving': '正在保存…',
      'config.saved': '已保存，已生效',
      'config.failed': '保存失败',
      'config.loading': '正在读取设置…',
      'config.unavailable': '暂时无法读取设置，请稍后再打开此页。',
      'config.readOnly': '当前配置层不可写，设置只读。',
    }
    const en = {
      'config.summary': 'Reply file folder, content and separator',
      'config.heading': 'Mermind bridge settings',
      'config.intro': 'Replies to conversations started from Mermind are written to a Markdown file named after the session title, in the folder below.',
      'config.outputDir': 'Reply file folder',
      'config.outputDirHint': 'Takes effect at once: later replies go to the new folder; files already in the old folder stay there. ~ means your home folder.',
      'config.pick': 'Choose folder…',
      'config.content': 'Content',
      'config.contentFinal': 'Only the last reply of each exchange (recommended)',
      'config.contentAll': 'All reply text of the exchange, including progress notes',
      'config.separator': 'Separator between exchanges',
      'config.separatorHint': 'Defaults to three Markdown rules (three --- lines).',
      'config.showProgress': 'Show a note while DSH is working',
      'config.showProgressHint': 'Until the reply is done, the section reads “⏳ DSH erstellt die Antwort …”.',
      'config.save': 'Save',
      'config.reset': 'Reset',
      'config.saving': 'Saving…',
      'config.saved': 'Saved and applied',
      'config.failed': 'Save failed',
      'config.loading': 'Loading settings…',
      'config.unavailable': 'Settings are unavailable right now; reopen this page later.',
      'config.readOnly': 'This configuration layer is read-only.',
    }

    /**
     * Resolve a Host route against this page's base: a reverse-proxy prefix is
     * kept, and Desktop forwards `dsh-app://app/...` paths to the Host.
     */
    function hostUrl(path) {
      const raw = typeof document.baseURI === 'string' && document.baseURI !== '' ? document.baseURI : 'http://dsh.internal/'
      const base = new URL(raw)
      base.search = ''
      base.hash = ''
      if (!base.pathname.endsWith('/')) base.pathname += '/'
      return new URL(path, base.href).toString()
    }

    function newPageId() {
      if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
      return `page-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    }

    /** Reports which session this page shows; the Host picks the most recently used page. */
    function createReporter() {
      const pageId = newPageId()
      let sessionId = null
      const report = (reason) => {
        const body = JSON.stringify({
          pageId,
          sessionId,
          reason,
          focused: document.hasFocus(),
          visible: document.visibilityState === 'visible',
        })
        void fetch(hostUrl(PRESENCE_PATH), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          keepalive: reason === 'gone',
        }).catch(() => {
          // The Host half may be reloading; the next heartbeat retries.
        })
      }
      return {
        pageId,
        report,
        show(next) {
          if (next === sessionId) return
          sessionId = next
          report('session')
        },
      }
    }

    // ---- settings page -------------------------------------------------------

    const styles = {
      root: { display: 'flex', flexDirection: 'column', gap: '18px', maxWidth: '640px', color: 'var(--dsw-alias-label-primary)', fontSize: '13px', lineHeight: '20px' },
      heading: { margin: 0, fontSize: '15px', fontWeight: 600, lineHeight: '22px' },
      hint: { color: 'var(--dsw-alias-label-secondary)', margin: 0, fontSize: '12px', lineHeight: '18px' },
      error: { color: 'var(--dsw-alias-state-error-primary)', margin: 0, fontSize: '12px', lineHeight: '18px' },
      field: { display: 'flex', flexDirection: 'column', gap: '6px' },
      label: { fontWeight: 500 },
      row: { display: 'flex', alignItems: 'center', gap: '8px' },
      input: {
        boxSizing: 'border-box',
        flex: '1 1 auto',
        minWidth: 0,
        height: '30px',
        padding: '0 10px',
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '0.5px solid var(--dsw-alias-border-l4)',
        borderRadius: '8px',
        font: 'inherit',
        outline: 'none',
      },
      textarea: {
        boxSizing: 'border-box',
        width: '100%',
        minHeight: '72px',
        padding: '8px 10px',
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '0.5px solid var(--dsw-alias-border-l4)',
        borderRadius: '8px',
        font: 'inherit',
        fontFamily: 'var(--dsw-font-family-mono, monospace)',
        resize: 'vertical',
        outline: 'none',
      },
      choice: { display: 'flex', alignItems: 'flex-start', gap: '8px', cursor: 'pointer' },
      choiceText: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 },
      actions: { display: 'flex', alignItems: 'center', gap: '10px' },
      button: {
        flex: '0 0 auto',
        height: '30px',
        padding: '0 14px',
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-layer-3)',
        border: '0.5px solid var(--dsw-alias-border-l4)',
        borderRadius: '8px',
        cursor: 'pointer',
        font: 'inherit',
      },
      primary: {
        height: '30px',
        padding: '0 14px',
        color: 'var(--dsw-alias-label-primary-foreground, #fff)',
        background: 'var(--dsw-alias-state-business-primary, #1f6feb)',
        border: '0.5px solid transparent',
        borderRadius: '8px',
        cursor: 'pointer',
        font: 'inherit',
      },
    }

    /**
     * The settings namespace the Host serves for this row: the row id, or the
     * Loader entry id on Hosts that key settings by entry.
     */
    function settingsNamespace(configForms) {
      try {
        const served = configForms.describe?.()?.getSnapshot?.()?.view?.namespaces
        if (Array.isArray(served)) {
          const names = served.map(view => view?.ns).filter(ns => typeof ns === 'string')
          const hit = names.find(ns => ns === ROW_ID) ?? names.find(ns => ns === `include:${ROW_ID}`)
          if (hit !== undefined) return hit
        }
      } catch {
        // The directory is optional; the row id is what the Plugins page itself uses.
      }
      return ROW_ID
    }

    /** Dim and stop pointer feedback on a disabled button, like the host's own controls. */
    function buttonStyle(base, disabled) {
      return disabled ? { ...base, opacity: 0.45, cursor: 'default' } : base
    }

    /** A volatile field may arrive as a live reference or as its plain value. */
    function plain(value, fallback) {
      if (value !== null && typeof value === 'object' && typeof value.get === 'function') return value.get()
      return value === undefined || value === null ? fallback : value
    }

    function draftOf(value) {
      const current = value ?? {}
      return {
        outputDir: String(plain(current.outputDir, DEFAULT_OUTPUT_DIR)),
        content: plain(current.content, 'final') === 'all' ? 'all' : 'final',
        separator: String(plain(current.separator, DEFAULT_SEPARATOR)),
        showProgress: plain(current.showProgress, true) !== false,
      }
    }

    /** Host mutation operations for the fields the draft changed. */
    function opsFor(draft, value) {
      const before = draftOf(value)
      const ops = []
      const outputDir = draft.outputDir.trim() === '' ? DEFAULT_OUTPUT_DIR : draft.outputDir.trim()
      if (outputDir !== before.outputDir) ops.push({ op: 'set', path: ['outputDir'], value: outputDir })
      if (draft.content !== before.content) ops.push({ op: 'set', path: ['content'], value: draft.content })
      const separator = draft.separator.trim() === '' ? DEFAULT_SEPARATOR : draft.separator
      if (separator !== before.separator) ops.push({ op: 'set', path: ['separator'], value: separator })
      if (draft.showProgress !== before.showProgress) ops.push({ op: 'set', path: ['showProgress'], value: draft.showProgress })
      return ops
    }

    function choice(name, checked, disabled, onChange, label, hint) {
      return h('label', { style: styles.choice },
        h('input', { type: name === 'checkbox' ? 'checkbox' : 'radio', name, checked, disabled, onChange }),
        h('span', { style: styles.choiceText },
          h('span', null, label),
          hint ? h('span', { style: styles.hint }, hint) : null))
    }

    function SettingsEditor({ form, t, pickDirectory }) {
      const state = form.state
      const value = state.value
      const [draft, setDraft] = React.useState(() => draftOf(value))
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState({ text: '', failed: false })
      React.useEffect(() => {
        setDraft(draftOf(value))
      }, [state.revision, state.status])
      if (state.status === 'loading') return h('p', { style: styles.hint }, t('config.loading'))
      if (state.status !== 'ready' || value === undefined) return h('p', { style: styles.hint }, t('config.unavailable'))
      const readOnly = state.writable === false
      const ops = opsFor(draft, value)
      const update = patch => setDraft(current => ({ ...current, ...patch }))

      const pick = async () => {
        const picked = await pickDirectory()
        if (typeof picked === 'string' && picked !== '') update({ outputDir: picked })
      }
      const save = async () => {
        if (ops.length === 0 || busy) return
        setBusy(true)
        setNotice({ text: t('config.saving'), failed: false })
        try {
          const accepted = await form.mutate(ops, state.revision)
          setNotice(accepted === true ? { text: t('config.saved'), failed: false } : { text: t('config.failed'), failed: true })
        } catch (error) {
          setNotice({ text: `${t('config.failed')}: ${error instanceof Error ? error.message : String(error)}`, failed: true })
        } finally {
          setBusy(false)
        }
      }

      return h('div', { style: styles.root },
        h('h3', { style: styles.heading }, t('config.heading')),
        h('p', { style: styles.hint }, t('config.intro')),
        readOnly ? h('p', { style: styles.hint }, t('config.readOnly')) : null,
        h('div', { style: styles.field },
          h('span', { style: styles.label }, t('config.outputDir')),
          h('div', { style: styles.row },
            h('input', {
              type: 'text',
              style: styles.input,
              value: draft.outputDir,
              disabled: readOnly,
              spellCheck: false,
              onChange: event => update({ outputDir: event.target.value }),
            }),
            pickDirectory === undefined ? null : h('button', {
              type: 'button', style: buttonStyle(styles.button, readOnly), disabled: readOnly, onClick: () => void pick(),
            }, t('config.pick'))),
          h('span', { style: styles.hint }, t('config.outputDirHint'))),
        h('div', { style: styles.field },
          h('span', { style: styles.label }, t('config.content')),
          choice('mermind-bridge-content', draft.content === 'final', readOnly, () => update({ content: 'final' }), t('config.contentFinal')),
          choice('mermind-bridge-content', draft.content === 'all', readOnly, () => update({ content: 'all' }), t('config.contentAll'))),
        h('div', { style: styles.field },
          h('span', { style: styles.label }, t('config.separator')),
          h('textarea', {
            style: styles.textarea,
            rows: 3,
            spellCheck: false,
            disabled: readOnly,
            value: draft.separator,
            onChange: event => update({ separator: event.target.value }),
          }),
          h('span', { style: styles.hint }, t('config.separatorHint'))),
        choice('checkbox', draft.showProgress, readOnly, event => update({ showProgress: event.target.checked }),
          t('config.showProgress'), t('config.showProgressHint')),
        h('div', { style: styles.actions },
          h('button', {
            type: 'button',
            style: buttonStyle(styles.primary, readOnly || busy || ops.length === 0),
            disabled: readOnly || busy || ops.length === 0,
            onClick: () => void save(),
          }, busy ? t('config.saving') : t('config.save')),
          h('button', {
            type: 'button',
            style: buttonStyle(styles.button, readOnly || busy || ops.length === 0),
            disabled: readOnly || busy || ops.length === 0,
            onClick: () => { setDraft(draftOf(value)); setNotice({ text: '', failed: false }) },
          }, t('config.reset')),
          h('span', { style: notice.failed ? styles.error : styles.hint }, notice.text)))
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const reporter = createReporter()

        function PresenceProbe({ sessionId }) {
          React.useEffect(() => {
            reporter.show(sessionId || null)
            return () => reporter.show(null)
          }, [sessionId])
          return null
        }

        const workspace = ctx.get?.('uiWorkspace')
        const pickDirectory = typeof workspace?.pickDirectory === 'function' ? () => workspace.pickDirectory() : undefined

        ctx.effect(() => {
          if (typeof workspace?.openSession !== 'function') return
          const controller = new AbortController()
          let timer
          const listen = async () => {
            let delay = 1000
            try {
              const response = await fetch(hostUrl('plugin/mermind-bridge/navigation'), {
                method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ pageId: reporter.pageId }), signal: controller.signal,
              })
              if (response.ok) {
                const { sessionId } = await response.json()
                if (sessionId && !controller.signal.aborted) workspace.openSession(sessionId)
                delay = 50
              }
            } catch { /* A reloaded Host will accept the next heartbeat. */ }
            if (!controller.signal.aborted) timer = setTimeout(listen, delay)
          }
          timer = setTimeout(listen, 500)
          return () => { controller.abort(); clearTimeout(timer) }
        })

        function ConfigPage(props) {
          if (props.view === 'summary') return props.t('config.summary')
          if (props.form === undefined) return h('p', { style: styles.hint }, props.t('config.unavailable'))
          return h(SettingsEditor, { form: props.form, t: props.t, pickDirectory })
        }

        // The bundle page gets no form from the Plugins page, so it reads the row's shared
        // settings form directly; both pages edit the same Host entry.
        const configForms = ctx.get?.('configForms')
        let sharedForm
        const rowForm = () => {
          if (sharedForm === undefined && typeof configForms?.get === 'function') sharedForm = configForms.get(settingsNamespace(configForms))
          return sharedForm
        }

        function BundleConfigPage(props) {
          const form = rowForm()
          const [state, setState] = React.useState(() => form?.getSnapshot())
          React.useEffect(() => {
            if (form === undefined) return undefined
            setState(form.getSnapshot())
            return form.subscribe(() => setState(form.getSnapshot()))
          }, [form])
          if (form === undefined || state === undefined) return h('p', { style: styles.hint }, props.t('config.unavailable'))
          return h(SettingsEditor, { form: { state, mutate: (ops, revision) => form.mutate(ops, revision) }, t: props.t, pickDirectory })
        }

        ctx.effect(() => ctx.locale.register(NS, { zh, en }))

        ctx.effect(() => {
          reporter.report('hello')
          const onFocus = () => reporter.report('focus')
          const onBlur = () => reporter.report('blur')
          const onVisibility = () => reporter.report(document.visibilityState === 'visible' ? 'visible' : 'hidden')
          const onPageHide = () => reporter.report('gone')
          const timer = setInterval(() => reporter.report('heartbeat'), HEARTBEAT_MS)
          window.addEventListener('focus', onFocus)
          window.addEventListener('blur', onBlur)
          document.addEventListener('visibilitychange', onVisibility)
          window.addEventListener('pagehide', onPageHide)
          return () => {
            clearInterval(timer)
            window.removeEventListener('focus', onFocus)
            window.removeEventListener('blur', onBlur)
            document.removeEventListener('visibilitychange', onVisibility)
            window.removeEventListener('pagehide', onPageHide)
          }
        })

        ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities',
          id: 'mermind-bridge-presence',
          order: 1000,
        }, PresenceProbe))

        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: CONFIG_ROW_KEY,
          locale: NS,
        }, ConfigPage))

        // The same form directly on the bundle's page, so it is visible without opening the row.
        if (configForms !== undefined) {
          ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
            name: 'plugins.bundle.config',
            key: BUNDLE_KEY,
            locale: NS,
          }, BundleConfigPage))
        }
      },
    }
  },
})
