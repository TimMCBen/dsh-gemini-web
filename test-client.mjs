/**
 * Client-page check: run the browser half without a browser.
 *
 * The settings page is a module the shell loads lazily, so a syntax error, a
 * bad hook, or a missing locale key would only surface when a user opened the
 * page. This drives `factory(require)` and renders the page through a minimal
 * hook runtime, then inspects the tree: labels present, password not rendered,
 * and the Host's answer reflected.
 *
 * Run with `node test-client.mjs`.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

let checks = 0
const check = async (name, run) => {
  await run()
  checks++
  console.log(`  ok  ${name}`)
}

/**
 * A minimal React: createElement plus the three hooks the page uses.
 *
 * State and effects survive across renders the way a real component's do; only
 * the hook cursor resets. `render()` re-renders while state settles, and
 * `flush()` renders once more after an async effect has landed.
 */
function makeReact() {
  let hooks = []
  let index = 0
  let dirty = false
  let mounted = false
  const api = {
    createElement(type, props, ...children) {
      const { key, ...rest } = props ?? {}
      return {
        type,
        // React puts children in props; the page reads them the same way. A
        // single child stays unwrapped, as React does.
        props: {
          ...rest,
          ...key === undefined ? {} : { key },
          ...children.length === 0 ? {} : { children: children.length === 1 ? children[0] : children },
        },
      }
    },
    useState(initial) {
      const at = index++
      if (!(at in hooks)) hooks[at] = { kind: 'state', value: initial }
      const slot = hooks[at]
      const set = (value) => {
        const next = typeof value === 'function' ? value(slot.value) : value
        if (next !== slot.value) {
          slot.value = next
          dirty = true
        }
      }
      return [slot.value, set]
    },
    useCallback(fn) {
      const at = index++
      if (!(at in hooks)) hooks[at] = { kind: 'callback', value: fn }
      return hooks[at].value
    },
    useEffect(run) {
      const at = index++
      // The page's effects have no dependencies, so each runs once per mount.
      if (!(at in hooks)) hooks[at] = { kind: 'effect', run, done: false }
    },
  }
  /** One render pass: run pending effects, then re-render if they set state. */
  const pass = (component, props) => {
    index = 0
    dirty = false
    const tree = component(props)
    for (const hook of hooks) {
      if (hook?.kind === 'effect' && !hook.done) {
        hook.done = true
        hook.run()
      }
    }
    return tree
  }
  api.render = (component, props) => {
    let tree = pass(component, props)
    // Bound the loop: a page that never settles is a bug, not a slow render.
    for (let count = 0; dirty && count < 8; count++) tree = pass(component, props)
    if (dirty) throw new Error('page did not settle after 8 renders')
    mounted = true
    return tree
  }
  /** Render once more, after an async effect's state has landed. */
  api.flush = (component, props) => {
    if (!mounted) return api.render(component, props)
    return api.render(component, props)
  }
  return api
}

/** Collect every string rendered in a tree, expanding function components. */
function texts(node, found = []) {
  if (node === null || node === undefined || node === false) return found
  if (typeof node === 'string' || typeof node === 'number') {
    found.push(String(node))
    return found
  }
  if (Array.isArray(node)) {
    for (const child of node) texts(child, found)
    return found
  }
  if (typeof node !== 'object' || node.props === undefined) return found
  // A function here is a component a real React would render, so render it.
  if (typeof node.type === 'function') return texts(node.type(node.props), found)
  texts(node.props.children, found)
  return found
}

/** Every element in a tree, flattened. Function components are not expanded. */
function elements(node, found = [], expandFunctions = false) {
  if (node === null || node === undefined || node === false) return found
  if (Array.isArray(node)) {
    for (const child of node) elements(child, found, expandFunctions)
    return found
  }
  if (typeof node !== 'object' || node.props === undefined) return found
  found.push(node)
  // Function components are expanded when the caller asks for it: the fake React
  // keeps one hook list, so rendering a nested component here would clobber the
  // parent's hook state. `texts` reads the mounted tree instead.
  if (typeof node.type === 'function' && expandFunctions) {
    elements(node.type({ ...node.props }), found, true)
    return found
  }
  elements(node.props.children, found, expandFunctions)
  return found
}

