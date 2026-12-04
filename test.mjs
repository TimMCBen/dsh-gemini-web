/**
 * Self-check for the parts of the site protocol that are pure and easy to get
 * subtly wrong: JSON frame scanning, the tool envelope, car ranking, and the
 * failure boundary. Run with `node test.mjs`.
 */

import assert from 'node:assert/strict'

import { GeminiWebAdapter } from './src/adapter.mjs'
import { CODES, GeminiWebError } from './src/failure.mjs'
import { credHash, SessionManager } from './src/session.mjs'
import { buildInner, isRetryable, mergeCookies, modeOf, levelOf, usableCars } from './src/site.mjs'

/** The real fetch, restored when the suite ends so a later tool sees no stub. */
const realFetch = globalThis.fetch

let checks = 0
const check = async (name, run) => {
  await run()
  checks++
  console.log(`  ok  ${name}`)
}

/**
 * Drive one turn's chunks through the adapter.
 *
 * Each element of `turns` is one upstream response, fed in pieces; a retry gets
 * the next response, because a retry is a new request.
 */
const framesOf = async (turns, options = {}) => {
  const seen = []
  const queue = turns.map((pieces) => [...pieces])
  globalThis.fetch = async () => upstreamResponse(queue.shift() ?? [])
  const adapter = new GeminiWebAdapter({
    sessions: options.sessions ?? {
      ensure: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate() {},
      rebuild: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      discardCar() {},
    },
    readAccount: async () => ({}),
    readImage: options.readImage ?? (async () => undefined),
  })
  const messages = options.messages ?? [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]
  for await (const chunk of adapter.generate({ model: 'gemini-neon', tools: options.tools, messages, signal: options.signal })) {
    seen.push(chunk)
  }
  return seen
}

/** One mocked upstream response from a list of body pieces. */
const upstreamResponse = (pieces) => ({
  ok: true,
  status: 200,
  headers: new Headers(),
  text: async () => '',
  body: {
    getReader: () => ({
      async read() {
        const value = pieces.shift()
        // A piece is either raw bytes (to test a split frame) or text.
        return value === undefined
          ? { done: true, value: undefined }
          : { done: false, value: typeof value === 'string' ? new TextEncoder().encode(value) : value }
      },
      async cancel() {},
    }),
  },
})

/** One upstream frame carrying an error code, the way the site reports a dead car. */
const errorFrame = (code, message) => `)]}'\n\n[["wrb.fr",null,null,null,null,[${code}],${JSON.stringify(`BardErrorInfo[${code},"${message}"]`)}]]\n`

const frameWith = (answer, steps = []) => {
  const candidate = []
  candidate[1] = [answer]
  candidate[37] = [null, steps.map((step) => [step])]
  const data = []
  data[1] = ['conv-1', 'resp-1']
  data[4] = [candidate]
  return `)]}'\n\n[["wrb.fr",null,${JSON.stringify(JSON.stringify(data))}]]\n`
}

console.log('frame scanning')

await check('a whole frame in one chunk decodes', async () => {
  const chunks = await framesOf([[frameWith('hello there, this is the answer to your question')]])
  const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
  assert.equal(text, 'hello there, this is the answer to your question')
})

await check('a frame split mid-string decodes once complete', async () => {
  const body = frameWith('split across two reads, and that must still work')
  const bytes = new TextEncoder().encode(body)
  const mid = Math.floor(bytes.length / 2)
  const chunks = await framesOf([[bytes.slice(0, mid), bytes.slice(mid)]])
  const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
  assert.equal(text, 'split across two reads, and that must still work')
})

await check('thinking steps stream as reasoning before the answer', async () => {
  const chunks = await framesOf([[frameWith('the answer itself is long enough to stream', ['Step one', 'Step two'])]])
  const kinds = chunks.map((chunk) => chunk.type)
  assert.ok(kinds.includes('reasoning-delta'))
  const reasoning = chunks.filter((chunk) => chunk.type === 'reasoning-delta').map((chunk) => chunk.text).join('')
  assert.equal(reasoning, 'Step one\n\nStep two')
  // Reasoning must be opened before text, or the panel renders in the wrong block.
  assert.ok(kinds.indexOf('reasoning-delta') < kinds.indexOf('text-delta'))
})

await check('a canned apology is repeated, not surfaced', async () => {
  const chunks = await framesOf([
    [frameWith('I am encountering an error and cannot answer that right now, sorry about this.')],
    [frameWith('The real answer arrives on the second attempt, which is long enough.')],
  ])
  const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
  assert.equal(text, 'The real answer arrives on the second attempt, which is long enough.')
  assert.ok(!text.includes('encountering an error'))
})

await check('every canned refusal wording is recognized, not just the first', async () => {
  // The site sends several wordings. One that is not recognized reaches the user
  // as if it were the answer, which is the reported "the model cannot do tasks"
  // symptom — so each observed wording must be guarded.
  const apologies = [
    'Sorry, something went wrong. Please try your request again.',
    '我无法提供这方面的帮助，因为我只是一个语言模型。',
    '我只是一个文本 AI，在这方面没法帮到你。',
    "I'm having a hard time fulfilling your request. Can I help you with something else?",
  ]
  for (const apology of apologies) {
    const chunks = await framesOf([[frameWith(apology)], [frameWith('The real answer arrives on the retry, and it is long enough.')]])
    const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
    assert.equal(text, 'The real answer arrives on the retry, and it is long enough.', apology)
  }
})

