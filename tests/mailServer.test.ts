import { describe, it, expect, vi } from 'vitest';
import { createServerMailClient } from '../src/mailServer.js';

function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
  });
}

describe('createServerMailClient', () => {
  it('appends /api/mail/send-key to a baseUrl and attaches the bearer key', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      jsonResponse({ ok: true, messageId: 'msg-1' })
    );
    const mail = createServerMailClient({
      apiKey: 'site-key-abc',
      baseUrl: 'https://data.example.com',
      fetch: fetchSpy as unknown as typeof fetch,
    });
    const result = await mail.sendMail({ subject: 'hi', html: '<p>hi</p>' });
    expect(result).toEqual({ ok: true, messageId: 'msg-1' });
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      'https://data.example.com/api/mail/send-key'
    );
    const init = fetchSpy.mock.calls[0]?.[1] as RequestInit;
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('omit');
    expect(init.headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer site-key-abc',
    });
  });

  it('trims a trailing slash on baseUrl', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(jsonResponse({ ok: true }));
    const mail = createServerMailClient({
      apiKey: 'k',
      baseUrl: 'https://data.example.com/',
      fetch: fetchSpy as unknown as typeof fetch,
    });
    await mail.sendMail({ subject: 's', html: 'h' });
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      'https://data.example.com/api/mail/send-key'
    );
  });

  it('derives the endpoint from a bootstrapUrl', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(jsonResponse({ ok: true }));
    const mail = createServerMailClient({
      apiKey: 'k',
      bootstrapUrl: 'https://afhco.gogee.ai/api/bootstrap',
      fetch: fetchSpy as unknown as typeof fetch,
    });
    await mail.sendMail({ subject: 's', html: 'h' });
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      'https://afhco.gogee.ai/api/mail/send-key'
    );
  });

  it('honors an explicit mailUrl over baseUrl/bootstrapUrl', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(jsonResponse({ ok: true }));
    const mail = createServerMailClient({
      apiKey: 'k',
      baseUrl: 'https://data.example.com',
      bootstrapUrl: 'https://afhco.gogee.ai/api/bootstrap',
      mailUrl: 'https://override.example.com/api/mail/send-key',
      fetch: fetchSpy as unknown as typeof fetch,
    });
    await mail.sendMail({ subject: 's', html: 'h' });
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      'https://override.example.com/api/mail/send-key'
    );
  });

  it('serializes the input as the JSON request body', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(jsonResponse({ ok: true }));
    const mail = createServerMailClient({
      apiKey: 'k',
      baseUrl: 'https://data.example.com',
      fetch: fetchSpy as unknown as typeof fetch,
    });
    await mail.sendMail({
      to: 'customer@example.com',
      subject: 'Order confirmed',
      html: '<p>thanks</p>',
      from: 'orders@brand.com',
      fromName: 'Brand Orders',
      formType: 'order-confirmation',
    });
    const body = JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string);
    expect(body).toEqual({
      to: 'customer@example.com',
      subject: 'Order confirmed',
      html: '<p>thanks</p>',
      from: 'orders@brand.com',
      fromName: 'Brand Orders',
      formType: 'order-confirmation',
    });
  });

  it('passes attachments through in the JSON request body', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(jsonResponse({ ok: true }));
    const mail = createServerMailClient({
      apiKey: 'k',
      baseUrl: 'https://data.example.com',
      fetch: fetchSpy as unknown as typeof fetch,
    });
    await mail.sendMail({
      to: 'customer@example.com',
      subject: 'Invoice INV-42',
      html: '<p>see attached</p><img src="cid:logo-1">',
      attachments: [
        {
          content: 'JVBERi0xLjQK',
          filename: 'invoice_INV-42.pdf',
          type: 'application/pdf',
        },
        {
          content: 'iVBORw0KGgo=',
          filename: 'logo.png',
          type: 'image/png',
          disposition: 'inline',
          contentId: 'logo-1',
        },
      ],
    });
    const body = JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string);
    expect(body.attachments).toEqual([
      {
        content: 'JVBERi0xLjQK',
        filename: 'invoice_INV-42.pdf',
        type: 'application/pdf',
      },
      {
        content: 'iVBORw0KGgo=',
        filename: 'logo.png',
        type: 'image/png',
        disposition: 'inline',
        contentId: 'logo-1',
      },
    ]);
  });

  it('surfaces a non-2xx hub error (e.g. 401 invalid key)', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      jsonResponse({ ok: false, error: 'Invalid api key' }, { status: 401 })
    );
    const mail = createServerMailClient({
      apiKey: 'wrong',
      baseUrl: 'https://data.example.com',
      fetch: fetchSpy as unknown as typeof fetch,
    });
    const result = await mail.sendMail({ subject: 's', html: 'h' });
    expect(result).toEqual({
      ok: false,
      status: 401,
      error: 'Invalid api key (HTTP 401)',
    });
  });

  it('throws when apiKey is missing or empty', () => {
    expect(() =>
      createServerMailClient({
        apiKey: '',
        baseUrl: 'https://data.example.com',
        fetch: vi.fn() as unknown as typeof fetch,
      })
    ).toThrow(/requires a non-empty apiKey/);
  });

  it('throws when no URL source is provided', () => {
    expect(() =>
      createServerMailClient({
        apiKey: 'k',
        fetch: vi.fn() as unknown as typeof fetch,
      })
    ).toThrow(/mailUrl, baseUrl, or bootstrapUrl/);
  });
});
