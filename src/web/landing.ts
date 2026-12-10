import { escapeHtml } from '../auth/consent.js';

const REPO = 'https://github.com/babakamyljanovssw/sales-analytics-mcp';

/** Headers for the landing page: no scripts, no framing, nothing loaded from elsewhere. */
export const LANDING_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'public, max-age=300',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer'
} as const;

/** The page a person sees when they open the server's address in a browser. */
export function renderLandingPage(mcpUrl: URL, signInWith?: string): string {
  const url = escapeHtml(mcpUrl.href);
  const signIn = signInWith ? `, sign in with ${escapeHtml(signInWith)}` : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sales Analytics MCP</title>
<meta name="description" content="A remote MCP server that lets Claude answer sales questions with the same numbers as the Power BI dashboard.">
<style>
  :root { color-scheme: light dark; --accent: #117865; --bg: #f3f7f6; --card: #fff; --text: #1d1d1f; --muted: #6e6e73; --soft: #f5f5f7; --line: #e5e5ea; }
  @media (prefers-color-scheme: dark) { :root { --bg: #1c1c1e; --card: #2c2c2e; --text: #f5f5f7; --muted: #aeaeb2; --soft: #3a3a3c; --line: #48484a; } }
  * { box-sizing: border-box; }
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; background: var(--bg); color: var(--text); margin: 0; line-height: 1.5; }
  .wrap { max-width: 620px; margin: 0 auto; padding: 48px 20px; }
  h1 { font-size: 28px; line-height: 1.2; margin: 0 0 8px; }
  .lead { font-size: 17px; color: var(--muted); margin: 0 0 28px; }
  section { background: var(--card); border-top: 4px solid var(--accent); border-radius: 14px; box-shadow: 0 6px 24px rgba(0,0,0,.06); padding: 22px 24px; }
  .url { display: block; font: 600 15px ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--soft); border: 1px solid var(--line); border-radius: 9px; padding: 12px 14px; word-break: break-all; user-select: all; }
  ol { padding-left: 22px; margin: 16px 0 0; }
  li { margin: 6px 0; }
  .alt { font-size: 14px; color: var(--muted); margin: 16px 0 0; }
  code { font: 13px ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--soft); padding: 2px 6px; border-radius: 6px; word-break: break-all; }
  .try { margin: 24px 0 0; }
  .try q { font-style: italic; }
  footer { font-size: 14px; color: var(--muted); margin-top: 28px; }
  a { color: var(--accent); font-weight: 600; }
</style>
</head>
<body>
<div class="wrap">
  <h1>Ask your sales data in plain English</h1>
  <p class="lead">Claude answers with the same numbers as the Power BI dashboard, and shows the DAX behind each one.</p>
  <section>
    <span class="url">${url}</span>
    <ol>
      <li>In Claude, open <strong>Settings &rarr; Connectors &rarr; Add custom connector</strong> and paste this address.</li>
      <li>Click <strong>Connect</strong>${signIn}, then click <strong>Allow</strong>.</li>
    </ol>
    <p class="alt">Claude Code: <code>claude mcp add --transport http sales-analytics ${url}</code></p>
  </section>
  <p class="try">Then ask: <q>Which category grew fastest in 2025, and did its margin hold up?</q></p>
  <footer><a href="${REPO}">Source code on GitHub</a> &middot; Built by Babanazar Kamyljanov</footer>
</div>
</body>
</html>`;
}

/** True for a person's browser opening the page, false for MCP clients, scripts and curl. */
export function wantsHtml(accept: string | undefined): boolean {
  if (!accept) return false;
  return accept.includes('text/html') && !accept.includes('text/event-stream');
}
