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

import { CODES, GeminiWebError } from './failure.mjs'
import { enterCar, isRetryable, listCars, login, pageTokens, usableCars } from './site.mjs'

/**
 * How long a stored session is trusted, in milliseconds.
 *
 * The site's own cookie is good for about a day; this stops short of that, so a
 * rebuild happens on an idle machine rather than in the middle of a turn. A
 * session the site actually rejects is dropped immediately regardless of this.
 */
const SESSION_TTL_MS = 20 * 60 * 60 * 1000

/**
 * One remembered session, persisted between runs.
 * @typedef {{
 *   base: string,
 *   userToken: string,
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
    /** The car this manager prefers, kept across rebuilds to avoid re-ranking. */
    this.carId = undefined
    /** The account the held session was built for. */
    this.accountKey = undefined
    /** Set when a held session was rejected, so the rebuild logs in instead. */
    this.discardStored = false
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
   * @returns {Promise<Snapshot>} a usable session.
   */
  async ensure() {
    if (this.live) return /** @type {Snapshot} */ (this.current)
    return this.rebuild()
  }

  /**
   * Drop the held session so the next call rebuilds.
   * @param {string} reason - why, for the log.
   */
  invalidate(reason) {
    if (this.current !== undefined) this.options.log?.(`session dropped: ${reason}`)
    // The persisted copy is the same dead session, so it must not be adopted
    // again by the rebuild this invalidation is asking for.
    this.discardStored = true
    this.current = undefined
  }

  /**
   * Build a session, or join the build already in flight.
   * @returns {Promise<Snapshot>} the new session.
   */
  rebuild() {
    if (this.pending !== undefined) return this.pending
    this.pending = this.build().finally(() => { this.pending = undefined })
    return this.pending
  }

  /**
   * Establish a session.
   *
   * A persisted snapshot is adopted directly, with no network call: entering a
   * car and scraping the app shell together cost about 3.4s, and both answers
   * are already in the snapshot. A snapshot the site has since stopped
   * honouring is discovered on the first RPC, which the adapter heals by
   * dropping the session and repeating the turn once.
   * @returns {Promise<Snapshot>} the session.
   */
  async build() {
    const account = await this.options.readAccount()
    if (account === undefined
      || account.base.length === 0
      || account.userToken.length === 0
      || account.password.length === 0) {
      throw new GeminiWebError('no site account is configured; enter the site address, user name and password in Settings → Gemini-Web', CODES.CONFIG)
    }
    const key = [account.base, account.userToken, account.password].join('\u0000')
    // A changed account or origin invalidates what is held: the old cookie
    // belongs to another login and the old car to another pool.
    if (this.accountKey !== undefined && this.accountKey !== key) {
      this.current = undefined
      this.carId = undefined
    }
    this.accountKey = key

    const stored = account.snapshot
    if (!this.discardStored
      && stored !== undefined
      && stored.base === account.base
      && stored.userToken === account.userToken
      && Date.now() - stored.at < SESSION_TTL_MS) {
      this.current = stored
      this.carId = stored.carId
      this.options.log?.(`session adopted from the last run (car ${stored.carId})`)
      return stored
    }
    this.discardStored = false

    // Nothing persisted: one login, then a car. That is the only path that pays
    // for a login, and it happens once per account rather than once per turn.
    /** Cars this build has already found unusable; each costs a round trip to learn. */
    const rejected = new Set()
    return this.enterWithFallback(account, await login(account.base, account), this.carId, rejected)
  }

  /**
   * Enter the remembered car, falling back through the usable pool.
   * @param {object} account - the configured account.
   * @param {string[]} cookies - the cookie jar.
   * @param {string | undefined} preferred - the car to try first.
   * @param {Set<string>} rejected - cars already found unusable in this build.
   * @returns {Promise<Snapshot>} the session, ready for RPC calls.
   */
  async enterWithFallback(account, cookies, preferred, rejected) {
    const wanted = preferred ?? this.carId
    if (wanted !== undefined) {
      try {
        return await this.enter(account, cookies, wanted)
      } catch (error) {
        if (isRetryable(error)) throw error
        rejected.add(wanted)
        this.options.log?.(`car ${wanted} refused: ${error.message}`)
      }
    }
    // Ranking the pool costs a round trip, so it happens only when no
    // remembered car is left — not on every session build.
    const candidates = usableCars(await listCars(account.base, cookies)).filter((car) => !rejected.has(car.carID))
    if (candidates.length === 0) {
      throw new GeminiWebError('the account has no usable car (all are stopped, out of quota, or Ultra-only)', CODES.SERVER)
    }
    let lastError
    for (const car of candidates) {
      try {
        return await this.enter(account, cookies, car.carID)
      } catch (error) {
        lastError = error
        if (isRetryable(error)) throw error
        rejected.add(car.carID)
        this.options.log?.(`car ${car.carID} refused: ${error.message}`)
      }
    }
    throw lastError ?? new GeminiWebError('every usable car was refused', CODES.SERVER)
  }

  /**
   * Enter one car, read its page tokens, then publish and persist the session.
   * @param {object} account - the configured account.
   * @param {string[]} cookies - the cookie jar.
   * @param {string} carId - the car to enter.
   * @returns {Promise<Snapshot>} the session.
   */
  async enter(account, cookies, carId) {
    const bound = await enterCar(account.base, cookies, carId, account.carType)
    const { tokens, cookies: all } = await pageTokens(account.base, bound)
    /** @type {Snapshot} */
    const snapshot = { base: account.base, userToken: account.userToken, carId, cookies: all, tokens, at: Date.now() }
    const previous = this.current
    this.current = snapshot
    this.carId = carId
    // A different car means a different conversation space, so threads minted
    // under the previous one are unreachable and history must be replayed.
    if (previous !== undefined && previous.carId !== carId) this.options.onRebuild?.()
    await this.options.writeSnapshot(snapshot).catch((error) => {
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
    void this.rebuild().catch((error) => this.options.log?.(`background refresh failed: ${error?.message ?? 'unknown'}`))
  }
}

export { SESSION_TTL_MS }
