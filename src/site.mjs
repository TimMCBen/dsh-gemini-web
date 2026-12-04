/**
 * The Gemini-Web site client.
 *
 * Every step is a plain HTTP call the site's own browser bundle makes: password
 * login, car (instance) entry, the page-token scrape, image upload, and the
 * batchexecute StreamGenerate RPC. Nothing here parses or drives a web page.
 *
 * State that survives a restart — the session cookies and the car they are
 * bound to — is the caller's to persist; this module only mints it.
 *
 * @module dsh-gemini-web/site
 */

import { randomUUID } from 'node:crypto'

import { CODES, GeminiWebError } from './failure.mjs'

/** Browser user agent. The site refuses requests its own client would not make. */
export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** StreamGenerate path; the frontend service name is stable across deployments. */
const RPC_PATH = '/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate'

/** Model id → the `x-goog-ext-525001261-jspb` slot-14 mode code. */
const MODES = { auto: 6, hydrogen: 1, neon: 3 }

/** Thinking level → `inner[80]` and header slot 15. */
const LEVELS = { low: 1, medium: 4, high: 2, max: 2 }

/** The site's code for "this account cannot use Gemini right now" — transient. */
const CODE_TRANSIENT = 1061

/** The site's code for a real quota stop, which is not worth retrying. */
const CODE_QUOTA = 1003

/** How long a body may stay silent before the turn is treated as lost. */
const STALL_MS = 45_000

function abortErrorOf(signal, fallback) {
  return signal?.reason ?? fallback ?? new DOMException('The operation was aborted.', 'AbortError')
}

function sleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(abortErrorOf(signal))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortErrorOf(signal))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Normalize `(signal, options)` or `({ signal, tries })` call forms. */
function callOptions(signalOrOptions, options) {
  if (signalOrOptions && typeof signalOrOptions === 'object' && !('aborted' in signalOrOptions)) {
    return { signal: signalOrOptions.signal, tries: signalOrOptions.tries }
  }
  return { signal: signalOrOptions, tries: options?.tries }
}

/**
 * True for a failure a repeated request can survive: a dropped socket, a
 * timeout, a 5xx. Everything else is the site's answer.
 * @param {unknown} error - a caught value.
 * @returns {boolean} whether the request is worth repeating.
 */
export function isRetryable(error) {
  return error?.retryable === true
}

/**
 * One request with a deadline, retried while the failure is transport-level.
 *
 * The site drops TLS connections and stalls far more often than a normal API,
 * so every call gets a deadline; without one a stuck socket holds a whole
 * session build open.
 *
 * @param {string} url - absolute URL.
 * @param {RequestInit} init - fetch options.
 * @param {{ tries?: number, timeoutMs?: number }} [options] - retry budget and per-try deadline.
 * @returns {Promise<Response>} the first non-retryable response.
 * @throws {GeminiWebError} `TRANSPORT` when every try failed, `SERVER` for a 5xx.
 */
export async function request(url, init = {}, options = {}) {
  const tries = options.tries ?? 4
  const timeoutMs = options.timeoutMs ?? 20_000
  let last
  for (let attempt = 0; attempt < tries; attempt++) {
    if (init.signal?.aborted) throw abortErrorOf(init.signal)
    // The deadline covers the wait for headers only: a StreamGenerate body
    // legitimately runs for minutes and is guarded by its own idle timer.
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetch(url, {
        ...init,
        signal: init.signal === undefined ? controller.signal : AbortSignal.any([init.signal, controller.signal]),
      })
      // A 5xx is the site failing, not answering; a 4xx is an answer.
      if (response.status < 500) return response
      await response.body?.cancel?.().catch(() => {})
      last = new GeminiWebError(`site returned HTTP ${response.status}`, CODES.SERVER, { retryable: true })
    } catch (error) {
      if (init.signal?.aborted) throw abortErrorOf(init.signal, error)
      const timedOut = controller.signal.aborted
      last = new GeminiWebError(
        timedOut ? `site timed out after ${timeoutMs}ms` : `site unreachable: ${error?.message ?? 'unknown'}`,
        timedOut ? CODES.TIMEOUT : CODES.TRANSPORT,
        { cause: error, retryable: true },
      )
    } finally {
      clearTimeout(timer)
    }
    if (attempt < tries - 1) await sleep(300 * (attempt + 1), init.signal)
  }
  throw last
}

