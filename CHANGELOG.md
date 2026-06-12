# Changelog

## 1.6.0

Adds attachment support to the server-only mail client.

### Added

- **`attachments` on `ServerSendMailInput`** — `createServerMailClient`'s
  `sendMail()` now accepts an optional `attachments` array, passed through
  to the hub's authenticated `POST /api/mail/send-key` endpoint. Use it to
  attach generated files (PDF invoices, reports) or inline images
  (`disposition: 'inline'` + `contentId`, referenced from the html as
  `cid:…`). Hub-enforced limits: max 5 attachments, total base64 content
  ≤ 10 MB (~7.5 MB decoded).
- New exported type: `MailAttachment`
  (`{ content, filename, type?, disposition?, contentId? }`, mirroring
  SendGrid's v3 attachment shape).

Attachments remain server-only: the public browser `/api/mail/send` route
rejects bodies that carry them, so `SendMailInput` is unchanged.

## 1.5.0

Adds an authenticated, server-only mail client for backend senders.

### Added

- **`createServerMailClient(options)`** — a SERVER-ONLY mail client that
  sends through the proxy hub's authenticated `POST /api/mail/send-key`
  endpoint using the site's per-site `api_key` as a bearer token. For
  trusted backends (Supabase Edge Functions, payment webhooks, cron jobs)
  that need to send transactional mail outside of a browser form, where
  there is no `Origin` header and no captcha. The hub still enforces the
  site's mail-enabled gate, sender-domain authorisation, recipient
  defaults, and audit logging.
  - Resolve the endpoint with `baseUrl` (hub origin), an explicit
    `mailUrl`, or `bootstrapUrl` (swaps `/api/bootstrap` → `/api/mail/send-key`).
  - Warns if instantiated in a browser-like environment, since the
    `api_key` is a secret that must never ship to the client.
- New exported types: `ServerMailClient`, `ServerSendMailInput`
  (`SendMailInput` minus `captchaToken`), and `CreateServerMailClientOptions`.

### Changed

- Internal: the POST/response-parsing/timeout logic shared by the browser
  and server mail clients now lives in one module (`mailTransport.ts`), so
  the two clients interpret hub responses identically. No behaviour change
  for `createMailClient`.

## 1.4.0

Resilience and observability for `initProxiedSupabase`. Consumer apps had been
patching around the same wedged-on-"Loading…" failure modes; the fixes now
live in the library so every app benefits.

### Added

- **Per-attempt bootstrap timeout** (`bootstrapTimeoutMs`, default 8000). On
  expiry the in-flight request is aborted and the call rejects with
  `SupabaseProxyBootstrapTimeoutError` so callers can distinguish it from a
  network failure.
- **Retry with exponential backoff** (`retries`, default 2;
  `retryBackoffMs`, default 500). Only network errors, timeouts, and 5xx
  responses are retried — 4xx errors are surfaced immediately. Backoff
  doubles per attempt.
- **Persisted stale-while-revalidate cache** (browser only). Successful
  bootstrap responses are written to `localStorage` under
  `supabase-proxy-bootstrap:<hash-of-url>` with a timestamp. On the next
  call, an entry within its `maxAge` window is served immediately and a
  background revalidation refreshes the cache. Controlled by
  `bootstrapMaxAgeMs` (default 1 hour) and
  `bootstrapStaleWhileRevalidate` (default `true`).
- **Server `Cache-Control` awareness.** When the bootstrap response includes
  `Cache-Control: max-age=N`, that value overrides `bootstrapMaxAgeMs` for
  the resulting cache entry.
- **`resetProxiedSupabase()`** — clears the in-memory cache, every persisted
  `localStorage` entry, any in-flight promise, and resets the bootstrap
  state machine to `'idle'`. Lets consumers recover from a bad bootstrap
  without a full page reload.
- **`subscribeBootstrapState(listener)`** and **`getBootstrapState()`** —
  observe the `idle | loading | ready | error` state machine so consumers
  can render real error UI instead of a spinner that never resolves.
- **Error classes** exported: `SupabaseProxyBootstrapError` (base),
  `SupabaseProxyBootstrapTimeoutError`,
  `SupabaseProxyBootstrapHttpError`.
- **Types**: `BootstrapState`, `BootstrapStateListener`, plus the new
  options on `InitOptions`.

### Changed (breaking — see below)

- **Bootstrap fetch now times out at 8s by default.** Previously the fetch
  ran without a client-side timeout and could hang indefinitely. Callers
  that need the old behavior can pass
  `bootstrapTimeoutMs: Number.POSITIVE_INFINITY` (or any large value), but
  the new default is the safer choice and is the only intentional behavior
  change in this release.

All other new options default to current behavior:

- `retries: 2` is additive — previously zero retries; transient network
  blips will now succeed where they used to fail. If you depended on
  immediate failure, set `retries: 0`.
- `bootstrapStaleWhileRevalidate: true` only activates when there's an
  existing `localStorage` entry to serve. First load on a fresh browser is
  unchanged.

### Backwards compatibility

- `initProxiedSupabase()` with no options still works.
- `_resetBootstrapCache()` is preserved as an alias for
  `resetProxiedSupabase()`.
- The `proxyUrl` / `mail` / `config` shapes returned from
  `initProxiedSupabase` are unchanged.
