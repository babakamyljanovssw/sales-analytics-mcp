import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Response } from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import { McpOAuthProvider, TTL } from '../src/auth/provider.js';

const RESOURCE = new URL('https://mcp.example/mcp');
const REDIRECT = 'http://localhost:53682/callback';
const CLIENT: OAuthClientInformationFull = { client_id: 'client-1', client_name: 'Claude', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' };

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mcp-state-'));
  file = join(dir, 'nested', 'state.json');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Registers the client, approves consent and redeems the code, as Claude would. */
async function signIn(provider: McpOAuthProvider) {
  provider.clientsStore.registerClient(CLIENT);
  let html = '';
  const res = { status: () => res, set: () => res, send: (body: string) => { html = body; return res; } } as unknown as Response;
  await provider.authorize(CLIENT, { codeChallenge: 'x', redirectUri: REDIRECT }, res);
  const requestId = /name="request_id" value="([^"]+)"/.exec(html)![1]!;
  const code = provider.completeConsent(requestId, true).searchParams.get('code')!;
  return provider.exchangeAuthorizationCode(CLIENT, code);
}

describe('state file', () => {
  it('keeps clients and tokens across a restart', async () => {
    const tokens = await signIn(new McpOAuthProvider(RESOURCE, Date.now, undefined, file));

    const restarted = new McpOAuthProvider(RESOURCE, Date.now, undefined, file);
    expect(restarted.clientsStore.getClient(CLIENT.client_id)?.client_name).toBe('Claude');
    expect((await restarted.verifyAccessToken(tokens.access_token)).clientId).toBe(CLIENT.client_id);
    const refreshed = await restarted.exchangeRefreshToken(CLIENT, tokens.refresh_token!);
    expect(refreshed.access_token).not.toBe(tokens.access_token);

    // The used refresh token stays used after another restart; the new one works.
    const again = new McpOAuthProvider(RESOURCE, Date.now, undefined, file);
    await expect(again.exchangeRefreshToken(CLIENT, tokens.refresh_token!)).rejects.toThrow(/refresh token/);
    await expect(again.exchangeRefreshToken(CLIENT, refreshed.refresh_token!)).resolves.toBeTruthy();
  });

  it('stores only token hashes, in a file only the owner can read', async () => {
    const tokens = await signIn(new McpOAuthProvider(RESOURCE, Date.now, undefined, file));
    const text = readFileSync(file, 'utf8');
    expect(text).not.toContain(tokens.access_token);
    expect(text).not.toContain(tokens.refresh_token!);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('drops revoked and expired tokens, and tokens for another address', async () => {
    let now = Date.now();
    const first = new McpOAuthProvider(RESOURCE, () => now, undefined, file);
    const tokens = await signIn(first);
    await first.revokeToken(CLIENT, { token: tokens.refresh_token! });
    await expect(new McpOAuthProvider(RESOURCE, () => now, undefined, file).exchangeRefreshToken(CLIENT, tokens.refresh_token!)).rejects.toThrow();

    now += TTL.accessToken + 1;
    await expect(new McpOAuthProvider(RESOURCE, () => now, undefined, file).verifyAccessToken(tokens.access_token)).rejects.toThrow();

    const moved = new McpOAuthProvider(new URL('https://other.example/mcp'), Date.now, undefined, file);
    await expect(moved.verifyAccessToken(tokens.access_token)).rejects.toThrow();
  });

  it('starts empty when the file is missing or unreadable', async () => {
    const tokens = await signIn(new McpOAuthProvider(RESOURCE, Date.now, undefined, file));
    writeFileSync(file, '{not json');
    const restarted = new McpOAuthProvider(RESOURCE, Date.now, undefined, file);
    await expect(restarted.verifyAccessToken(tokens.access_token)).rejects.toThrow();
    expect(new McpOAuthProvider(RESOURCE, Date.now, undefined, join(dir, 'none.json')).clientsStore.getClient('client-1')).toBeUndefined();
  });
});
