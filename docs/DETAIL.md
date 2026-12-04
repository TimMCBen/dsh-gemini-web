# Gemini-Web provider — implementation detail

Adds the Gemini models of a Gemini-Web proxy site to DeepSeek Harness as a
**native** provider: provider id `gemini-web`, display name `Gemini-Web`, three
models. The site address is per-machine configuration, entered on the plugin's own
config page (插件 → Gemini-Web) — this package ships no endpoint of its own.

Nothing leaves the DSH process. There is no gateway, no local port, and no
OpenAI-protocol hop: the adapter speaks the site's own HTTP protocol directly.

## Layout

| File | Role |
|---|---|
| `index.js` | Host half: credential-backed account, Settings route, LLM route registration |
| `src/adapter.mjs` | `LlmAdapter` implementation: request building, stream translation |
| `src/site.mjs` | The site's HTTP protocol: login, car entry, page tokens, upload, StreamGenerate |
| `src/session.mjs` | One long-lived site session: reuse, persistence, car choice, refresh |
| `src/failure.mjs` | Failure class that survives the Harness boundary |
| `client.js` | Browser half: the configuration page on the plugin's own card |
| `cordis.patch.yml` | Bundle patch row |

## One registration, and why there is not a second

`ctx.llm.registerAdapter()` is the whole of it: it makes the route run, and the
composer's model selector reads the live route table plus `listModels()`, so
nothing else is needed for the provider to be usable.

DSH also offers `ctx.llm.registerConfigurableProviders()`, which feeds 设置 → 模型.
This bundle deliberately does not call it. That page edits every row through one
generic provider form whose curated layouts exist only for the two adapter
families DSH ships, so a third-party route lands on its `unknown` layout: a hint
where the fields go and a permanently disabled Apply button. Listing this provider
there would therefore offer a card that cannot be configured, and imply its account
is set up the way the others are. The account is machine state in the credential
store, edited on the plugin's own page, so that page is the only correct place for
it — and the models page stays honest by not mentioning this provider at all.

Had a row been wanted, it would have taken a directory entry *plus* a `Config`
schema projecting at least one **volatile** field: the settings service publishes
namespaces only for entries that do, and an empty `z.object({})` yields no form, so
the row is dropped silently with no error. `settingsNs` would have had to equal
the loader entry id (`gemini-web` from `cordis.patch.yml`), not the package name.

## The configuration page is a plugin page, not a settings section

`settings.section` adds a row to the application settings sidebar. An account for
one plugin is not an application-wide setting, so the page registers into
`plugins.bundle.config` instead: keyed by package name, rendered inside the plugin
manager's own `data-plugin-config` container on that bundle's card, and it also
marks the bundle as one that has configuration. The component receives
`{ view: 'page' }` and no `form`; the slot supplies the container, so the page
draws none of its own.

## What this package may import

A bundle installed from GitHub (`github:owner/repo#sha`) resolves only what it
declares: the profile's `node_modules` holds the bundle's own dependency tree.
The published `@deepseek-ai/*` copies are also different module instances than the
running Host's, so `instanceof` cannot work across that boundary even when a name
resolves.

Hence the adapter extends nothing and imports nothing from the Host: it is a plain
class with the method set the registry calls, and `GeminiWebError` sets its own
`code` and `failure` data properties because the runtime's normalization reads
those rather than the class. That is why `src/failure.mjs` exists.

The one exception is `@deepseek-ai/schemastery`, and it is a **declared
dependency** in `package.json` rather than something picked up from the profile's
hoisted `node_modules`. It is needed only for the `Config = z.object({})` export
that makes the settings namespace exist; relying on hoisting would break the first
time this is installed where that package is not already present.

The site address, user name and password live in **one credential record** —
`credentialKey('dsh-gemini-web', 'account')` — whose payload also holds the
session snapshot. Consequences:

- nothing secret is in the package, the profile patch, or any file GitHub ships;
- installing the repo on another machine provisions nothing; each machine fills
  its own account;
- the password is write-only over the route: the page learns `hasPassword`, never
  the value, and a blank password on save keeps the stored one.

The record is read and written only through the credentials seam
(`readRecord` / `modifyRecord`), which is also what makes a concurrent write safe.

## Settings route

`/__dsh-gemini-web/api`, registered on `webServer` as an exact route.

