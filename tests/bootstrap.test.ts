import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  fetchBootstrap,
  resetProxiedSupabase,
  subscribeBootstrapState,
  getBootstrapState,
  SupabaseProxyBootstrapTimeoutError,
  SupabaseProxyBootstrapHttpError,
  _resetBootstrapCache,
} from '../src/bootstrap.js';
import type {
  BootstrapConfig,
  BootstrapState,
} from '../src/types.js';

const validConfig: BootstrapConfig = {
  projectRef: 'abc123',
  proxyDomain: 'https://data-afhco.gogee.ai',
  anonKey: 'anon-key',
};

// Minimal in-memory localStorage. Re-installed before each test so cache
// state doesn't leak between cases.
class MemoryStorage implements Storage {
  private store = new Map<string, string>();
  get length(): number {
    return this.store.size;
  }
  clear(): void {
    this.store.clear();
  }
  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }
  key(index: number): string | null {
    return Array.from(this.store.keys())[index] ?? null;
  }
  removeItem(key: string): void {
    this.store.delete(key);
  }
  setItem(key: string, value: string): void {
    this.store.set(key, value);
  }
}

function installBrowserGlobals(): MemoryStorage {
  const storage = new MemoryStorage();
  (globalThis as unknown as { window: unknown }).window = {
    localStorage: storage,
    location: { origin: 'https://example.com' },
  };
  return storage;
}

function uninstallBrowserGlobals(): void {
  delete (globalThis as unknown as { window?: unknown }).window;
}

beforeEach(() => {
  resetProxiedSupabase();
  uninstallBrowserGlobals();
});

afterEach(() => {
  vi.useRealTimers();
  uninstallBrowserGlobals();
});

describe('fetchBootstrap', () => {
  it('returns the parsed bootstrap response', async () => {
    const fakeFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(validConfig), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    const config = await fetchBootstrap({
      bootstrapUrl: 'https://example.com/api/bootstrap',
      fetch: fakeFetch as unknown as typeof fetch,
      retries: 0,
    });
    expect(config).toEqual(validConfig);
    expect(fakeFetch).toHaveBeenCalledWith(
      'https://example.com/api/bootstrap',
      expect.objectContaining({ credentials: 'omit' })
    );
  });

  it('memoizes concurrent calls into a single fetch', async () => {
    const fakeFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(validConfig), { status: 200 })
    );
    const [a, b] = await Promise.all([
      fetchBootstrap({
        bootstrapUrl: 'x',
        fetch: fakeFetch as unknown as typeof fetch,
        retries: 0,
      }),
      fetchBootstrap({
        bootstrapUrl: 'x',
        fetch: fakeFetch as unknown as typeof fetch,
        retries: 0,
      }),
    ]);
    expect(a).toEqual(validConfig);
    expect(b).toEqual(validConfig);
    expect(fakeFetch).toHaveBeenCalledTimes(1);
  });

  it('throws on non-2xx response when no dev fallback is provided', async () => {
    const fakeFetch = vi.fn().mockResolvedValue(
      new Response('{}', { status: 404, statusText: 'Not Found' })
    );
    await expect(
      fetchBootstrap({
        bootstrapUrl: 'x',
        fetch: fakeFetch as unknown as typeof fetch,
        retries: 0,
      })
    ).rejects.toThrow(/Bootstrap fetch failed: 404/);
  });

  it('does not retry on 4xx responses', async () => {
    const fakeFetch = vi.fn().mockResolvedValue(
      new Response('{}', { status: 404, statusText: 'Not Found' })
    );
    await expect(
      fetchBootstrap({
        bootstrapUrl: 'x',
        fetch: fakeFetch as unknown as typeof fetch,
        retries: 3,
        retryBackoffMs: 1,
      })
    ).rejects.toBeInstanceOf(SupabaseProxyBootstrapHttpError);
    expect(fakeFetch).toHaveBeenCalledTimes(1);
  });

  it('falls back to dev config on network error', async () => {
    const fakeFetch = vi.fn().mockRejectedValue(new Error('network down'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const config = await fetchBootstrap({
      bootstrapUrl: 'x',
      dev: validConfig,
      retries: 0,
      fetch: fakeFetch as unknown as typeof fetch,
    });
    expect(config).toEqual(validConfig);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('rejects malformed bootstrap responses', async () => {
    const fakeFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ projectRef: 'abc' }), { status: 200 })
    );
    await expect(
      fetchBootstrap({
        bootstrapUrl: 'x',
        fetch: fakeFetch as unknown as typeof fetch,
        retries: 0,
      })
    ).rejects.toThrow(/missing required fields/);
  });

  it('clears cache on rejection so next call can retry', async () => {
    const fakeFetch = vi
      .fn()
      .mockRejectedValueOnce(new Error('first failure'))
      .mockResolvedValueOnce(
        new Response(JSON.stringify(validConfig), { status: 200 })
      );

    await expect(
      fetchBootstrap({
        bootstrapUrl: 'x',
        fetch: fakeFetch as unknown as typeof fetch,
        retries: 0,
      })
    ).rejects.toThrow(/first failure/);

    const config = await fetchBootstrap({
      bootstrapUrl: 'x',
      fetch: fakeFetch as unknown as typeof fetch,
      retries: 0,
    });
    expect(config).toEqual(validConfig);
    expect(fakeFetch).toHaveBeenCalledTimes(2);
  });
});

