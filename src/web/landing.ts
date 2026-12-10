import { escapeHtml } from '../auth/consent.js';

const REPO = 'https://github.com/babakamyljanovssw/sales-analytics-mcp';

const TOOLS: [string, string][] = [
  ['describe_model', 'Every metric with its definition and matching DAX measure, every way to split the data with its values, and the dates covered'],
  ['query_metrics', 'Any metric by period, split by up to 2 dimensions, filtered, and compared with last year; returns the matching DAX query too'],
  ['whoami', 'Who signed in, plus the client, scopes and token expiry of the connection']
];

const FEATURES = [
  'Answers come from one governed set of metric definitions, the same as the Power BI dashboard, so Claude never invents its own formula for revenue or margin',
  'Every answer carries the DAX query that returns the same figure from the Power BI model, so an analyst can check it',
  'Totals are checked: the groups must add up to the total, and total revenue must match the lakehouse reconciliation to the cent',
  'Clear refusals: questions about data the model does not have (marketing spend, stock, targets) are answered with "the data cannot answer that", not an estimate',
  'Tested with a set of business questions whose answers were worked out separately from the raw tables',
  'OAuth 2.1 with PKCE, dynamic client registration and real sign-in with GitHub or Microsoft before consent',
  'Read-only, stateless Streamable HTTP transport'
];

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
  const provider = signInWith ? escapeHtml(signInWith) : undefined;
  const signInStep = provider ? `sign in with ${provider}, then click <strong>Allow</strong>` : 'then click <strong>Allow</strong> on the consent screen';
  const signInNote =
    provider === 'GitHub'
      ? '<p class="hint">Sign-in only reads your public GitHub profile and email, nothing from your repositories.</p>'
      : provider
        ? `<p class="hint">Sign-in with ${provider} only reads your name and email.</p>`
        : '';
  const tools = TOOLS.map(([name, text]) => `<tr><td><code>${name}</code></td><td>${escapeHtml(text)}</td></tr>`).join('');
  const features = FEATURES.map(f => `<li>${escapeHtml(f)}</li>`).join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sales Analytics MCP server: ask your sales data in plain English</title>
<meta name="description" content="A remote MCP server that lets Claude answer sales questions from a governed semantic model, with the same numbers as the Power BI dashboard.">
<style>
  :root { color-scheme: light dark; --accent: #117865; --bg: #f3f7f6; --card: #fff; --text: #1d1d1f; --muted: #6e6e73; --soft: #f5f5f7; --line: #e5e5ea; }
  @media (prefers-color-scheme: dark) { :root { --bg: #1c1c1e; --card: #2c2c2e; --text: #f5f5f7; --muted: #aeaeb2; --soft: #3a3a3c; --line: #48484a; } }
  * { box-sizing: border-box; }
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; background: var(--bg); color: var(--text); margin: 0; line-height: 1.55; }
  header { background: var(--accent); color: #fff; }
  .wrap { max-width: 760px; margin: 0 auto; padding: 0 20px; }
  header .wrap { padding-top: 40px; padding-bottom: 36px; }
  .badge { display: inline-block; font-size: 12px; font-weight: 600; letter-spacing: .3px; background: rgba(255,255,255,.2); padding: 3px 10px; border-radius: 99px; }
  h1 { font-size: 30px; line-height: 1.2; margin: 14px 0 10px; }
  header p { margin: 0; font-size: 17px; opacity: .95; max-width: 620px; }
  main .wrap { padding-top: 28px; padding-bottom: 48px; }
  section { background: var(--card); border-radius: 14px; box-shadow: 0 6px 24px rgba(0,0,0,.06); padding: 22px 24px; margin-bottom: 20px; }
  h2 { font-size: 18px; margin: 0 0 12px; }
  .url { display: block; font: 600 15px ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--soft); border: 1px solid var(--line); border-radius: 9px; padding: 12px 14px; word-break: break-all; user-select: all; }
  .hint { font-size: 13px; color: var(--muted); margin: 8px 0 0; }
  ol, ul { padding-left: 22px; margin: 0; }
  li { margin: 6px 0; }
  code { font: 13px ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--soft); padding: 2px 6px; border-radius: 6px; }
  pre { background: var(--soft); border: 1px solid var(--line); border-radius: 9px; padding: 12px 14px; overflow-x: auto; margin: 8px 0 0; }
  pre code { background: none; padding: 0; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  td { padding: 8px 6px; border-top: 1px solid var(--line); vertical-align: top; }
  tr:first-child td { border-top: 0; }
  td:first-child { white-space: nowrap; padding-right: 14px; }
  .try { font-style: italic; color: var(--muted); margin: 14px 0 0; }
  a { color: var(--accent); font-weight: 600; }
  footer { text-align: center; font-size: 13px; color: var(--muted); padding-bottom: 36px; }
</style>
</head>
<body>
<header>
  <div class="wrap">
    <span class="badge">Remote MCP server &middot; Fabric lakehouse &middot; Power BI</span>
    <h1>Ask the sales data in plain English, and get the dashboard&rsquo;s numbers</h1>
    <p>Claude answers questions about a retailer&rsquo;s sales, margin and returns through governed metrics that match the Power BI model, and shows the DAX behind every figure.</p>
  </div>
</header>
<main>
  <div class="wrap">
    <section>
      <h2>Connect in 30 seconds</h2>
      <span class="url">${url}</span>
      <p class="hint">This address is for MCP clients such as Claude. Opening it in a browser brings you to this page.</p>
      <h2 style="margin-top:20px">Claude Desktop or claude.ai</h2>
      <ol>
        <li>Open <strong>Settings &rarr; Connectors &rarr; Add custom connector</strong>.</li>
        <li>Paste the address above and click <strong>Add</strong>.</li>
        <li>Click <strong>Connect</strong>, ${signInStep}.</li>
      </ol>
      <h2 style="margin-top:20px">Claude Code</h2>
      <pre><code>claude mcp add --transport http sales-analytics ${url}</code></pre>
      <p class="hint">Then run <code>/mcp</code> and choose Authenticate.</p>
      ${signInNote}
      <p class="try">Then ask: &ldquo;Which category grew fastest in 2025, and did its margin hold up?&rdquo;</p>
    </section>
    <section>
      <h2>Tools</h2>
      <table>${tools}</table>
    </section>
    <section>
      <h2>What it demonstrates</h2>
      <ul>${features}</ul>
    </section>
    <section>
      <h2>Source code</h2>
      <p style="margin:0">TypeScript, the official MCP SDK and Express, MIT licensed: <a href="${REPO}">${REPO.replace('https://', '')}</a></p>
      <p class="hint">Runs on a free hosting tier, so the first request after a quiet spell may take a few seconds.</p>
    </section>
  </div>
</main>
<footer>Built by Babanazar Kamyljanov</footer>
</body>
</html>`;
}

/** True for a person's browser opening the page, false for MCP clients, scripts and curl. */
export function wantsHtml(accept: string | undefined): boolean {
  if (!accept) return false;
  return accept.includes('text/html') && !accept.includes('text/event-stream');
}
