/**
 * The Harness LLM adapter for a Gemini-Web site.
 *
 * It speaks the site's own HTTP protocol directly: no gateway, no local port,
 * no OpenAI-shaped hop. One turn is one batchexecute RPC whose frames are
 * translated into the Harness stream vocabulary as they arrive.
 *
 * The adapter imports nothing. A bundle installed from GitHub resolves no
 * `@deepseek-ai/*` package, and the published copies are different module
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
 *   - The site sometimes answers a real request with a canned apology. It is
 *     transient (the identical request recovers it), so the answer's first
 *     characters are held back and an apology is repeated instead of shown.
 *
 * @module dsh-gemini-web/adapter
 */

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

/** How many times a canned apology is repeated on the same car. */
const APOLOGY_RETRIES = 2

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

/** The site's canned apology, returned in place of a real answer. */
const CANNED_APOLOGY = /encountering an error|encountered an error|having a hard time fulfilling/i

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
  const last = rest[rest.length - 1]
  const current = last === undefined ? '' : textOf(last)
  let body = current
  if (!threaded) {
    // No upstream thread — a fresh session, or one this process never adopted after
    // a restart — so the model has no history at all, and all of it must be replayed
    // as text. It has to come from the whole request, not just this step's messages:
    // this step's slice holds one line, which is how a restarted session looked
    // empty to the model.
    // Bounded, because a long conversation would otherwise re-send everything on
    // every turn after a restart: the newest lines are the ones that matter.
    const earlier = messages
      .filter((message) => message.role !== 'system' && message.role !== 'tool')
      .filter((message) => message !== last && textOf(message) !== '')
      .slice(-REPLAY_TURNS)
    if (earlier.length > 0) {
      const lines = earlier.map((message) => `${message.role === 'assistant' ? 'Assistant' : 'User'}: ${textOf(message)}`)
      body = `以下是此前的对话，请据此继续：\n\n${lines.join('\n\n')}\n\nUser: ${current}`
    }
  }
  if (results.length > 0) {
    const result = results[results.length - 1]
    // A tool-result image is uploaded alongside this prompt rather than described
    // in it, so name it. The count comes from the same fresh slice the uploader
    // reads, so this note can never claim an image that was not sent.
    const described = textOf(result)
    const images = Array.isArray(result.content)
      ? result.content.filter((block) => block?.type === 'image').length
      : 0
    const note = images === 0
      ? described
      : `${described}${described === '' ? '' : '\n'}（本次请求另附 ${images} 张图片）`
    body = `Tool result from ${result.toolCallId ?? 'tool'}:\n${note}\n\n${body}`
  }
  return head === '' ? body : `${head}\n\n${body}`
}

/**
 * Pull a tool-call envelope out of an answer.
 *
 * The prompt asks for JSON only when a tool is wanted, so a JSON object naming
 * an offered tool is a call and everything else is prose.
 * @param {string} text - the settled answer.
 * @param {readonly { name: string }[] | undefined} tools - the offered tools.
 * @returns {{ id: string, name: string, arguments: string }[] | undefined} the calls.
 */
