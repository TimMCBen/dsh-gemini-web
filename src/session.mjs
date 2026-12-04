/**
 * The site session: one login, held as long as the site honours it.
 *
 * Three measured facts set the shape of this:
 *
 *   - A login answers cookies whose own lifetime is about a day, so logging in
 *     per turn is pure cost. The jar is persisted and reused across restarts.
 *   - The page tokens (`at`, `f.sid`, `bl`) belong to the car session rather
 *     than to a request, so they are scraped once per car entry and persisted
 *     beside the jar.
 *   - Entering a car costs a round trip and mints a *new* conversation space,
 *     which makes threads minted under the previous car unreachable. A car that
 *     works is therefore kept, and switched only after it refuses.
 *
 * @module dsh-gemini-web/session
 */

import { createHash } from 'node:crypto'
import { CODES, GeminiWebError } from './failure.mjs'
import { enterCar, listCars, login, pageTokens, usableCars } from './site.mjs'

/**
 * How long a stored session is trusted, in milliseconds.
 *
 * The site's own cookie is good for about a day; this stops short of that, so a
 * rebuild happens on an idle machine rather than in the middle of a turn. A
 * session the site actually rejects is dropped immediately regardless of this.
 */
const SESSION_TTL_MS = 20 * 60 * 60 * 1000

/** Maximum fallback cars attempted per build before giving up. */
const MAX_CAR_ATTEMPTS = 5

/** Per-car retry budget during fallback probing. */
const CAR_TRIES = 2

/**
 * How long a dropped car stays out of the running, in milliseconds.
 *
 * Long enough to move a turn past a dead instance, short enough that a car whose
 * quota window reset is usable again without a restart.
 */
const DEAD_CAR_TTL_MS = 10 * 60 * 1000

/**
 * Short non-reversible digest of the account password for snapshot matching.
 * @param {string} password - raw password.
 * @returns {string} 16-char hex digest.
 */
export function credHash(password) {
  return createHash('sha256').update(String(password ?? '')).digest('hex').slice(0, 16)
}

/**
 * Combine the manager's lifecycle signal with an optional caller signal.
 * @param {AbortSignal} internal - manager lifecycle signal.
 * @param {AbortSignal | undefined} external - optional caller deadline signal.
 * @returns {AbortSignal} combined signal.
 */
function combineSignals(internal, external) {
  if (external === undefined) return internal
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([internal, external])
  const controller = new AbortController()
  const abort = () => controller.abort(internal.aborted ? internal.reason : external.reason)
  if (internal.aborted || external.aborted) abort()
  else {
    internal.addEventListener('abort', abort, { once: true })
    external.addEventListener('abort', abort, { once: true })
  }
  return controller.signal
}

/**
 * One remembered session, persisted between runs.
 * @typedef {{
 *   base: string,
 *   userToken: string,
 *   carType: string,
 *   credHash: string,
 *   carId: string,
 *   cookies: string[],
 *   tokens: { at: string, fsid: string, bl: string },
 *   at: number,
 * }} Snapshot
 */

/**
 * Manages the single upstream session this plugin uses.
 *
 * Every public method is single-flight. The agent loop issues one request at a
 * time, but a title generator or a compaction summarizer can run beside a turn,
 * and two concurrent logins would mint two cars and two unrelated conversation
 * spaces.
 */
export class SessionManager {
  /**
   * @param {object} options - wiring.
   * @param {() => Promise<{ base: string, userToken: string, password: string, carType: string, language: string, snapshot?: Snapshot } | undefined>} options.readAccount - current per-machine configuration.
   * @param {(snapshot: Snapshot) => Promise<void>} options.writeSnapshot - persist a session for the next run.
   * @param {() => void} [options.onRebuild] - notified when a rebuild invalidates upstream threads.
   * @param {(message: string) => void} [options.log] - diagnostic sink.
   */
  constructor(options) {
    this.options = options
    /** @type {Snapshot | undefined} */
    this.current = undefined
    /** @type {Promise<Snapshot> | undefined} */
    this.pending = undefined
    /** The generation the pending build belongs to. */
    this.pendingGen = -1
    /** The car this manager prefers, kept across rebuilds to avoid re-ranking. */
    this.carId = undefined
    /** The account the held session was built for. */
    this.accountKey = undefined
    /** Set when a held session was rejected, so the rebuild logs in instead. */
    this.discardStored = false
    /** Whether this manager has previously established a session. */
    this.hasEntered = false
    /** Monotonic counter incremented on invalidation/disposal to fence stale commits. */
    this.generation = 0
    /** Lifecycle abort controller cancelled on dispose(). */
    this.controller = new AbortController()
    /** Cars recently found dead, with when, so a rebuild skips them. */
    this.rejectedCars = new Map()
  }

  /** Whether a held session is still young enough to trust. */
  get live() {
    return this.current !== undefined && Date.now() - this.current.at < SESSION_TTL_MS
  }