describe('fetchBootstrap timeout', () => {
  it('rejects with SupabaseProxyBootstrapTimeoutError when fetch exceeds the timeout', async () => {
    vi.useFakeTimers();
    // Fetch that resolves only when its AbortSignal fires — simulates a
    // hung server.
    const fakeFetch = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(
              typeof DOMException !== 'undefined'
                ? new DOMException('aborted', 'AbortError')
                : Object.assign(new Error('aborted'), { name: 'AbortError' })
            );
          });
        })
    );

    const promise = fetchBootstrap({
      bootstrapUrl: 'https://hung.example/api/bootstrap',
      fetch: fakeFetch as unknown as typeof fetch,
      bootstrapTimeoutMs: 100,
      retries: 0,
    });
    // Don't let an unhandled-rejection warning fire while we advance timers.
    promise.catch(() => {});

    await vi.advanceTimersByTimeAsync(150);

    await expect(promise).rejects.toBeInstanceOf(
      SupabaseProxyBootstrapTimeoutError
    );
    await expect(promise).rejects.toMatchObject({ timeoutMs: 100 });
  });
});

describe('fetchBootstrap retries', () => {
  it('retries on network error and succeeds on a later attempt', async () => {
    vi.useFakeTimers();
    const fakeFetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(
        new Response(JSON.stringify(validConfig), { status: 200 })
      );

    const promise = fetchBootstrap({
      bootstrapUrl: 'x',
      fetch: fakeFetch as unknown as typeof fetch,
      retries: 1,
      retryBackoffMs: 50,
    });

    await vi.runAllTimersAsync();
    const result = await promise;
    expect(result).toEqual(validConfig);
    expect(fakeFetch).toHaveBeenCalledTimes(2);
  });

  it('retries on 5xx but surfaces the last error after exhausting retries', async () => {
    vi.useFakeTimers();
    const fakeFetch = vi.fn().mockResolvedValue(
      new Response('boom', { status: 503, statusText: 'Service Unavailable' })
    );

    const promise = fetchBootstrap({
      bootstrapUrl: 'x',
      fetch: fakeFetch as unknown as typeof fetch,
      retries: 2,
      retryBackoffMs: 10,
    });
    promise.catch(() => {});

    await vi.runAllTimersAsync();
    await expect(promise).rejects.toBeInstanceOf(
      SupabaseProxyBootstrapHttpError
    );
    expect(fakeFetch).toHaveBeenCalledTimes(3);
  });

  it('doubles backoff between attempts', async () => {
    vi.useFakeTimers();
    const fakeFetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(
        new Response(JSON.stringify(validConfig), { status: 200 })
      );

    const promise = fetchBootstrap({
      bootstrapUrl: 'x',
      fetch: fakeFetch as unknown as typeof fetch,
      retries: 2,
      retryBackoffMs: 100,
    });
    promise.catch(() => {});

    // Drain the first attempt's microtasks so the first backoff timer is scheduled.
    await vi.advanceTimersByTimeAsync(0);
    expect(fakeFetch).toHaveBeenCalledTimes(1);

    // First backoff is 100ms.
    await vi.advanceTimersByTimeAsync(99);
    expect(fakeFetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fakeFetch).toHaveBeenCalledTimes(2);

    // Second backoff is 200ms (doubled).
    await vi.advanceTimersByTimeAsync(199);
    expect(fakeFetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fakeFetch).toHaveBeenCalledTimes(3);

    expect(await promise).toEqual(validConfig);
  });
});

