import type {
  CreateServerMailClientOptions,
  ServerMailClient,
  ServerSendMailInput,
  SendMailResult,
} from './types.js';
import { postMail } from './mailTransport.js';

const DEFAULT_TIMEOUT_MS = 15_000;
const ENDPOINT_PATH = '/api/mail/send-key';

function resolveServerMailUrl(opts: CreateServerMailClientOptions): string {
  if (opts.mailUrl) return opts.mailUrl;
  if (opts.bootstrapUrl) {
    if (opts.bootstrapUrl.includes('/api/bootstrap')) {
      return opts.bootstrapUrl.replace('/api/bootstrap', ENDPOINT_PATH);
    }
    return opts.bootstrapUrl.replace(/\/+$/, '') + ENDPOINT_PATH;
  }
  if (opts.baseUrl) {
    return opts.baseUrl.replace(/\/+$/, '') + ENDPOINT_PATH;
  }
  throw new Error(
    '[supabase-proxy-client] createServerMailClient needs one of ' +
      'mailUrl, baseUrl, or bootstrapUrl to know where to send.'
  );
}

/**
 * Create a SERVER-ONLY mail client that sends through the proxy hub's
 * authenticated `POST /api/mail/send-key` endpoint, using the site's
 * per-site `api_key` as a bearer token.
 *
 * Use this from trusted backends — Supabase Edge Functions, payment
 * webhooks (PayFast/Netcash ITN), cron jobs — that need to send
 * transactional mail outside of a browser form (no Origin, no captcha).
 * The hub still enforces the site's mail-enabled gate, sender-domain
 * authorisation, recipient defaults, and audit logging.
 *
 * Unlike the browser client, this route accepts `attachments` (max 5,
 * total base64 content ≤ 10 MB) — e.g. a generated PDF invoice:
 *
 * ```ts
 * await mail.sendMail({
 *   to: order.customerEmail,
 *   subject: `Invoice ${order.ref}`,
 *   html,
 *   attachments: [
 *     { content: invoiceBase64, filename: `invoice_${order.ref}.pdf`, type: 'application/pdf' },
 *   ],
 * });
 * ```
 *
 * SECURITY: the `apiKey` is a secret. Never import this module into code
 * that ships to the browser, and never embed the key in a client bundle.
 *
 * ```ts
 * const mail = createServerMailClient({
 *   apiKey: Deno.env.get('PROXY_HUB_SITE_KEY')!,
 *   baseUrl: 'https://data.example.com',
 * });
 * const res = await mail.sendMail({
 *   to: order.customerEmail,
 *   subject: `Order ${order.ref} confirmed`,
 *   html,
 *   formType: 'order-confirmation',
 * });
 * ```
 */
export function createServerMailClient(
  options: CreateServerMailClientOptions
): ServerMailClient {
  if (!options || typeof options.apiKey !== 'string' || !options.apiKey.trim()) {
    throw new Error(
      '[supabase-proxy-client] createServerMailClient requires a non-empty apiKey.'
    );
  }
  // Loud guardrail: this client carries a per-site secret. If it ends up
  // running in a browser, the key is exposed — warn rather than fail so a
  // legitimate SSR/edge runtime that happens to polyfill `window` isn't
  // blocked, but the mistake is impossible to miss in dev tools.
  if (typeof window !== 'undefined') {
    console.warn(
      '[supabase-proxy-client] createServerMailClient is running in a ' +
        'browser-like environment. The site api_key must never be exposed ' +
        'to the browser — use createMailClient() for browser forms instead.'
    );
  }

  const fetchImpl =
    options.fetch ?? (typeof fetch !== 'undefined' ? fetch : null);
  if (!fetchImpl) {
    throw new Error(
      '[supabase-proxy-client] No fetch implementation available. ' +
        'Pass options.fetch or run in an environment with a global fetch.'
    );
  }
  const url = resolveServerMailUrl(options);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const authHeader = `Bearer ${options.apiKey}`;

  return {
    sendMail(input: ServerSendMailInput): Promise<SendMailResult> {
      return postMail(fetchImpl, url, input, timeoutMs, {
        Authorization: authHeader,
      });
    },
  };
}
