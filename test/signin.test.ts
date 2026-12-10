import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { createApp } from '../src/app.js';
import { EntraIdentityProvider } from '../src/auth/entra.js';
import { GitHubIdentityProvider } from '../src/auth/github.js';
import { renderConsentPage } from '../src/auth/consent.js';
import { IdentityProviderError, type IdentityProvider, type SignedInUser } from '../src/auth/identity.js';
import type { McpOAuthProvider } from '../src/auth/provider.js';
import { dataset } from './helpers.js';

const REDIRECT = 'http://localhost:53682/callback';
const ADA: SignedInUser = { subject: 'tenant:ada', name: 'Ada Lovelace', email: 'ada@example.com', provider: 'Microsoft' };

/** Stands in for Microsoft: records what it was asked and checks PKCE like Entra does. */
class FakeEntra implements IdentityProvider {
  readonly name = 'Microsoft';
  challenge?: string;
  nonce?: string;
  authorizationUrl({ state, nonce, codeChallenge }: { state: string; nonce: string; codeChallenge: string }) {
    this.challenge = codeChallenge;
    this.nonce = nonce;
    const url = new URL('https://login.example/authorize');
    url.searchParams.set('state', state);
    return url;
  }
  async redeem({ code, codeVerifier, nonce }: { code: string; codeVerifier: string; nonce: string }) {
    if (createHash('sha256').update(codeVerifier).digest('base64url') !== this.challenge) throw new IdentityProviderError('PKCE mismatch');
    if (nonce !== this.nonce) throw new IdentityProviderError('nonce mismatch');
    if (code !== 'good-code') throw new IdentityProviderError('invalid_grant');
    return ADA;
  }
}

let server: Server;
let base: URL;
let mcpUrl: URL;
let provider: McpOAuthProvider;

beforeAll(async () => {
  server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  const created = createApp({ publicUrl: base, dataset: dataset(), identityProvider: new FakeEntra() });
  ({ mcpUrl, provider } = created);
  server.on('request', created.app);
});

afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

async function register() {
  const res = await fetch(new URL('/register', base), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' })
  });
  return ((await res.json()) as { client_id: string }).client_id;
}

/** Starts an authorization; returns the upstream state and the login cookie it set. */
async function startLogin(clientId: string, challenge: string) {
  const url = new URL('/authorize', base);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'client-state',
    resource: mcpUrl.href
  }).toString();
  const res = await fetch(url, { redirect: 'manual' });
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get('location')!);
  const setCookie = res.headers.get('set-cookie')!;
  return { location, state: location.searchParams.get('state')!, cookie: setCookie.split(';')[0]!, setCookie };
}

const callback = (params: Record<string, string>, cookie?: string) =>
  fetch(new URL(`/auth/callback?${new URLSearchParams(params)}`, base), {
    redirect: 'manual',
    headers: cookie ? { cookie } : {}
  });

describe('sign-in with Microsoft Entra ID', () => {
  it('sends the browser to Microsoft first, with a single-use state bound to a cookie', async () => {
    const { location, setCookie } = await startLogin(await register(), pkce().challenge);
    expect(location.origin).toBe('https://login.example');
    expect(setCookie).toMatch(/mcp_login=.+; Max-Age=600; Path=\/auth\/callback; .*HttpOnly; SameSite=Lax/);
  });

  it('shows who signed in on the consent screen and carries the user into the tokens', async () => {
    const clientId = await register();
    const { verifier, challenge } = pkce();
    const { state, cookie } = await startLogin(clientId, challenge);

    const page = await callback({ code: 'good-code', state }, cookie);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Signed in with Microsoft as <strong>Ada Lovelace</strong>');
    expect(html).toContain('ada@example.com');

    const requestId = /name="request_id" value="([^"]+)"/.exec(html)![1]!;
    // Submit the form exactly as a browser would: its action resolved against the page URL.
    const action = /<form method="post" action="([^"]+)"/.exec(html)![1]!;
    const formTarget = new URL(action, page.url);
    expect(formTarget.pathname).toBe('/consent');
    const allowed = await fetch(formTarget, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ request_id: requestId, decision: 'allow' })
    });
    const back = new URL(allowed.headers.get('location')!);
    expect(back.searchParams.get('state')).toBe('client-state');

    const tokenRes = await fetch(new URL('/token', base), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: back.searchParams.get('code')!,
        code_verifier: verifier,
        client_id: clientId,
        redirect_uri: REDIRECT
      })
    });
    const tokens = (await tokenRes.json()) as { access_token: string; refresh_token: string };
    expect((await provider.verifyAccessToken(tokens.access_token)).extra?.user).toEqual(ADA);

    // The user survives refresh-token rotation.
    const refreshed = (await (
      await fetch(new URL('/token', base), {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId })
      })
    ).json()) as { access_token: string };
    expect((await provider.verifyAccessToken(refreshed.access_token)).extra?.user).toEqual(ADA);
  });

  it('refuses to finish sign-in in a browser that did not start it', async () => {
    const { state } = await startLogin(await register(), pkce().challenge);
    const res = await callback({ code: 'good-code', state }, 'mcp_login=someone-else');
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('same browser');
  });

  it('accepts each sign-in state only once', async () => {
    const { state, cookie } = await startLogin(await register(), pkce().challenge);
    expect((await callback({ code: 'good-code', state }, cookie)).status).toBe(200);
    expect((await callback({ code: 'good-code', state }, cookie)).status).toBe(400);
  });

  it('returns access_denied to the MCP client when the person cancels at Microsoft', async () => {
    const { state, cookie } = await startLogin(await register(), pkce().challenge);
    const res = await callback({ error: 'access_denied', state }, cookie);
    expect(res.status).toBe(302);
    const back = new URL(res.headers.get('location')!);
    expect(back.origin + back.pathname).toBe(REDIRECT);
    expect(back.searchParams.get('error')).toBe('access_denied');
    expect(back.searchParams.get('state')).toBe('client-state');
  });

  it('shows a clear error when Microsoft rejects the code', async () => {
    const { state, cookie } = await startLogin(await register(), pkce().challenge);
    const res = await callback({ code: 'bad-code', state }, cookie);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('Sign-in with Microsoft failed');
  });
});

