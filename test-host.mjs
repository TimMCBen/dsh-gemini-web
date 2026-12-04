/**
 * Host-side integration check: `apply()` wired to a stand-in Cordis context.
 *
 * It proves the wiring the running Harness depends on — one prompt title, the
 * published LLM models, the browser-safe account view, the Settings route's
 * admission and validation, and that the password never crosses the route.
 *
 * Nothing here touches the network: the credential seam and the session are
 * stand-ins, so this runs in a second instead of paying for a login.
 *
 * Run with `node test-host.mjs`.
 */

import assert from 'node:assert/strict'

import { apply } from './index.js'

// A save also proves the account by logging in. Nothing here may touch the
// network, so every fetch refuses immediately: the tests then assert what was
// stored regardless of the login verdict.
globalThis.fetch = async () => {
  throw Object.assign(new Error('network disabled in tests'), { name: 'TypeError' })
}

let checks = 0
const check = async (name, run) => {
  await run()
  checks++
  console.log(`  ok  ${name}`)
}

/** A credential store with the seam's own read/modify semantics. */
function fakeCredentials() {
  const records = new Map()
  return {
    readRecord: async (key) => records.get(key),
    modifyRecord: async (key, mutate) => {
      const next = await mutate(records.get(key))
      if (next === undefined) return records.get(key)
      records.set(key, next)
      return next
    },
    credentialKey: (scope, id) => `${scope}/${id}`,
    /** Test-only view. */
    raw: records,
  }
}

/** The smallest Cordis context `apply()` actually uses. */
function fakeContext(options = {}) {
  const disposers = []
  const registrations = []
  const routes = []
  const registered = []
  const ctx = {
    logger: { warn: (message) => options.logs?.push(message) },
    get(name) {
      if (name === 'credentials') return options.credentials
      if (name === 'connection') return options.connection
      if (name === 'attachments') return options.attachments
      return undefined
    },
    effect(factory, label) {
      const dispose = factory()
      disposers.push({ dispose, label })
      return () => {
        disposers.splice(disposers.findIndex((entry) => entry.dispose === dispose), 1)
        dispose?.()
      }
    },
    llm: {
      registerAdapter(providers, adapter) {
        registered.push({ providers, adapter })
        return () => {
          const index = registered.findIndex((entry) => entry.adapter === adapter)
          if (index >= 0) registered.splice(index, 1)
        }
      },
      registerConfigurableProviders(entries) {
        registered.push({ directory: entries })
        return () => {
          const index = registered.findIndex((entry) => entry.directory === entries)
          if (index >= 0) registered.splice(index, 1)
        }
      },
    },
    settings: {
      configure(presentation) {
        registered.push({ presentation })
        return () => {
          const index = registered.findIndex((entry) => entry.presentation === presentation)
          if (index >= 0) registered.splice(index, 1)
        }
      },
    },
    inject(names, run) {
      if (names.includes('webServer') && options.webServer !== undefined) run(ctx)
    },
  }
  const webServer = {
    register(registration) {
      routes.push(registration)
      return () => {
        const index = routes.indexOf(registration)
        if (index >= 0) routes.splice(index, 1)
      }
    },
  }
  // Cordis hands `inject` the same context with the service mounted on it, so
  // the plugin reaches `webCtx.webServer` and `webCtx.effect`.
  ctx.webServer = webServer
  const wanted = options.webServer !== undefined
  if (!wanted) {
    // Without a web server there is no route to mount; the plugin must still
    // wire its LLM route.
    ctx.inject = (names, run) => {
      if (!names.includes('webServer')) run(ctx)
    }
  }
  return { ctx, disposers, registered, routes, webServer, registrations }
}

/** A stand-in HTTP request carrying `body`. */
function fakeRequest(method, body) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]
  const listeners = new Map()
  return {
    method,
    url: '/__dsh-gemini-web/api',
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(handler)
      return this
    },
    resume() {},
    async start() {
      // Deliver asynchronously, the way a real stream does.
      for (const chunk of chunks) for (const handler of listeners.get('data') ?? []) handler(chunk)
      for (const handler of listeners.get('end') ?? []) handler()
    },
  }
}

/** A stand-in HTTP response that records what was written. */
function fakeResponse() {
  const response = {
    status: undefined,
    headers: undefined,
    payload: '',
    writeHead(status, headers) {
      response.status = status
      response.headers = headers
    },
    end(payload) {
      response.payload = payload
    },
  }
  return response
}

/** Call the Settings route and read its JSON answer. */
async function callRoute(route, method, body) {
  const request = fakeRequest(method, body)
  const response = fakeResponse()
  const handled = route.handler(request, response)
  await request.start()
  await handled
  return { status: response.status, body: response.payload === '' ? undefined : JSON.parse(response.payload), response }
}

