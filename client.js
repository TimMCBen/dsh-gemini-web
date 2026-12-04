// dsh-gemini-web — browser half.
//
// The page edits this machine's account: site address, user name, password.
// The password never comes back from the Host — it is write-only — so the page
// only ever learns whether one is stored.
//
// Saving is also the connection test: the Host logs in with what was saved and
// reports the session it got. A page that merely stored values would let a typo
// survive until the first chat turn, where the error arrives far from its cause.
window.__ModuleLoader__.load({
  id: 'dsh-gemini-web',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Locale namespace this page registers. */
    const NS = 'dsh-gemini-web'
    /** Host route the page calls. Absolute, so a mount prefix cannot move it. */
    const ROUTE = '/__dsh-gemini-web/api'
    /** Above the Host's own login deadline, so it only fires when the Host is stuck. */
    const CALL_TIMEOUT_MS = 65_000
    /**
     * This package's own name.
     *
     * `plugins.bundle.config` is keyed by package name, so this must equal the
     * name in `package.json` and in `cordis.patch.yml`; the config page then lands
     * on this bundle's own card in the Plugins panel.
     */
    const PACKAGE_NAME = 'dsh-gemini-web'
    /** Value for the injected style's data attribute. */
    const SECTION_ID = PACKAGE_NAME

    const zh = {
      title: 'Gemini-Web',
      intro: '这里的网站地址、用户名和密码只保存在本机凭据库，不随插件分发。',
      accountTitle: '账号',
      fieldBase: '网站地址',
      fieldBaseHint: '站点根地址，如 https://example.com，需带 http:// 或 https://。',
      fieldBasePlaceholder: 'https://',
      fieldUser: '用户名',
      fieldPassword: '密码',
      fieldPasswordHint: '只保存在本机凭据库，保存后不再显示。',
      fieldPasswordKeep: '留空则保留当前密码',
      save: '保存并连接',
      saving: '连接中…',
      test: '测试连接',
      testing: '连接中…',
      forget: '清除本机账号',
      forgetting: '清除中…',
      retry: '重试',
      loading: '加载中…',
      sessionTitle: '会话',
      sessionNone: '还没有建立会话',
      sessionLive: '已连接，正在使用车道 {car}',
      sessionExpires: '有效期至',
      sessionHint: '登录状态会保留并在后台续期，正常情况下只登录一次。',
      statusOk: '连接正常，模型已可用。',
      modelsHint: '在聊天界面的模型选择器里选择 Gemini-Web 的模型即可使用。',
      errBaseRequired: '请填写网站地址',
      errBaseInvalid: '网站地址不正确，需要以 http:// 或 https:// 开头',
      errUserRequired: '请填写用户名',
      errPasswordRequired: '请填写密码',
      errLoginFailed: '连接失败：{reason}',
      errLoginFailedBare: '连接失败',
      errNotConfigured: '请先填写完整账号',
      errNoCredentials: '本机没有可用的凭据库，账号无法读取或保存',
      errNetwork: '无法连接本机服务',
      errTimeout: '操作超时，请稍后重试',
      errForbidden: '本机服务拒绝了这个请求',
      errGeneric: '操作失败，请重试',
    }

    const en = {
      title: 'Gemini-Web',
      intro: 'The site address, user name and password are kept in this machine\'s credential store, not shipped with the plugin.',
      accountTitle: 'Account',
      fieldBase: 'Site address',
      fieldBaseHint: 'The site root, such as https://example.com, including http:// or https://.',
      fieldBasePlaceholder: 'https://',
      fieldUser: 'User name',
      fieldPassword: 'Password',
      fieldPasswordHint: 'Stored in this machine\'s credential store; never shown again after saving.',
      fieldPasswordKeep: 'Leave blank to keep the current password',
      save: 'Save and connect',
      saving: 'Connecting…',
      test: 'Test connection',
      testing: 'Connecting…',
      forget: 'Clear this machine\'s account',
      forgetting: 'Clearing…',
      retry: 'Retry',
      loading: 'Loading…',
      sessionTitle: 'Session',
      sessionNone: 'No session yet',
      sessionLive: 'Connected, using car {car}',
      sessionExpires: 'Valid until',
      sessionHint: 'The login is kept and refreshed in the background, so it normally happens once.',
      statusOk: 'Connected. The models are ready to use.',
      modelsHint: 'Pick a Gemini-Web model in the chat model selector to start.',
      errBaseRequired: 'Enter the site address',
      errBaseInvalid: 'The site address must start with http:// or https://',
      errUserRequired: 'Enter the user name',
      errPasswordRequired: 'Enter the password',
      errLoginFailed: 'Could not connect: {reason}',
      errLoginFailedBare: 'Could not connect',
      errNotConfigured: 'Fill in the whole account first',
      errNoCredentials: 'No credential store is available on this machine, so the account cannot be read or saved',
      errNetwork: 'Cannot reach the local service',
      errTimeout: 'Timed out, please try again',
      errForbidden: 'The local service refused the request',
      errGeneric: 'Something went wrong, please try again',
    }

    /** Host error code → locale key. Anything unmapped uses the generic line. */
    const ERROR_KEY = {
      'base-required': 'errBaseRequired',
      'base-invalid': 'errBaseInvalid',
      'user-token-required': 'errUserRequired',
      'password-required': 'errPasswordRequired',
      'login-failed': 'errLoginFailedBare',
      'not-configured': 'errNotConfigured',
      'no-credentials': 'errNoCredentials',
      network: 'errNetwork',
      timeout: 'errTimeout',
      forbidden: 'errForbidden',
      unauthorized: 'errForbidden',
    }

    /** Which form field a Host error names, so it can be marked. */
    const FIELD_OF_CODE = {
      'base-required': 'base',
      'base-invalid': 'base',
      'user-token-required': 'userToken',
      'password-required': 'password',
    }

    /** Longest upstream failure sentence the page echoes back. */
    const REASON_MAX_CHARS = 200

    const CSS = `
.gmw-page { display: flex; flex-direction: column; gap: 10px; width: 100%; max-width: 760px; color: var(--dsw-alias-label-primary); }
.gmw-title { margin: 0; font-size: 18px; line-height: 26px; font-weight: 600; }
.gmw-intro { margin: 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-secondary); }
.gmw-card {
  display: flex; flex-direction: column; gap: 12px;
  padding: 12px 14px 14px;
  border: 0.5px solid var(--dsw-alias-settings-card-stroke);
  border-radius: var(--dsw-radius-xl);
  background: var(--dsw-alias-settings-card-fill);
}
.gmw-cardTitle { font-size: 13px; line-height: 20px; font-weight: 600; }
.gmw-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.gmw-label { font-size: 13px; line-height: 20px; font-weight: 500; }
.gmw-input {
  box-sizing: border-box; width: 100%;
  height: 32px; padding: 0 10px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-size: 13px; line-height: 30px;
  font-family: inherit;
}
.gmw-input::placeholder { color: var(--dsw-alias-label-tertiary); }
.gmw-input:focus {
  outline: none;
  border-color: var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
}
.gmw-input[aria-invalid="true"] { border-color: var(--dsw-alias-state-error-primary); box-shadow: none; }
.gmw-input:disabled { color: var(--dsw-alias-label-tertiary); cursor: default; }
.gmw-hint { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.gmw-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.gmw-btn {
  display: inline-flex; align-items: center; justify-content: center;
  height: 28px; padding: 0 12px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-size: 13px; line-height: 26px;
  font-family: inherit; cursor: pointer;
}
.gmw-btn:disabled { opacity: 0.4; cursor: default; }
@media (hover: hover) { .gmw-btn:not(:disabled):hover { background: var(--dsw-alias-interactive-bg-hover); } }
.gmw-btn:focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
.gmw-btnPrimary {
  border-color: transparent;
  background: var(--dsw-alias-button-primary-fill);
  /* The label on a filled primary button; --dsw-alias-button-primary-label does
     not exist, which rendered this button as an unreadable white-on-white. */
  color: var(--dsw-alias-label-primary-foreground);
  font-weight: 500;
}
@media (hover: hover) { .gmw-btnPrimary:not(:disabled):hover { background: var(--dsw-alias-button-primary-hover); } }
.gmw-btnGhost { border-color: transparent; color: var(--dsw-alias-label-secondary); }
.gmw-ok { margin: 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-state-success-primary); }
.gmw-error { margin: 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-state-error-primary); }
.gmw-row { display: flex; align-items: baseline; gap: 8px; font-size: 13px; line-height: 20px; }
.gmw-rowLabel { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
.gmw-rowVal { font-variant-numeric: tabular-nums; }
.gmw-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-alias-label-tertiary); flex: none; }
.gmw-dot[data-live="true"] { background: var(--dsw-alias-state-success-primary); }
`

    /**
     * Call the Host route.
     *
     * A non-2xx answer carries the Host's own verdict in its body, and that
     * outranks anything inferred from the status, so the body is read first.
     * @param {Record<string, unknown>} body - operation and its input.
     * @param {AbortSignal} [outer] - cancellation from the page unmounting.
     * @returns {Promise<Record<string, any>>} the parsed answer.
     */
    async function callHost(body, outer) {
      const timeout = AbortSignal.timeout(CALL_TIMEOUT_MS)
      const signal = outer === undefined
        ? timeout
        : typeof AbortSignal.any === 'function' ? AbortSignal.any([outer, timeout]) : outer
      let response
      try {
        response = await fetch(ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(body),
          signal,
        })
      } catch (error) {
        const name = error?.name
        if (name === 'TimeoutError' || name === 'AbortError') {
          return { ok: false, error: outer?.aborted === true ? 'cancelled' : 'timeout' }
        }
        return { ok: false, error: 'network' }
      }
      let parsed
      try {
        parsed = await response.json()
      } catch {
        if (response.status === 503) return { ok: false, error: 'no-credentials' }
        if (response.status === 401 || response.status === 403) return { ok: false, error: 'forbidden' }
        return { ok: false, error: 'network' }
      }
      if (parsed === null || typeof parsed !== 'object') return { ok: false, error: 'network' }
      return parsed
    }

    /** Only the fields the page renders are kept; a Host must not fill the page with state. */
    const pickState = (body) => ({
      base: typeof body.base === 'string' ? body.base : '',
      userToken: typeof body.userToken === 'string' ? body.userToken : '',
      hasPassword: body.hasPassword === true,
      configured: body.configured === true,
      session: body.session !== null && typeof body.session === 'object' ? body.session : { live: false },
    })

    /** One labelled text field. */
    function Field({ id, label, hint, error, ...input }) {
      const hintId = hint === undefined ? undefined : `${id}-hint`
      const errorId = error === undefined ? undefined : `${id}-error`
      return h('div', { className: 'gmw-field' },
        h('label', { className: 'gmw-label', htmlFor: id }, label),
        h('input', {
          id,
          className: 'gmw-input',
          'aria-invalid': error === undefined ? undefined : 'true',
          'aria-describedby': [hintId, errorId].filter(Boolean).join(' ') || undefined,
          ...input,
        }),
        error === undefined ? null : h('p', { className: 'gmw-error', id: errorId, role: 'alert' }, error),
        hint === undefined ? null : h('p', { className: 'gmw-hint', id: hintId }, hint),
      )
    }

    /** The session card: whether a login is held and until when. */
    function SessionCard({ t, state }) {
      const session = state?.session
      // A held session that has already passed its expiry is not live, whatever
      // the Host said when the page last read it.
      const live = session?.live === true && !(typeof session.expires === 'number' && session.expires <= Date.now())
      return h('div', { className: 'gmw-card' },
        h('div', { className: 'gmw-cardTitle' }, t('sessionTitle')),
        h('div', { className: 'gmw-row' },
          h('span', { className: 'gmw-dot', 'data-live': String(live) }),
          h('span', null, live
            ? t('sessionLive').replace('{car}', session.car ?? '—')
            : t('sessionNone')),
        ),
        live && typeof session.expires === 'number'
          ? h('div', { className: 'gmw-row' },
              h('span', { className: 'gmw-rowLabel' }, t('sessionExpires')),
              h('span', { className: 'gmw-rowVal' }, new Date(session.expires).toLocaleString()),
            )
          : null,
        h('p', { className: 'gmw-hint' }, t('sessionHint')),
      )
    }

    /**
     * The page.
     *
     * The password field starts empty and is only sent when the user types one:
     * the Host keeps the stored secret on a blank, so editing the address alone
     * cannot silently clear the password.
     */
    function GeminiWebPage({ t }) {
      const [state, setState] = React.useState(undefined)
      const [base, setBase] = React.useState('')
      const [userToken, setUserToken] = React.useState('')
      const [password, setPassword] = React.useState('')
      const [busy, setBusy] = React.useState(undefined)
      const [error, setError] = React.useState(undefined)
      const [notice, setNotice] = React.useState(undefined)
      const [loadFailure, setLoadFailure] = React.useState(undefined)
      // A ref, not the `busy` state: two clicks land in the same tick, before any
      // re-render can disable the button, and each would start a full login.
      const busyRef = React.useRef(false)
      const loadRef = React.useRef(undefined)
      const aliveRef = React.useRef(true)

      /** Put the Host's answer on the page. */
      const adopt = React.useCallback((body) => {
        if (body?.ok !== true) return false
        setState(pickState(body))
        setBase(typeof body.base === 'string' ? body.base : '')
        setUserToken(typeof body.userToken === 'string' ? body.userToken : '')
        setPassword('')
        return true
      }, [])

      /** Re-read the Host's view of this machine. */
      const load = React.useCallback(async () => {
        loadRef.current?.abort()
        const controller = new AbortController()
        loadRef.current = controller
        const body = await callHost({ op: 'read' }, controller.signal)
        if (!aliveRef.current || body.error === 'cancelled') return
        if (body.ok !== true) {
          setLoadFailure(body.error ?? 'network')
          return
        }
        setLoadFailure(undefined)
        adopt(body)
      }, [adopt])

      React.useEffect(() => {
        aliveRef.current = true
        void load()
        // Coming back to the tab is when a background refresh or an expiry has
        // most likely happened; re-reading is one cheap request.
        const onVisible = () => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          if (busyRef.current) return
          void load()
        }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
        return () => {
          aliveRef.current = false
          loadRef.current?.abort()
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
        }
      }, [load])

      /** Run one Host operation with the shared busy/error handling. */
      const run = async (operation, payload, onOk) => {
        if (busyRef.current) return
        busyRef.current = true
        setBusy(operation)
        setError(undefined)
        setNotice(undefined)
        try {
          const body = await callHost({ op: operation, ...payload })
          if (!aliveRef.current) return
          if (body.ok !== true) {
            // The Host persists the account and drops the session before it tries
            // to log in, so a failed save still changes this machine's state. Its
            // answer carries that state; dropping it left the page showing a green
            // "connected" session and an unreachable "test" button.
            if (typeof body.configured === 'boolean') {
              setState(pickState(body))
              setPassword('')
            }
            setError(body)
            return
          }
          adopt(body)
          onOk?.()
        } finally {
          busyRef.current = false
          if (aliveRef.current) setBusy(undefined)
        }
      }

      const submit = (event) => {
        event.preventDefault()
        // The Host validates too; this only saves a round trip on the obvious,
        // in the same order the Host reports them.
        if (base.trim().length === 0) { setError({ error: 'base-required', field: 'base' }); return }
        if (!/^https?:\/\//i.test(base.trim())) { setError({ error: 'base-invalid', field: 'base' }); return }
        if (userToken.trim().length === 0) { setError({ error: 'user-token-required', field: 'userToken' }); return }
        if (password.length === 0 && state?.hasPassword !== true) { setError({ error: 'password-required', field: 'password' }); return }
        void run('save', { base, userToken, password }, () => setNotice('statusOk'))
      }

      const errorText = (body) => {
        if (body === undefined) return undefined
        const key = ERROR_KEY[body.error]
        // The Host's own sentence carries the site's reason (a wrong password,
        // a refused car), which is far more useful than a generic line.
        if (body.error === 'login-failed' && typeof body.message === 'string') {
          const reason = body.message.replace(/\s+/g, ' ').trim().slice(0, REASON_MAX_CHARS)
          if (reason.length > 0) return t('errLoginFailed').replace('{reason}', reason)
        }
        return key === undefined ? t('errGeneric') : t(key)
      }
      const fieldError = (field) => (error !== undefined && FIELD_OF_CODE[error.error] === field ? errorText(error) : undefined)
      const formError = error === undefined || FIELD_OF_CODE[error.error] !== undefined ? undefined : errorText(error)

      if (loadFailure !== undefined) {
        return h('div', { className: 'gmw-page' },
          h('h1', { className: 'gmw-title' }, t('title')),
          h('p', { className: 'gmw-error', role: 'alert' }, t(ERROR_KEY[loadFailure] ?? 'errGeneric')),
          h('div', { className: 'gmw-actions' }, h('button', {
            type: 'button', className: 'gmw-btn', onClick: () => { setLoadFailure(undefined); void load() },
          }, t('retry'))),
        )
      }
      if (state === undefined) {
        return h('div', { className: 'gmw-page' },
          h('h1', { className: 'gmw-title' }, t('title')),
          h('p', { className: 'gmw-hint', role: 'status' }, t('loading')),
        )
      }

      const configured = state.configured === true
      return h('div', { className: 'gmw-page' },
        h('h1', { className: 'gmw-title' }, t('title')),
        h('p', { className: 'gmw-intro' }, t('intro')),
        // Native URL validation would fire its own untranslated bubble before the
        // page's own messages could, so the form is validated here instead.
        h('form', { className: 'gmw-card', onSubmit: submit, noValidate: true },
          h('div', { className: 'gmw-cardTitle' }, t('accountTitle')),
          h(Field, {
            id: 'gmw-base', label: t('fieldBase'), hint: t('fieldBaseHint'),
            error: fieldError('base'), type: 'url', value: base, disabled: busy !== undefined,
            placeholder: t('fieldBasePlaceholder'),
            autoComplete: 'off', spellCheck: false,
            onChange: (event) => setBase(event.target.value),
          }),
          h(Field, {
            id: 'gmw-user', label: t('fieldUser'),
            error: fieldError('userToken'), type: 'text', value: userToken, disabled: busy !== undefined,
            autoComplete: 'username', spellCheck: false,
            onChange: (event) => setUserToken(event.target.value),
          }),
          h(Field, {
            id: 'gmw-password', label: t('fieldPassword'),
            hint: state.hasPassword === true ? t('fieldPasswordKeep') : t('fieldPasswordHint'),
            error: fieldError('password'), type: 'password', value: password, disabled: busy !== undefined,
            autoComplete: 'current-password',
            placeholder: state.hasPassword === true ? '••••••••' : undefined,
            onChange: (event) => setPassword(event.target.value),
          }),
          formError === undefined ? null : h('p', { className: 'gmw-error', role: 'alert' }, formError),
          notice === undefined ? null : h('p', { className: 'gmw-ok', role: 'status' }, t(notice)),
          h('div', { className: 'gmw-actions' },
            h('button', {
              type: 'submit', className: 'gmw-btn gmw-btnPrimary', disabled: busy !== undefined,
            }, busy === 'save' ? t('saving') : t('save')),
            h('button', {
              type: 'button', className: 'gmw-btn', disabled: busy !== undefined || !configured,
              onClick: () => void run('test', {}, () => setNotice('statusOk')),
            }, busy === 'test' ? t('testing') : t('test')),
            configured
              ? h('button', {
                  type: 'button', className: 'gmw-btn gmw-btnGhost', disabled: busy !== undefined,
                  onClick: () => void run('forget', {}),
                }, busy === 'forget' ? t('forgetting') : t('forget'))
              : null,
          ),
        ),
        h(SessionCard, { t, state }),
        h('p', { className: 'gmw-hint' }, t('modelsHint')),
      )
    }

    /**
     * This bundle's configuration page, on its own card in the Plugins panel.
     *
     * `plugins.bundle.config` is the slot the plugin manager owns for exactly
     * this: it is keyed by package name, sits under the description inside a
     * ready-made `data-plugin-config` container, and marks the bundle as one that
     * has configuration. The page draws no container of its own because the slot
     * already supplies one.
     */
    function PluginSettingsSection({ t }) {
      return h(GeminiWebPage, { t })
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(
          () => ctx.locale.register(NS, { zh, en }),
          'dsh-gemini-web: dictionaries',
        )
        const t = ctx.locale.bind(NS)
        ctx.effect(() => {
          const style = document.createElement('style')
          style.setAttribute('data-plugin', SECTION_ID)
          style.textContent = CSS
          ;(document.head || document.documentElement).appendChild(style)
          return () => { style.remove() }
        }, 'dsh-gemini-web: styles')
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: PACKAGE_NAME,
          locale: NS,
          inject: () => ({ t }),
        }, PluginSettingsSection))
      },
    }
  },
})