await check('a car that keeps refusing is replaced instead of returning the refusal', async () => {
  // Apologies arrive in windows bound to one car, so retrying the same instance
  // never recovered. The third turn comes from the rebuilt session and must be
  // what the user sees; the refusal must not be surfaced even as the fallback.
  const cars = ['car-a', 'car-b']
  const sessions = {
    ensure: async () => ({ base: 'https://x', carId: cars[0], cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
    warm() {},
    invalidate() {},
    discardCar(carId) {
      assert.equal(carId, cars[0])
      cars.shift()
    },
    rebuild: async () => ({ base: 'https://x', carId: cars[0], cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
  }
  const chunks = await framesOf([
    [frameWith('I seem to be encountering an error. Can I try something else for you?')],
    [frameWith('I seem to be encountering an error. Can I try something else for you?')],
    [frameWith('Here is the real answer from the second car, which is long enough.')],
  ], { sessions })
  const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
  assert.equal(text, 'Here is the real answer from the second car, which is long enough.')
})

await check('refusals on every car fail loudly instead of answering with one', async () => {
  // With one switch spent, further refusals mean the cars are refusing together.
  // Returning the text would hand the user a fake answer; a thrown failure is
  // what the runtime retries.
  const sessions = {
    ensure: async () => ({ base: 'https://x', carId: 'car-a', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
    warm() {},
    invalidate() {},
    discardCar() {},
    rebuild: async () => ({ base: 'https://x', carId: 'car-b', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
  }
  const refusal = 'I seem to be encountering an error. Can I try something else for you?'
  await assert.rejects(
    () => framesOf([[frameWith(refusal)], [frameWith(refusal)], [frameWith(refusal)]], { sessions }),
    (error) => error.code === CODES.SERVER,
  )
})

console.log('tool envelope')

await check('an envelope becomes tool calls with no prose leakage', async () => {
  const chunks = await framesOf([[frameWith('{"tool_calls":[{"name":"read_file","arguments":{"path":"a.txt"}}]}')]], { tools: [{ name: 'read_file' }] })
  const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
  assert.equal(text, '')
  const call = chunks.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
  assert.equal(call.block.name, 'read_file')
  assert.equal(call.block.arguments, '{"path":"a.txt"}')
  const finish = chunks.find((chunk) => chunk.type === 'finish')
  assert.deepEqual(finish.reason, { kind: 'tool-calls' })
})

await check('prose is never mistaken for a call', async () => {
  const chunks = await framesOf([[frameWith('Here is a normal answer, with no tools involved at all.')]])
  const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
  assert.equal(text, 'Here is a normal answer, with no tools involved at all.')
})

await check('a nested arguments object is not truncated at its inner brace', async () => {
  // The envelope used to be cut out with a non-greedy regex, which stopped at the
  // first `}` inside `arguments` and left an unparseable fragment, so the call
  // silently became prose.
  const answer = '{"tool_calls":[{"name":"run","arguments":{"cmd":{"a":[1,{"b":"}"}]}}}]}'
  const chunks = await framesOf([[frameWith(answer)]], { tools: [{ name: 'run' }] })
  assert.equal(chunks.filter((chunk) => chunk.type === 'text-delta').length, 0)
  const call = chunks.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
  assert.equal(call.block.name, 'run')
  assert.deepEqual(JSON.parse(call.block.arguments), { cmd: { a: [1, { b: '}' }] } })
})

await check('an answer quoting a tool name is still prose', async () => {
  // Requiring an arguments object is what keeps a documented example from being
  // executed as a call and swallowing the whole answer.
  const chunks = await framesOf([[frameWith('Set the config to {"name":"read_file"} to enable it.')]], { tools: [{ name: 'read_file' }] })
  const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
  assert.ok(text.includes('Set the config to'))
  assert.equal(chunks.some((chunk) => chunk.block?.type === 'tool-call'), false)
})

await check('stringified arguments arrive as an object string, not a quoted blob', async () => {
  const answer = '{"tool_calls":[{"name":"run","arguments":"{\\"path\\":\\"a.txt\\"}"}]}'
  const chunks = await framesOf([[frameWith(answer)]], { tools: [{ name: 'run' }] })
  const call = chunks.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
  assert.deepEqual(JSON.parse(call.block.arguments), { path: 'a.txt' })
})

console.log('streaming')

await check('a long answer quoting an error phrase is not retried', async () => {
  // The apology guard used to match any answer that merely mentioned the phrase,
  // re-running a normal technical answer twice and appending the copies.
  const answer = `Diagnosing this is straightforward. You are encountering an error in the parser because ${'the tokenizer sees an odd byte and stops early. '.repeat(12)}`
  const chunks = await framesOf([[frameWith(answer)]])
  const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
  assert.equal(text, answer)
})

await check('steps and text each grow monotonically, never clearing the other', async () => {
  // A frame that carries only a longer answer used to reset the step list (and a
  // frame carrying only steps reset the text) because both were assigned together.
  const partial = (text, steps) => {
    const candidate = []
    if (text !== undefined) candidate[1] = [text]
    if (steps !== undefined) candidate[37] = [null, steps.map((step) => [step])]
    const data = []
    data[4] = [candidate]
    return `)]}'\n\n[["wrb.fr",null,${JSON.stringify(JSON.stringify(data))}]]\n`
  }
  const chunks = await framesOf([[
    partial('first part of the answer, long enough to stream', ['Step one']),
    partial('first part of the answer, long enough to stream and then some', undefined),
    partial(undefined, ['Step one', 'Step two']),
  ]])
  const reasoning = chunks.filter((chunk) => chunk.type === 'reasoning-delta').map((chunk) => chunk.text).join('')
  const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
  assert.equal(reasoning, 'Step one\n\nStep two')
  assert.equal(text, 'first part of the answer, long enough to stream and then some')
})

await check('a cancelled turn stops without retrying or dropping the session', async () => {
  let fetches = 0
  const invalidated = []
  globalThis.fetch = async () => {
    fetches++
    throw Object.assign(new Error('aborted'), { name: 'AbortError' })
  }
  const controller = new AbortController()
  const adapter = new GeminiWebAdapter({
    sessions: {
      ensure: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate: (reason) => invalidated.push(reason),
      rebuild: async () => ({}),
      discardCar() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  controller.abort()
  await assert.rejects(async () => {
    for await (const _ of adapter.generate({
      model: 'gemini-neon',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      signal: controller.signal,
    })) { /* drain */ }
  })
  // A cancelled request is not a failure: repeating it wastes the user's turn and
  // dropping the session forces a fresh login for no reason.
  assert.equal(fetches, 0)
  assert.deepEqual(invalidated, [])
})

await check('an http 401 is classified as auth, not an empty answer', async () => {
  globalThis.fetch = async () => ({
    ok: false,
    status: 401,
    headers: new Headers(),
    text: async () => 'unauthorized',
    body: { cancel: async () => {} },
  })
  const adapter = new GeminiWebAdapter({
    sessions: {
      ensure: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate() {},
      rebuild: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      discardCar() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  let code
  try {
    for await (const _ of adapter.generate({ model: 'gemini-neon', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) { /* drain */ }
  } catch (error) {
    code = error.code
  }
  // A cookie that expired must reach the caller as AUTH so the turn can heal the
  // session; reported as EMPTY_RESPONSE it looked like the model said nothing.
  assert.equal(code, CODES.AUTH)
})

console.log('car healing')

await check('a car reported unavailable is switched, not surfaced', async () => {
  // The car the turn was bound to answering "temporarily unavailable" is a failure
  // of that instance, not of the request: the turn must move to another car.
  const discarded = []
  const invalidated = []
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return calls === 1 ? upstreamResponse([errorFrame(1061, 'this car is unavailable')]) : upstreamResponse([frameWith('the answer from the other car, long enough')])
  }
  const cars = ['car-a', 'car-b']
  let held = 'car-a'
  const adapter = new GeminiWebAdapter({
    sessions: {
      ensure: async () => ({ base: 'https://x', carId: held, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      rebuild: async () => {
        held = 'car-b'
        return { base: 'https://x', carId: held, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }
      },
      warm() {},
      invalidate: (reason) => invalidated.push(reason),
      discardCar: (carId) => discarded.push(carId),
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const chunks = []
  for await (const chunk of adapter.generate({ model: 'gemini-neon', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) chunks.push(chunk)
  const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
  assert.equal(text, 'the answer from the other car, long enough')
  // The failing car is forgotten so the next build re-ranks instead of retrying it.
  assert.deepEqual(discarded, ['car-a'])
  assert.ok(invalidated.length >= 1)
})

console.log('car ranking')

await check('Ultra, stopped and clearing cars are excluded', () => {
  const cars = [
    { carID: 'ultra-1', status: 1, isUltra: true, clears_in_usage: 0 },
    { carID: 'stopped', status: 0, clears_in_usage: 0 },
    { carID: 'clearing', status: 1, clears_in_usage: 120 },
    { carID: 'good', status: 1, clears_in_usage: 0 },
  ]
  assert.deepEqual(usableCars(cars).map((car) => car.carID), ['good'])
})

await check('the fullest car is offered first', () => {
  const cars = [
    { carID: 'low', status: 1, clears_in_usage: 0, usage: { five_hour: { remaining_percent: 10 }, weekly: { remaining_percent: 80 } } },
    { carID: 'high', status: 1, clears_in_usage: 0, usage: { five_hour: { remaining_percent: 90 }, weekly: { remaining_percent: 95 } } },
  ]
  assert.deepEqual(usableCars(cars).map((car) => car.carID), ['high', 'low'])
})

console.log('session manager')

/** An account whose login, car list, car entry and shell all answer offline. */
const fakeSite = () => {
  const seen = []
  globalThis.fetch = async (url, init) => {
    const address = String(url)
    seen.push({ url: address, body: init?.body })
    const cookies = () => new Headers({ 'set-cookie': 'SID=fresh; Path=/' })
    if (address.includes('/frontend-api/login')) {
      return { ok: true, status: 200, headers: cookies(), text: async () => JSON.stringify({ code: 1 }), body: null }
    }
    if (address.includes('/frontend-api/geminiCarpage')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => JSON.stringify({ data: { list: [{ carID: 'car-1', status: 1, clears_in_usage: 0, isUltra: false }] } }),
        body: null,
      }
    }
    if (address.includes('/auth/loginSession')) {
      return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ code: 1, data: '/app' }), body: null }
    }
    // The app shell carries the three page tokens.
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => '{"SNlM0e":"at-1","FdrFJe":"fsid-1","cfb2h":"bl-1"}',
      body: null,
    }
  }
  return seen
}

/** One SessionManager over a fake site, with a settable stored snapshot. */
const fakeSession = (options = {}) => {
  const state = { document: options.document, written: [] }
  const manager = new SessionManager({
    readAccount: async () => state.document,
    writeSnapshot: async (snapshot) => { state.written.push(snapshot) },
    onRebuild: options.onRebuild,
    log() {},
  })
  return { manager, state }
}

await check('a warm session is adopted with no network call', async () => {
  const seen = fakeSite()
  const document = {
    base: 'https://x', userToken: 'alice', password: 'pw', carType: 'gemini', language: 'zh-CN',
    snapshot: {
      base: 'https://x', userToken: 'alice', carType: 'gemini',
      credHash: credHash('pw'),
      carId: 'car-9', cookies: ['SID=a'], tokens: { at: 'a', fsid: 'f', bl: 'b' }, at: Date.now(),
    },
  }
  const { manager } = fakeSession({ document })
  const session = await manager.ensure()
  assert.equal(session.carId, 'car-9')
  // The whole point: a restart pays nothing and rebuilds nothing.
  assert.equal(seen.length, 0)
})

await check('a login is built once and then held', async () => {
  const seen = fakeSite()
  const { manager } = fakeSession({
    document: { base: 'https://x', userToken: 'alice', password: 'pw', carType: 'gemini', language: 'zh-CN' },
  })
  const first = await manager.ensure()
  const second = await manager.ensure()
  assert.equal(first, second)
  // login + car list + car entry + shell, once.
  assert.equal(seen.filter((entry) => entry.url.includes('/frontend-api/login')).length, 1)
})

await check('warm() forces a fresh login instead of re-adopting the old snapshot', async () => {
  // Without `force`, the rebuild adopted the very snapshot it was meant to
  // replace — it was still inside its TTL — so the background refresh never
  // happened and the session expired mid-turn 20 h later.
  const seen = fakeSite()
  const snapshot = {
    base: 'https://x', userToken: 'alice', carType: 'gemini', credHash: credHash('pw'),
    carId: 'car-9', cookies: ['SID=a'], tokens: { at: 'a', fsid: 'f', bl: 'b' },
    // Two thirds of the TTL has passed: `warm` is armed.
    at: Date.now() - 14 * 60 * 60 * 1000,
  }
  const { manager, state } = fakeSession({
    document: { base: 'https://x', userToken: 'alice', password: 'pw', carType: 'gemini', language: 'zh-CN', snapshot },
  })
  await manager.ensure()
  assert.equal(seen.length, 0, 'the snapshot was adopted first')
  manager.warm(true)
  // The refresh runs in the background; give it a turn of the loop.
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.ok(seen.some((entry) => entry.url.includes('/frontend-api/login')), 'the refresh logged in')
  assert.ok(state.written.length > 0, 'the refreshed session was persisted')
  assert.ok(manager.status().since > snapshot.at, 'the held session is the new one')
})

await check('an invalidation of another session does not drop the held one', async () => {
  // Two concurrent turns can hold the same dead session. The first rebuilds; the
  // second's late invalidate() must not destroy the session that just replaced it.
  fakeSite()
  const { manager } = fakeSession({
    document: { base: 'https://x', userToken: 'alice', password: 'pw', carType: 'gemini', language: 'zh-CN' },
  })
  const first = await manager.ensure()
  manager.invalidate('this one', first)
  const second = await manager.ensure()
  assert.notEqual(first, second)
  // A late report about the *previous* session must be ignored.
  manager.invalidate('late report', first)
  assert.equal(manager.status().live, true, 'the new session survived the late invalidate')
  assert.equal(await manager.ensure(), second)
})

await check('a changed password discards the stored session', async () => {
  const snapshot = {
    base: 'https://x', userToken: 'alice', carType: 'gemini', credHash: credHash('old-pw'),
    carId: 'car-9', cookies: ['SID=a'], tokens: { at: 'a', fsid: 'f', bl: 'b' }, at: Date.now(),
  }
  let fetches = 0
  globalThis.fetch = async () => {
    fetches++
    throw Object.assign(new Error('offline'), { name: 'TypeError' })
  }
  const { manager } = fakeSession({
    document: { base: 'https://x', userToken: 'alice', password: 'new-pw', carType: 'gemini', language: 'zh-CN', snapshot },
  })
  await assert.rejects(() => manager.ensure())
  // The snapshot belongs to the old password, so it must not be adopted: that
  // session answers as someone who no longer has that password.
  assert.ok(fetches > 0, 'the changed account forced a login')
})

await check('a dropped car is skipped by the next build, even when it ranks first', async () => {
  // Quota ranking hands the dead instance back when it happens to have the most
  // room left, so "forget the memory" alone was not enough: the turn retried the
  // same unavailable car and the error reached the user.
  const listed = [
    { carID: 'car-1', status: 1, clears_in_usage: 0, usage: { five_hour: { remaining_percent: 99 } } },
    { carID: 'car-2', status: 1, clears_in_usage: 0, usage: { five_hour: { remaining_percent: 50 } } },
  ]
  const entered = []
  globalThis.fetch = async (url, init) => {
    const address = String(url)
    if (address.includes('/frontend-api/login')) {
      return { ok: true, status: 200, headers: new Headers({ 'set-cookie': 'SID=x; Path=/' }), text: async () => '{"code":1}', body: null }
    }
    if (address.includes('/frontend-api/geminiCarpage')) {
      return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ data: { list: listed } }), body: null }
    }
    if (address.includes('/auth/loginSession')) {
      entered.push(new URL(address).searchParams.get('carid'))
      return { ok: true, status: 200, headers: new Headers(), text: async () => '{"code":1,"data":"/app"}', body: null }
    }
    return { ok: true, status: 200, headers: new Headers(), text: async () => '{"SNlM0e":"a","FdrFJe":"f","cfb2h":"b"}', body: null }
  }
  const { manager } = fakeSession({
    document: { base: 'https://x', userToken: 'alice', password: 'pw', carType: 'gemini', language: 'zh-CN' },
  })
  const first = await manager.ensure()
  assert.equal(first.carId, 'car-1', 'the fullest car was used first')
  // That car answers "temporarily unavailable" mid-turn: the adapter drops it.
  manager.invalidate('car unavailable', first)
  manager.discardCar('car-1')
  const second = await manager.ensure()
  assert.equal(second.carId, 'car-2', 'the dead car was not handed back')
  assert.deepEqual(entered, ['car-1', 'car-2'])
})

await check('dispose() cancels in-flight work and forgets the session', async () => {
  const { manager } = fakeSession({
    document: { base: 'https://x', userToken: 'alice', password: 'pw', carType: 'gemini', language: 'zh-CN' },
  })
  fakeSite()
  await manager.ensure()
  manager.dispose()
  assert.equal(manager.status().live, false)
  await assert.rejects(() => manager.ensure())
})

console.log('cookie jar')

await check('a refreshed cookie replaces its old value instead of being sent twice', () => {
  // The jar used to be concatenated, so a renewed session cookie travelled twice
  // in one header — the site reads the first, which is the stale one.
  const merged = mergeCookies(['SID=old; Path=/', 'NID=n'], ['SID=new; Path=/'])
  // The stale value is gone and the fresh one is there; order does not matter.
  assert.deepEqual(merged.sort(), ['NID=n', 'SID=new'])
  assert.equal(mergeCookies([], []).length, 0)
  assert.deepEqual(mergeCookies(['A=1'], ['B=2']), ['A=1', 'B=2'])
})

console.log('failure boundary')

await check('a failure carries the own properties the runtime reads', () => {
  const error = new GeminiWebError('nope', CODES.AUTH)
  // The runtime treats a plain object as a failure only through own data
  // properties; inherited getters are invisible across a package boundary.
  assert.equal(Object.hasOwn(error, 'code'), true)
  assert.equal(Object.hasOwn(error, 'failure'), true)
  assert.deepEqual(error.failure, { message: 'nope', code: 'AUTH' })
})

await check('only transport failures are retried', () => {
  assert.equal(isRetryable(new GeminiWebError('x', CODES.TRANSPORT, { retryable: true })), true)
  assert.equal(isRetryable(new GeminiWebError('x', CODES.AUTH)), false)
  assert.equal(isRetryable(new Error('plain')), false)
})

console.log('request shape')

await check('a threaded turn sends the upstream ids and the level', () => {
  const inner = buildInner('hi', { conv: 'c', resp: 'r' }, { mode: modeOf('neon'), level: levelOf('high'), language: 'zh-CN' })
  assert.deepEqual(inner[2], ['c', 'r'])
  assert.equal(inner[80], 2)
  assert.equal(inner[0][0], 'hi')
})

await check('an unthreaded turn omits the ids', () => {
  const inner = buildInner('hi', undefined, { mode: modeOf('auto'), level: levelOf(undefined), language: 'zh-CN' })
  assert.equal(inner[2], null)
  // `inner` is a sparse 99-slot array padded with null, so an unset level is
  // null rather than absent.
  assert.equal(inner[80], null)
  assert.equal(modeOf('auto'), 6)
  assert.equal(modeOf('hydrogen'), 1)
  assert.equal(modeOf('neon'), 3)
})

await check('an image reaches inner[0][3] as the uploaded reference list', () => {
  // uploadImage returns one `[[blob…]]` entry per image and the adapter spreads
  // them, so what lands in inner[0][3] is a list of references, not a list of
  // already-wrapped singletons.
  const reference = [[['blob-1', 1, null, 'image/png', 'uuid-1'], 'a.png', null, null, null, null, null, null, [0]]]
  const inner = buildInner('look', undefined, {
    mode: modeOf('auto'), level: levelOf(undefined), language: 'zh-CN', images: [reference],
  })
  assert.deepEqual(inner[0][3], [reference])
  // A text-only turn must send null, not an empty list: the site distinguishes
  // "no attachment" from "an empty attachment list".
  const plain = buildInner('look', undefined, { mode: modeOf('auto'), level: levelOf(undefined), language: 'zh-CN' })
  assert.equal(plain[0][3], null)
})

/**
 * The request bodies of one turn, so a test can see what the site was actually sent.
 *
 * The upload handshake is faked: `start` answers the upload URL and `finalize`
 * answers a blob path, so `uploadImage` completes and its inputs are observable.
 */
const sentBodies = async (options) => {
  const sent = []
  const adapter = new GeminiWebAdapter({
    sessions: { ensure: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }), warm() {}, invalidate() {} },
    readAccount: async () => ({}),
    readImage: options.readImage,
  })
  globalThis.fetch = async (url, init) => {
    sent.push({ url: String(url), body: init?.body, headers: init?.headers })
    // The upload is a two-step handshake: `start` answers the URL to PUT to, and
    // `upload, finalize` answers the blob path the generate body then references.
    if (init?.headers?.['x-goog-upload-command'] === 'start') {
      return { ok: true, status: 200, headers: new Headers({ 'x-goog-upload-url': 'https://x/upload/put' }), text: async () => '', body: null }
    }
    if (init?.headers?.['x-goog-upload-command'] === 'upload, finalize') {
      return { ok: true, status: 200, headers: new Headers(), text: async () => '/blob/abc', body: null }
    }
    const frame = frameWith('seen')
    const encoder = new TextEncoder()
    let done = false
    return {
      ok: true, status: 200, headers: new Headers(),
      body: { getReader: () => ({ async read() { if (done) return { done: true, value: undefined }; done = true; return { done: false, value: encoder.encode(frame) } }, async cancel() {} }) },
    }
  }
  for await (const _ of adapter.generate({ model: 'gemini-neon', messages: options.messages })) { /* drain */ }
  return sent
}

await check('an image attached to the user message is uploaded with its real media type', async () => {
  const sent = await sentBodies({
    readImage: async () => ({ data: new Uint8Array([1, 2, 3]), mediaType: 'image/jpeg' }),
    messages: [{
      role: 'user',
      content: [{ type: 'image', attachment: { attachmentId: 'sha256:x', mediaType: 'image/jpeg', bytes: 3, name: 'p.jpg' } }],
    }],
  })
  const start = sent.find((entry) => entry.headers?.['x-goog-upload-command'] === 'start')
  assert.ok(start !== undefined, 'the image was uploaded')
  // The MIME type reaches the site in the generate body, taken from the reference
  // list `uploadImage` builds. A missing type is exactly the bug this guards.
  const generate = sent.find((entry) => entry.url.includes('StreamGenerate'))
  assert.ok(generate !== undefined, 'the generate request was sent')
  assert.ok(generate.body.includes('image%2Fjpeg'), 'the site was told the image media type')
})

await check('a tool result carrying an image is uploaded too', async () => {
  const sent = await sentBodies({
    readImage: async () => ({ data: new Uint8Array([9]), mediaType: 'image/png' }),
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'read it' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read_image', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'image', attachment: { attachmentId: 'sha256:y', mediaType: 'image/png', bytes: 1, name: 'q.png' } }] },
    ],
  })
  // An image from a tool result must reach the site, not only an image the user
  // attached: both are new input for the step being sent.
  const start = sent.find((entry) => entry.headers?.['x-goog-upload-command'] === 'start')
  assert.ok(start !== undefined, 'a tool-result image was uploaded')
  const generate = sent.find((entry) => entry.url.includes('StreamGenerate'))
  assert.ok(generate !== undefined, 'the generate request was sent')
  // The reference list is URL-encoded into f.req, so the MIME type appears escaped.
  assert.ok(generate.body.includes('image%2Fpng'), 'the tool-result image reached the site')
})

await check('the retry policy is flat, the shape the retry loop reads', async () => {
  // A route's policy skips `resolveRetryPolicy()`, which validates a nested
  // `backoff` then spreads it flat. Returning the nested form here made the retry
  // loop read `initialDelayMs` off the top level and compute a NaN delay, which a
  // durable `llm/retry` event refuses to store — the turn failed instead of
  // retrying.
  const policy = new GeminiWebAdapter({
    sessions: { ensure: async () => ({}), warm() {}, invalidate() {} },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  }).providerRetryPolicy('gemini-web')
  assert.equal(policy.mode, 'normal')
  assert.equal(policy.backoff, undefined, 'no nested backoff is returned')
  for (const field of ['initialDelayMs', 'maxDelayMs', 'jitterRatio']) {
    assert.ok(Number.isFinite(policy[field]), `${field} is a finite number, was ${String(policy[field])}`)
  }
  // Reproduce the loop's own arithmetic: every delay must be a finite number.
  for (let retry = 1; retry <= policy.maxRetries; retry++) {
    const exponent = Math.min(retry - 1, 1024)
    const exponential = Math.min(policy.initialDelayMs * 2 ** exponent, policy.maxDelayMs)
    const delay = Math.min(exponential, policy.maxDelayMs)
    assert.ok(Number.isFinite(delay), `retry ${retry} delay is finite, was ${delay}`)
  }
})

await check('a session with no live thread replays its whole history', async () => {
  // A restart empties the in-process thread map, so the next turn continues with
  // no upstream conversation. Replaying only this step's messages replayed one
  // line, and the model reported seeing no context at all.
  const sent = await sentBodies({
    readImage: async () => undefined,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'first question' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'first answer' }] },
      { role: 'user', content: [{ type: 'text', text: 'second question' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'second answer' }] },
      { role: 'user', content: [{ type: 'text', text: 'and again' }] },
    ],
  })
  const generate = sent.find((entry) => entry.url.includes('StreamGenerate'))
  const decoded = decodeURIComponent(generate.body.replace(/\+/g, ' '))
  for (const line of ['first question', 'first answer', 'second question', 'second answer', 'and again']) {
    assert.ok(decoded.includes(line), `the prompt carried: ${line}`)
  }
})

await check('a very long history is replayed newest-first, not in full', async () => {
  // A restart makes every turn replay from scratch, so an unbounded replay would
  // resend the whole conversation on every turn and grow without limit.
  const messages = []
  for (let index = 0; index < 120; index++) {
    messages.push({ role: 'user', content: [{ type: 'text', text: `Q${index}` }] })
    messages.push({ role: 'assistant', content: [{ type: 'text', text: `A${index}` }] })
  }
  messages.push({ role: 'user', content: [{ type: 'text', text: 'final question' }] })
  const sent = await sentBodies({ readImage: async () => undefined, messages })
  const generate = sent.find((entry) => entry.url.includes('StreamGenerate'))
  const decoded = decodeURIComponent(generate.body.replace(/\+/g, ' '))
  // The newest exchange and the current question survive; the oldest is dropped.
  assert.ok(decoded.includes('A119'), 'the newest turn was kept')
  assert.ok(decoded.includes('Q119'), 'the newest question was kept')
  assert.ok(decoded.includes('final question'), 'the current question was kept')
  assert.ok(!decoded.includes('Q0'), 'the oldest turn was dropped')
  assert.ok(decoded.length < 20_000, `the replay stayed bounded, was ${decoded.length} characters`)
})

await check('the adapter answers every method the registry calls', async () => {
  // The registry calls these without a guard. This adapter is a plain object, not a
  // subclass of the published base class, so a method it forgets is a TypeError
  // mid-turn: a missing `imageRequestPricing` broke context compaction and refused
  // the model switch outright.
  const subject = new GeminiWebAdapter({
    sessions: { ensure: async () => ({}), warm() {}, invalidate() {} },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  for (const method of ['providerInfo', 'providerRetryPolicy', 'imageRequestPricing', 'imageRequestTarget', 'listModels', 'resolveModel', 'prepareCall']) {
    assert.equal(typeof subject[method], 'function', `${method} is implemented`)
  }
  // No route-owned pricing, and the image is sent as stored.
  assert.equal(subject.imageRequestPricing('gemini-web', 'gemini-neon'), undefined)
  assert.deepEqual(
    subject.imageRequestTarget('gemini-web', 'gemini-neon', { width: 4, height: 3, bytes: 99 }),
    { width: 4, height: 3, maxBytes: 99 },
  )
})

await check('a replayed history re-uploads its images, without narrating them', async () => {
  // A restart leaves no upstream thread, so the history is replayed as text — and an
  // image cannot be replayed as text. Its bytes have to go with the request, or the
  // model is told about a picture and given nothing, which is the "I see no image"
  // answer about a photo pasted several turns earlier. The images travel as images;
  // the prompt gets no bookkeeping line about how many rode along, because that is
  // the harness talking to the model in the user's voice.
  const sent = await sentBodies({
    readImage: async () => ({ data: new Uint8Array([1]), mediaType: 'image/jpeg' }),
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'first' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      { role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'sha256:z', mediaType: 'image/jpeg', bytes: 1, name: 'z.jpg' } }, { type: 'text', text: 'what is this' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'a picture' }] },
      { role: 'user', content: [{ type: 'text', text: 'look again' }] },
    ],
  })
  // The earlier image is uploaded again, for the new thread.
  assert.equal(sent.some((entry) => entry.headers?.['x-goog-upload-command'] === 'start'), true, 'the history image was uploaded')
  const generate = sent.find((entry) => entry.url.includes('StreamGenerate'))
  const decoded = decodeURIComponent(generate.body.replace(/\+/g, ' '))
  assert.ok(decoded.includes('look again'), 'the new text reached the site')
  // Decoded, so the MIME type appears plain rather than URL-escaped.
  assert.ok(decoded.includes('image/jpeg'), 'the image reference reached the site')
  assert.ok(decoded.includes('/blob/abc'), 'the uploaded blob path reached the site')
  assert.ok(!decoded.includes('另附'), 'the prompt added no attachment bookkeeping')
})

await check('every parallel tool result reaches the prompt', async () => {
  // Only the last tool result used to be sent, so a step that called two tools in
  // parallel answered from one of them and silently lost the other.
  const sent = await sentBodies({
    readImage: async () => undefined,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'check both files' }] },
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', id: 'c1', name: 'read_file', arguments: '{"path":"a.txt"}' },
          { type: 'tool-call', id: 'c2', name: 'read_file', arguments: '{"path":"b.txt"}' },
        ],
      },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'A-CONTENT' }] },
      { role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: 'B-CONTENT' }] },
    ],
  })
  const generate = sent.find((entry) => entry.url.includes('StreamGenerate'))
  const decoded = decodeURIComponent(generate.body.replace(/\+/g, ' '))
  assert.ok(decoded.includes('A-CONTENT'), 'the first tool result reached the prompt')
  assert.ok(decoded.includes('B-CONTENT'), 'the second tool result reached the prompt')
})

