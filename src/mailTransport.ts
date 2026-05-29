import type { SendMailResult } from './types.js';

// Shared POST + response-parsing + timeout logic for both mail clients:
// the public browser client (createMailClient → /api/mail/send) and the
// authenticated server client (createServerMailClient → /api/mail/send-key).
// Keeping it in one place means the two clients interpret the hub's
// responses identically; the only difference is the URL and whether an
// Authorization header is attached.

function parseErrorBody(body: unknown): string {
  if (body && typeof body === 'object') {
    const v = body as Record<string, unknown>;
    if (typeof v.error === 'string') return v.error;
    if (typeof v.message === 'string') return v.message;
  }
  return 'Unknown error';
}

export async function postMail(
  fetchImpl: typeof fetch,
  url: string,
  input: unknown,
  timeoutMs: number,
  extraHeaders?: Record<string, string>
): Promise<SendMailResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      credentials: 'omit',
      headers: { 'Content-Type': 'application/json', ...(extraHeaders || {}) },
      body: JSON.stringify(input),
      signal: controller.signal,
    });
    let body: unknown = null;
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      body = await res.json().catch(() => null);
    }
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: parseErrorBody(body) + ` (HTTP ${res.status})`,
      };
    }
    const ok = body && typeof body === 'object' && (body as { ok?: unknown }).ok;
    if (!ok) {
      return {
        ok: false,
        status: res.status,
        error: parseErrorBody(body),
      };
    }
    const messageId = (body as { messageId?: unknown }).messageId;
    return {
      ok: true,
      messageId: typeof messageId === 'string' ? messageId : undefined,
    };
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') {
      return {
        ok: false,
        error: `Mail send timed out after ${timeoutMs}ms`,
      };
    }
    return {
      ok: false,
      error: (err as Error)?.message || String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}
