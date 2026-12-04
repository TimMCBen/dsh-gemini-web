/**
 * The Harness LLM adapter for a Gemini-Web site.
 *
 * It speaks the site's own HTTP protocol directly: no gateway, no local port,
 * no OpenAI-shaped hop. One turn is one batchexecute RPC whose frames are
 * translated into the Harness stream vocabulary as they arrive.
 *
 * The adapter imports no `@deepseek-ai/*` package. A bundle installed from
 * GitHub resolves none of them, and the published copies are different module
 * instances than the running Host's, so the Harness `LlmAdapter` base class
 * cannot be extended and its `LlmError` cannot be constructed here. What the
 * runtime actually requires is the method set and a failure carrying an own
 * `code` and `failure` snapshot, which `GeminiWebError` provides.
 *
 * Three site properties shape the translation:
 *
 *   - The thinking panel arrives as a growing list of step titles seconds
 *     before any answer text, so it streams as one reasoning block while the
 *     answer streams as a separate text block.
 *   - There is no tool protocol. Tools are bridged by asking for one strict
 *     JSON envelope in the prompt head and parsing it back out of the answer.
 *   - The site sometimes answers a real request with a canned apology, or
 *     reports the car it is bound to as temporarily unavailable. Both are
 *     transient and car-shaped: the turn is repeated, and a failing car is
 *     dropped so the next attempt re-ranks the pool instead of retrying the
 *     same dead instance.
 *
 * @module dsh-gemini-web/adapter
 */

import { createHash } from 'node:crypto'

import { CODES, GeminiWebError, asFailure } from './failure.mjs'
import { buildInner, levelOf, modeOf, streamTurn, uploadImage } from './site.mjs'
import { SESSION_TTL_MS } from './session.mjs'

/** Model id prefix; the suffix is the site's own model name. */
const PREFIX = 'gemini-'

/** The models this adapter offers, keyed by suffix. */
const MODELS = {
  auto: { name: 'Gemini Auto', description: 'Automatic model choice.' },
  hydrogen: { name: 'Gemini Hydrogen', description: 'Faster answers, lighter reasoning.' },
  neon: { name: 'Gemini Neon', description: 'Deeper reasoning on harder questions.' },
}

/** How many characters of an answer are held back before any of it streams. */
const HOLD_BACK = 40

/**
 * How many times a canned apology is repeated on the same car.
 *
 * Apologies arrive in windows, not singly: once a car starts answering with them
 * it keeps doing so, so a third attempt on it only adds the seconds a switch to
 * another car would have spent recovering.
 */
const APOLOGY_RETRIES = 1

/** How many upstream turns one thread serves before history is replayed instead. */
const MAX_THREAD_TURNS = 40

/**
 * Messages replayed into a prompt when there is no upstream thread.
 *
 * A restart empties the thread map, so the next turn continues from nothing; the
 * whole history then has to go in as text. Bounded to the newest exchanges — a long
 * conversation replayed in full costs seconds of upstream prefill on every turn,
 * and this is the same budget the site's own context would cover anyway.
 */
const REPLAY_TURNS = 40

/** How many attachment reads/uploads run at once. */
const IO_CONCURRENCY = 4

/** How much of a replayed tool result is kept in the transcript. */
const REPLAY_TOOL_CHARS = 1000

/**
 * The site's canned refusal, returned in place of a real answer.
 *
 * The phrase alone is not proof: an ordinary technical answer may quote it. What
 * makes the answer canned is that it is *short* and starts with it, so every
 * caller pairs this with a length guard instead of re-running long answers.
 *
 * Every wording the site was observed to send is listed. A missing variant is not
 * a cosmetic gap: it is a refusal that reaches the user as if it were an answer,
 * which is exactly the "model cannot do tasks" symptom — so a variant that is
 * added here is a bug fix, not a nicety.
 */
const CANNED_APOLOGY = /encountering an error|encountered an error|having a hard time fulfilling|something went wrong[.,]? please try your request again|作为(?:一个)?语言模型|只是一个(?:文本|语言)\s*AI|(?:无法|没法)提供这(?:方面|类)的帮助/i

