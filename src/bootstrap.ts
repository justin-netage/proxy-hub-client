import type {
  BootstrapConfig,
  BootstrapState,
  BootstrapStateListener,
  InitOptions,
} from './types.js';

const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_RETRIES = 2;
const DEFAULT_RETRY_BACKOFF_MS = 500;
const DEFAULT_MAX_AGE_MS = 60 * 60 * 1000;
const CACHE_KEY_PREFIX = 'supabase-proxy-bootstrap:';

// Module-scoped memoization: concurrent callers (e.g. multiple top-level
// awaits across modules during app startup) share a single in-flight
// request. The persisted localStorage cache layer below covers longer-
// lived caching across page loads.
let inflight: Promise<BootstrapConfig> | null = null;
let lastResolved: BootstrapConfig | null = null;
let currentState: BootstrapState = { status: 'idle' };
const listeners = new Set<BootstrapStateListener>();

/** Base class for all bootstrap-related errors raised by this client. */
export class SupabaseProxyBootstrapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SupabaseProxyBootstrapError';
  }
}

/** Raised when a bootstrap fetch attempt exceeds `bootstrapTimeoutMs`. */
export class SupabaseProxyBootstrapTimeoutError extends SupabaseProxyBootstrapError {
  readonly timeoutMs: number;
  readonly url: string;
  constructor(timeoutMs: number, url: string) {
    super(`Bootstrap fetch timed out after ${timeoutMs}ms (${url})`);
    this.name = 'SupabaseProxyBootstrapTimeoutError';
    this.timeoutMs = timeoutMs;
    this.url = url;
  }
}

/** Raised when the bootstrap endpoint returns a non-2xx HTTP status. */
export class SupabaseProxyBootstrapHttpError extends SupabaseProxyBootstrapError {
  readonly status: number;
  readonly statusText: string;
  constructor(status: number, statusText: string) {
    super(`Bootstrap fetch failed: ${status} ${statusText}`);
    this.name = 'SupabaseProxyBootstrapHttpError';
    this.status = status;
    this.statusText = statusText;
  }
}

function defaultBootstrapUrl(): string {
  if (typeof window === 'undefined' || !window.location) {
    throw new Error(
      '[supabase-proxy-client] No window.location available. ' +
        'Pass options.bootstrapUrl or options.dev when running outside a browser.'
    );
  }
  return `${window.location.origin}/api/bootstrap`;
}

function isValidConfig(value: unknown): value is BootstrapConfig {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.projectRef === 'string' &&
    typeof v.proxyDomain === 'string' &&
    typeof v.anonKey === 'string' &&
    v.proxyDomain.length > 0 &&
    v.anonKey.length > 0
  );
}

function setState(next: BootstrapState): void {
  currentState = next;
  for (const listener of listeners) {
    try {
      listener(currentState);
    } catch {
      // A misbehaving listener must not block other listeners or the caller.
    }
  }
}

/**
 * Subscribe to bootstrap state transitions. The listener is invoked
 * synchronously with the current state on subscription and then on each
 * transition (`idle → loading → ready | error → loading → …`).
 * Returns an unsubscribe function.
 */
export function subscribeBootstrapState(
  listener: BootstrapStateListener
): () => void {
  listeners.add(listener);
  try {
    listener(currentState);
  } catch {
    // ignore
  }
  return () => {
    listeners.delete(listener);
  };
}

/** Read-only snapshot of the current bootstrap state. */
export function getBootstrapState(): BootstrapState {
  return currentState;
}

// djb2 — fast, sync, non-crypto. Used only to derive a stable localStorage
// key from the bootstrap URL so two sites in the same browser don't collide.
function hashUrl(url: string): string {
  let h = 5381;
  for (let i = 0; i < url.length; i++) {
    h = ((h << 5) + h) ^ url.charCodeAt(i);
  }
  return (h >>> 0).toString(16);
}

function cacheKey(url: string): string {
  return CACHE_KEY_PREFIX + hashUrl(url);
}

function getStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage ?? null;
  } catch {
    // Safari private mode and partitioned iframes can throw on access.
    return null;
  }
}

interface CacheEntry {
  config: BootstrapConfig;
  timestamp: number;
  maxAgeMs: number;
}

function readCache(url: string): CacheEntry | null {
  const storage = getStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(cacheKey(url));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CacheEntry>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !isValidConfig(parsed.config) ||
      typeof parsed.timestamp !== 'number' ||
      typeof parsed.maxAgeMs !== 'number'
    ) {
      return null;
    }
    return parsed as CacheEntry;
  } catch {
    return null;
  }
}

function writeCache(
  url: string,
  config: BootstrapConfig,
  maxAgeMs: number
): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    const entry: CacheEntry = { config, timestamp: Date.now(), maxAgeMs };
    storage.setItem(cacheKey(url), JSON.stringify(entry));
  } catch {
    // Quota / partitioning errors are non-fatal — caching is best-effort.
  }
}

function clearAllCacheEntries(): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k && k.startsWith(CACHE_KEY_PREFIX)) toRemove.push(k);
    }
    for (const k of toRemove) storage.removeItem(k);
  } catch {
    // ignore
  }
}

function parseMaxAge(header: string | null): number | null {
  if (!header) return null;
  const m = /(?:^|,)\s*max-age\s*=\s*(\d+)/i.exec(header);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  if (!Number.isFinite(n) || n < 0) return null;
  return n * 1000;
}