function toolCallsOf(text, tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  const offered = new Set(tools.map((tool) => tool.name).filter(Boolean))
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim()
  // The whole answer first, then any JSON object padded with prose.
  const candidates = trimmed.startsWith('{') ? [trimmed] : []
  for (const match of text.matchAll(/\{[\s\S]*?\}(?=\s*(?:```|$|\n\{))/g)) {
    if (match[0] !== trimmed) candidates.push(match[0])
  }
  for (const candidate of candidates) {
    let parsed
    try {
      parsed = JSON.parse(candidate)
    } catch {
      continue
    }
    const list = Array.isArray(parsed?.tool_calls) ? parsed.tool_calls : (parsed?.name ? [parsed] : [])
    const calls = list
      .filter((call) => call && offered.has(call.name))
      .map((call, index) => ({
        id: `call_${Date.now().toString(36)}_${index}`,
        name: call.name,
        arguments: JSON.stringify(call.arguments ?? {}),
      }))
    if (calls.length > 0) return calls
  }
  return undefined
}

/**
 * The messages the model has not answered yet: everything after the last
 * assistant turn.
 *
 * One definition, used by both the prompt and the image collection, so a tool
 * result is either described *and* uploaded or neither. The old pair drifted —
 * the prompt described a tool-result image it was not given.
 * @param {readonly object[]} messages - the request history.
 * @returns {readonly object[]} the new input of this step.
 */
function freshOf(messages) {
  return messages.slice(messages.findLastIndex((message) => message.role === 'assistant') + 1)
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
 * the model sees a conversation with no pictures in it at all. That case is the
 * one that answered "I see no image" about a picture pasted several turns ago.
 * @param {readonly object[]} messages - the request history.
 * @param {boolean} threaded - whether the upstream thread continues.
 * @param {(ref: object) => Promise<{ data: Uint8Array, mediaType: string } | undefined>} readImage - attachment reader.
 * @param {AbortSignal | undefined} signal - cancellation.
 * @returns {Promise<object[]>} upload payloads.
 */
async function imagesOf(messages, threaded, readImage, signal) {
  const considered = threaded ? freshOf(messages) : messages
  const images = []
  for (const message of considered) {
    if (!Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block?.type !== 'image') continue
      const stored = await readImage(block.attachment)
      if (stored === undefined) continue
      signal?.throwIfAborted()
      images.push({ ...stored, name: block.attachment?.name })
    }
  }
  return images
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
   * @param {(message: string) => void} [options.log] - diagnostic sink.
   */
  constructor(options) {
    this.options = options
    /** Upstream threads, keyed by the conversation's own first user message. */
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
   * @param {AbortSignal} [signal] - cancellation of the model lookup.
   * @returns {Promise<{ model: object, stream: (options: object) => AsyncIterable<object> }>} the bound call.
   */
  async prepareCall(provider, model, signal) {
    return { model: await this.resolveModel(provider, model, signal), stream: (options) => this.generate(options) }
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

    const account = (await this.options.readAccount()) ?? {}
    const language = account.language ?? 'zh-CN'
    let session = await this.options.sessions.ensure()
    const head = [toolsPreamble(options.tools), options.system ?? ''].filter(Boolean).join('\n\n')
    const key = this.threadKey(options.messages)
    const thread = this.threadOf(key, head)
    /** Whether this turn continues an upstream conversation. */
    const threaded = thread !== undefined
    const images = await imagesOf(options.messages, threaded, this.options.readImage, signal)
    const uploaded = []
    for (const image of images) uploaded.push(...await uploadImage(session.base, session.cookies, image, signal))
    signal?.throwIfAborted()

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
    // Reasoning only ever grows, across an apology retry too: a retried turn
    // must not append a second copy of what it already showed.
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

    /**
     * Run one upstream turn.
     *
     * Two things are repeated here, and nothing else:
     *
     *   - A canned apology, which is a successful stream the retry policy cannot
     *     see, retried while still nothing has been shown to the user.
     *   - An auth failure on the first attempt. A session is adopted from the
     *     last run without asking the site (that is what makes a warm start
     *     free), so the first turn after a long gap is where a cookie that has
     *     since expired shows up. Rebuilding costs a login and heals the turn
     *     instead of surfacing an error.
     */
    const run = async () => {
      for (let apology = 0, healed = false; ;) {
        let turn
        try {
          turn = await streamTurn(session, {
            inner: buildInner(promptOf(options.messages, head, threaded), thread, {
              mode: modeOf(suffix),
              level: levelOf(options.reasoningEffort),
              language,
              images: uploaded.length === 0 ? undefined : uploaded,
            }),
            mode: modeOf(suffix),
            level: levelOf(options.reasoningEffort),
            language,
          }, (update) => {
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
          if (ENVELOPE_START.test(update.text) || CANNED_APOLOGY.test(update.text)) return
          holding = false
          textStarted = true
          textIndex = nextIndex++
          push({ type: 'block-start', index: textIndex, blockType: 'text' })
          push({ type: 'text-delta', index: textIndex, text: update.text })
          textSent = update.text.length
        }, signal)
        } catch (error) {
          // The adopted session was no longer honoured. Rebuild once, then run
          // the identical request again: retrying is safe because nothing has
          // been streamed yet — the same reason an apology may be repeated.
          if (error?.code === CODES.AUTH && !healed) {
            healed = true
            this.options.sessions.invalidate('upstream rejected the held session')
            session = await this.options.sessions.rebuild()
            continue
          }
          throw error
        }
        if (!CANNED_APOLOGY.test(turn.text) || apology >= APOLOGY_RETRIES) return turn
        apology++
      }
    }

    void run().then((turn) => { result = turn }, (error) => { failure = error }).finally(() => {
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
      // A dropped session is rebuilt for the next turn, not this one.
      if (failure.code === CODES.AUTH || failure.code === CODES.TRANSPORT) {
        this.options.sessions.invalidate(failure.message)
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
      // streamed as text, so the calls take the text block's place.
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
        inputTokens: Math.ceil(JSON.stringify(options.messages).length / 4),
        outputTokens: Math.ceil(answer.length / 4),
      },
    }
    yield { type: 'finish', reason }

    if (result.conv !== undefined && result.resp !== undefined) {
      this.threads.set(key, {
        conv: result.conv,
        resp: result.resp,
        head,
        turns: (this.threads.get(key)?.turns ?? 0) + 1,
        at: Date.now(),
      })
      this.pruneThreads()
    }
    this.options.sessions.warm(true)
  }

  /**
   * The key identifying one upstream conversation.
   * @param {readonly object[]} messages - the request history.
   * @returns {string} the conversation's own first user message.
   */
  threadKey(messages) {
    const first = messages.find((message) => message.role === 'user')
    return textOf(first).slice(0, 400)
  }

  /**
   * The thread to continue, when it is still valid for this exact head.
   *
   * A thread started under a different tools preamble or system prompt cannot be
   * continued by sending only the new turn: upstream would have neither, so the
   * history has to be replayed as text instead.
   * @param {string} key - the conversation key.
   * @param {string} head - this request's head.
   * @returns {{ conv: string, resp: string } | undefined} the upstream ids.
   */
  threadOf(key, head) {
    const thread = this.threads.get(key)
    if (thread === undefined) return undefined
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