| op | method | effect |
|---|---|---|
| `read` | GET/POST | Current account state and session status |
| `save` | POST | Validate, store, then log in to prove it |
| `test` | POST | Rebuild the session with the stored account |
| `forget` | POST | Clear the user name and password |

Guards: admitted through `connection.requestRejection` (Host/Origin fence plus
browser-session auth) exactly like the Host's own routes; 16 KB body cap; JSON
only; unknown operations refused; and a **GET may never run a mutating op**, so an
`<img>` tag cannot rewrite a secret.

Saving doubles as the connection test. A page that only stored values would let a
typo survive until the first chat turn, where the error surfaces far from its
cause.

## Session: why it is not built per turn

Measured on this machine:

| Path | Cost |
|---|---|
| Login | 1.6–2.3 s |
| Car entry + page-token scrape | ~3.4 s |
| Full build (login + car + tokens) | 4.6–7.4 s |
| **Adopt a persisted snapshot** | **~1 ms** |

The site's own session cookie lives about a day. So the jar, the chosen car and
the page tokens are persisted as one snapshot and **adopted directly on the next
run with no network call**. A snapshot the site has since stopped honouring is
discovered on the first RPC, and the adapter heals that turn: drop the session,
rebuild once, repeat the identical request. Retrying there is safe because the
healing happens before anything has been streamed to the user.

`invalidate()` also marks the persisted copy as dead, so the rebuild that follows
logs in instead of re-adopting the snapshot that was just rejected.

`rebuild()` is single-flight. The agent loop issues one request at a time, but a
title generator or a compaction summarizer can run beside a turn, and two
concurrent logins would mint two cars and two unrelated conversation spaces.

## Car (车道) selection

The site's account pool offers many "cars". Two rules matter:

- **Ultra cars are excluded up front.** A non-Ultra account gets
  `{"code":0,"msg":"您不是Ultra用户..."}` and no cookie, so trying one only costs a
  round trip. (This was a real bug: quota ranking put Ultra cars first and wasted
  ~1.6 s per session build.)
- **The chosen car is sticky.** A working car is remembered and reused; ranking
  the pool costs a round trip and only happens when no remembered car is left.

A different car means a different conversation space, so threads minted under the
previous one are unreachable and history falls back to text replay.

## Stream translation

One turn is one `StreamGenerate` RPC. The response is `)]}'` followed by blocks
whose declared lengths are unreliable, so frames are found by scanning to a
balanced closing bracket, carrying any incomplete tail into the next chunk.

The site genuinely streams: thinking titles land seconds before any answer text.
They become one reasoning block; the answer becomes a text block. Block indices
are assigned in first-seen order rather than assuming which arrives first.

`reasoning-delta` is emitted only on a **strict extension** of the accumulated
steps, because a retried turn replays its steps from the top and may word them
differently — slicing a reworded prefix would send a fragment cut out of a
sentence.

## The three site quirks this handles

1. **No tool protocol.** `tools` is bridged: the prompt head asks for one strict
   JSON envelope, and the settled answer is parsed back into tool calls. The
   envelope is recognized *before* any held-back text is emitted, so it can never
   leak as prose. (Verified by test — this was a real bug.)
2. **Canned apology.** The site sometimes returns "I encountered an error…" in
   place of a real answer. It is transient, so it is repeated up to twice while
   nothing has been shown.
3. **First 40 characters held back.** Both the envelope and the apology are
   recognizable from the first characters, so text streams only once it is
   plainly prose.

## Models

| id | Site mode (header slot 14) | Efforts |
|---|---|---|
| `gemini-auto` | `6` 自动 | none — the site ignores a level here |
| `gemini-hydrogen` | `1` 日常帮助 | low/medium/high |
| `gemini-neon` | `3` 更深入的分析 | low/medium/high |

Thinking level is header slot 15, mirrored into `inner[80]`: low `1`, medium `4`,
high `2`. `off` is not offered on purpose — the site's "no thinking" path is the
same as asking for its fastest level, so `low` is the honest name for it.

Carbon is a paywall on this account (`upsell_MODE_CATEGORY_ULTRA` opens a
US$99.99/month dialog and the mode never changes), so no model is invented for it.

## Timeouts

- Session calls (login, car, tokens, upload): 20 s whole-request deadline, 4
  tries on transport/5xx. A stalled connect used to freeze a session build.
- `StreamGenerate`: 25 s **header** deadline only, plus a 45 s body idle
  deadline. A whole-request deadline would kill real multi-minute answers.

