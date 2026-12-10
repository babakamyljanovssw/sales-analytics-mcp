import type { SignedInUser } from './identity.js';

const SCOPE_TEXT: Record<string, string> = {
  'sales:read': 'Read sales, margin, returns and customer metrics (read-only)'
};

/** Escapes text for HTML. Client names come from anonymous dynamic registration, so never trust them. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

export function renderConsentPage(opts: {
  requestId: string;
  clientName: string;
  redirectUri: string;
  scopes: string[];
  resource: string;
  user?: SignedInUser;
}): string {
  const redirect = new URL(opts.redirectUri);
  const scopes = opts.scopes.map(s => `<li>${escapeHtml(SCOPE_TEXT[s] ?? s)}</li>`).join('');
  const user = opts.user
    ? `<p class="who">Signed in with ${escapeHtml(opts.user.provider)} as <strong>${escapeHtml(opts.user.name)}</strong>${
        detail(opts.user) ? `<br><span>${escapeHtml(detail(opts.user)!)}</span>` : ''
      }</p>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Authorize ${escapeHtml(opts.clientName)}</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; background: #f6f6ef; color: #1d1d1f; margin: 0; display: grid; place-items: center; min-height: 100vh; }
  main { background: #fff; max-width: 420px; width: calc(100% - 32px); border-radius: 14px; box-shadow: 0 8px 30px rgba(0,0,0,.08); overflow: hidden; }
  header { background: #117865; color: #fff; padding: 18px 24px; font-weight: 700; letter-spacing: .2px; }
  section { padding: 22px 24px 24px; }
  h1 { font-size: 20px; margin: 0 0 6px; line-height: 1.3; }
  p, li { font-size: 14px; line-height: 1.5; color: #3a3a3c; }
  ul { padding-left: 20px; margin: 8px 0 14px; }
  .who { background: #fff4ec; border: 1px solid #ffd8bf; border-radius: 8px; padding: 10px 12px; margin: 0 0 14px; }
  .who span { color: #6e6e73; font-size: 13px; }
  .meta { font-size: 12px; color: #6e6e73; background: #f5f5f7; border-radius: 8px; padding: 10px 12px; word-break: break-all; }
  .actions { display: flex; gap: 10px; margin-top: 20px; }
  button { flex: 1; font: inherit; font-weight: 600; padding: 11px 0; border-radius: 9px; border: 1px solid #d2d2d7; background: #fff; cursor: pointer; }
  button[value=allow] { background: #117865; border-color: #117865; color: #fff; }
  @media (prefers-color-scheme: dark) {
    body { background: #1c1c1e; color: #f5f5f7; } main { background: #2c2c2e; }
    p, li { color: #d1d1d6; } .who { background: #3a2a1f; border-color: #6b3a1a; } .meta { background: #3a3a3c; color: #aeaeb2; } button { background: #3a3a3c; color: #f5f5f7; border-color: #48484a; }
  }
</style>
</head>
<body>
<main>
  <header>Sales Analytics MCP</header>
  <section>
    ${user}
    <h1><strong>${escapeHtml(opts.clientName)}</strong> wants to connect</h1>
    <p>Allowing this lets the app use these tools on your behalf:</p>
    <ul>${scopes}</ul>
    <div class="meta">
      After you choose, you'll return to <strong>${escapeHtml(redirect.origin)}</strong><br>
      Access is limited to ${escapeHtml(opts.resource)}
    </div>
    <form method="post" action="/consent" class="actions">
      <input type="hidden" name="request_id" value="${escapeHtml(opts.requestId)}">
      <button type="submit" name="decision" value="deny">Deny</button>
      <button type="submit" name="decision" value="allow" autofocus>Allow</button>
    </form>
  </section>
</main>
</body>
</html>`;
}

/** The line under the name: "@login · email" for GitHub, the email for Microsoft. */
function detail(user: SignedInUser): string | undefined {
  const parts = [user.username && user.username !== user.name ? `@${user.username}` : undefined, user.email !== user.name ? user.email : undefined];
  return parts.filter(Boolean).join(' · ') || undefined;
}