interface FetchOutcome {
  config: BootstrapConfig;
  serverMaxAgeMs: number | null;
}

async function fetchOnce(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number
): Promise<FetchOutcome> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const res = await fetchImpl(url, {
      credentials: 'omit',
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new SupabaseProxyBootstrapHttpError(res.status, res.statusText);
    }
    const body = (await res.json()) as unknown;
    if (!isValidConfig(body)) {
      throw new SupabaseProxyBootstrapError(
        'Bootstrap response is missing required fields (projectRef, proxyDomain, anonKey)'
      );
    }
    const serverMaxAgeMs = parseMaxAge(res.headers.get('cache-control'));
    return { config: body, serverMaxAgeMs };
  } catch (err) {
    if (timedOut) {
      throw new SupabaseProxyBootstrapTimeoutError(timeoutMs, url);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function isRetryable(err: unknown): boolean {
  if (err instanceof SupabaseProxyBootstrapTimeoutError) return true;
  if (err instanceof SupabaseProxyBootstrapHttpError) {
    return err.status >= 500;
  }
  // Malformed-response errors are deterministic — retrying won't help.
  if (err instanceof SupabaseProxyBootstrapError) return false;
  // Generic network / TypeError("Failed to fetch") — retry.
  return true;
}

async function fetchWithRetry(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  retries: number,
  retryBackoffMs: number
): Promise<FetchOutcome> {
  let attempt = 0;
  let backoff = retryBackoffMs;
  // total attempts = 1 + retries
  for (;;) {
    try {
      return await fetchOnce(url, fetchImpl, timeoutMs);
    } catch (err) {
      if (attempt >= retries || !isRetryable(err)) throw err;
      await new Promise<void>((resolve) => setTimeout(resolve, backoff));
      attempt++;
      backoff *= 2;
    }
  }
}

async function revalidateInBackground(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  retries: number,
  retryBackoffMs: number,
  defaultMaxAgeMs: number
): Promise<void> {
  try {
    const { config, serverMaxAgeMs } = await fetchWithRetry(
      url,
      fetchImpl,
      timeoutMs,
      retries,
      retryBackoffMs
    );
    writeCache(url, config, serverMaxAgeMs ?? defaultMaxAgeMs);
    lastResolved = config;
    // Status stays 'ready' — no transition to flicker subscribers.
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      '[supabase-proxy-client] Background bootstrap revalidation failed:',
      err
    );
  }
}

export async function fetchBootstrap(
  options: InitOptions = {}
): Promise<BootstrapConfig> {
  if (inflight) return inflight;

  const fetchImpl =
    options.fetch ?? (typeof fetch !== 'undefined' ? fetch : null);
  if (!fetchImpl) {
    throw new Error(
      '[supabase-proxy-client] No fetch implementation available. ' +
        'Pass options.fetch or run in an environment with a global fetch.'
    );
  }

  const url = options.bootstrapUrl ?? defaultBootstrapUrl();
  const timeoutMs = options.bootstrapTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retries = options.retries ?? DEFAULT_RETRIES;
  const retryBackoffMs = options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS;
  const defaultMaxAgeMs = options.bootstrapMaxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const swrEnabled = options.bootstrapStaleWhileRevalidate !== false;

  if (swrEnabled) {
    const entry = readCache(url);
    if (entry) {
      const age = Date.now() - entry.timestamp;
      if (age < entry.maxAgeMs) {
        lastResolved = entry.config;
        setState({ status: 'ready' });
        inflight = Promise.resolve(entry.config);
        void revalidateInBackground(
          url,
          fetchImpl,
          timeoutMs,
          retries,
          retryBackoffMs,
          defaultMaxAgeMs
        );
        return entry.config;
      }
    }
  }

  setState({ status: 'loading' });

  const promise = (async () => {
    try {
      const { config, serverMaxAgeMs } = await fetchWithRetry(
        url,
        fetchImpl,
        timeoutMs,
        retries,
        retryBackoffMs
      );
      writeCache(url, config, serverMaxAgeMs ?? defaultMaxAgeMs);
      lastResolved = config;
      setState({ status: 'ready' });
      return config;
    } catch (err) {
      if (options.dev && isValidConfig(options.dev)) {
        // eslint-disable-next-line no-console
        console.warn(
          '[supabase-proxy-client] Bootstrap fetch failed, using dev fallback config:',
          err
        );
        lastResolved = options.dev;
        setState({ status: 'ready' });
        return options.dev;
      }
      const error = err instanceof Error ? err : new Error(String(err));
      setState({ status: 'error', error });
      throw err;
    }
  })();

  inflight = promise;
  try {
    return await promise;
  } catch (err) {
    // Don't poison the cache with a rejected promise — a future call
    // (e.g. after a network blip) should be allowed to retry.
    inflight = null;
    throw err;
  }
}

/**
 * Clear all bootstrap state: in-memory cache, in-flight promise,
 * persisted localStorage entries, and the public state machine (reset
 * to 'idle'). The next `initProxiedSupabase` / `fetchBootstrap` call
 * will re-bootstrap from scratch. Use this to recover from a bad
 * bootstrap without forcing a full page reload.
 */
export function resetProxiedSupabase(): void {
  inflight = null;
  lastResolved = null;
  clearAllCacheEntries();
  setState({ status: 'idle' });
}

/**
 * Test-only hook kept for backwards compatibility. Equivalent to
 * `resetProxiedSupabase()`.
 */
export function _resetBootstrapCache(): void {
  resetProxiedSupabase();
}