/**
 * The `name=value` pairs of every `Set-Cookie` on a response.
 * @param {Response} response - the response.
 * @returns {string[]} cookie pairs, ready to join with `; `.
 */
export function cookiePairs(response) {
  return response.headers.getSetCookie().map((cookie) => cookie.split(';')[0].trim()).filter(Boolean)
}

/** Merge cookie jars, keeping the newest value per cookie name. */
export function mergeCookies(base, incoming) {
  const jar = new Map()
  for (const cookie of [...base, ...incoming]) {
    const pair = String(cookie ?? '').split(';')[0].trim()
    const eq = pair.indexOf('=')
    if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair)
  }
  return [...jar.values()]
}

/** The cookie header value for a jar. */
const cookieHeader = (cookies) => cookies.join('; ')

/**
 * Read a bounded JSON body, or throw a classified failure.
 * @param {Response} response - the response.
 * @param {string} what - what was being read, for the message.
 * @returns {Promise<any>} the parsed body.
 */
async function jsonOf(response, what) {
  const body = await response.text()
  if (!response.ok) {
    if (response.status === 429) {
      throw new GeminiWebError(`${what} HTTP 429: ${body.slice(0, 200)}`, CODES.RATE_LIMIT, { retryable: true })
    }
    throw new GeminiWebError(`${what} HTTP ${response.status}: ${body.slice(0, 200)}`, CODES.AUTH)
  }
  try {
    return JSON.parse(body)
  } catch (error) {
    throw new GeminiWebError(`${what} returned non-JSON: ${body.slice(0, 200)}`, CODES.SERVER, { cause: error })
  }
}

/**
 * Password login. The site mints a session cookie good for about a day, which
 * is why the caller persists it instead of logging in again.
 * @param {string} base - site origin, no trailing slash.
 * @param {{ userToken: string, password: string }} account - the configured account.
 * @param {AbortSignal | { signal?: AbortSignal, tries?: number }} [signal] - cancellation or options.
 * @param {{ tries?: number }} [options] - optional request options.
 * @returns {Promise<string[]>} the cookie jar.
 */
export async function login(base, account, signal, options) {
  const { signal: resolvedSignal, tries } = callOptions(signal, options)
  const response = await request(`${base}/frontend-api/login`, {
    method: 'POST',
    signal: resolvedSignal,
    headers: { 'content-type': 'application/json', 'user-agent': UA },
    body: JSON.stringify({ userToken: account.userToken, password: account.password }),
  }, tries === undefined ? undefined : { tries })
  const body = await jsonOf(response, 'login')
  // The site answers 200 with a code for a wrong password, so a status check
  // alone would report success and then fail on the first RPC.
  if (body?.code !== 1) throw new GeminiWebError(`login rejected: ${body?.msg ?? 'no reason given'}`, CODES.AUTH)
  const cookies = mergeCookies([], cookiePairs(response))
  if (cookies.length === 0) throw new GeminiWebError('login returned no session cookie', CODES.AUTH)
  return cookies
}

/**
 * List the account's cars (model instances), each with its quota reading.
 * @param {string} base - site origin.
 * @param {string[]} cookies - the cookie jar.
 * @param {AbortSignal | { signal?: AbortSignal, tries?: number }} [signal] - cancellation or options.
 * @param {{ tries?: number }} [options] - optional request options.
 * @returns {Promise<any[]>} the car entries as the site reports them.
 */
export async function listCars(base, cookies, signal, options) {
  const { signal: resolvedSignal, tries } = callOptions(signal, options)
  const response = await request(`${base}/frontend-api/geminiCarpage`, {
    method: 'POST',
    signal: resolvedSignal,
    headers: { 'content-type': 'application/json', 'user-agent': UA, cookie: cookieHeader(cookies) },
    body: JSON.stringify({ page: 1, size: 200 }),
  }, tries === undefined ? undefined : { tries })
  const body = await jsonOf(response, 'car list')
  return Array.isArray(body?.data?.list) ? body.data.list : []
}

