import { IdentityProviderError, type FetchLike, type IdentityProvider, type SignedInUser } from './identity.js';

export interface GitHubOptions {
  clientId: string;
  clientSecret: string;
  /** Where GitHub sends the browser back to, e.g. https://host/auth/callback. */
  redirectUri: URL;
  fetch?: FetchLike;
}

const API = 'https://api.github.com';
const API_HEADERS = {
  accept: 'application/vnd.github+json',
  'x-github-api-version': '2022-11-28',
  'user-agent': 'remote-mcp-oauth'
};

/**
 * Sign-in with GitHub (OAuth app, authorization code flow with PKCE and a client secret).
 *
 * GitHub is only asked who the person is. Its access token is used once to read the
 * profile and the primary verified email, then revoked: Claude only ever holds this
 * server's own tokens, never a GitHub token.
 */
export class GitHubIdentityProvider implements IdentityProvider {
  readonly name = 'GitHub';
  private readonly fetch: FetchLike;

  constructor(private readonly opts: GitHubOptions) {
    this.fetch = opts.fetch ?? ((url, init) => fetch(url, init));
  }

  authorizationUrl({ state, codeChallenge }: { state: string; nonce: string; codeChallenge: string }): URL {
    const url = new URL('https://github.com/login/oauth/authorize');
    url.search = new URLSearchParams({
      client_id: this.opts.clientId,
      redirect_uri: this.opts.redirectUri.href,
      scope: 'user:email',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      prompt: 'select_account'
    }).toString();
    return url;
  }

  async redeem({ code, codeVerifier }: { code: string; codeVerifier: string; nonce: string }): Promise<SignedInUser> {
    const tokenRes = await this.fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.opts.clientId,
        client_secret: this.opts.clientSecret,
        code,
        redirect_uri: this.opts.redirectUri.href,
        code_verifier: codeVerifier
      }),
      signal: AbortSignal.timeout(10_000)
    });
    // GitHub answers token errors with 200 and an "error" field.
    const token = (await tokenRes.json().catch(() => ({}))) as { access_token?: string; error?: string };
    if (!tokenRes.ok || !token.access_token) {
      throw new IdentityProviderError(`GitHub sign-in failed: ${token.error ?? tokenRes.status}`);
    }

    try {
      const user = await this.api<{ id: number; login: string; name: string | null; email: string | null }>('/user', token.access_token);
      if (typeof user.id !== 'number' || !user.login) throw new IdentityProviderError('GitHub returned an unexpected profile');
      const email = user.email ?? (await this.primaryEmail(token.access_token));
      return { subject: `github:${user.id}`, name: user.name || user.login, username: user.login, email, provider: this.name };
    } finally {
      void this.revoke(token.access_token);
    }
  }

  private async primaryEmail(accessToken: string): Promise<string | undefined> {
    try {
      const emails = await this.api<{ email: string; primary: boolean; verified: boolean }[]>('/user/emails', accessToken);
      return emails.find(e => e.primary && e.verified)?.email;
    } catch {
      return undefined; // email is optional; the profile is enough to know who signed in
    }
  }

  private async api<T>(path: string, accessToken: string): Promise<T> {
    const res = await this.fetch(`${API}${path}`, {
      headers: { ...API_HEADERS, authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10_000)
    });
    if (!res.ok) throw new IdentityProviderError(`GitHub API ${path} answered ${res.status}`);
    return (await res.json()) as T;
  }

  /** Best effort: the GitHub token has done its job, so it should not outlive this request. */
  private async revoke(accessToken: string): Promise<void> {
    const basic = Buffer.from(`${this.opts.clientId}:${this.opts.clientSecret}`).toString('base64');
    await this.fetch(`${API}/applications/${this.opts.clientId}/token`, {
      method: 'DELETE',
      headers: { ...API_HEADERS, authorization: `Basic ${basic}`, 'content-type': 'application/json' },
      body: JSON.stringify({ access_token: accessToken }),
      signal: AbortSignal.timeout(10_000)
    }).catch(() => undefined);
  }
}
