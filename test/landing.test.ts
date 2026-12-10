import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { wantsHtml } from '../src/web/landing.js';
import { dataset } from './helpers.js';

const BROWSER_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';

let server: Server;
let base: URL;

beforeAll(async () => {
  server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  const { app } = createApp({ publicUrl: base, dataset: dataset() });
  server.on('request', app);
});

afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

describe('landing page', () => {
  it('serves an HTML page with the MCP address to browsers', async () => {
    const res = await fetch(new URL('/', base), { headers: { accept: BROWSER_ACCEPT } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/html/);
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    const html = await res.text();
    expect(html).toContain(new URL('/mcp', base).href);
    expect(html).toContain('Add custom connector');
    expect(html).not.toContain('<script');
  });

  it('keeps the JSON description for scripts', async () => {
    const res = await fetch(new URL('/', base));
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    expect(await res.json()).toMatchObject({ mcp: new URL('/mcp', base).href });
  });

  it('answers a browser that opens /mcp with 405 and the landing page', async () => {
    const res = await fetch(new URL('/mcp', base), { headers: { accept: BROWSER_ACCEPT }, redirect: 'manual' });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
    expect(res.headers.get('content-type')).toMatch(/^text\/html/);
    expect(await res.text()).toContain(new URL('/mcp', base).href);
  });

  it('answers MCP clients on GET /mcp with 405 and a JSON-RPC error', async () => {
    const res = await fetch(new URL('/mcp', base), { headers: { accept: 'text/event-stream' } });
    expect(res.status).toBe(405);
    expect(await res.json()).toMatchObject({ error: { message: 'Method not allowed' } });
  });

  it('tells browsers apart from MCP clients', () => {
    expect(wantsHtml(BROWSER_ACCEPT)).toBe(true);
    expect(wantsHtml('application/json, text/event-stream')).toBe(false);
    expect(wantsHtml('text/html, text/event-stream')).toBe(false);
    expect(wantsHtml(undefined)).toBe(false);
  });
});