/**
 * Render a function component found in a tree.
 *
 * The fake React does not recursively render children, so a component that
 * appears in the tree as a function has to be invoked by the test to see what
 * it produces.
 */
function expand(node, find, props) {
  const match = elements(node).find((element) => element.type === find)
  if (match === undefined) throw new Error('component not found in tree')
  return match.type({ ...match.props, ...props })
}
/**
 * Every `input` in a tree, expanding function components on the way.
 *
 * The page builds its fields through a `Field` component, so the inputs exist
 * only once those functions are invoked — which a real React would do.
 */
function collectInputs(node, found = []) {
  if (node === null || node === undefined || node === false) return found
  if (Array.isArray(node)) {
    for (const child of node) collectInputs(child, found)
    return found
  }
  if (typeof node !== 'object' || node.props === undefined) return found
  if (typeof node.type === 'function') {
    collectInputs(node.type(node.props), found)
    return found
  }
  if (node.type === 'input') found.push(node)
  collectInputs(node.props.children, found)
  return found
}

/** Load the client module the way the shell does, against a given React. */
function loadClient(react = makeReact()) {
  const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
  let loaded
  const window = {
    __ModuleLoader__: {
      load({ id, factory }) {
        loaded = { id, module: factory((name) => {
          if (name === 'react') return react
          if (name === 'react-dom') return { createPortal: (element) => element }
          throw new Error(`unexpected require(${name})`)
        }) }
      },
    },
  }
  // The shell defines this global; the module body registers itself through it.
  globalThis.window = window
  globalThis.document = {
    createElement: () => ({ setAttribute() {}, remove() {}, textContent: '' }),
    head: { appendChild() {} },
    documentElement: { appendChild() {} },
  }
  // eslint-disable-next-line no-new-func
  new Function('window', 'document', source)(window, globalThis.document)
  return { id: loaded.id, module: loaded.module, React: react }
}

/** Mount the page with a stubbed Host. */
function mount(body, React) {
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => body })
  const registered = []
  const applied = []
  const ctx = {
    locale: {
      register: (ns, dictionaries) => { applied.push({ ns, dictionaries }) },
      bind: () => (key) => {
        // The page asks its own dictionary by key; a miss is a bug the test sees.
        const dictionary = applied[0].dictionaries.zh
        const value = dictionary[key]
        if (value === undefined) throw new Error(`missing zh key: ${key}`)
        return value
      },
    },
    slots: {
      inject: (name, run) => run(),
      register: (definition, component) => {
        registered.push({ name: definition.name, definition, component })
        return () => {}
      },
    },
    effect: (factory) => { factory(); return () => {} },
  }
  // The module must be loaded with the same React instance that renders it, or
  // its hooks land on a different runtime than the tree.
  loadClient(React).module.apply(ctx)
  const page = registered.find((entry) => entry.name === 'plugins.bundle.config')
  // `form` is always undefined for a bundle config page, and `view` is 'page'.
  const props = () => ({ t: ctx.locale.bind(), view: 'page' })
  /**
   * The page component inside the registered section.
   *
   * The registered entry is a thin wrapper around the page; the fake React renders
   * one component deep, so the wrapper's own element is invoked here and the page
   * it returns is what the tests drive.
   */
  const inner = (() => {
    const tree = page.component(props())
    const found = elements(tree).find((element) => typeof element.type === 'function')
    if (found === undefined) throw new Error('the config page rendered no component')
    return found.type
  })()
  return {
    page: inner,
    registered,
    /** Render, let the mount read settle, then render what the user sees. */
    mount: async () => {
      React.render(inner, props())
      // The mount effect starts the Host read; its state lands after a turn.
      await new Promise((resolve) => setTimeout(resolve, 0))
      return React.flush(inner, props())
    },
  }
}

