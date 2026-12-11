import { createApp } from './app.js';
import { EntraIdentityProvider } from './auth/entra.js';
import { GitHubIdentityProvider } from './auth/github.js';
import type { IdentityProvider } from './auth/identity.js';
import { CALLBACK_PATH } from './auth/provider.js';

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';
const publicUrl = new URL(process.env.PUBLIC_URL ?? `http://localhost:${port}`);

const identityProvider = signInProvider();

const allowedOrigins = (process.env.ALLOWED_ORIGINS ?? '').split(',').map(o => o.trim()).filter(Boolean);

const stateFile = process.env.STATE_FILE || undefined;

const { app, mcpUrl } = createApp({ publicUrl, identityProvider, allowedOrigins, stateFile });

const server = app.listen(port, host, () => {
  console.log(`Sales Analytics MCP server listening on ${host}:${port}`);
  console.log(`MCP endpoint: ${mcpUrl.href}`);
  console.log(stateFile ? `Sign-ins kept across restarts in ${stateFile}` : 'Sign-ins kept in memory only (set STATE_FILE to keep them across restarts)');
  console.log(identityProvider ? `Sign-in: ${identityProvider.name}` : 'Sign-in: consent screen only (configure GitHub or Microsoft Entra, see README)');
  console.log(`Add it to Claude Code: claude mcp add --transport http sales-analytics ${mcpUrl.href}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => server.close(() => process.exit(0)));
}

/**
 * Who people sign in with before the consent screen: GitHub when GITHUB_CLIENT_ID and
 * GITHUB_CLIENT_SECRET are set, Microsoft Entra ID when ENTRA_CLIENT_ID and
 * ENTRA_CLIENT_SECRET are set (SIGN_IN_PROVIDER=github|entra picks one if both are),
 * otherwise nobody: the consent screen alone approves.
 */
function signInProvider(): IdentityProvider | undefined {
  const env = process.env;
  const redirectUri = new URL(CALLBACK_PATH, publicUrl);
  const github = env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET;
  const entra = env.ENTRA_CLIENT_ID && env.ENTRA_CLIENT_SECRET;
  const choice = env.SIGN_IN_PROVIDER || (github ? 'github' : entra ? 'entra' : '');

  if (choice === 'github' && github) {
    return new GitHubIdentityProvider({ clientId: env.GITHUB_CLIENT_ID!, clientSecret: env.GITHUB_CLIENT_SECRET!, redirectUri });
  }
  if (choice === 'entra' && entra) {
    return new EntraIdentityProvider({
      clientId: env.ENTRA_CLIENT_ID!,
      clientSecret: env.ENTRA_CLIENT_SECRET!,
      tenant: env.ENTRA_TENANT || 'common',
      redirectUri
    });
  }
  if (choice) throw new Error(`SIGN_IN_PROVIDER=${choice} needs its client id and secret to be set`);
  return undefined;
}
