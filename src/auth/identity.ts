/** The person who signed in at the upstream identity provider. */
export interface SignedInUser {
  /** Stable id, unique across tenants: "<tenant id>:<object id>" for Microsoft Entra. */
  subject: string;
  name: string;
  email?: string;
  /** Handle at the provider, e.g. the GitHub login. */
  username?: string;
  provider: string;
}

/**
 * An upstream identity provider that authenticates the person in front of the consent
 * screen. This server stays the OAuth authorization server for MCP clients (Claude
 * registers with it and gets tokens from it); the upstream provider only answers
 * "who is this person?".
 */
export interface IdentityProvider {
  readonly name: string;
  authorizationUrl(opts: { state: string; nonce: string; codeChallenge: string }): URL;
  redeem(opts: { code: string; codeVerifier: string; nonce: string }): Promise<SignedInUser>;
}

export class IdentityProviderError extends Error {}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
