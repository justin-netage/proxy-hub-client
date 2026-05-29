import type {
  CreateMailClientOptions,
  MailClient,
  SendMailInput,
  SendMailResult,
} from './types.js';
import { postMail } from './mailTransport.js';

const DEFAULT_TIMEOUT_MS = 15_000;

function resolveMailUrl(opts: CreateMailClientOptions): string {
  if (opts.mailUrl) return opts.mailUrl;
  if (opts.bootstrapUrl) {
    // Derive the mail URL from the bootstrap URL by swapping the path.
    // This lets a caller configure a single `bootstrapUrl` and have the
    // mail route follow automatically — the hub mounts both at the same
    // origin (the customer's own hostname).
    if (opts.bootstrapUrl.includes('/api/bootstrap')) {
      return opts.bootstrapUrl.replace('/api/bootstrap', '/api/mail/send');
    }
    // Fall back to appending if bootstrapUrl doesn't include the
    // expected path (e.g. someone passed a bare origin).
    const trimmed = opts.bootstrapUrl.replace(/\/+$/, '');
    return `${trimmed}/api/mail/send`;
  }
  if (typeof window === 'undefined' || !window.location) {
    throw new Error(
      '[supabase-proxy-client] No window.location available. ' +
        'Pass options.mailUrl or options.bootstrapUrl when running outside a browser.'
    );
  }
  return `${window.location.origin}/api/mail/send`;
}

export function createMailClient(
  options: CreateMailClientOptions = {}
): MailClient {
  const fetchImpl =
    options.fetch ?? (typeof fetch !== 'undefined' ? fetch : null);
  if (!fetchImpl) {
    throw new Error(
      '[supabase-proxy-client] No fetch implementation available. ' +
        'Pass options.fetch or run in an environment with a global fetch.'
    );
  }
  const mailUrl = resolveMailUrl(options);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return {
    sendMail(input: SendMailInput): Promise<SendMailResult> {
      return postMail(fetchImpl, mailUrl, input, timeoutMs);
    },
  };
}