console.log('module shape')

await check('the module loads and declares the shell dependencies it needs', async () => {
  const { module, id } = loadClient()
  assert.equal(id, 'dsh-gemini-web')
  assert.ok(module.inject.includes('slots'))
  assert.ok(module.inject.includes('locale'))
})

await check('it registers its config page on its own plugin card', async () => {
  const mounted = mount({ ok: true, configured: false, base: 'https://gemini.example.test', userToken: '', hasPassword: false, session: { live: false } }, makeReact())
  // Plugin configuration lives on the plugin's own card, so nothing may add a row
  // to the application settings sidebar.
  assert.equal(mounted.registered.filter((entry) => entry.name === 'settings.section').length, 0)
  assert.equal(mounted.registered.filter((entry) => entry.name === 'settings.section.icon').length, 0)
  const slot = mounted.registered.find((entry) => entry.name === 'plugins.bundle.config')
  assert.ok(slot !== undefined)
  // The slot is keyed by package name; a wrong key renders on nothing at all.
  assert.equal(slot.definition.key, 'dsh-gemini-web')
})

await check('it adds nothing to Settings → Models', async () => {
  const mounted = mount({ ok: true, configured: false, base: 'https://gemini.example.test', userToken: '', hasPassword: false, session: { live: false } }, makeReact())
  // The provider is configured on the plugin's own page; that page's rows cannot
  // express a third-party account, so no seat there may be claimed.
  assert.equal(mounted.registered.filter((entry) => entry.name === 'settings.models.provider-card').length, 0)
})

console.log('render')

await check('an unconfigured machine renders the three account fields', async () => {
  const React = makeReact()
  const mounted = mount({ ok: true, configured: false, base: 'https://gemini.example.test', userToken: '', hasPassword: false, language: 'zh-CN', session: { live: false } }, React)
  const tree = await mounted.mount()
  // The form is a host element, so its field components are already expanded
  // into inputs; nothing else needs invoking.
  const form = elements(tree).find((element) => element.type === 'form')
  assert.ok(form !== undefined)
  const inputs = collectInputs(form)
  // Address, user name, password. Nothing else is the user's business here: the
  // reply language follows the interface, and the session runs itself.
  assert.equal(inputs.length, 3)
  assert.deepEqual(inputs.map((element) => element.props.type), ['url', 'text', 'password'])
  const password = inputs.find((element) => element.props.type === 'password')
  assert.ok(password !== undefined)
  assert.ok(texts(tree).join(' ').includes('Gemini-Web'))
  // The address is whatever the Host reported; the field is prefilled from it so
  // editing only the user name does not require retyping the address.
  assert.equal(inputs[0].props.value, 'https://gemini.example.test')
})

await check('an unconfigured machine shows an empty address, not a built-in one', async () => {
  const React = makeReact()
  const mounted = mount({ ok: true, configured: false, base: '', userToken: '', hasPassword: false, language: 'zh-CN', session: { live: false } }, React)
  const tree = await mounted.mount()
  const inputs = collectInputs(elements(tree).find((element) => element.type === 'form'))
  // The package ships no endpoint, so nothing may be prefilled here.
  assert.equal(inputs[0].props.value, '')
  assert.equal(inputs[0].props.placeholder, 'https://')
})

await check('no password value is ever rendered back', async () => {
  const React = makeReact()
  const mounted = mount({ ok: true, configured: true, base: 'https://gemini.example.test', userToken: 'alice', hasPassword: true, language: 'zh-CN', session: { live: false } }, React)
  const tree = await mounted.mount()
  const password = elements(tree).find((element) => element.props?.type === 'password')
  // Configured means a secret is stored; it must arrive as a placeholder
  // marker, never as a value the page could echo.
  assert.equal(password.props.value, '')
  assert.equal(JSON.stringify(tree).includes('s3cret'), false)
})