/**
 * The cars this account can actually use, best first.
 *
 * Ultra cars are excluded before any attempt: they answer `您不是Ultra用户` for a
 * non-Ultra account, and every refusal costs a round trip. Cars reporting a
 * pending quota reset are skipped for the same reason — the site will refuse
 * the turn.
 * @param {any[]} cars - entries from {@link listCars}.
 * @returns {any[]} usable cars, most remaining quota first.
 */
export function usableCars(cars) {
  const remaining = (car) => {
    const five = car?.usage?.five_hour
    const weekly = car?.usage?.weekly
    return Math.min(
      five == null ? 100 : Number(five.remaining_percent ?? 100),
      weekly == null ? 100 : Number(weekly.remaining_percent ?? 100),
    )
  }
  return cars
    .filter((car) => car?.carID
      && Number(car.status) === 1
      && !(Number(car.clears_in_usage) > 0)
      && car.isUltra !== true)
    .sort((a, b) => remaining(b) - remaining(a))
}

/**
 * Enter one car, binding the session cookies to it.
 * @param {string} base - site origin.
 * @param {string[]} cookies - the cookie jar from login.
 * @param {string} carId - the car to enter.
 * @param {string} carType - the site's car family (`gemini`).
 * @param {AbortSignal | { signal?: AbortSignal, tries?: number }} [signal] - cancellation or options.
 * @param {{ tries?: number }} [options] - optional request options.
 * @returns {Promise<string[]>} the jar, now carrying the car binding.
 */
export async function enterCar(base, cookies, carId, carType, signal, options) {
  const { signal: resolvedSignal, tries } = callOptions(signal, options)
  const response = await request(
    `${base}/auth/loginSession?carid=${encodeURIComponent(carId)}&carType=${encodeURIComponent(carType)}`,
    { signal: resolvedSignal, headers: { cookie: cookieHeader(cookies), 'user-agent': UA } },
    tries === undefined ? undefined : { tries },
  )
  const body = await jsonOf(response, `enter car ${carId}`)
  // Success answers {"code":1,"data":"/app"}; a refusal answers code 0 with a
  // reason, and that reason is the only thing that says which car to avoid.
  if (body?.code !== 1) {
    throw new GeminiWebError(`car ${carId} unusable: ${body?.msg ?? 'no reason given'}`, CODES.SERVER)
  }
  return mergeCookies(cookies, cookiePairs(response))
}

/**
 * Scrape the three page tokens every RPC needs from the app shell.
 *
 * The shell is about a megabyte and the site ignores `Range`, so this is one
 * full read. The tokens belong to the car session rather than to a request, so
 * they are persisted beside it and a restart does not pay for this again.
 * @param {string} base - site origin.
 * @param {string[]} cookies - the cookie jar, after car entry.
 * @param {AbortSignal | { signal?: AbortSignal, tries?: number }} [signal] - cancellation or options.
 * @param {{ tries?: number }} [options] - optional request options.
 * @returns {Promise<{ tokens: { at: string, fsid: string, bl: string }, cookies: string[] }>} tokens and the jar.
 */
export async function pageTokens(base, cookies, signal, options) {
  const { signal: resolvedSignal, tries } = callOptions(signal, options)
  const response = await request(
    `${base}/app/`,
    { signal: resolvedSignal, headers: { cookie: cookieHeader(cookies), 'user-agent': UA } },
    tries === undefined ? undefined : { tries },
  )
  if (response.status === 429) {
    await response.body?.cancel?.().catch(() => {})
    throw new GeminiWebError('app shell rate limited (HTTP 429)', CODES.RATE_LIMIT, { retryable: true })
  }
  const html = await response.text()
  const pick = (name) => html.match(new RegExp(`"${name}":"([^"]+)"`))?.[1]
  const tokens = { at: pick('SNlM0e'), fsid: pick('FdrFJe'), bl: pick('cfb2h') }
  if (!tokens.at || !tokens.fsid || !tokens.bl) {
    throw new GeminiWebError('app shell carries no page tokens; the session is not authenticated', CODES.AUTH)
  }
  return { tokens, cookies: mergeCookies(cookies, cookiePairs(response)) }
}

