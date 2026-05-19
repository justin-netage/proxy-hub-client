# Changelog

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