  /** What is currently held, for the settings page. */
  status() {
    const session = this.current
    if (session === undefined) return { live: false }
    return { live: this.live, car: session.carId, since: session.at, expires: session.at + SESSION_TTL_MS }
  }

  /**
   * The session to use, building one only when the held one cannot serve.
   * @param {AbortSignal} [signal] - optional cancellation signal.
   * @returns {Promise<Snapshot>} a usable session.
   */
  async ensure(signal) {
    if (this.live) return /** @type {Snapshot} */ (this.current)
    return this.rebuild({ signal })
  }

  /**
   * Drop the held session so the next call rebuilds.
   * @param {string} reason - why, for the log.
   * @param {Snapshot} [expectedSession] - when supplied, only drop if this exact session is still active.
   */
  invalidate(reason, expectedSession) {
    if (expectedSession !== undefined && this.current !== expectedSession) return
    if (this.current !== undefined) this.options.log?.(`session dropped: ${reason}`)
    // The persisted copy is the same dead session, so it must not be adopted
    // again by the rebuild this invalidation is asking for.
    this.discardStored = true
    this.current = undefined
    // An in-flight build is left to finish: its commit is fenced by generation,
    // and clearing the single-flight slot here would start a second login beside
    // the one already running.
    this.generation++
  }

  /**
   * Forget the car this manager prefers, so the next build re-ranks the pool.
   *
   * A car that answered "temporarily unavailable" is bound to that instance, not
   * to the request: retrying the same one fails identically. Dropping the memory
   * is what makes the next attempt pick a different car — and the id is also
   * remembered as rejected for a while, because quota ranking would otherwise
   * hand the same broken car back when it has the most room left.
   * @param {string | undefined} carId - the car to forget; ignored when it is not the remembered one.
   */
  discardCar(carId) {
    if (carId === undefined) return
    if (this.carId === carId) this.carId = undefined
    this.rejectedCars.set(carId, Date.now())
  }

  /**
   * Cancel in-flight builds and clear held session state on plugin teardown.
   */
  dispose() {
    this.controller.abort(new Error('session manager disposed'))
    this.generation++
    this.current = undefined
    this.pending = undefined
    this.carId = undefined
    this.accountKey = undefined
    this.rejectedCars.clear()
  }

  /**
   * Build a session, or join the build already in flight.
   * @param {{ force?: boolean, signal?: AbortSignal }} [options] - build options.
   * @returns {Promise<Snapshot>} the new session.
   */
  rebuild({ force = false, signal } = {}) {
    // Join a build of the same generation only: after an invalidation the running
    // build is answering about a session that no longer exists.
    if (this.pending !== undefined && this.pendingGen === this.generation) return this.pending
    const gen = this.generation
    const combined = combineSignals(this.controller.signal, signal)
    const task = this.build(force, combined, gen).finally(() => {
      // Identity, not equality: a newer build may already own the slot.
      if (this.pending === task) this.pending = undefined
    })
    this.pending = task
    this.pendingGen = gen
    return task
  }

  /**
   * Establish a session.
   *
   * A persisted snapshot is adopted directly, with no network call: entering a
   * car and scraping the app shell together cost about 3.4s, and both answers
   * are already in the snapshot. A snapshot the site has since stopped
   * honouring is discovered on the first RPC, which the adapter heals by
   * dropping the session and repeating the turn once.
   * @param {boolean} [force] - skip stored snapshot adoption and log in fresh.
   * @param {AbortSignal} [signal] - cancellation signal.
   * @param {number} [gen] - generation captured when this build began.
   * @returns {Promise<Snapshot>} the session.
   */
  async build(force = false, signal, gen = this.generation) {
    const account = await this.options.readAccount()
    if (account === undefined
      || account.base.length === 0
      || account.userToken.length === 0
      || account.password.length === 0) {
      throw new GeminiWebError('no site account is configured; enter the site address, user name and password in Settings → Gemini-Web', CODES.CONFIG)
    }
    const hash = credHash(account.password)
    const key = [account.base, account.userToken, account.password, account.carType].join('\u0000')
    // A changed account, password, origin, or car type invalidates what is held.
    if (this.accountKey !== undefined && this.accountKey !== key) {
      this.current = undefined
      this.carId = undefined
      this.discardStored = true
    }
    this.accountKey = key

    const stored = account.snapshot
    if (!force
      && !this.discardStored
      && stored !== undefined
      && stored.base === account.base
      && stored.userToken === account.userToken
      && stored.carType === account.carType
      && stored.credHash === hash
      && Date.now() - stored.at < SESSION_TTL_MS) {
      if (gen === this.generation) {
        this.current = stored
        this.carId = stored.carId
        this.hasEntered = true
      }
      this.options.log?.(`session adopted from the last run (car ${stored.carId})`)
      return stored
    }

    // Nothing usable persisted (or forced refresh): one login, then a car.
    /** Cars this build has already found unusable; each costs a round trip to learn. */
    const rejected = new Set()
    return this.enterWithFallback(account, await login(account.base, account, signal), rejected, signal, gen)
  }