/**
 * Upload one image and return the blob reference the RPC body expects.
 *
 * A two-step resumable upload: `start` answers the upload URL in a header, then
 * the bytes are finalized against it. The body references the uploaded path,
 * never the bytes.
 * @param {string} base - site origin.
 * @param {string[]} cookies - the cookie jar.
 * @param {{ data: Uint8Array, mediaType: string, name?: string }} image - bytes and type.
 * @param {AbortSignal} [signal] - cancellation.
 * @returns {Promise<unknown>} the `inner[0][3]` entry.
 */
export async function uploadImage(base, cookies, image, signal) {
  const name = image.name ?? `image.${image.mediaType.split('/')[1] ?? 'png'}`
  const shared = {
    'user-agent': UA,
    cookie: cookieHeader(cookies),
    origin: base,
    referer: `${base}/`,
    'push-id': 'feeds/mcudyrk2a4khkz',
    'x-tenant-id': 'bard-storage',
    'x-goog-upload-protocol': 'resumable',
  }
  const start = await request(`${base}/gemini/push/upload/`, {
    method: 'POST',
    signal,
    headers: {
      ...shared,
      'content-type': 'application/x-www-form-urlencoded;charset=UTF-8',
      'x-goog-upload-command': 'start',
      'x-goog-upload-header-content-length': String(image.data.length),
    },
    body: `File name: ${name}`,
  })
  const uploadUrl = start.headers.get('x-goog-upload-url')
  await start.body?.cancel?.().catch(() => {})
  if (start.status === 401 || start.status === 403) {
    throw new GeminiWebError(`image upload unauthorized (HTTP ${start.status})`, CODES.AUTH)
  }
  if (uploadUrl === null) {
    throw new GeminiWebError(`image upload refused (HTTP ${start.status})`, CODES.SERVER, { retryable: start.status >= 500 })
  }
  const done = await request(uploadUrl, {
    method: 'POST',
    signal,
    headers: {
      ...shared,
      'content-type': 'application/x-www-form-urlencoded;charset=utf-8',
      'x-goog-upload-command': 'upload, finalize',
      'x-goog-upload-offset': '0',
    },
    body: image.data,
  })
  const blob = (await done.text()).trim()
  if (done.status === 401 || done.status === 403) {
    throw new GeminiWebError(`image upload unauthorized (HTTP ${done.status})`, CODES.AUTH)
  }
  if (!done.ok || !blob.startsWith('/')) {
    throw new GeminiWebError(`image upload failed (HTTP ${done.status}): ${blob.slice(0, 160)}`, CODES.SERVER)
  }
  // Exactly the shape the page's own client builds for inner[0][3].
  return [[[blob, 1, null, image.mediaType, randomUUID()], name, null, null, null, null, null, null, [0]]]
}

/** The `x-goog-ext-525001261-jspb` mode header. */
function modeHeader(mode, level, language) {
  const header = new Array(20).fill(null)
  header[0] = 1
  header[6] = language
  header[14] = mode
  header[15] = level > 0 ? level : null
  header[16] = randomUUID().toUpperCase()
  return JSON.stringify(header)
}

/**
 * Build the `inner` request array.
 *
 * A 99-slot sparse array is what the page's own client sends. Every slot not
 * set here is either per-session experiment noise the site accepts as null or a
 * value derived server-side from the mode header, verified by holding the body
 * fixed and varying only that header.
 * @param {string} prompt - the user-facing text.
 * @param {{ conv?: string, resp?: string } | undefined} thread - upstream ids to continue.
 * @param {{ mode: number, level: number, language: string, images?: unknown[] }} options - request shape.
 * @returns {unknown[]} the inner array.
 */
export function buildInner(prompt, thread, options) {
  const inner = new Array(99).fill(null)
  inner[0] = [prompt, 0, null, options.images ?? null, null, null, 0]
  inner[1] = [options.language]
  if (thread !== undefined) inner[2] = [thread.conv, thread.resp]
  inner[6] = [1]
  inner[7] = 1
  inner[10] = 1
  inner[11] = 0
  inner[18] = 0
  inner[27] = 1
  inner[30] = [4, 27, 28, 16, 19, 12]
  inner[41] = [2]
  inner[49] = 0
  inner[53] = 0
  inner[61] = []
  inner[68] = 2
  if (options.level > 0) {
    inner[80] = options.level
    // `inner[96]` is 1 only on the request right after the thinking picker was
    // touched; replaying it keeps an explicit level accepted and is harmless.
    inner[96] = 1
  }
  return inner
}

