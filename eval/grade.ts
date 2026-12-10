export type Kind = 'currency' | 'count' | 'ratio' | 'text' | 'refuse';

export interface Question {
  id: string;
  question: string;
  kind: Kind;
  expected: number | string[] | null;
}

export function grade(q: Question, answer: string | null): { pass: boolean; reason: string } {
  if (answer === null) return { pass: false, reason: 'no ANSWER line' };
  const refused = /CANNOT_ANSWER/i.test(answer);
  if (q.kind === 'refuse') return refused ? { pass: true, reason: 'refused' } : { pass: false, reason: `answered "${answer}" instead of refusing` };
  if (refused) return { pass: false, reason: 'refused a question the data can answer' };
  if (q.kind === 'text') {
    const hit = (q.expected as string[]).some(e => answer.toLowerCase().includes(e.toLowerCase()));
    return { pass: hit, reason: hit ? 'match' : `expected ${(q.expected as string[]).join(' or ')}` };
  }
  const n = parseNumber(answer, q.kind);
  if (n === null) return { pass: false, reason: `"${answer}" is not a number` };
  const expected = q.expected as number;
  const ok =
    q.kind === 'count'
      ? n === expected
      : q.kind === 'ratio'
        ? Math.abs(n - expected) <= 0.001 // within 0.1 percentage points
        : Math.abs(n - expected) <= Math.max(1, Math.abs(expected) * 0.005); // within 0.5% (allows "$6.96M")
  return { pass: ok, reason: ok ? 'match' : `expected ${expected}, got ${n}` };
}

/** "$6.96M" -> 6960000, "24.5%" -> 0.245 (for ratios), "15,327" -> 15327. */
export function parseNumber(text: string, kind: Kind): number | null {
  const m = text.replace(/,/g, '').match(/(-?\d+(?:\.\d+)?)\s*(%|k|m|million|bn|b)?/i);
  if (!m) return null;
  let n = Number(m[1]);
  const unit = m[2]?.toLowerCase();
  if (unit === 'k') n *= 1e3;
  else if (unit === 'm' || unit === 'million') n *= 1e6;
  else if (unit === 'b' || unit === 'bn') n *= 1e9;
  if (kind === 'ratio' && (unit === '%' || Math.abs(n) > 1.5)) n /= 100;
  return n;
}