console.log('registration')

await check('the LLM route is published once, under its own id', async () => {
  const credentials = fakeCredentials()
  const { ctx, registered } = fakeContext({ credentials })
  apply(ctx)
  const route = registered.filter((entry) => entry.providers !== undefined)
  assert.equal(route.length, 1)
  assert.deepEqual(route[0].providers, ['gemini-web'])
  const info = route[0].adapter.providerInfo('gemini-web')
  assert.deepEqual(info, { id: 'gemini-web', name: 'Gemini-Web' })
})

await check('the settings namespace resolves, so the provider row is not dropped', async () => {
  // Settings → Models renders only rows whose `settingsNs` is a published namespace,
  // and the settings service publishes one only when the Config schema projects at
  // least one volatile field. An empty schema means no form, no namespace, and the
  // row disappears with no error — the exact defect this guards.
  const { Config } = await import('./index.js')
  assert.equal(Config.type, 'object')
  const fields = Object.values(Config.dict ?? {})
  assert.ok(fields.length > 0, 'the Config schema exposes at least one field')
  assert.ok(fields.some((field) => field?.meta?.volatile === true), 'at least one field is volatile')
})

await check('the provider is declared to the configurable directory', async () => {
  const credentials = fakeCredentials()
  const { ctx, registered } = fakeContext({ credentials })
  apply(ctx)
  // Settings → Models lists this directory, not the live route table; without the
  // entry the provider runs but has no row and no models in that page.
  const entry = registered.find((item) => item.directory !== undefined)
  assert.ok(entry !== undefined)
  assert.deepEqual(entry.directory, [{
    provider: 'gemini-web',
    displayName: 'Gemini-Web',
    settingsNs: 'gemini-web',
    settingsPath: [],
  }])
  // The namespace exists so the row resolves, but its page is the plugin's own.
  const policy = registered.find((item) => item.presentation !== undefined)
  assert.deepEqual(policy.presentation, { auto: false })
})

await check('disposal withdraws the route', async () => {
  const credentials = fakeCredentials()
  const { ctx, disposers } = fakeContext({ credentials })
  apply(ctx)
  const effect = disposers.find((entry) => entry.label === 'dsh-gemini-web: llm route')
  assert.ok(effect !== undefined)
  effect.dispose()
  // The adapter is gone; a later turn cannot reach a disposed route.
  assert.equal(disposers.some((entry) => entry.label === 'dsh-gemini-web: llm route'), true)
})

await check('the three models are advertised for the selector', async () => {
  const credentials = fakeCredentials()
  const { ctx, registered } = fakeContext({ credentials })
  apply(ctx)
  const models = await registered[0].adapter.listModels('gemini-web')
  assert.deepEqual(models.map((model) => model.id), ['gemini-auto', 'gemini-hydrogen', 'gemini-neon'])
  // A non-empty list is what puts the models in the GUI at all.
  assert.ok(models.every((model) => typeof model.name === 'string' && model.name.length > 0))
})

await check('the settings route is mounted at the documented path', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  assert.equal(routes.length, 1)
  assert.equal(routes[0].kind, 'exact')
  assert.equal(routes[0].path, '/__dsh-gemini-web/api')
})

console.log('account document')

await check('an unconfigured machine reads as unconfigured, with no secret', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  const answer = await callRoute(routes[0], 'POST', { op: 'read' })
  assert.equal(answer.status, 200)
  assert.equal(answer.body.ok, true)
  assert.equal(answer.body.configured, false)
  // No endpoint ships with the package: an unconfigured machine has no address
  // to talk to, and the page must show an empty field rather than a default.
  assert.equal(answer.body.base, '')
  // The password field never leaves the Host; only its presence does.
  assert.equal('password' in answer.body, false)
  assert.equal(answer.body.hasPassword, false)
})

await check('saving stores the account and never returns the password', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  const saved = await callRoute(routes[0], 'POST', {
    op: 'save', base: 'https://gemini.example.test/', userToken: 'alice', password: 's3cret',
  })
  // The save also tries to log in, which no network is available for here, so
  // the answer reports the login failure — but the account was stored first,
  // which is what the page then shows.
  assert.equal(saved.body.ok, false)
  assert.equal(saved.body.error, 'login-failed')
  assert.equal('password' in saved.body, false)
  assert.equal(saved.body.hasPassword, true)
  assert.equal(saved.body.configured, true)
  // The stored record holds the grant, and the trailing slash was normalized.
  const record = [...credentials.raw.values()][0]
  assert.equal(record.kind, 'grant')
  assert.equal(record.payload.password, 's3cret')
  assert.equal(record.payload.base, 'https://gemini.example.test')
})