  /**
   * Enter the remembered car, falling back through the usable pool.
   * @param {object} account - the configured account.
   * @param {string[]} cookies - the cookie jar.
   * @param {Set<string>} rejected - cars already found unusable in this build.
   * @param {AbortSignal} [signal] - cancellation signal.
   * @param {number} [gen] - generation captured when this build began.
   * @returns {Promise<Snapshot>} the session, ready for RPC calls.
   */
  async enterWithFallback(account, cookies, rejected, signal, gen = this.generation) {
    const shouldStop = (error) => Boolean(signal?.aborted) || error?.code === CODES.AUTH
    const wanted = this.carId
    // A car dropped recently is skipped even when quota ranking would put it
    // first again: it is the same dead instance, not a request-shaped failure.
    const dead = new Set([...rejected, ...this.deadCars()])
    if (wanted !== undefined && !dead.has(wanted)) {
      try {
        return await this.enter(account, cookies, wanted, signal, gen)
      } catch (error) {
        if (shouldStop(error)) throw error
        if (this.carId === wanted) this.carId = undefined
        dead.add(wanted)
        rejected.add(wanted)
        this.options.log?.(`car ${wanted} refused: ${error?.message ?? 'unknown'}`)
      }
    }
    // Ranking the pool costs a round trip, so it happens only when no
    // remembered car is left — not on every session build.
    const candidates = usableCars(await listCars(account.base, cookies, signal)).filter((car) => !dead.has(car.carID))
    if (candidates.length === 0) {
      throw new GeminiWebError('the account has no usable car (all are stopped, out of quota, or Ultra-only)', CODES.SERVER)
    }
    let lastError
    for (const car of candidates.slice(0, MAX_CAR_ATTEMPTS)) {
      try {
        return await this.enter(account, cookies, car.carID, signal, gen)
      } catch (error) {
        lastError = error
        if (shouldStop(error)) throw error
        rejected.add(car.carID)
        this.options.log?.(`car ${car.carID} refused: ${error?.message ?? 'unknown'}`)
      }
    }
    throw lastError ?? new GeminiWebError('every usable car was refused', CODES.SERVER)
  }

  /**
   * The cars dropped as dead recently.
   *
   * The memory is short: a car that was out of quota is useful again after its
   * window resets, and a car that was merely unlucky should not be shunned for a
   * whole session.
   * @returns {Set<string>} car ids to skip.
   */
  deadCars() {
    const cutoff = Date.now() - DEAD_CAR_TTL_MS
    for (const [carId, at] of this.rejectedCars) {
      if (at < cutoff) this.rejectedCars.delete(carId)
    }
    return new Set(this.rejectedCars.keys())
  }

  /**
   * Enter one car, read its page tokens, then publish and persist the session.
   * @param {object} account - the configured account.
   * @param {string[]} cookies - the cookie jar.
   * @param {string} carId - the car to enter.
   * @param {AbortSignal} [signal] - cancellation signal.
   * @param {number} [gen] - generation captured when this build began.
   * @returns {Promise<Snapshot>} the session.
   */
  async enter(account, cookies, carId, signal, gen = this.generation) {
    const bound = await enterCar(account.base, cookies, carId, account.carType, signal, { tries: CAR_TRIES })
    const { tokens, cookies: all } = await pageTokens(account.base, bound, signal, { tries: CAR_TRIES })
    /** @type {Snapshot} */
    const snapshot = {
      base: account.base,
      userToken: account.userToken,
      carType: account.carType,
      credHash: credHash(account.password),
      carId,
      cookies: all,
      tokens,
      at: Date.now(),
    }
    if (gen !== this.generation) return snapshot
    const wasEntered = this.hasEntered
    this.current = snapshot
    this.carId = carId
    this.hasEntered = true
    this.discardStored = false
    // Any re-entry after the initial session invalidates upstream conversation
    // spaces (even on the same car), so threads must be cleared and replayed.
    if (wasEntered) this.options.onRebuild?.()
    void this.options.writeSnapshot(snapshot).catch((error) => {
      this.options.log?.(`could not persist the session: ${error?.message ?? 'unknown'}`)
    })
    return snapshot
  }

  /**
   * Refresh in the background, before the TTL runs out mid-turn.
   *
   * Only between turns: a login can invalidate the car a running turn uses.
   * @param {boolean} idle - whether no turn is in flight.
   */
  warm(idle) {
    if (!idle || this.pending !== undefined || this.current === undefined) return
    // Two thirds of the TTL: early enough that no turn pays for the rebuild.
    if (Date.now() - this.current.at < SESSION_TTL_MS * 0.66) return
    void this.rebuild({ force: true }).catch((error) => this.options.log?.(`background refresh failed: ${error?.message ?? 'unknown'}`))
  }
}

export { SESSION_TTL_MS }
