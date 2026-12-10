import { createHash, randomBytes } from 'node:crypto';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { createApp } from '../src/app.js';
import { dataset } from './helpers.js';

const REDIRECT = 'http://localhost:53682/callback';

let server: Server;
let base: URL;
let mcpUrl: URL;

beforeAll(async () => {
  server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  const created = createApp({ publicUrl: base, dataset: dataset() });
  mcpUrl = created.mcpUrl;
  server.on('request', created.app);
});

afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

// ---- helpers: a hand-rolled OAuth client, to test each rule in isolation ---------

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

async function register(name = 'Test Client') {
  const res = await fetch(new URL('/register', base), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: name, redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'] })
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { client_id: string };
}

function authorizeUrl(clientId: string, challenge: string, extra: Record<string, string> = {}) {
  const url = new URL('/authorize', base);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'xyz',
    resource: mcpUrl.href,
    ...extra
  }).toString();
  return url;
}

/** Loads the consent page, clicks Allow/Deny, returns the redirect back to the client. */
async function consent(authorizationUrl: URL, decision: 'allow' | 'deny' = 'allow') {
  const page = await fetch(authorizationUrl, { redirect: 'manual' });
  if (page.status === 302) return new URL(page.headers.get('location')!); // error redirect
  expect(page.status).toBe(200);
  const html = await page.text();
  const requestId = /name="request_id" value="([^"]+)"/.exec(html)![1]!;
  const res = await fetch(new URL('/consent', base), {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ request_id: requestId, decision })
  });
  expect(res.status).toBe(302);
  return new URL(res.headers.get('location')!);
}

async function token(params: Record<string, string>) {
  const res = await fetch(new URL('/token', base), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params)
  });
  return { status: res.status, body: (await res.json()) as OAuthTokens & { error?: string } };
}

async function login(clientName?: string) {
  const { client_id } = await register(clientName);
  const { verifier, challenge } = pkce();
  const code = (await consent(authorizeUrl(client_id, challenge))).searchParams.get('code')!;
  const { body } = await token({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id, redirect_uri: REDIRECT, resource: mcpUrl.href });
  return { client_id, tokens: body };
}

const callMcp = (accessToken?: string) =>
  fetch(mcpUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {})
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
  });

// ---- discovery ------------------------------------------------------------------

describe('discovery', () => {
  it('rejects unauthenticated MCP calls with a pointer to the resource metadata', async () => {
    const res = await callMcp();
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain(`resource_metadata="${base.origin}/.well-known/oauth-protected-resource/mcp"`);
  });

  it('publishes protected resource metadata (RFC 9728)', async () => {
    const meta = await (await fetch(new URL('/.well-known/oauth-protected-resource/mcp', base))).json();
    expect(meta).toMatchObject({ resource: mcpUrl.href, authorization_servers: [`${base.origin}/`], scopes_supported: ['sales:read'] });
  });

  it('publishes authorization server metadata (RFC 8414) with PKCE S256 and registration', async () => {
    const meta = await (await fetch(new URL('/.well-known/oauth-authorization-server', base))).json();
    expect(meta).toMatchObject({
      code_challenge_methods_supported: ['S256'],
      registration_endpoint: `${base.origin}/register`,
      revocation_endpoint: `${base.origin}/revoke`
    });
  });

  it('refuses requests for a different Host (DNS rebinding protection)', async () => {
    // fetch() cannot override Host, so use node:http directly
    const status = await new Promise<number>((resolve, reject) => {
      request({ host: base.hostname, port: base.port, path: '/healthz', headers: { host: 'evil.example' } }, res => resolve(res.statusCode!))
        .on('error', reject)
        .end();
    });
    expect(status).toBe(403);
  });
});

// ---- the official MCP client, end to end ----------------------------------------

