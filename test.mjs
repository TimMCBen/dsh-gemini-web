/**
 * Self-check for the parts of the site protocol that are pure and easy to get
 * subtly wrong: JSON frame scanning, the tool envelope, car ranking, and the
 * failure boundary. Run with `node test.mjs`.
 */

import assert from 'node:assert/strict'

import { GeminiWebAdapter } from './src/adapter.mjs'
import { CODES, GeminiWebError } from './src/failure.mjs'
import { buildInner, isRetryable, modeOf, levelOf, usableCars } from './src/site.mjs'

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
  globalThis.fetch = async () => {
    const pieces = queue.length > 1 ? queue.shift() : queue[0]
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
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
    }
  }
  const adapter = new GeminiWebAdapter({
    sessions: { ensure: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }), warm() {}, invalidate() {} },
    readAccount: async () => ({}),
    readImage: options.readImage ?? (async () => undefined),
  })
  const messages = options.messages ?? [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]
  for await (const chunk of adapter.generate({ model: 'gemini-neon', tools: options.tools, messages })) {
    seen.push(chunk)
  }
  return seen
}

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

console.log(`\n${checks} checks passed`)
