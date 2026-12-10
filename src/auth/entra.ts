import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { IdentityProviderError, type FetchLike, type IdentityProvider, type SignedInUser } from './identity.js';

export interface EntraOptions {
  clientId: string;
  clientSecret: string;
  /** Where Entra sends the browser back to, e.g. https://host/auth/callback. */
  redirectUri: URL;
  /**
   * "common" (any work, school or personal Microsoft account), "organizations",
   * "consumers", or one tenant id to allow only that organization.
   */
  tenant?: string;
  fetch?: FetchLike;
  /** Overrides the signing keys, for tests. */
  keys?: JWTVerifyGetKey;
}

const LOGIN = 'https://login.microsoftonline.com';
const MULTI_TENANT = new Set(['common', 'organizations', 'consumers']);
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Sign-in with Microsoft Entra ID (OpenID Connect, authorization code flow with PKCE and
 * a client secret). The id_token is verified locally: signature against Entra's published
 * keys, audience, issuer (per tenant), nonce and expiry.
 */
export class EntraIdentityProvider implements IdentityProvider {
  readonly name = 'Microsoft';
  private readonly tenant: string;
  private readonly fetch: FetchLike;
  private readonly keys: JWTVerifyGetKey;

  constructor(private readonly opts: EntraOptions) {
    this.tenant = opts.tenant ?? 'common';
    if (!MULTI_TENANT.has(this.tenant) && !GUID.test(this.tenant)) {
      throw new Error('ENTRA_TENANT must be common, organizations, consumers or a tenant id (GUID)');
    }
    this.fetch = opts.fetch ?? ((url, init) => fetch(url, init));
    this.keys = opts.keys ?? createRemoteJWKSet(new URL(`${LOGIN}/${this.tenant}/discovery/v2.0/keys`));
  }

  authorizationUrl({ state, nonce, codeChallenge }: { state: string; nonce: string; codeChallenge: string }): URL {
    const url = new URL(`${LOGIN}/${this.tenant}/oauth2/v2.0/authorize`);
    url.search = new URLSearchParams({
      client_id: this.opts.clientId,
      response_type: 'code',
      redirect_uri: this.opts.redirectUri.href,
      response_mode: 'query',
      scope: 'openid profile email',
      state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      prompt: 'select_account'
    }).toString();
    return url;
  }

  async redeem({ code, codeVerifier, nonce }: { code: string; codeVerifier: string; nonce: string }): Promise<SignedInUser> {
    const res = await this.fetch(`${LOGIN}/${this.tenant}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.opts.clientId,
        client_secret: this.opts.clientSecret,
        grant_type: 'authorization_code',
        code,
        redirect_uri: this.opts.redirectUri.href,
        code_verifier: codeVerifier,
        scope: 'openid profile email'
      }),
      signal: AbortSignal.timeout(10_000)
    });
    const body = (await res.json().catch(() => ({}))) as { id_token?: string; error?: string; error_description?: string };
    if (!res.ok || !body.id_token) {
      throw new IdentityProviderError(`Microsoft sign-in failed: ${body.error ?? res.status}`);
    }
    return this.verifyIdToken(body.id_token, nonce);
  }

  /** Validates an Entra v2.0 id_token and returns who signed in. */
  async verifyIdToken(idToken: string, nonce: string): Promise<SignedInUser> {
    let claims: Record<string, unknown>;
    try {
      ({ payload: claims } = await jwtVerify(idToken, this.keys, {
        audience: this.opts.clientId,
        algorithms: ['RS256'],
        requiredClaims: ['iss', 'tid', 'exp', 'iat'],
        clockTolerance: 60
      }));
    } catch (err) {
      throw new IdentityProviderError(`Microsoft id_token rejected: ${(err as Error).message}`);
    }

    const tid = String(claims.tid);
    // With "common" the issuer differs per tenant, so it is checked against the token's own tid.
    if (!GUID.test(tid) || claims.iss !== `${LOGIN}/${tid}/v2.0`) {
      throw new IdentityProviderError('Microsoft id_token has an unexpected issuer');
    }
    if (GUID.test(this.tenant) && tid.toLowerCase() !== this.tenant.toLowerCase()) {
      throw new IdentityProviderError('This account belongs to a different organization');
    }
    if (claims.nonce !== nonce) throw new IdentityProviderError('Microsoft id_token nonce does not match');

    const email = str(claims.email) ?? str(claims.preferred_username);
    return {
      subject: `${tid}:${str(claims.oid) ?? str(claims.sub)}`,
      name: str(claims.name) ?? email ?? 'Microsoft user',
      email,
      provider: this.name
    };
  }
}

const str = (value: unknown) => (typeof value === 'string' && value.length ? value : undefined);