await check('every new user line of a step reaches the prompt', async () => {
  // A step can carry a reminder and the real question; only the last one was sent,
  // which silently dropped the question.
  const sent = await sentBodies({
    readImage: async () => undefined,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'REMINDER-LINE' }] },
      { role: 'user', content: [{ type: 'text', text: 'REAL-QUESTION' }] },
    ],
  })
  const generate = sent.find((entry) => entry.url.includes('StreamGenerate'))
  const decoded = decodeURIComponent(generate.body.replace(/\+/g, ' '))
  assert.ok(decoded.includes('REMINDER-LINE'))
  assert.ok(decoded.includes('REAL-QUESTION'))
})

await check('a replayed history keeps the tool exchanges as short lines', async () => {
  // A restart drops the thread, so the only memory of the tool work is the replay.
  // Dropping it made the model repeat calls whose results it had just produced.
  const long = 'x'.repeat(4000)
  const sent = await sentBodies({
    readImage: async () => undefined,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'read it' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read_file', arguments: '{"path":"a.txt"}' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: long }] },
      { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
      { role: 'user', content: [{ type: 'text', text: 'and now' }] },
    ],
  })
  const generate = sent.find((entry) => entry.url.includes('StreamGenerate'))
  const decoded = decodeURIComponent(generate.body.replace(/\+/g, ' '))
  assert.ok(decoded.includes('read_file'), 'the past call is in the transcript')
  // Truncated: a replayed tool result is context, not the whole file again.
  assert.ok(decoded.length < 3000, `the replay stayed bounded, was ${decoded.length} characters`)
})

