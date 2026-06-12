import type { SupabaseClient, SupabaseClientOptions } from '@supabase/supabase-js';

/**
 * Per-site config returned by the proxy hub's GET /api/bootstrap endpoint.
 * The required three values are public-by-design; `mailRecaptchaSiteKey`
 * and `mailCaptchaRequired` are optional because older hub deployments
 * don't return them.
 */
export interface BootstrapConfig {
  /**
   * The customer's Supabase project ref (subdomain of supabase.co), or
   * an empty string for self-hosted Supabase. Used by `proxyUrl()` to
   * rewrite URLs that point at the original Supabase host.
   */
  projectRef: string;
  /**
   * Fully-qualified proxy origin, e.g. "https://data-afhco.gogee.ai".
   * Passed to createClient() as the Supabase URL so all client traffic
   * flows through the proxy.
   */
  proxyDomain: string;
  /**
   * Optional fully-qualified proxy origin for Supabase Functions, e.g.
   * "https://api.example.com". When set, `supabase.functions.invoke()`
   * is wired to send Functions traffic here instead of the canonical
   * `<ref>.functions.supabase.co`. `null` (or undefined on older hub
   * deployments) means functions calls go to the default Supabase host.
   *
   * Use this for routing payment-gateway webhook callbacks (Netcash,
   * Stripe, etc.) through your own domain — the upstream Function must
   * be deployed with `verify_jwt = false` since the proxy passes auth
   * headers through unchanged.
   */
  functionsDomain?: string | null;
  /** Supabase anon key. Public; safe to ship to the browser. */
  anonKey: string;
  /**
   * Public Google reCAPTCHA v2 site key (not the secret — the secret
   * lives only on the hub). Each site has its own site key, configured
   * by the hub operator in the MailPanel. `null` when the site isn't
   * configured with captcha, OR when `mailCaptchaRequired` is false.
   * Either way the site skips rendering the reCAPTCHA widget entirely.
   */
  mailRecaptchaSiteKey?: string | null;
  /**
   * Per-site switch for reCAPTCHA enforcement. When `false`, the hub
   * neither asks for nor verifies a captcha token; when `true` (the
   * default) it verifies tokens as long as both a site key and secret
   * are configured. Undefined on older hub deployments — treat as
   * `true` for backwards compatibility.
   */
  mailCaptchaRequired?: boolean;
}

export interface InitOptions {
  /**
   * Override where bootstrap is fetched from. Defaults to
   * `${window.location.origin}/api/bootstrap`. Required when running
   * outside a browser unless `dev` is provided.
   */
  bootstrapUrl?: string;
  /**
   * Override where sendMail() POSTs. Defaults to deriving from
   * `bootstrapUrl` (replacing `/api/bootstrap` with `/api/mail/send`),
   * or `${window.location.origin}/api/mail/send` if neither is set.
   * The hub looks the site up by Host header, so this URL must point
   * at the same origin a user would see the site on.
   */
  mailUrl?: string;
  /**
   * Inline config used when the bootstrap fetch throws (typically
   * localhost dev where the proxy hub isn't reachable). Production
   * always prefers the network response. The dev fallback only kicks
   * in after retries are exhausted.
   */
  dev?: BootstrapConfig;
  /**
   * Forwarded to `createClient(_, _, options)`. Anything you set here
   * wins over the package's defaults except `auth.storage`, which is
   * preserved if you don't override it.
   */
  clientOptions?: SupabaseClientOptions<'public'>;
  /**
   * Inject a fetch implementation. Defaults to the global `fetch`. Used
   * primarily by tests; production callers shouldn't need this.
   */
  fetch?: typeof fetch;
  /**
   * Per-attempt timeout for the bootstrap fetch in milliseconds. On
   * expiry the in-flight request is aborted and surfaced as a
   * `SupabaseProxyBootstrapTimeoutError`. Defaults to 8000.
   */
  bootstrapTimeoutMs?: number;
  /**
   * Number of additional attempts after the first failed attempt. Only
   * triggered on network errors, timeouts, or 5xx responses — 4xx
   * responses are surfaced immediately. Defaults to 2 (3 total attempts).
   */
  retries?: number;
  /**
   * Initial delay between retry attempts in milliseconds. Doubled per
   * attempt (e.g. 500ms, 1000ms, 2000ms…). Defaults to 500.
   */
  retryBackoffMs?: number;
  /**
   * Max age of a persisted (localStorage) bootstrap entry. Entries
   * younger than this are served immediately while a background
   * revalidation runs (stale-while-revalidate). Entries older than this
   * are discarded and a fresh fetch is performed. Defaults to 3,600,000
   * (1 hour). Server `Cache-Control: max-age=N` overrides this on a
   * per-entry basis.
   */
  bootstrapMaxAgeMs?: number;
  /**
   * Disable the stale-while-revalidate cache layer. When `false` (the
   * default), a cached entry is served immediately and a background
   * revalidation is kicked off. Set to `true` to always wait for a
   * fresh fetch. Defaults to `true` (SWR enabled).
   *
   * Pass `false` to opt out — i.e. `bootstrapStaleWhileRevalidate: false`.
   */
  bootstrapStaleWhileRevalidate?: boolean;
}