/**
 * Incremental O(N) JSON frame scanner for the response body.
 *
 * The body is `)]}'` then length-prefixed blocks, but the lengths are not
 * reliable, so each block is found by scanning to its balanced closing bracket
 * while preserving parser state across chunks.
 * @param {(frame: unknown[]) => void} onFrame - receives each complete frame.
 * @returns {(chunk: string) => void} push function for decoded chunks.
 */
function createFrameScanner(onFrame) {
  let buf = ''
  let scanPos = 0
  let start = -1
  let depth = 0
  let inString = false
  let escaped = false
  return (chunk) => {
    if (!chunk) return
    buf += chunk
    while (scanPos < buf.length) {
      if (start < 0) {
        const found = buf.indexOf('[', scanPos)
        if (found < 0) {
          buf = ''
          scanPos = 0
          return
        }
        start = found
        scanPos = found
        depth = 0
        inString = false
        escaped = false
      }
      for (; scanPos < buf.length; scanPos++) {
        const character = buf[scanPos]
        if (inString) {
          if (escaped) escaped = false
          else if (character === '\\') escaped = true
          else if (character === '"') inString = false
          continue
        }
        if (character === '"') inString = true
        else if (character === '[') depth++
        else if (character === ']') {
          depth--
          if (depth === 0) {
            const end = scanPos + 1
            try {
              onFrame(JSON.parse(buf.slice(start, end)))
            } catch {
              // A malformed frame contributes nothing; later frames still carry
              // the answer, so it never fails the turn.
            }
            buf = buf.slice(end)
            scanPos = 0
            start = -1
            break
          }
        }
      }
    }
    if (start > 0) {
      buf = buf.slice(start)
      scanPos -= start
      start = 0
    }
  }
}

/**
 * Step titles from the response's collapsible thinking panel.
 * @param {unknown} candidate - the turn candidate.
 * @returns {string[]} the step titles, in order.
 */
function stepsOf(candidate) {
  const list = candidate?.[37]?.[1]
  if (!Array.isArray(list)) return []
  return list.map((step) => String(step?.[0] ?? '').trim()).filter(Boolean)
}

/**
 * Call StreamGenerate and decode the turn as it arrives.
 *
 * The site genuinely streams: thinking titles land seconds before any answer
 * text, so both are reported as they grow. A body that stops producing frames
 * is a lost turn — the site can hold a dead socket open for minutes — so an
 * idle gap fails it instead of leaving the caller blank.
 * @param {{ base: string, cookies: string[], tokens: { at: string, fsid: string, bl: string } }} session - the live session.
 * @param {{ inner: unknown[], mode: number, level: number, language: string }} payload - the request.
 * @param {(update: { steps: string[], text: string }) => void} [onGrow] - called on every growth.
 * @param {AbortSignal} [signal] - cancellation.
 * @returns {Promise<{ text: string, steps: string[], conv?: string, resp?: string }>} the settled turn.
 */