await check('the adapter exposes a way to forget upstream threads', async () => {
  // A rebuilt session mints a new conversation space; a thread from the old one is
  // unreachable, and keeping it answered with the pre-rebuild context.
  const subject = new GeminiWebAdapter({
    sessions: { ensure: async () => ({}), warm() {}, invalidate() {} },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  subject.threads.set('k', { conv: 'c', resp: 'r', head: '', messages: 1, turns: 1, at: Date.now() })
  subject.clearThreads()
  assert.equal(subject.threads.size, 0)
})

await check('two conversations with the same opening line get different keys', async () => {
  const subject = new GeminiWebAdapter({
    sessions: { ensure: async () => ({}), warm() {}, invalidate() {} },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const opening = 'You are a helpful assistant. Please help me with this task.'
  const a = subject.threadKey([{ role: 'user', content: [{ type: 'text', text: opening }] }])
  const b = subject.threadKey([{ role: 'user', content: [{ type: 'text', text: `${opening} And more.` }] }])
  // The key used to be a 400-character prefix of the first message, so two chats
  // with a shared preamble shared one upstream thread and leaked context.
  assert.notEqual(a, b)
  assert.equal(subject.threadKey([{ role: 'user', content: [{ type: 'text', text: opening }] }]), a)
})

await check('a rewound conversation does not continue the old thread', async () => {
  const subject = new GeminiWebAdapter({
    sessions: { ensure: async () => ({}), warm() {}, invalidate() {} },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const key = subject.threadKey([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }])
  subject.threads.set(key, { conv: 'c', resp: 'r', head: '', messages: 5, turns: 1, at: Date.now() })
  // Fewer messages than the thread answered means the conversation was rewound or
  // forked; continuing upstream would answer a different chat.
  assert.equal(subject.threadOf(key, '', 2), undefined)
})

console.log(`\n${checks} checks passed`)

globalThis.fetch = realFetch