/** OAuthClientProvider that "clicks Allow" instead of opening a browser. */
class HeadlessProvider implements OAuthClientProvider {
  info?: OAuthClientInformationMixed;
  saved?: OAuthTokens;
  verifier = '';
  code?: string;
  readonly redirectUrl = REDIRECT;
  readonly clientMetadata = {
    client_name: 'Headless MCP Client',
    redirect_uris: [REDIRECT],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none'
  };
  clientInformation = () => this.info;
  saveClientInformation = (i: OAuthClientInformationMixed) => void (this.info = i);
  tokens = () => this.saved;
  saveTokens = (t: OAuthTokens) => void (this.saved = t);
  saveCodeVerifier = (v: string) => void (this.verifier = v);
  codeVerifier = () => this.verifier;
  async redirectToAuthorization(url: URL) {
    this.code = (await consent(url)).searchParams.get('code') ?? undefined;
  }
}

describe('official MCP SDK client', () => {
  it('discovers, registers, gets consent, exchanges the code and calls tools', async () => {
    const provider = new HeadlessProvider();

    const first = new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider });
    await expect(new Client({ name: 'test', version: '1.0.0' }).connect(first)).rejects.toThrow(UnauthorizedError);
    expect(provider.code).toBeTruthy();
    await first.finishAuth(provider.code!);
    expect(provider.saved?.access_token).toBeTruthy();

    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider }));

    const { tools } = await client.listTools();
    expect(tools.map(t => t.name).sort()).toEqual(['describe_model', 'query_metrics', 'whoami']);

    const who = await client.callTool({ name: 'whoami', arguments: {} });
    expect(JSON.parse((who.content as { text: string }[])[0]!.text)).toMatchObject({
      authenticated: true,
      clientName: 'Headless MCP Client',
      scopes: ['sales:read'],
      resource: mcpUrl.href
    });

    const res = await client.callTool({ name: 'query_metrics', arguments: { metrics: ['revenue'] } });
    expect(JSON.parse((res.content as { text: string }[])[0]!.text).totals.revenue).toBe(12546617.24);

    await client.close();
  });
});

// ---- individual OAuth rules -----------------------------------------------------

describe('authorization rules', () => {
  it('escapes the client-supplied name on the consent page', async () => {
    const { client_id } = await register('<script>alert(1)</script>');
    const html = await (await fetch(authorizeUrl(client_id, pkce().challenge))).text();
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('serves the consent page with anti-framing headers', async () => {
    const { client_id } = await register();
    const res = await fetch(authorizeUrl(client_id, pkce().challenge));
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });

  it('returns access_denied when the user clicks Deny', async () => {
    const { client_id } = await register();
    const back = await consent(authorizeUrl(client_id, pkce().challenge), 'deny');
    expect(back.searchParams.get('error')).toBe('access_denied');
    expect(back.searchParams.get('state')).toBe('xyz');
    expect(back.searchParams.has('code')).toBe(false);
  });

  it('only issues tokens for this server (RFC 8707 resource indicators)', async () => {
    const { client_id } = await register();
    const back = await consent(authorizeUrl(client_id, pkce().challenge, { resource: 'https://other.example/mcp' }));
    expect(back.searchParams.get('error')).toBe('invalid_target');
  });

  it('rejects unknown scopes', async () => {
    const { client_id } = await register();
    const back = await consent(authorizeUrl(client_id, pkce().challenge, { scope: 'sales:read admin' }));
    expect(back.searchParams.get('error')).toBe('invalid_scope');
  });

  it('consent requests are single use', async () => {
    const { client_id } = await register();
    const html = await (await fetch(authorizeUrl(client_id, pkce().challenge))).text();
    const requestId = /name="request_id" value="([^"]+)"/.exec(html)![1]!;
    const post = () =>
      fetch(new URL('/consent', base), {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ request_id: requestId, decision: 'allow' })
      });
    expect((await post()).status).toBe(302);
    expect((await post()).status).toBe(400);
  });

  it('requires the matching PKCE verifier', async () => {
    const { client_id } = await register();
    const code = (await consent(authorizeUrl(client_id, pkce().challenge))).searchParams.get('code')!;
    const res = await token({ grant_type: 'authorization_code', code, code_verifier: pkce().verifier, client_id, redirect_uri: REDIRECT });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_grant');
  });

  it('authorization codes work once', async () => {
    const { client_id } = await register();
    const { verifier, challenge } = pkce();
    const code = (await consent(authorizeUrl(client_id, challenge))).searchParams.get('code')!;
    const params = { grant_type: 'authorization_code', code, code_verifier: verifier, client_id, redirect_uri: REDIRECT };
    expect((await token(params)).status).toBe(200);
    expect((await token(params)).body.error).toBe('invalid_grant');
  });

  it('codes are bound to the client they were issued to', async () => {
    const victim = await register();
    const attacker = await register();
    const { verifier, challenge } = pkce();
    const code = (await consent(authorizeUrl(victim.client_id, challenge))).searchParams.get('code')!;
    const res = await token({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: attacker.client_id, redirect_uri: REDIRECT });
    expect(res.body.error).toBe('invalid_grant');
  });
});