## Retry policy

`providerRetryPolicy` asks for `maxRetries: 2` over
`EMPTY_RESPONSE/RATE_LIMIT/SERVER/TIMEOUT/TRANSPORT` with a 600 ms→8 s backoff.
Two retries is measured: observed flakes recovered on the first repetition.
The apology retry and the session heal live above this policy because neither is
visible to it (one is a successful stream, the other happens before any yield).

The backoff fields are returned **flat** (`initialDelayMs`, `maxDelayMs`,
`jitterRatio` beside `mode`/`maxRetries`), not nested under `backoff`. A config file's
policy goes through `resolveRetryPolicy()`, which validates the nested form and
spreads it flat; a route's own value skips that step and is used as-is. Returning
the nested form made the retry loop read `initialDelayMs` off the top level, compute
a `NaN` delay, and fail the turn on a durable `llm/retry` event that refused a
non-JSON number.

## Images

An image reaches the model two ways and both are handled: attached to the user's
message, or returned by a tool such as `read_image`. They are the same block shape on
different roles. The site takes images only alongside the prompt text of the step
being sent, so both are uploaded first and referenced in `inner[0][3]`.

**Which images are sent depends on whether there is an upstream thread.** A live
thread already holds the earlier turns' pictures, so only the current step's are
uploaded. With no thread — a fresh session, or one this process never adopted after
a restart — the history is replayed as text, and an image cannot be replayed as text:
its bytes have to be uploaded again or the model sees a conversation with no pictures
in it. Getting this wrong is what produced "I see no image" about a photo pasted
several turns earlier, while the same picture worked after switching to another
provider.

The images travel as images. No line is added to the prompt counting them, and none
describes them: the harness would be talking to the model in the user's voice. A
`read_image` tool result is the one exception, because its image is the subject of
the step.

Reading is `attachments.readImage(ref)`, which answers `{ ref, data }` — the media
type lives on the nested `ref`. Reading it off the top level yields `undefined`, the
upload then names an undefined MIME type, and the site refuses the image without an
error the model can see.

## The adapter contract

The registry calls `providerInfo`, `providerRetryPolicy`, `imageRequestPricing`,
`imageRequestTarget`, `listModels`, `resolveModel`, and `prepareCall` on every
adapter without a guard. This adapter is a plain object, not a subclass of the
published base class (a GitHub bundle cannot depend on the Host's own packages), so
every one of those must be implemented here. A missing `imageRequestPricing` threw
`is not a function` inside context compaction and refused the model switch outright;
`imageRequestTarget` missing would break every request carrying an image.
`imageRequestPricing` answers `undefined` (the site bills per account, not per image
token), and `imageRequestTarget` returns the image unchanged, which is what the base
class default does.

## Known limits

- **Not an official Gemini API.** The site is a third-party account pool; its
  upstream can refuse an account or run out of quota, which surfaces honestly as
  `AUTH` / `QUOTA` rather than a fake success.
- **Tools and images reuse the site's current behaviour**, so a site revamp breaks
  them.
- **A TLS reset mid-body cannot be resumed.** The stream errors and the turn is
  retried from the top.
  `shortcut: body reads are not resumable, upgrade by persisting the frame offset and re-issuing with a resume token if the site ever offers one.`
- **A replayed history re-uploads every image it covers**, so a very long
  image-heavy conversation pays that upload again after a restart. The replay itself
  is capped at the newest 40 messages.
  `shortcut: the replay window bounds the re-upload, upgrade by persisting the upstream thread ids across restarts.`
- **Only the current step's images are sent.** An image already in a live upstream
  thread needs no resending, so it is not resent; a replayed history over a rebuilt
  thread carries placeholder text where an earlier image was.
  `shortcut: only the current step's images reach the model, upgrade by re-uploading every image in a replayed history.`
- **Token counts are estimates.** The site reports none, so usage is derived from
  character counts to keep the meter populated without pretending to measure.
- **Snapshots expire after 20 h**, comfortably inside the cookie's own day, so a
  rebuild happens on an idle machine rather than mid-turn.
- Quota is metered by the site per account and per car; this bundle does not add a
  local limit.
- **No row in 设置 → 模型.** See the earlier section: that page's generic editor
  cannot configure a third-party account, so this bundle claims no seat there and
  the account is configured on the plugin's own page. Models are still selectable
  in the composer, which reads the live route rather than that page.