describe('Entra id_token validation', () => {
  const CLIENT_ID = '11111111-1111-1111-1111-111111111111';
  const TID = '22222222-2222-2222-2222-222222222222';
  const OTHER_TID = '33333333-3333-3333-3333-333333333333';
  let privateKey: CryptoKey;
  let jwk: JWK;

  beforeAll(async () => {
    const pair = await generateKeyPair('RS256');
    privateKey = pair.privateKey;
    jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  });

  const sign = (claims: Record<string, unknown>, opts: { aud?: string; kid?: string } = {}) =>
    new SignJWT({ tid: TID, oid: 'user-1', name: 'Ada Lovelace', preferred_username: 'ada@contoso.com', nonce: 'n1', ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: opts.kid ?? 'k1' })
      .setIssuer(`https://login.microsoftonline.com/${(claims.tid as string) ?? TID}/v2.0`)
      .setAudience(opts.aud ?? CLIENT_ID)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);

  const entra = (tenant = 'common', tokenResponse?: (body: URLSearchParams) => unknown) => {
    const calls: URLSearchParams[] = [];
    const provider = new EntraIdentityProvider({
      clientId: CLIENT_ID,
      clientSecret: 'secret',
      tenant,
      redirectUri: new URL('https://mcp.example/auth/callback'),
      keys: createLocalJWKSet({ keys: [jwk] }),
      fetch: async (_url, init) => {
        const body = new URLSearchParams(init.body as URLSearchParams);
        calls.push(body);
        return Response.json(tokenResponse?.(body) ?? { error: 'not configured' }, { status: tokenResponse ? 200 : 400 });
      }
    });
    return { provider, calls };
  };

  it('builds an authorization request with PKCE, nonce and the OpenID scopes', () => {
    const url = entra().provider.authorizationUrl({ state: 's', nonce: 'n', codeChallenge: 'c' });
    expect(url.origin + url.pathname).toBe('https://login.microsoftonline.com/common/oauth2/v2.0/authorize');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: CLIENT_ID,
      response_type: 'code',
      scope: 'openid profile email',
      code_challenge_method: 'S256',
      code_challenge: 'c',
      nonce: 'n',
      state: 's',
      redirect_uri: 'https://mcp.example/auth/callback'
    });
  });

  it('redeems the code with the verifier and secret, and returns the verified user', async () => {
    const idToken = await sign({});
    const { provider, calls } = entra('common', () => ({ id_token: idToken }));
    const user = await provider.redeem({ code: 'abc', codeVerifier: 'v', nonce: 'n1' });
    expect(user).toEqual({ subject: `${TID}:user-1`, name: 'Ada Lovelace', email: 'ada@contoso.com', provider: 'Microsoft' });
    expect(Object.fromEntries(calls[0]!)).toMatchObject({ code: 'abc', code_verifier: 'v', client_secret: 'secret', grant_type: 'authorization_code' });
  });

  it('rejects a token for another app', async () => {
    await expect(entra().provider.verifyIdToken(await sign({}, { aud: 'someone-else' }), 'n1')).rejects.toThrow(IdentityProviderError);
  });

  it('rejects a token whose nonce does not match', async () => {
    await expect(entra().provider.verifyIdToken(await sign({}), 'other')).rejects.toThrow(/nonce/);
  });

  it('rejects a token whose issuer does not match its tenant', async () => {
    const forged = await new SignJWT({ tid: TID, nonce: 'n1' })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(`https://login.microsoftonline.com/${OTHER_TID}/v2.0`)
      .setAudience(CLIENT_ID)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
    await expect(entra().provider.verifyIdToken(forged, 'n1')).rejects.toThrow(/issuer/);
  });

  it('rejects a token signed with an unknown key', async () => {
    await expect(entra().provider.verifyIdToken(await sign({}, { kid: 'unknown' }), 'n1')).rejects.toThrow(IdentityProviderError);
  });

  it('only admits the configured organization when pinned to one tenant', async () => {
    await expect(entra(OTHER_TID).provider.verifyIdToken(await sign({}), 'n1')).rejects.toThrow(/different organization/);
    await expect(entra(TID).provider.verifyIdToken(await sign({}), 'n1')).resolves.toMatchObject({ name: 'Ada Lovelace' });
  });

  it('surfaces a failed code redemption as a sign-in error', async () => {
    await expect(entra().provider.redeem({ code: 'abc', codeVerifier: 'v', nonce: 'n1' })).rejects.toThrow(/sign-in failed/);
  });
});