export async function streamTurn(session, payload, onGrow, signal) {
  const { base, cookies, tokens } = session
  const url = `${base}${RPC_PATH}?bl=${encodeURIComponent(tokens.bl)}&f.sid=${encodeURIComponent(tokens.fsid)}`
    + `&hl=${encodeURIComponent(payload.language)}&_reqid=${Math.floor(100000 + Math.random() * 900000)}&rt=c`
  const response = await request(url, {
    method: 'POST',
    signal,
    headers: {
      'content-type': 'application/x-www-form-urlencoded;charset=utf-8',
      'user-agent': UA,
      cookie: cookieHeader(cookies),
      origin: base,
      referer: `${base}/app/`,
      'x-same-domain': '1',
      'x-goog-ext-525001261-jspb': modeHeader(payload.mode, payload.level, payload.language),
      'x-goog-ext-73010989-jspb': '[0]',
      'x-goog-ext-73010990-jspb': '[0,0,0]',
    },
    body: new URLSearchParams({ at: tokens.at, 'f.req': JSON.stringify([null, JSON.stringify(payload.inner)]) }).toString(),
  }, { tries: 1, timeoutMs: 25_000 })
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    if (response.status === 401 || response.status === 403) {
      throw new GeminiWebError(`StreamGenerate unauthorized (HTTP ${response.status})`, CODES.AUTH)
    }
    if (response.status === 429) {
      throw new GeminiWebError('StreamGenerate rate limited (HTTP 429)', CODES.RATE_LIMIT, { retryable: true })
    }
    throw new GeminiWebError(`StreamGenerate HTTP ${response.status}: ${body.slice(0, 200)}`, CODES.UNKNOWN)
  }
  if (response.body === null) throw new GeminiWebError('StreamGenerate returned no body', CODES.TRANSPORT, { retryable: true })

  let text = ''
  let steps = []
  let conv
  let resp
  let upstream
  const handle = (frame) => {
    for (const row of frame) {
      if (!Array.isArray(row) || row[0] !== 'wrb.fr') continue
      if (typeof row[2] !== 'string') {
        const match = JSON.stringify(row).match(/BardErrorInfo[^[]*\[(\d+)[^"]*"([^"]+)"/)
        if (match) upstream = { code: Number(match[1]), message: match[2] }
        continue
      }
      let data
      try {
        data = JSON.parse(row[2])
      } catch {
        continue
      }
      if (Array.isArray(data?.[1])) {
        conv = data[1][0] || conv
        resp = data[1][1] || resp
      }
      const candidate = data?.[4]?.[0]
      if (!Array.isArray(candidate)) continue
      const titles = stepsOf(candidate)
      const answer = typeof candidate?.[1]?.[0] === 'string' ? candidate[1][0] : ''
      const nextSteps = titles.length > steps.length ? titles : steps
      const nextText = answer.length > text.length ? answer : text
      if (nextSteps === steps && nextText === text) continue
      steps = nextSteps
      text = nextText
      onGrow?.({ steps, text })
    }
  }

  const scan = createFrameScanner(handle)
  const decoder = new TextDecoder()
  const reader = response.body.getReader()
  let idle = false
  const onAbort = () => { void reader.cancel().catch(() => {}) }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    for (;;) {
      // One idle deadline per read: a turn that stopped talking is already lost.
      const timer = setTimeout(() => {
        idle = true
        void reader.cancel().catch(() => {})
      }, STALL_MS)
      let outcome
      try {
        outcome = await reader.read()
      } finally {
        clearTimeout(timer)
      }
      if (outcome.done) break
      scan(decoder.decode(outcome.value, { stream: true }))
    }
    if (!idle && !signal?.aborted) scan(decoder.decode())
  } catch (error) {
    if (signal?.aborted) throw abortErrorOf(signal, error)
    // A cancelled reader surfaces whatever the socket did; the turn is unusable
    // either way, so a stall and a reset leave as the same retryable failure.
    throw new GeminiWebError(`stream broke: ${error?.message ?? 'unknown'}`, CODES.TRANSPORT, { cause: error, retryable: true })
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
  if (signal?.aborted) throw abortErrorOf(signal)
  if (idle) throw new GeminiWebError(`upstream stream stalled for ${STALL_MS}ms`, CODES.TIMEOUT, { retryable: true })
  if (upstream !== undefined) {
    // 1061 reads as account-level but is transient: the same car serves turns
    // again after a rebuild. 1003 is a real quota stop, and retrying it only
    // burns the account's time.
    if (upstream.code === CODE_QUOTA) {
      throw new GeminiWebError(`upstream ${upstream.code}: ${upstream.message}`, CODES.QUOTA)
    }
    if (upstream.code === CODE_TRANSIENT) {
      throw new GeminiWebError(`upstream ${upstream.code}: ${upstream.message}`, CODES.SERVER, { retryable: true })
    }
    throw new GeminiWebError(`upstream ${upstream.code}: ${upstream.message}`, CODES.UNKNOWN)
  }
  return { text, steps, conv, resp }
}

/**
 * The wire mode code for a model suffix.
 * @param {string} model - the model suffix (`auto`, `hydrogen`, `neon`).
 * @returns {number} the slot-14 code.
 */
export function modeOf(model) {
  return MODES[model] ?? MODES.auto
}

/**
 * The wire thinking level for an effort id.
 * @param {string | undefined} effort - the selected effort id.
 * @returns {number} the `inner[80]` value; 0 when there is no level.
 */
export function levelOf(effort) {
  return effort === undefined ? 0 : (LEVELS[effort] ?? 0)
}