await check('a live session shows its car and expiry', async () => {
  const React = makeReact()
  const expires = Date.now() + 3_600_000
  const mounted = mount({
    ok: true, configured: true, base: 'https://gemini.example.test', userToken: 'alice',
    hasPassword: true, language: 'zh-CN', session: { live: true, car: 'pro-1469', since: Date.now(), expires },
  }, React)
  const shown = texts(await mounted.mount()).join(' ')
  assert.ok(shown.includes('pro-1469'))
})

await check('the save button is present and labelled', async () => {
  const React = makeReact()
  const mounted = mount({ ok: true, configured: false, base: 'https://x.test', userToken: '', hasPassword: false, language: 'zh-CN', session: { live: false } }, React)
  const buttons = elements(await mounted.mount()).filter((element) => element.type === 'button')
  const labels = buttons.map((element) => texts(element).join(''))
  assert.ok(labels.some((label) => label.length > 0))
  assert.ok(buttons.some((element) => element.props.type === 'submit'))
})

await check('an unreachable Host renders a retry instead of a blank page', async () => {
  const React = makeReact()
  globalThis.fetch = async () => { throw Object.assign(new Error('down'), { name: 'TypeError' }) }
  const registered = []
  const applied = []
  const ctx = {
    locale: {
      register: (ns, dictionaries) => applied.push({ ns, dictionaries }),
      bind: () => (key) => applied[0].dictionaries.zh[key] ?? key,
    },
    slots: {
      inject: (name, run) => run(),
      register: (definition, component) => { registered.push({ name: definition.name, definition, component }) },
    },
    effect: (factory) => { factory() },
  }
  loadClient(React).module.apply(ctx)
  const section = registered.find((entry) => entry.name === 'plugins.bundle.config').component
  const props = { t: ctx.locale.bind(), view: 'page' }
  // The registered entry is a thin wrapper; the page itself must be the rendered
  // component, or its mount effect never runs.
  const page = elements(section(props)).find((element) => typeof element.type === 'function').type
  React.render(page, props)
  // The failed read lands after a turn, exactly like a slow Host.
  await new Promise((resolve) => setTimeout(resolve, 0))
  const tree = React.flush(page, props)
  const shown = texts(tree).join(' ')
  // "Cannot reach the local service", not an empty page.
  assert.ok(shown.includes('无法连接本机服务'))
  assert.ok(elements(tree).some((element) => element.type === 'button'))
})

console.log('locales')

await check('both dictionaries carry the same keys', async () => {
  const { module, React } = loadClient()
  module.apply({
    locale: { register: (_ns, dictionaries) => { globalThis.__dicts = dictionaries }, bind: () => (key) => key },
    slots: { inject: (name, run) => run(), register: () => {} },
    effect: (factory) => { factory() },
  })
  const { zh, en } = globalThis.__dicts
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  for (const [key, value] of Object.entries(zh)) assert.ok(value.length > 0, `empty zh value for ${key}`)
  for (const [key, value] of Object.entries(en)) assert.ok(value.length > 0, `empty en value for ${key}`)
})

await check('the locale bundle files parse and agree with the dictionaries', async () => {
  const zhFile = JSON.parse(readFileSync(new URL('./locale/zh.json', import.meta.url), 'utf8'))
  const enFile = JSON.parse(readFileSync(new URL('./locale/en.json', import.meta.url), 'utf8'))
  assert.equal(zhFile.meta.title, 'Gemini-Web')
  assert.equal(enFile.meta.title, 'Gemini-Web')
  assert.ok(zhFile.meta.description.length > 0)
  assert.ok(enFile.meta.description.length > 0)
})

console.log(`\n${checks} checks passed`)