describe('tokens', () => {
  it('accepts a valid access token on /mcp', async () => {
    const { tokens } = await login();
    expect(tokens.token_type).toBe('Bearer');
    expect(tokens.scope).toBe('sales:read');
    expect((await callMcp(tokens.access_token)).status).toBe(200);
  });

  it('rejects made-up tokens', async () => {
    const res = await callMcp('not-a-real-token');
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('invalid_token');
  });

  it('rotates refresh tokens: each one works exactly once', async () => {
    const { client_id, tokens } = await login();
    const refresh = { grant_type: 'refresh_token', refresh_token: tokens.refresh_token!, client_id };

    const next = await token(refresh);
    expect(next.status).toBe(200);
    expect(next.body.refresh_token).not.toBe(tokens.refresh_token);
    expect((await callMcp(next.body.access_token)).status).toBe(200);

    expect((await token(refresh)).body.error).toBe('invalid_grant');
  });

  it('refresh cannot widen scopes', async () => {
    const { client_id, tokens } = await login();
    const res = await token({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token!, client_id, scope: 'sales:read admin' });
    expect(res.status).toBe(400);
  });

  it('revoked access tokens stop working', async () => {
    const { client_id, tokens } = await login();
    const res = await fetch(new URL('/revoke', base), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: tokens.access_token, client_id })
    });
    expect(res.status).toBe(200);
    expect((await callMcp(tokens.access_token)).status).toBe(401);
  });

  it('answers GET and DELETE on /mcp with 405, signed in or not', async () => {
    const { tokens } = await login();
    for (const method of ['GET', 'DELETE']) {
      for (const headers of [{ accept: 'text/event-stream' }, { accept: 'text/event-stream', authorization: `Bearer ${tokens.access_token}` }] as Record<string, string>[]) {
        const res = await fetch(mcpUrl, { method, headers });
        expect(res.status).toBe(405);
        expect(res.headers.get('allow')).toBe('POST');
      }
    }
  });

  it('refuses a foreign Origin with 403, and allows its own origin or none', async () => {
    const { tokens } = await login();
    const foreign = await fetch(mcpUrl, { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json', authorization: `Bearer ${tokens.access_token}` }, body: '{}' });
    expect(foreign.status).toBe(403);
    expect(await foreign.json()).toEqual({ jsonrpc: '2.0', error: { code: -32000, message: 'Origin not allowed' } });
    const preflight = await fetch(mcpUrl, { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
    expect(preflight.status).toBe(403);
    const own = await fetch(mcpUrl, { method: 'OPTIONS', headers: { origin: base.origin, 'access-control-request-method': 'POST' } });
    expect(own.headers.get('access-control-allow-origin')).toBe(base.origin);
    expect((await callMcp(tokens.access_token)).status).toBe(200); // no Origin header
  });
});