describe('fetchBootstrap stale-while-revalidate cache', () => {
  it('serves a stale localStorage entry immediately and revalidates in the background', async () => {
    const storage = installBrowserGlobals();
    const url = 'https://example.com/api/bootstrap';
    const key = `supabase-proxy-bootstrap:${hashKeyFor(url)}`;
    // Seed an entry that's within its declared maxAge window.
    storage.setItem(
      key,
      JSON.stringify({
        config: validConfig,
        timestamp: Date.now() - 60_000,
        maxAgeMs: 60 * 60 * 1000,
      })
    );

    const refreshed: BootstrapConfig = { ...validConfig, anonKey: 'fresh-key' };
    const fakeFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(refreshed), { status: 200 })
    );

    const result = await fetchBootstrap({
      bootstrapUrl: url,
      fetch: fakeFetch as unknown as typeof fetch,
      retries: 0,
    });
    // Cached value served immediately — note the OLD anonKey.
    expect(result).toEqual(validConfig);

    // Drain background revalidation microtasks.
    await new Promise<void>((r) => setTimeout(r, 0));
    expect(fakeFetch).toHaveBeenCalledTimes(1);

    const stored = JSON.parse(storage.getItem(key)!) as {
      config: BootstrapConfig;
    };
    expect(stored.config).toEqual(refreshed);
  });

  it('falls through to a fresh fetch when the cached entry is older than its maxAge', async () => {
    const storage = installBrowserGlobals();
    // Seed an entry that's already expired.
    const key = `supabase-proxy-bootstrap:${hashKeyFor('https://example.com/api/bootstrap')}`;
    storage.setItem(
      key,
      JSON.stringify({
        config: validConfig,
        timestamp: Date.now() - 10_000,
        maxAgeMs: 1_000,
      })
    );

    const fresh: BootstrapConfig = { ...validConfig, anonKey: 'fresh-key' };
    const fakeFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(fresh), { status: 200 })
      );

    const result = await fetchBootstrap({
      bootstrapUrl: 'https://example.com/api/bootstrap',
      fetch: fakeFetch as unknown as typeof fetch,
      retries: 0,
    });
    expect(result).toEqual(fresh);
    expect(fakeFetch).toHaveBeenCalledTimes(1);
  });

  it('opts out of stale-while-revalidate when bootstrapStaleWhileRevalidate is false', async () => {
    const storage = installBrowserGlobals();
    const key = `supabase-proxy-bootstrap:${hashKeyFor('https://example.com/api/bootstrap')}`;
    storage.setItem(
      key,
      JSON.stringify({
        config: validConfig,
        timestamp: Date.now() - 60_000,
        maxAgeMs: 60 * 60 * 1000,
      })
    );

    const fresh: BootstrapConfig = { ...validConfig, anonKey: 'fresh-key' };
    const fakeFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(fresh), { status: 200 })
      );

    const result = await fetchBootstrap({
      bootstrapUrl: 'https://example.com/api/bootstrap',
      fetch: fakeFetch as unknown as typeof fetch,
      retries: 0,
      bootstrapStaleWhileRevalidate: false,
    });
    // Cache was ignored; a fresh fetch was made and its result returned.
    expect(result).toEqual(fresh);
    expect(fakeFetch).toHaveBeenCalledTimes(1);
  });

  it('honors server Cache-Control max-age when caching', async () => {
    const storage = installBrowserGlobals();
    const fakeFetch = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify(validConfig), {
        status: 200,
        headers: {
          'Cache-Control': 'public, max-age=30, stale-while-revalidate=60',
        },
      })
    );
    await fetchBootstrap({
      bootstrapUrl: 'https://example.com/api/bootstrap',
      fetch: fakeFetch as unknown as typeof fetch,
      retries: 0,
      // Option is 1h but the server's 30s should win.
      bootstrapMaxAgeMs: 60 * 60 * 1000,
    });
    const key = `supabase-proxy-bootstrap:${hashKeyFor('https://example.com/api/bootstrap')}`;
    const stored = JSON.parse(storage.getItem(key)!) as { maxAgeMs: number };
    expect(stored.maxAgeMs).toBe(30_000);
  });
});

