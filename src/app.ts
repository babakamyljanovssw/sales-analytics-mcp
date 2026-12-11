import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { OAuthError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { hostHeaderValidation } from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { loadDataset, type Dataset } from './sales/data.js';
import { CALLBACK_PATH, LOGIN_COOKIE, McpOAuthProvider, SCOPES } from './auth/provider.js';
import type { IdentityProvider } from './auth/identity.js';
import { createMcpServer } from './mcp/server.js';
import { LANDING_HEADERS, renderLandingPage, wantsHtml } from './web/landing.js';

export interface AppOptions {
  /** Public base URL clients use to reach this server, e.g. https://sales-mcp.example.com */
  publicUrl: URL;
  /** The Gold tables; loaded from ./data when not given. */
  dataset?: Dataset;
  /** Upstream sign-in (Microsoft Entra ID). Without it, the consent screen alone approves. */
  identityProvider?: IdentityProvider;
  /** Browser origins, besides this server's own, allowed to call /mcp (e.g. the MCP Inspector). */
  allowedOrigins?: string[];
  /** JSON file that keeps registered clients and tokens across restarts. In memory only when unset. */
  stateFile?: string;
}

/**
 * One origin serves both roles:
 * - OAuth 2.1 authorization server: /authorize, /consent, /token, /register, /revoke and
 *   /.well-known/oauth-authorization-server
 * - MCP resource server: /mcp (Streamable HTTP, stateless) plus
 *   /.well-known/oauth-protected-resource/mcp (RFC 9728) so clients can discover the above.
 */
export function createApp({ publicUrl, dataset = loadDataset(), identityProvider, allowedOrigins = [], stateFile }: AppOptions) {
  const mcpUrl = new URL('/mcp', publicUrl);
  const provider = new McpOAuthProvider(mcpUrl, Date.now, identityProvider, stateFile);
  const landingPage = renderLandingPage(mcpUrl, identityProvider?.name);
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', 1); // correct client IPs for rate limiting behind a hosting proxy
  app.use(hostHeaderValidation([publicUrl.hostname])); // DNS-rebinding protection

  // Authorization server endpoints, with rate limiting, DCR and metadata from the SDK.
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: new URL(publicUrl.origin),
      resourceServerUrl: mcpUrl,
      resourceName: 'Sales Analytics MCP',
      scopesSupported: [...SCOPES]
    })
  );

  // The consent screen posts here; we answer with the redirect back to the MCP client.
  app.post('/consent', express.urlencoded({ extended: false, limit: '4kb' }), (req: Request, res: Response) => {
    try {
      const target = provider.completeConsent(String(req.body?.request_id ?? ''), req.body?.decision === 'allow');
      res.redirect(302, target.href);
    } catch (err) {
      const message = err instanceof OAuthError ? err.message : 'Something went wrong';
      res.status(400).type('text/plain').send(message);
    }
  });

  // The upstream identity provider (Microsoft Entra ID) sends the browser back here.
  app.get(CALLBACK_PATH, async (req: Request, res: Response) => {
    try {
      const q = req.query;
      await provider.completeLogin(
        res,
        { state: str(q.state), code: str(q.code), error: str(q.error) },
        readCookie(req.headers.cookie, LOGIN_COOKIE)
      );
    } catch (err) {
      if (!(err instanceof OAuthError)) console.error('Sign-in callback failed', err);
      const message = err instanceof OAuthError ? err.message : 'Something went wrong';
      if (!res.headersSent) res.status(400).set('Cache-Control', 'no-store').type('text/plain').send(message);
    }
  });

  const bearerAuth = requireBearerAuth({
    verifier: provider,
    requiredScopes: ['sales:read'],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
    expectedResource: mcpUrl
  });

  // The spec says servers MUST validate Origin and answer 403 when it is present and not
  // allowed. Requests without Origin (Claude's connectors, CLIs, other servers) pass.
  const origins = new Set([publicUrl.origin, ...allowedOrigins.map(o => new URL(o).origin)]);
  const checkOrigin = (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (!origin || origins.has(origin)) return next();
    res.status(403).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Origin not allowed' } });
  };

  const mcpCors = cors({
    origin: [...origins],
    exposedHeaders: ['Mcp-Session-Id', 'WWW-Authenticate'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Mcp-Session-Id', 'Mcp-Protocol-Version', 'Last-Event-ID']
  });
  app.options('/mcp', checkOrigin, mcpCors);

  // Stateless Streamable HTTP: a fresh server + transport per request, so any instance can
  // serve any request and nothing leaks between users.
  app.post('/mcp', checkOrigin, mcpCors, bearerAuth, express.json({ limit: '1mb' }), async (req: Request, res: Response) => {
    const server = createMcpServer(dataset);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error('MCP request failed', err);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
      }
    }
  });

  // No server-initiated SSE stream and no sessions here, so the spec's answer to GET and DELETE
  // is 405. A person who opens the address in a browser gets the same 405, with the landing
  // page as its body so they still see how to connect.
  const notAllowed = (req: Request, res: Response) => {
    res.status(405).set('Allow', 'POST');
    if (wantsHtml(req.headers.accept)) {
      res.set({ ...LANDING_HEADERS, 'Cache-Control': 'no-store' }).send(landingPage);
      return;
    }
    res.json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
  };
  app.get('/mcp', checkOrigin, mcpCors, notAllowed);
  app.delete('/mcp', checkOrigin, mcpCors, notAllowed);

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });
  app.get('/', (req, res) => {
    if (wantsHtml(req.headers.accept)) {
      res.set(LANDING_HEADERS).send(landingPage);
      return;
    }
    res.json({
      name: 'Sales Analytics MCP server',
      mcp: mcpUrl.href,
      auth: 'OAuth 2.1 (authorization code + PKCE, dynamic client registration)',
      docs: 'https://github.com/babakamyljanovssw/sales-analytics-mcp'
    });
  });

  return { app, provider, mcpUrl };
}

const str = (value: unknown) => (typeof value === 'string' ? value : undefined);

function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of header?.split(';') ?? []) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return decodeURIComponent(rest.join('='));
  }
  return undefined;
}