/** A canned apology is a short refusal, never a long answer that quotes one. */
const APOLOGY_MAX_CHARS = 300

/** An answer that begins as a tool envelope must never stream as prose. */
const ENVELOPE_START = /^\s*(?:\{|```)/

/**
 * Reasoning efforts the named models accept.
 *
 * `auto` lets the site choose a model, and a thinking level on it was verified
 * to be accepted but ignored, so it declares none. `off` is absent on purpose:
 * the site's "no thinking" path is the same as asking for its fastest level.
 */
const EFFORTS = [
  { id: 'low', name: 'Low' },
  { id: 'medium', name: 'Medium' },
  { id: 'high', name: 'High' },
]

/** The suffix of a model id. */
function suffixOf(model) {
  return model.startsWith(PREFIX) ? model.slice(PREFIX.length) : model
}

/** The joined text blocks of a message, or its string content. */
function textOf(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((block) => (block?.type === 'text' ? block.text : '')).join('')
}

/** How many image blocks a message carries. */
function imageCountOf(message) {
  return Array.isArray(message?.content)
    ? message.content.filter((block) => block?.type === 'image').length
    : 0
}

/**
 * Whether an answer is the site's canned apology.
 *
 * Short and phrase-carrying: the identical request recovers it, but an ordinary
 * answer that merely discusses an error phrase is not worth three attempts.
 * @param {string} text - the settled answer.
 * @returns {boolean} whether it should be repeated.
 */
function isApology(text) {
  return text.length <= APOLOGY_MAX_CHARS && CANNED_APOLOGY.test(text)
}

/** Map an array through an async function with a bounded number of workers. */
async function mapLimit(items, limit, run) {  const results = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await run(items[index], index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

/**
 * The tools preamble.
 *
 * The site has no `tools` field, so describing a tool in the prompt and asking
 * for one strict envelope is the only way to make it callable. "ONLY" matters:
 * a model that wraps an ordinary answer in this JSON costs a whole turn.
 * @param {readonly { name: string, description?: string, parameters?: unknown }[] | undefined} tools - the offered tools.
 * @returns {string} the head text; empty when nothing is offered.
 */
function toolsPreamble(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return ''
  const specs = tools.map((tool) => JSON.stringify({
    name: tool.name,
    description: tool.description ?? '',
    parameters: tool.parameters ?? { type: 'object', properties: {} },
  }))
  return [
    'You can call these tools:',
    ...specs,
    '',
    'When you need a tool, reply with ONLY a JSON object in this exact shape and nothing else:',
    '{"tool_calls":[{"name":"<tool name>","arguments":{...}}]}',
    'If no tool is needed, answer normally in prose. Never mix prose with the JSON envelope.',
  ].join('\n')
}

/**
 * The messages the model has not answered yet: everything after the last
 * assistant turn.
 *
 * One definition, used by the prompt and the image collection, so a tool
 * result is either described *and* uploaded or neither.
 * @param {readonly object[]} messages - the request history.
 * @returns {readonly object[]} the new input of this step.
 */
function freshOf(messages) {
  return messages.slice(messages.findLastIndex((message) => message.role === 'assistant') + 1)
}

/**
 * The earlier exchanges a prompt replays as text, newest last.
 *
 * Bounded, because a long conversation would otherwise re-send everything on
 * every turn after a restart. The same slice feeds the image collection, so the
 * pictures sent match the transcript that mentions them.
 * @param {readonly object[]} messages - the request history.
 * @returns {readonly object[]} the replayed messages.
 */
function replayOf(messages) {
  const fresh = new Set(freshOf(messages))
  return messages
    .filter((message) => message.role !== 'system' && message.role !== 'tool')
    .filter((message) => !fresh.has(message) && textOf(message) !== '')
    .slice(-REPLAY_TURNS)
}

/** One replayed message as one line of transcript. */
function transcriptLine(message) {
  const text = textOf(message)
  const images = imageCountOf(message)
  const picture = images === 0 ? '' : ` [${images} image${images === 1 ? '' : 's'}]`
  return `${message.role === 'assistant' ? 'Assistant' : 'User'}: ${text}${picture}`
}

/** A past tool exchange, compressed to a short transcript line. */
function toolTranscript(messages) {
  const lines = []
  for (const message of messages) {
    if (message.role === 'tool') {
      const text = textOf(message).slice(0, REPLAY_TOOL_CHARS)
      if (text !== '') lines.push(`Tool result${message.toolCallId === undefined ? '' : ` (${message.toolCallId})`}: ${text}`)
      continue
    }
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block?.type !== 'tool-call') continue
      lines.push(`Assistant called ${block.name}(${String(block.arguments ?? '{}')})`)
    }
  }
  return lines
}

/**
 * The prompt for one turn.
 *
 * A live upstream thread already holds every earlier turn, so history is
 * replayed as text only when there is no thread to continue.
 * @param {readonly object[]} messages - the request history.
 * @param {string} head - tools preamble and system prompt.
 * @param {boolean} threaded - whether the upstream thread continues.
 * @returns {string} the prompt body.
 */
function promptOf(messages, head, threaded) {
  const fresh = freshOf(messages)
  const rest = fresh.filter((message) => message.role !== 'system' && message.role !== 'tool')
  const results = fresh.filter((message) => message.role === 'tool')
  // Every new user line of this step, not only the last one: a step can carry a
  // reminder and a real question, and dropping the earlier one lost the question.
  const current = rest.map(textOf).filter((text) => text !== '').join('\n\n')
  let body = current
  if (!threaded) {
    const earlier = replayOf(messages)
    const lines = [
      ...earlier.map(transcriptLine),
      ...toolTranscript(messages.filter((message) => !fresh.includes(message))),
    ]
    if (lines.length > 0) {
      body = `以下是此前的对话，请据此继续：\n\n${lines.join('\n\n')}\n\nUser: ${current}`
    }
  }
  if (results.length > 0) {
    // Every result of the step, not only the last: a turn that calls two tools
    // in parallel used to answer with one of them and silently lose the other.
    const blocks = results.map((result) => {
      const described = textOf(result)
      const images = imageCountOf(result)
      const note = images === 0
        ? described
        : `${described}${described === '' ? '' : '\n'}（本次请求另附 ${images} 张图片）`
      return `Tool result from ${result.toolCallId ?? 'tool'}:\n${note}`
    })
    body = `${blocks.join('\n\n')}\n\n${body}`
  }
  return head === '' ? body : `${head}\n\n${body}`
}

/**
 * Scan a balanced JSON object out of `text`, honouring strings and escapes.
 *
 * A non-greedy regex stops at the first `}` inside a nested `arguments` object,
 * which turned a valid envelope into an unparseable fragment and the tool call
 * into prose.
 * @param {string} text - the answer.
 * @returns {string[]} every balanced `{...}` slice, in order.
 */
function objectSlices(text) {
  const slices = []
  for (let index = text.indexOf('{'); index >= 0; index = text.indexOf('{', index + 1)) {
    let depth = 0
    let inString = false
    let escaped = false
    for (let cursor = index; cursor < text.length; cursor++) {
      const character = text[cursor]
      if (inString) {
        if (escaped) escaped = false
        else if (character === '\\') escaped = true
        else if (character === '"') inString = false
        continue
      }
      if (character === '"') inString = true
      else if (character === '{') depth++
      else if (character === '}') {
        depth--
        if (depth === 0) {
          slices.push(text.slice(index, cursor + 1))
          index = cursor
          break
        }
      }
    }
    if (depth !== 0) break
  }
  return slices
}

/**
 * Pull a tool-call envelope out of an answer.
 *
 * The prompt asks for JSON only when a tool is wanted, so a JSON object that
 * names an offered tool *and* carries an arguments object is a call; anything
 * else is prose. Requiring an arguments object is what keeps an answer that
 * merely quotes `{"name":"read_file"}` from being executed as a call.
 * @param {string} text - the settled answer.
 * @param {readonly { name: string }[] | undefined} tools - the offered tools.
 * @returns {{ id: string, name: string, arguments: string }[] | undefined} the calls.
 */
function toolCallsOf(text, tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  const offered = new Set(tools.map((tool) => tool.name).filter(Boolean))
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim()
  const candidates = trimmed.startsWith('{') ? [trimmed, ...objectSlices(trimmed)] : objectSlices(text)
  for (const candidate of candidates) {
    let parsed
    try {
      parsed = JSON.parse(candidate)
    } catch {
      continue
    }
    const list = Array.isArray(parsed?.tool_calls)
      ? parsed.tool_calls
      : isSingleCall(parsed) ? [parsed] : []
    const calls = list
      .filter((call) => call && offered.has(call.name))
      .map((call, index) => ({
        id: `call_${Date.now().toString(36)}_${index}`,
        name: call.name,
        arguments: argumentsOf(call.arguments),
      }))
    if (calls.length > 0) return calls
  }
  return undefined
}

/** Whether a parsed object is a bare single tool call rather than prose. */
function isSingleCall(parsed) {
  return parsed !== null
    && typeof parsed === 'object'
    && typeof parsed.name === 'string'
    && parsed.arguments !== null
    && typeof parsed.arguments === 'object'
    && !Array.isArray(parsed.arguments)
}

/** A call's arguments as the JSON string the runtime expects. */
function argumentsOf(value) {
  if (typeof value === 'string') {
    // Some models serialize the arguments object into a string; a second
    // stringify would hand the tool a quoted blob instead of an object.
    try {
      const parsed = JSON.parse(value)
      if (parsed !== null && typeof parsed === 'object') return JSON.stringify(parsed)
    } catch {
      return JSON.stringify({})
    }
  }
  return JSON.stringify(value ?? {})
}

/**
 * The images this request must upload, as upload payloads.
 *
 * Two sources, because an image reaches the model two ways: the user attaches one
 * to their message, or a tool such as `read_image` returns one in its result. The
 * site takes images only alongside the prompt text of the step being sent, so both
 * are gathered here and uploaded together.
 *
 * A live thread already holds the earlier turns' images, so only the current step's
 * are sent. A request with no thread is replaying its history as text instead, and
 * an image cannot be replayed as text — so those bytes have to be re-uploaded, or
 * the model sees a conversation with no pictures in it at all. The replayed window
 * is the same one the transcript covers, so old pictures cost nothing.
 * @param {readonly object[]} messages - the request history.
 * @param {boolean} threaded - whether the upstream thread continues.
 * @param {(ref: object) => Promise<{ data: Uint8Array, mediaType: string } | undefined>} readImage - attachment reader.
 * @param {AbortSignal | undefined} signal - cancellation.
 * @returns {Promise<object[]>} upload payloads.
 */
async function imagesOf(messages, threaded, readImage, signal) {
  const considered = threaded ? freshOf(messages) : [...replayOf(messages), ...freshOf(messages)]
  const blocks = []
  for (const message of considered) {
    if (!Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block?.type === 'image') blocks.push({ block, message })
    }
  }
  const stored = await mapLimit(blocks, IO_CONCURRENCY, async ({ block }) => {
    const image = await readImage(block.attachment)
    return image === undefined ? undefined : { ...image, name: block.attachment?.name }
  })
  signal?.throwIfAborted()
  return stored.filter((image) => image !== undefined)
}

/**
 * The adapter. It is a plain object with the method set the registry calls;
 * see the module note for why it cannot extend the published base class.
 */
export class GeminiWebAdapter {
  /**
   * @param {object} options - wiring.
   * @param {import('./session.mjs').SessionManager} options.sessions - the site session.
   * @param {() => Promise<{ language?: string } | undefined>} options.readAccount - the per-machine configuration.
   * @param {(ref: object) => Promise<{ data: Uint8Array, mediaType: string } | undefined>} options.readImage - attachment reader.
   */
  constructor(options) {
    this.options = options
    /** Upstream threads, keyed by a digest of the conversation's first user message. */
    this.threads = new Map()
  }

  /**
   * @param {string} provider - the registered route.
   * @returns {{ id: string, name: string }} the route metadata.
   */
  providerInfo(provider) {
    return { id: provider, name: 'Gemini-Web' }
  }

  /**
   * The retry policy this route asks for.
   *
   * The site's failures are mostly its own flakiness, so transport and server
   * failures are worth repeating; quota and auth are not. Two retries is the
   * measured ceiling: observed failures recovered on the first repetition.
   *
   * The backoff fields are **flat**, matching what the registry's own
   * `resolveRetryPolicy()` returns: it validates the nested `backoff` object a
   * config file carries, then spreads it into this shape. A route's value skips
   * that resolution, so returning a nested `backoff` here left the retry loop
   * reading `initialDelayMs` off the top level, computing `NaN` as the delay, and
   * failing the turn on a durable event that held a non-JSON number.
   * @param {string} _provider - the registered route.
   * @returns {object} the resolved policy.
   */
  providerRetryPolicy(_provider) {
    return {
      mode: 'normal',
      maxRetries: 2,
      retryableCodes: ['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'],
      initialDelayMs: 600,
      maxDelayMs: 8000,
      jitterRatio: 0.1,
    }
  }

  /**
   * Image pricing for one route.
   *
   * The registry calls this on every adapter without a guard, so a missing method
   * throws inside context compaction ("imageRequestPricing is not a function") and
   * fails the whole turn. This adapter is a plain object rather than a subclass of
   * the published base class, so it has to answer the contract itself. The site
   * bills per account rather than per image token, so no route-owned pricing is
   * declared and the caller falls back to its own neutral estimate.
   * @param {string} _provider - the registered route.
   * @param {string} _model - the exact model id.
   * @returns {undefined} no route-owned pricing.
   */
  imageRequestPricing(_provider, _model) {
    return undefined
  }

  /**
   * The image projection this route sends: unchanged.
   *
   * Same contract gap as {@link imageRequestPricing}. The base class default keeps
   * the normalized image as-is, and this adapter uploads the bytes the store hands
   * it, so the default shape is the correct answer.
   * @param {string} _provider - the registered route.
   * @param {string} _model - the exact model id.
   * @param {{ width: number, height: number, bytes: number }} image - normalized image reference.
   * @returns {{ width: number, height: number, maxBytes: number }} the target.
   */
  imageRequestTarget(_provider, _model, image) {
    return { width: image.width, height: image.height, maxBytes: image.bytes }
  }

  /**
   * @param {string} provider - the registered route.
   * @returns {Promise<object[]>} the offered models, in selector order.
   */
  async listModels(provider) {
    return Object.entries(MODELS).map(([suffix, model]) => ({
      provider,
      id: `${PREFIX}${suffix}`,
      name: model.name,
      description: model.description,
      inputModalities: ['text', 'image'],
    }))
  }

  /**
   * @param {string} provider - the registered route.
   * @param {string} model - the model id.
   * @returns {Promise<object>} the exact model metadata.
   */
  async resolveModel(provider, model) {
    const suffix = suffixOf(model)
    const declared = MODELS[suffix]
    if (declared === undefined) throw new GeminiWebError(`Gemini-Web has no model "${model}"`, CODES.SERVER)
    return {
      provider,
      id: model,
      name: declared.name,
      description: declared.description,
      inputModalities: ['text', 'image'],
      // The site's own window. A longer turn is refused upstream; the loop's
      // preflight is the cheaper place to learn that.
      context: { contextWindow: 1_000_000 },
      defaultMaxTokens: 65_536,
      // `auto` lets the site pick the model, which ignores a thinking level.
      ...suffix === 'auto' ? {} : { reasoning: { efforts: EFFORTS, defaultEffort: 'medium' } },
    }
  }

  /**
   * @param {string} provider - the registered route.
   * @param {string} model - the model id.
   * @returns {Promise<{ model: object, stream: (options: object) => AsyncIterable<object> }>} the bound call.
   */
  async prepareCall(provider, model) {
    return { model: await this.resolveModel(provider, model), stream: (options) => this.generate(options) }
  }

  /** Forget every upstream conversation; a rebuilt session invalidates all of them. */
  clearThreads() {
    this.threads.clear()
  }

  /**
   * One turn, translated into stream chunks as the site produces it.
   * @param {object} options - the Harness request.
   * @returns {AsyncGenerator<object>} chunks.
   */
  async * generate(options) {
    const { signal } = options
    signal?.throwIfAborted()
    const suffix = suffixOf(options.model)
    if (!Object.hasOwn(MODELS, suffix)) {
      throw new GeminiWebError(`Gemini-Web has no model "${options.model}"`, CODES.SERVER)
    }
    const mode = modeOf(suffix)
    const level = levelOf(options.reasoningEffort)
    const account = (await this.options.readAccount()) ?? {}
    const language = account.language ?? 'zh-CN'
    const head = [toolsPreamble(options.tools), options.system ?? ''].filter(Boolean).join('\n\n')
    const key = this.threadKey(options.messages)

    let session = await this.options.sessions.ensure(signal)
    let thread = this.threadOf(key, head, options.messages.length)
    let threaded = thread !== undefined
    let images = await imagesOf(options.messages, threaded, this.options.readImage, signal)
    let uploaded = []
    let uploadedFor

    /** Chunks the running turn pushes; the loop below drains them. */
    const pending = []
    /** @type {(() => void) | undefined} */
    let notify
    let failure
    let result

    let reasoningStarted = false
    let textStarted = false
    // Block indices are first-seen order. The thinking panel has always arrived
    // first, but nothing guarantees it, so neither block assumes a slot.
    let nextIndex = 0
    let reasoningIndex = 0
    let textIndex = 0
    // Reasoning only ever grows, across a retry too: a retried turn must not
    // append a second copy of what it already showed.
    let reasoningText = ''
    let textSent = 0
    // The answer's first characters decide what it is, so nothing streams until
    // that is known — a retried apology must not leak, nor an envelope as prose.
    let holding = true

    const push = (chunk) => {
      pending.push(chunk)
      const wake = notify
      notify = undefined
      wake?.()
    }

    const onGrow = (update) => {
      // Thinking titles arrive as whole steps, seconds before the text. A
      // retried turn replays its steps from the top and may word them
      // differently, so only a strict extension may be emitted; slicing a
      // reworded prefix would send a fragment cut out of a sentence.
      const steps = update.steps.join('\n\n')
      if (steps.length > reasoningText.length && steps.startsWith(reasoningText)) {
        if (!reasoningStarted) {
          reasoningStarted = true
          reasoningIndex = nextIndex++
          push({ type: 'block-start', index: reasoningIndex, blockType: 'reasoning' })
        }
        push({ type: 'reasoning-delta', index: reasoningIndex, text: steps.slice(reasoningText.length) })
        reasoningText = steps
      }
      if (!holding) {
        if (update.text.length > textSent) {
          if (!textStarted) {
            textStarted = true
            textIndex = nextIndex++
            push({ type: 'block-start', index: textIndex, blockType: 'text' })
          }
          push({ type: 'text-delta', index: textIndex, text: update.text.slice(textSent) })
          textSent = update.text.length
        }
        return
      }
      if (update.text.length < HOLD_BACK) return
      if (ENVELOPE_START.test(update.text) || isApology(update.text)) return
      holding = false
      textStarted = true
      textIndex = nextIndex++
      push({ type: 'block-start', index: textIndex, blockType: 'text' })
      push({ type: 'text-delta', index: textIndex, text: update.text })
      textSent = update.text.length
    }

    /** Upload this request's images for the current session, once per session. */
    const uploadAll = async () => {
      if (uploadedFor === session) return
      uploaded = images.length === 0
        ? []
        : (await mapLimit(images, IO_CONCURRENCY, (image) => uploadImage(session.base, session.cookies, image, signal))).flat()
      uploadedFor = session
    }

    /** Run the payload against the current session and thread. */
    const turnOnce = async () => {
      await uploadAll()
      signal?.throwIfAborted()
      return streamTurn(session, {
        inner: buildInner(promptOf(options.messages, head, threaded), thread, {
          mode,
          level,
          language,
          images: uploaded.length === 0 ? undefined : uploaded,
        }),
        mode,
        level,
        language,
      }, onGrow, signal)
    }

    /**
     * Rebuild the session on a different car after a car-shaped failure.
     *
     * The car this turn was bound to answered as unavailable (or out of quota).
     * Retrying the identical request on it would fail identically, which is why
     * the turn used to surface "模型服务暂不可用" to the user instead of healing.
     */
    const switchCar = async (reason) => {
      this.options.sessions.invalidate(reason, session)
      this.options.sessions.discardCar?.(session.carId)
      this.clearThreads()
      thread = undefined
      threaded = false
      uploadedFor = undefined
      session = await this.options.sessions.rebuild({ signal })
      images = await imagesOf(options.messages, threaded, this.options.readImage, signal)
    }

    /**
     * Run one upstream turn.
     *
     * Three things are repeated here, and nothing else:
     *
     *   - A canned apology, which is a successful stream the retry policy cannot
     *     see: retried on the same car once, then on a different one, because
     *     apologies arrive in windows bound to the instance and a car that has
     *     started refusing keeps refusing. Surfacing one was the "the model
     *     cannot do tasks" symptom.
     *   - An auth failure, once. A session is adopted from the last run without
     *     asking the site (that is what makes a warm start free), so the first
     *     turn after a long gap is where a cookie that has since expired shows up.
     *   - A car the site reports as temporarily unavailable, once, on a different
     *     car: the failure is bound to the instance, not to the request.
     */
    const run = async () => {
      let healed = false
      let switched = false
      let apologies = 0
      for (;;) {
        let turn
        try {
          turn = await turnOnce()
        } catch (error) {
          if (signal?.aborted) throw error
          const nothingShown = !textStarted
          const carLevel = error?.code === CODES.SERVER
            || error?.code === CODES.QUOTA
            || error?.code === CODES.RATE_LIMIT
            || error?.code === CODES.TIMEOUT
            || error?.code === CODES.TRANSPORT
          const authLevel = error?.code === CODES.AUTH
          if (authLevel && !healed) {
            healed = true
            this.options.sessions.invalidate('upstream rejected the held session', session)
            session = await this.options.sessions.rebuild({ signal })
            uploadedFor = undefined
            continue
          }
          if (carLevel && nothingShown && !switched) {
            switched = true
            await switchCar(error?.message ?? 'car unavailable')
            continue
          }
          throw error
        }
        // A long answer that merely mentions an error phrase is not an apology;
        // only a short newly-started refusal is replaced.
        if (textStarted || !isApology(turn.text)) return turn
        // A refusal is never the answer. Once the one switch has been spent the
        // cars are refusing together, so fail loudly: the runtime retries a
        // thrown failure, and the user sees an error instead of a fake answer.
        if (switched) {
          throw new GeminiWebError('every car returned a canned refusal', CODES.SERVER, { retryable: true })
        }
        apologies++
        if (apologies > APOLOGY_RETRIES) {
          // The same car keeps refusing: this is a car window, not a fluke.
          switched = true
          await switchCar('the car returned a canned refusal')
        }
      }
    }

    const task = run()
    task.then((turn) => { result = turn }, (error) => { failure = error }).finally(() => {
      const wake = notify
      notify = undefined
      wake?.()
    })

    // Drain what the running turn pushes.
    for (;;) {
      if (pending.length > 0) {
        yield pending.shift()
        continue
      }
      if (result !== undefined || failure !== undefined) break
      await new Promise((resolve) => { notify = resolve })
    }
    if (failure !== undefined) {
      // A dropped or car-shaped failure is rebuilt for the next turn, not this one.
      if (!signal?.aborted) {
        if (failure.code === CODES.AUTH || failure.code === CODES.TRANSPORT || failure.code === CODES.TIMEOUT) {
          this.options.sessions.invalidate(failure.message, session)
        } else if (failure.code === CODES.SERVER || failure.code === CODES.QUOTA || failure.code === CODES.RATE_LIMIT) {
          // The car answered as unusable; drop it so the next attempt re-ranks.
          this.options.sessions.invalidate(failure.message, session)
          this.options.sessions.discardCar?.(session.carId)
        }
      }
      throw asFailure(failure, CODES.SERVER)
    }

    // A tool envelope is not prose, so it must be recognized before the held-back
    // tail is emitted — emitting first would stream the JSON as the answer.
    const calls = toolCallsOf(result.text, options.tools)
    const answer = calls === undefined ? result.text : ''
    if (answer.length > textSent) {
      if (!textStarted) {
        textStarted = true
        textIndex = nextIndex++
        yield { type: 'block-start', index: textIndex, blockType: 'text' }
      }
      yield { type: 'text-delta', index: textIndex, text: answer.slice(textSent) }
      textSent = answer.length
    }

    let reason = { kind: 'stop' }
    if (calls === undefined) {
      if (textStarted) {
        yield { type: 'block-end', index: textIndex, block: { type: 'text', text: answer } }
      } else if (!reasoningStarted) {
        // Neither an answer nor a thinking panel: the site produced nothing.
        throw new GeminiWebError('Gemini-Web returned no content', CODES.EMPTY)
      }
    } else {
      // The envelope is not prose. It was held back precisely so it never
      // streamed as text, so the calls take the text block's place — and a text
      // block that did open must still be closed, or the stream ends unbalanced.
      if (textStarted) {
        yield { type: 'block-end', index: textIndex, block: { type: 'text', text: result.text.slice(0, textSent) } }
      }
      reason = { kind: 'tool-calls' }
      for (const call of calls) {
        const index = nextIndex++
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id: call.id, name: call.name, argumentsDelta: call.arguments }
        yield { type: 'block-end', index, block: { type: 'tool-call', ...call } }
      }
    }
    if (reasoningStarted) {
      yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoningText } }
    }

    yield {
      type: 'usage',
      // The site reports no token counts; these estimates keep the meter
      // populated without pretending to measure.
      usage: {
        inputTokens: Math.ceil((head.length + result.text.length) / 4),
        outputTokens: Math.ceil((result.text.length + reasoningText.length) / 4),
      },
    }
    yield { type: 'finish', reason }

    if (result.conv !== undefined && result.resp !== undefined) {
      this.threads.set(key, {
        conv: result.conv,
        resp: result.resp,
        head,
        messages: options.messages.length,
        turns: (this.threads.get(key)?.turns ?? 0) + 1,
        at: Date.now(),
      })
      this.pruneThreads()
    }
    this.options.sessions.warm(true)
  }

  /**
   * The key identifying one upstream conversation.
   *
   * A digest of the first user message and its first attachment. A prefix of the
   * text was enough for two unrelated conversations with the same opening line
   * to share one upstream thread, which crossed their contexts.
   * @param {readonly object[]} messages - the request history.
   * @returns {string} the conversation digest.
   */
  threadKey(messages) {
    const first = messages.find((message) => message.role === 'user')
    const attachment = Array.isArray(first?.content)
      ? first.content.find((block) => block?.type === 'image')?.attachment?.attachmentId
      : undefined
    return createHash('sha256').update(`${textOf(first)}\u0000${attachment ?? ''}`).digest('hex').slice(0, 32)
  }

  /**
   * The thread to continue, when it is still valid for this exact head.
   *
   * A thread started under a different tools preamble or system prompt cannot be
   * continued by sending only the new turn: upstream would have neither, so the
   * history has to be replayed as text instead.
   * @param {string} key - the conversation key.
   * @param {string} head - this request's head.
   * @param {number} [length] - the request's message count, to detect a rewind.
   * @returns {{ conv: string, resp: string } | undefined} the upstream ids.
   */
  threadOf(key, head, length) {
    const thread = this.threads.get(key)
    if (thread === undefined) return undefined
    // A shorter history than the one this thread answered means the conversation
    // was rewound or forked; continuing upstream would answer a different chat.
    if (length !== undefined && length < thread.messages) {
      this.threads.delete(key)
      return undefined
    }
    if (thread.head !== head || thread.turns >= MAX_THREAD_TURNS || Date.now() - thread.at > SESSION_TTL_MS) {
      this.threads.delete(key)
      return undefined
    }
    return { conv: thread.conv, resp: thread.resp }
  }

  /** Drop expired and oldest threads, keeping the map bounded. */
  pruneThreads() {
    const now = Date.now()
    for (const [key, thread] of this.threads) {
      if (now - thread.at > SESSION_TTL_MS) this.threads.delete(key)
    }
    while (this.threads.size > 200) this.threads.delete(this.threads.keys().next().value)
  }
}