describe('resetProxiedSupabase', () => {
  it('clears in-memory cache, localStorage entries, and resets state to idle', async () => {
    const storage = installBrowserGlobals();
    const fakeFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(validConfig), { status: 200 })
      );
    await fetchBootstrap({
      bootstrapUrl: 'https://example.com/api/bootstrap',
      fetch: fakeFetch as unknown as typeof fetch,
      retries: 0,
    });
    expect(storage.length).toBe(1);
    expect(getBootstrapState().status).toBe('ready');

    resetProxiedSupabase();

    expect(storage.length).toBe(0);
    expect(getBootstrapState().status).toBe('idle');

    // Next call should re-bootstrap (calls fetch again).
    const fakeFetch2 = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify(validConfig), { status: 200 })
    );
    await fetchBootstrap({
      bootstrapUrl: 'https://example.com/api/bootstrap',
      fetch: fakeFetch2 as unknown as typeof fetch,
      retries: 0,
    });
    expect(fakeFetch2).toHaveBeenCalledTimes(1);
  });

  it('is aliased by the legacy _resetBootstrapCache hook', () => {
    const storage = installBrowserGlobals();
    storage.setItem('supabase-proxy-bootstrap:abc', 'whatever');
    _resetBootstrapCache();
    expect(storage.length).toBe(0);
  });
});

describe('subscribeBootstrapState', () => {
  it('replays the current state and emits transitions through loading → ready', async () => {
    const seen: BootstrapState[] = [];
    const unsubscribe = subscribeBootstrapState((s) => seen.push(s));
    expect(seen[0]).toEqual({ status: 'idle' });

    const fakeFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(validConfig), { status: 200 })
      );
    await fetchBootstrap({
      bootstrapUrl: 'x',
      fetch: fakeFetch as unknown as typeof fetch,
      retries: 0,
    });

    expect(seen.map((s) => s.status)).toEqual(['idle', 'loading', 'ready']);
    unsubscribe();
  });

  it('emits an error state with the underlying error', async () => {
    const seen: BootstrapState[] = [];
    subscribeBootstrapState((s) => seen.push(s));
    const fakeFetch = vi.fn().mockResolvedValueOnce(
      new Response('{}', { status: 404, statusText: 'Not Found' })
    );
    await expect(
      fetchBootstrap({
        bootstrapUrl: 'x',
        fetch: fakeFetch as unknown as typeof fetch,
        retries: 0,
      })
    ).rejects.toBeInstanceOf(SupabaseProxyBootstrapHttpError);

    const last = seen[seen.length - 1];
    expect(last.status).toBe('error');
    if (last.status === 'error') {
      expect(last.error).toBeInstanceOf(SupabaseProxyBootstrapHttpError);
    }
  });

  it('stops emitting after unsubscribe', async () => {
    const seen: BootstrapState[] = [];
    const unsubscribe = subscribeBootstrapState((s) => seen.push(s));
    unsubscribe();
    const before = seen.length;
    resetProxiedSupabase();
    expect(seen.length).toBe(before);
  });
});

// Re-implement djb2 here to derive the same localStorage key used inside
// the module under test. Kept in lockstep with bootstrap.ts::hashUrl.
function hashKeyFor(url: string): string {
  let h = 5381;
  for (let i = 0; i < url.length; i++) {
    h = ((h << 5) + h) ^ url.charCodeAt(i);
  }
  return (h >>> 0).toString(16);
}