/**
 * Public state machine emitted to `subscribeBootstrapState` listeners.
 * Consumers can render real error UI instead of a spinner that never
 * resolves.
 */
export type BootstrapState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready' }
  | { status: 'error'; error: Error };

export type BootstrapStateListener = (state: BootstrapState) => void;

export interface InitResult {
  /** Configured Supabase client pointed at the proxy. */
  supabase: SupabaseClient;
  /**
   * Render-time URL rewriter. Use it on any URL that may have been
   * stored in the database with the original Supabase host (e.g. public
   * storage URLs returned by `getPublicUrl()` and persisted to a row).
   */
  proxyUrl: (url: string | null | undefined) => string;
  /**
   * Mail sender pointed at the hub's /api/mail/send route for this site.
   * The hub identifies the site by Host header and fills in the
   * configured from-address / recipient / rate limits from the site's
   * dashboard config. Each call can override `from`, `fromName`, and
   * `to` — the hub still domain-checks `from` against the site's
   * authenticated domain.
   */
  mail: MailClient;
  /** The bootstrap config used to construct the client. */
  config: BootstrapConfig;
}

/**
 * Body of a sendMail() call. Subject and html are required; everything
 * else falls back to the site's dashboard config.
 */
export interface SendMailInput {
  subject: string;
  html: string;
  text?: string;
  /**
   * Recipient. If omitted, the hub uses the site's `mail_to_default`.
   */
  to?: string;
  /**
   * Sender address override. If omitted, the hub uses the site's
   * `mail_from_email`. When set, the domain must match the site's
   * authenticated domain (shared-mode: under `gogee.ai`; custom-mode:
   * under `mail_brand_domain`) or the hub returns 409.
   */
  from?: string;
  /**
   * Friendly sender name override. If omitted, the hub uses the site's
   * `mail_from_name` (or falls back to `MAIL_DEFAULT_FROM_NAME`).
   */
  fromName?: string;
  replyTo?: string;
  /**
   * Google reCAPTCHA v2 token, obtained from the reCAPTCHA widget
   * rendered on the form. Required when the site has
   * `mailCaptchaRequired=true` (default) AND the hub has both a
   * reCAPTCHA site key and secret configured for this site. Ignored
   * otherwise.
   */
  captchaToken?: string;
  /**
   * Free-form tag identifying which form on the site triggered the
   * send. Stored in `mail_log` for deliverability auditing. No
   * allowlist — any string works.
   */
  formType?: string;
  /** Path the form was submitted from. Stored in mail_log for context. */
  pageUrl?: string;
}

export type SendMailResult =
  | { ok: true; messageId?: string }
  | { ok: false; error: string; status?: number };

export interface MailClient {
  sendMail(input: SendMailInput): Promise<SendMailResult>;
}

