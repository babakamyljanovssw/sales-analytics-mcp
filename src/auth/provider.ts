import { createHash, randomBytes } from 'node:crypto';
import type { Response } from 'express';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import {
  InvalidGrantError,
  InvalidRequestError,
  InvalidScopeError,
  InvalidTargetError,
  InvalidTokenError
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { renderConsentPage } from './consent.js';
import { IdentityProviderError, type IdentityProvider, type SignedInUser } from './identity.js';

export const SCOPES = ['sales:read'] as const;

const MINUTE = 60_000;
export const TTL = {
  consentRequest: 10 * MINUTE,
  upstreamLogin: 10 * MINUTE,
  authorizationCode: 5 * MINUTE,
  accessToken: 60 * MINUTE,
  refreshToken: 30 * 24 * 60 * MINUTE
};
const MAX_CLIENTS = 1_000;

interface PendingRequest {
  clientId: string;
  params: AuthorizationParams;
  expiresAt: number;
  /** Who signed in at the upstream identity provider, when one is configured. */
  user?: SignedInUser;
}

/** A browser sent to the upstream identity provider, waiting to come back. */
interface PendingLogin {
  clientId: string;
  params: AuthorizationParams;
  nonce: string;
  codeVerifier: string;
  expiresAt: number;
}

interface IssuedGrant {
  clientId: string;
  scopes: string[];
  resource: URL;
  expiresAt: number;
  user?: SignedInUser;
}

interface CodeGrant extends IssuedGrant {
  codeChallenge: string;
  redirectUri: string;
}

/**
 * Clients registered through Dynamic Client Registration (RFC 7591).
 * In-memory and capped so an anonymous registration endpoint cannot exhaust memory.
 */
class ClientsStore implements OAuthRegisteredClientsStore {
  private readonly clients = new Map<string, OAuthClientInformationFull>();

  getClient(clientId: string) {
    return this.clients.get(clientId);
  }

  registerClient(client: OAuthClientInformationFull) {
    if (this.clients.size >= MAX_CLIENTS) {
      const oldest = this.clients.keys().next().value;
      if (oldest) this.clients.delete(oldest);
    }
    this.clients.set(client.client_id, client);
    return client;
  }
}

/**
 * OAuth 2.1 authorization server for this MCP server:
 * authorization code + PKCE (S256), a consent screen, resource indicators (RFC 8707),
 * rotating refresh tokens and revocation.
 *
 * Every grant is bound to exactly one resource: this server's /mcp URL. Tokens are
 * stored as SHA-256 hashes, so a memory dump does not leak usable tokens.
 *
 * With an upstream IdentityProvider (Microsoft Entra ID), the person signs in there
 * before the consent screen, and every grant carries who they are. Without one, the
 * consent screen alone approves (handy for local development and tests).
 *
 * Storage is in-memory to keep the demo self-contained; swap the Maps for Redis or a
 * database for production.
 */
export class McpOAuthProvider implements OAuthServerProvider {
  readonly clientsStore = new ClientsStore();

  private readonly pending = new Map<string, PendingRequest>();
  private readonly logins = new Map<string, PendingLogin>();
  private readonly codes = new Map<string, CodeGrant>();
  private readonly accessTokens = new Map<string, IssuedGrant>();
  private readonly refreshTokens = new Map<string, IssuedGrant>();

  constructor(
    private readonly resource: URL,
    private readonly now: () => number = Date.now,
    readonly identityProvider?: IdentityProvider
  ) {
    setInterval(() => this.sweep(), MINUTE).unref();
  }

  // ---- /authorize: validate, then show the consent screen ---------------------

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    this.checkResource(params.resource);
    this.grantedScopes(params.scopes); // throws invalid_scope early, before showing consent

    if (this.identityProvider) {
      // Send the person to sign in first. `state` is single-use and also set as a cookie,
      // so the sign-in can only be finished in the browser that started it.
      const state = token();
      const nonce = token();
      const codeVerifier = token();
      this.logins.set(hash(state), {
        clientId: client.client_id,
        params,
        nonce,
        codeVerifier,
        expiresAt: this.now() + TTL.upstreamLogin
      });
      res
        .status(302)
        .set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
        .cookie(LOGIN_COOKIE, state, {
          httpOnly: true,
          secure: this.resource.protocol === 'https:',
          sameSite: 'lax',
          path: CALLBACK_PATH,
          maxAge: TTL.upstreamLogin
        })
        .location(this.identityProvider.authorizationUrl({ state, nonce, codeChallenge: s256(codeVerifier) }).href)
        .end();
      return;
    }

    this.showConsent(res, { clientId: client.client_id, params, expiresAt: this.now() + TTL.consentRequest });
  }

  /**
   * The upstream identity provider sent the browser back. Verifies who signed in, then
   * shows the consent screen. Returns a redirect to the MCP client instead when the person
   * cancelled sign-in.
   */
  async completeLogin(
    res: Response,
    query: { state?: string; code?: string; error?: string },
    cookieState: string | undefined
  ): Promise<void> {
    const key = hash(query.state ?? '');
    const login = this.logins.get(key);
    this.logins.delete(key); // single use
    res.clearCookie(LOGIN_COOKIE, { path: CALLBACK_PATH });

    if (!login || login.expiresAt < this.now() || !this.identityProvider) {
      throw new InvalidRequestError('This sign-in request has expired. Start the connection again from your MCP client.');
    }
    if (!cookieState || hash(cookieState) !== key) {
      throw new InvalidRequestError('Sign-in has to finish in the same browser it started in. Start the connection again.');
    }

    if (query.error || !query.code) {
      res.redirect(302, this.clientRedirect(login.params, 'access_denied', 'The user cancelled sign-in').href);
      return;
    }

    let user: SignedInUser;
    try {
      user = await this.identityProvider.redeem({ code: query.code, codeVerifier: login.codeVerifier, nonce: login.nonce });
    } catch (err) {
      if (!(err instanceof IdentityProviderError)) throw err;
      console.error(err.message);
      throw new InvalidRequestError(`Sign-in with ${this.identityProvider.name} failed. Start the connection again.`);
    }

    this.showConsent(res, { clientId: login.clientId, params: login.params, expiresAt: this.now() + TTL.consentRequest, user });
  }

  private showConsent(res: Response, request: PendingRequest) {
    const requestId = token();
    this.pending.set(requestId, request);
    const client = this.clientsStore.getClient(request.clientId);

    res
      .status(200)
      .set({
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer'
      })
      .send(
        renderConsentPage({
          requestId,
          clientName: client?.client_name ?? request.clientId,
          redirectUri: request.params.redirectUri,
          scopes: this.grantedScopes(request.params.scopes),
          resource: this.resource.href,
          user: request.user
        })
      );
  }

  /** Called by the consent form. Single use: the pending request is consumed either way. */
  completeConsent(requestId: string, approved: boolean): URL {
    const request = this.pending.get(requestId);
    this.pending.delete(requestId);
    if (!request || request.expiresAt < this.now()) {
      throw new InvalidRequestError('This sign-in request has expired. Start the connection again from your MCP client.');
    }

    const { params } = request;
    if (!approved) return this.clientRedirect(params, 'access_denied', 'The user denied access');

    const target = this.clientRedirect(params);
    const code = token();
    this.codes.set(hash(code), {
      clientId: request.clientId,
      scopes: this.grantedScopes(params.scopes),
      resource: this.resource,
      codeChallenge: params.codeChallenge,
      redirectUri: params.redirectUri,
      expiresAt: this.now() + TTL.authorizationCode,
      user: request.user
    });
    target.searchParams.set('code', code);
    return target;
  }

  private clientRedirect(params: AuthorizationParams, error?: string, description?: string): URL {
    const target = new URL(params.redirectUri);
    if (params.state !== undefined) target.searchParams.set('state', params.state);
    if (error) {
      target.searchParams.set('error', error);
      if (description) target.searchParams.set('error_description', description);
    }
    return target;
  }

  // ---- /token ------------------------------------------------------------------

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    return this.findCode(client, authorizationCode).codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string, // PKCE is verified by the SDK's token handler via challengeForAuthorizationCode
    redirectUri?: string,
    resource?: URL
  ): Promise<OAuthTokens> {
    const grant = this.findCode(client, authorizationCode);
    this.codes.delete(hash(authorizationCode)); // single use

    if (redirectUri !== undefined && redirectUri !== grant.redirectUri) {
      throw new InvalidGrantError('redirect_uri does not match the authorization request');
    }
    if (resource !== undefined) this.checkResource(resource);

    return this.issueTokens(grant.clientId, grant.scopes, grant.user);
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL
  ): Promise<OAuthTokens> {
    const key = hash(refreshToken);
    const grant = this.refreshTokens.get(key);
    if (!grant || grant.clientId !== client.client_id || grant.expiresAt < this.now()) {
      throw new InvalidGrantError('Invalid or expired refresh token');
    }
    if (resource !== undefined) this.checkResource(resource);

    const narrowed = scopes?.length ? scopes : grant.scopes;
    if (!narrowed.every(s => grant.scopes.includes(s))) {
      throw new InvalidScopeError('Refresh cannot add scopes that were not granted');
    }

    this.refreshTokens.delete(key); // rotation: each refresh token works once
    return this.issueTokens(grant.clientId, narrowed, grant.user);
  }

  // ---- resource server side ------------------------------------------------------

  async verifyAccessToken(accessToken: string): Promise<AuthInfo> {
    const grant = this.accessTokens.get(hash(accessToken));
    if (!grant || grant.expiresAt < this.now()) throw new InvalidTokenError('Invalid or expired access token');
    return {
      token: accessToken,
      clientId: grant.clientId,
      scopes: grant.scopes,
      expiresAt: Math.floor(grant.expiresAt / 1000),
      resource: grant.resource,
      extra: { clientName: this.clientsStore.getClient(grant.clientId)?.client_name, user: grant.user }
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const key = hash(request.token);
    for (const store of [this.accessTokens, this.refreshTokens]) {
      if (store.get(key)?.clientId === client.client_id) store.delete(key);
    }
  }

  // ---- internals ---------------------------------------------------------------

  private issueTokens(clientId: string, scopes: string[], user?: SignedInUser): OAuthTokens {
    const accessToken = token();
    const refreshToken = token();
    const base = { clientId, scopes, resource: this.resource, user };
    this.accessTokens.set(hash(accessToken), { ...base, expiresAt: this.now() + TTL.accessToken });
    this.refreshTokens.set(hash(refreshToken), { ...base, expiresAt: this.now() + TTL.refreshToken });
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: TTL.accessToken / 1000,
      refresh_token: refreshToken,
      scope: scopes.join(' ')
    };
  }

  private findCode(client: OAuthClientInformationFull, code: string): CodeGrant {
    const grant = this.codes.get(hash(code));
    if (!grant || grant.expiresAt < this.now() || grant.clientId !== client.client_id) {
      throw new InvalidGrantError('Invalid or expired authorization code');
    }
    return grant;
  }

  /**
   * RFC 8707: this server only issues tokens for its own MCP endpoint. A request without
   * `resource` (older clients) is bound to that endpoint; any other resource is refused.
   */
  private checkResource(resource?: URL) {
    if (resource && stripTrailingSlash(resource.href) !== stripTrailingSlash(this.resource.href)) {
      throw new InvalidTargetError(`This server only issues tokens for ${this.resource.href}`);
    }
  }

  private grantedScopes(requested?: string[]): string[] {
    if (!requested?.length) return [...SCOPES];
    const unknown = requested.filter(s => !(SCOPES as readonly string[]).includes(s));
    if (unknown.length) throw new InvalidScopeError(`Unsupported scope: ${unknown.join(' ')}`);
    return requested;
  }

  private sweep() {
    const now = this.now();
    for (const store of [this.pending, this.logins, this.codes, this.accessTokens, this.refreshTokens] as Map<string, { expiresAt: number }>[]) {
      for (const [key, value] of store) if (value.expiresAt < now) store.delete(key);
    }
  }
}

/** Where the upstream identity provider sends the browser back to. */
export const CALLBACK_PATH = '/auth/callback';
export const LOGIN_COOKIE = 'mcp_login';

const token = () => randomBytes(32).toString('base64url');
const s256 = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const stripTrailingSlash = (url: string) => url.replace(/\/$/, '');