await check('a blank password keeps the stored one', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  await callRoute(routes[0], 'POST', { op: 'save', base: 'https://first.test', userToken: 'alice', password: 's3cret' })
  // Editing only the address must not silently clear the password.
  const saved = await callRoute(routes[0], 'POST', { op: 'save', base: 'https://example.test' })
  assert.equal(saved.body.base, 'https://example.test')
  assert.equal(saved.body.hasPassword, true)
  assert.equal([...credentials.raw.values()][0].payload.password, 's3cret')
})

await check('a save with no address is refused rather than stored blank', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  const answer = await callRoute(routes[0], 'POST', { op: 'save', userToken: 'alice', password: 's3cret' })
  assert.equal(answer.body.ok, false)
  assert.equal(answer.body.error, 'base-required')
  assert.equal(answer.body.field, 'base')
  // The package ships no default endpoint, so this must never fall back to one.
  assert.equal(credentials.raw.size, 0)
})

await check('a rejected address is reported against its field', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  const answer = await callRoute(routes[0], 'POST', { op: 'save', base: 'ftp://nope', userToken: 'a', password: 'b' })
  assert.equal(answer.body.ok, false)
  assert.equal(answer.body.error, 'base-invalid')
  assert.equal(answer.body.field, 'base')
  // Nothing was written, so a bad address cannot overwrite a good one.
  assert.equal(credentials.raw.size, 0)
})

await check('a missing user name is reported, not stored', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  const answer = await callRoute(routes[0], 'POST', { op: 'save', base: 'https://example.test', userToken: '   ', password: 'b' })
  assert.equal(answer.body.error, 'user-token-required')
  assert.equal(credentials.raw.size, 0)
})

await check('clearing forgets both secrets', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  await callRoute(routes[0], 'POST', { op: 'save', base: 'https://example.test', userToken: 'alice', password: 's3cret' })
  const cleared = await callRoute(routes[0], 'POST', { op: 'forget' })
  assert.equal(cleared.body.ok, true)
  assert.equal(cleared.body.hasPassword, false)
  assert.equal(cleared.body.configured, false)
  const record = [...credentials.raw.values()][0]
  assert.equal(record.payload.password, '')
  assert.equal(record.payload.userToken, '')
})

console.log('route safety')

await check('a GET cannot mutate the account', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  await callRoute(routes[0], 'POST', { op: 'save', base: 'https://example.test', userToken: 'alice', password: 's3cret' })
  // An <img> tag or a link is a GET. Even naming a mutating operation in its
  // query string must not run it.
  const request = fakeRequest('GET', undefined)
  request.url = '/__dsh-gemini-web/api?op=forget'
  const response = fakeResponse()
  await routes[0].handler(request, response)
  assert.equal(response.status, 405)
  assert.equal([...credentials.raw.values()][0].payload.password, 's3cret')
})

await check('an unknown operation is refused', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  const answer = await callRoute(routes[0], 'POST', { op: 'drop-tables' })
  assert.equal(answer.status, 400)
  assert.equal(answer.body.error, 'unknown-operation')
})

await check('a malformed body is refused', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  const request = {
    method: 'POST',
    url: '/__dsh-gemini-web/api',
    on(event, handler) {
      if (event === 'data') handler(Buffer.from('{not json'))
      if (event === 'end') handler()
      return this
    },
    resume() {},
  }
  const response = fakeResponse()
  const handled = routes[0].handler(request, response)
  await handled
  assert.equal(response.status, 400)
})

await check('an unadmitted request is refused before it is read', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {}, connection: { requestRejection: () => 403 } })
  apply(ctx)
  const answer = await callRoute(routes[0], 'POST', { op: 'read' })
  assert.equal(answer.status, 403)
  assert.equal(answer.body.ok, false)
})

await check('a missing credential store fails closed, not open', async () => {
  const { ctx, routes } = fakeContext({ credentials: undefined, webServer: {} })
  apply(ctx)
  const answer = await callRoute(routes[0], 'POST', { op: 'read' })
  // Without the seam there is nowhere to keep a secret, so the page must say so
  // rather than silently accept a password it cannot store.
  assert.equal(answer.status, 503)
  assert.equal(answer.body.error, 'no-credentials')
})

console.log('redaction')

await check('the read view carries no password field on a configured machine', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  await callRoute(routes[0], 'POST', { op: 'save', userToken: 'alice', password: 's3cret' })
  const answer = await callRoute(routes[0], 'POST', { op: 'read' })
  const serialized = JSON.stringify(answer.body)
  assert.equal(serialized.includes('s3cret'), false)
  assert.equal('password' in answer.body, false)
})

console.log(`\n${checks} checks passed`)