describe('GitHub sign-in', () => {
  type Call = { url: string; method: string; headers: Record<string, string>; body?: string };

  /** Fake GitHub: token endpoint, /user, /user/emails and token revocation. */
  const github = (opts: { token?: object; user?: object; emails?: object[] } = {}) => {
    const calls: Call[] = [];
    const provider = new GitHubIdentityProvider({
      clientId: 'gh-client',
      clientSecret: 'gh-secret',
      redirectUri: new URL('https://mcp.example/auth/callback'),
      fetch: async (url, init) => {
        const call = { url, method: init.method ?? 'GET', headers: init.headers as Record<string, string>, body: init.body?.toString() };
        calls.push(call);
        if (url === 'https://github.com/login/oauth/access_token') return Response.json(opts.token ?? { access_token: 'gho_temp' });
        if (url === 'https://api.github.com/user') return Response.json(opts.user ?? { id: 42, login: 'octocat', name: 'The Octocat', email: null });
        if (url === 'https://api.github.com/user/emails') return Response.json(opts.emails ?? [
          { email: 'old@example.com', primary: false, verified: true },
          { email: 'octo@example.com', primary: true, verified: true }
        ]);
        if (url === 'https://api.github.com/applications/gh-client/token') return new Response(null, { status: 204 });
        return new Response('not found', { status: 404 });
      }
    });
    return { provider, calls };
  };

  it('asks only for the profile and email, with PKCE', () => {
    const url = github().provider.authorizationUrl({ state: 's', nonce: 'n', codeChallenge: 'c' });
    expect(url.origin + url.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: 'gh-client',
      scope: 'user:email',
      state: 's',
      code_challenge: 'c',
      code_challenge_method: 'S256',
      redirect_uri: 'https://mcp.example/auth/callback'
    });
  });

  it('returns the signed-in user with the primary verified email, then revokes the GitHub token', async () => {
    const { provider, calls } = github();
    const user = await provider.redeem({ code: 'abc', codeVerifier: 'v', nonce: 'n' });
    expect(user).toEqual({ subject: 'github:42', name: 'The Octocat', username: 'octocat', email: 'octo@example.com', provider: 'GitHub' });

    const exchange = new URLSearchParams(calls[0]!.body);
    expect(Object.fromEntries(exchange)).toMatchObject({ code: 'abc', code_verifier: 'v', client_secret: 'gh-secret' });
    expect(calls[1]!.headers.authorization).toBe('Bearer gho_temp');

    await new Promise(resolve => setTimeout(resolve, 0)); // revocation is fire-and-forget
    const revoke = calls.find(c => c.method === 'DELETE')!;
    expect(revoke.url).toBe('https://api.github.com/applications/gh-client/token');
    expect(revoke.headers.authorization).toBe(`Basic ${Buffer.from('gh-client:gh-secret').toString('base64')}`);
    expect(JSON.parse(revoke.body!)).toEqual({ access_token: 'gho_temp' });
  });

  it('uses the login as the name when the profile has none, and the public email when set', async () => {
    const user = await github({ user: { id: 7, login: 'ada', name: null, email: 'ada@example.com' } }).provider.redeem({ code: 'abc', codeVerifier: 'v', nonce: 'n' });
    expect(user).toMatchObject({ name: 'ada', username: 'ada', email: 'ada@example.com' });
  });

  it('surfaces a rejected code as a sign-in error (GitHub answers 200 with an error field)', async () => {
    const { provider } = github({ token: { error: 'bad_verification_code' } });
    await expect(provider.redeem({ code: 'abc', codeVerifier: 'v', nonce: 'n' })).rejects.toThrow(/GitHub sign-in failed: bad_verification_code/);
  });

  it('shows the GitHub handle and email on the consent screen', () => {
    const html = renderConsentPage({
      requestId: 'r',
      clientName: 'Claude',
      redirectUri: 'https://claude.ai/api/mcp/auth_callback',
      scopes: ['sales:read'],
      resource: 'https://mcp.example/mcp',
      user: { subject: 'github:42', name: 'The Octocat', username: 'octocat', email: 'octo@example.com', provider: 'GitHub' }
    });
    expect(html).toContain('Signed in with GitHub as <strong>The Octocat</strong>');
    expect(html).toContain('@octocat · octo@example.com');
  });
});