/**
 * A single email attachment. Shape mirrors SendGrid's v3 mail/send
 * attachments (camelCase on the wire; the hub maps `contentId` →
 * `content_id` for the provider).
 *
 * SERVER-ONLY: the hub accepts attachments exclusively on the
 * authenticated `/api/mail/send-key` route. The public browser
 * `/api/mail/send` route rejects any body that carries them (400),
 * which is why `SendMailInput` has no `attachments` field.
 *
 * Hub-enforced limits (see the hub's `docs/MAIL_SEND_KEY.md`):
 * - max 5 attachments per message,
 * - total base64 `content` across all attachments ≤ 10 MB
 *   (~7.5 MB of decoded file bytes),
 * - `filename` ≤ 255 chars, no `/`, `\`, or CR/LF.
 */
export interface MailAttachment {
  /** Base64-encoded file bytes. Required, non-empty. */
  content: string;
  /** Filename shown to the recipient, e.g. "invoice_1a2b.pdf". */
  filename: string;
  /**
   * MIME type, e.g. "application/pdf". Defaults to
   * "application/octet-stream" on the hub when omitted.
   */
  type?: string;
  /**
   * How the mail client should present the file. Defaults to
   * "attachment". Use "inline" for images referenced from the html
   * (requires `contentId`).
   */
  disposition?: 'attachment' | 'inline';
  /**
   * Content-ID for inline attachments, referenced from the html as
   * `<img src="cid:logo-1">`. Required when `disposition` is "inline".
   */
  contentId?: string;
}

/**
 * Body of a server-authenticated sendMail() call. Identical to
 * `SendMailInput` minus `captchaToken` (the authenticated server route,
 * `/api/mail/send-key`, never runs a captcha because there is no
 * browser) plus optional `attachments`, which only this route accepts.
 */
export type ServerSendMailInput = Omit<SendMailInput, 'captchaToken'> & {
  /**
   * Files to attach. Max 5, total base64 content ≤ 10 MB. The dedupe
   * key includes attachment content, so two sends that differ only in
   * attachments are not deduped against each other.
   */
  attachments?: MailAttachment[];
};

export interface ServerMailClient {
  sendMail(input: ServerSendMailInput): Promise<SendMailResult>;
}

/**
 * Options for `createServerMailClient`. SERVER-ONLY: the `apiKey` is the
 * site's per-site secret and must never be bundled into browser code.
 * Use this from Supabase Edge Functions, webhooks, cron jobs, or any
 * other trusted backend that needs to send mail outside of a browser form.
 */
export interface CreateServerMailClientOptions {
  /**
   * The site's per-site `api_key` (the rotatable UUID shown in the proxy
   * hub dashboard). Sent as `Authorization: Bearer <apiKey>`. The hub
   * resolves the site from this key. Keep it in a server secret store —
   * never ship it to the browser.
   */
  apiKey: string;
  /**
   * Hub origin to send through, e.g. `https://data.example.com`. The
   * endpoint path `/api/mail/send-key` is appended automatically. Provide
   * this, `mailUrl`, or `bootstrapUrl`.
   */
  baseUrl?: string;
  /**
   * Explicit full endpoint URL. Wins over `baseUrl`/`bootstrapUrl` when set.
   */
  mailUrl?: string;
  /**
   * Derive the endpoint from a bootstrap URL by swapping
   * `/api/bootstrap` → `/api/mail/send-key`.
   */
  bootstrapUrl?: string;
  /** Inject a fetch implementation. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** Per-request timeout in milliseconds. Defaults to 15000. */
  timeoutMs?: number;
}

export interface CreateMailClientOptions {
  /**
   * URL of the hub's /api/mail/send endpoint. If omitted, derived from
   * `bootstrapUrl` by replacing `/api/bootstrap` with `/api/mail/send`,
   * or falls back to `${window.location.origin}/api/mail/send`.
   */
  mailUrl?: string;
  /** Used only for URL derivation when `mailUrl` isn't given. */
  bootstrapUrl?: string;
  /** Inject a fetch implementation. Defaults to global `fetch`. */
  fetch?: typeof fetch;
  /**
   * Per-request timeout in milliseconds. Defaults to 15000. The bootstrap
   * fetch has no timeout because it can fall back to a dev config — but
   * sendMail is a write path with no fallback, so a hung connection has
   * to surface as an error rather than freezing form submission.
   */
  timeoutMs?: number;
}
