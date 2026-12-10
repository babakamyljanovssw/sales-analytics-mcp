/**
 * Asks Claude each question in eval/questions.jsonl with this MCP server's tools attached,
 * and checks the answer against the figure computed independently by eval/expected.py.
 *
 *   ant auth login             # or export ANTHROPIC_API_KEY=...
 *   npm run eval -- --limit 2  # try a couple first; prints the cost so far
 *   npm run eval               # all questions
 *
 * Options: --model <id> (default claude-sonnet-5-5), --only <id,id>, --limit <n>,
 * --concurrency <n> (default 3)
 */
import Anthropic from '@anthropic-ai/sdk';
import { mcpTools, type MCPCallToolResultLike, type MCPClientLike } from '@anthropic-ai/sdk/helpers/beta/mcp';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createMcpServer } from '../src/mcp/server.js';
import { loadDataset } from '../src/sales/data.js';
import { grade, type Kind, type Question } from './grade.js';


/** USD per million tokens (input, output, cache read). Cache writes (5 min) cost 1.25x input. */
const PRICES: Record<string, { input: number; output: number; cacheRead: number }> = {
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01 }
};

const FORMAT = `Answer the question using the tools. Keep the answer short: the figure, plus one sentence on how you got it.
End with a final line in exactly this form:
ANSWER: <value>
where <value> is one number (e.g. 1234567.89, 15327 or 24.5%) or one name (e.g. Camping), with no other words.
If the data cannot answer the question, explain why in one sentence and end with:
ANSWER: CANNOT_ANSWER`;

const { values: args } = parseArgs({
  options: {
    model: { type: 'string', default: 'claude-sonnet-5-5' },
    only: { type: 'string' },
    limit: { type: 'string' },
    concurrency: { type: 'string', default: '3' }
  }
});

const root = new URL('..', import.meta.url);
let questions: Question[] = readFileSync(new URL('eval/questions.jsonl', root), 'utf8')
  .trim()
  .split('\n')
  .map(line => JSON.parse(line));
if (args.only) questions = questions.filter(q => args.only!.split(',').includes(q.id));
if (args.limit) questions = questions.slice(0, Number(args.limit));

const model = args.model!;
const price = PRICES[model];
if (!price) throw new Error(`No price for ${model}. Known: ${Object.keys(PRICES).join(', ')}`);

// The real MCP server, connected in memory: Claude sees exactly the tools and instructions
// a remote client gets, minus the HTTP and OAuth layer.
const mcpServer = createMcpServer(loadDataset());
const mcp = new Client({ name: 'eval', version: '1.0.0' });
const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
await Promise.all([mcpServer.connect(serverSide), mcp.connect(clientSide)]);
const { tools } = await mcp.listTools();
// Our server only returns current-protocol results (content blocks), never the legacy toolResult shape.
const toolClient: MCPClientLike = { callTool: async params => (await mcp.callTool(params)) as MCPCallToolResultLike };
const system = `${mcp.getInstructions() ?? ''}\n\n${FORMAT}`;

const anthropic = new Anthropic();

interface Result {
  id: string;
  kind: Kind;
  question: string;
  expected: Question['expected'];
  answer: string | null;
  pass: boolean;
  reason: string;
  toolCalls: { name: string; input: unknown }[];
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number };
  costUsd: number;
  seconds: number;
  reply: string;
}

async function ask(q: Question): Promise<Result> {
  const started = Date.now();
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const toolCalls: Result['toolCalls'] = [];
  const runner = anthropic.beta.messages.toolRunner({
    model,
    max_tokens: 8000,
    max_iterations: 8,
    // Cache the tools and instructions, which every question shares.
    system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
    tools: mcpTools(tools, toolClient),
    messages: [{ role: 'user', content: q.question }]
  });
  let reply = '';
  let stop: string | null = null;
  for await (const message of runner) {
    usage.input += message.usage.input_tokens;
    usage.output += message.usage.output_tokens;
    usage.cacheRead += message.usage.cache_read_input_tokens ?? 0;
    usage.cacheWrite += message.usage.cache_creation_input_tokens ?? 0;
    for (const block of message.content) {
      if (block.type === 'tool_use') toolCalls.push({ name: block.name, input: block.input });
    }
    reply = message.content.flatMap(b => (b.type === 'text' ? [b.text] : [])).join('\n');
    stop = message.stop_reason;
  }
  const costUsd =
    (usage.input * price.input + usage.output * price.output + usage.cacheRead * price.cacheRead + usage.cacheWrite * price.input * 1.25) / 1e6;
  const answer = reply.match(/ANSWER:\s*(.+)\s*$/i)?.[1].trim() ?? null;
  const { pass, reason } = stop === 'end_turn' ? grade(q, answer) : { pass: false, reason: `stopped with ${stop}` };
  return { id: q.id, kind: q.kind, question: q.question, expected: q.expected, answer, pass, reason, toolCalls, usage, costUsd, seconds: (Date.now() - started) / 1000, reply };
}

async function pool<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    })
  );
  return out;
}

console.log(`Asking ${questions.length} questions with ${model}...`);
let spent = 0;
const results = await pool(questions, Number(args.concurrency), async q => {
  try {
    const r = await ask(q);
    spent += r.costUsd;
    console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.id.padEnd(28)} ${String(r.answer).slice(0, 30).padEnd(30)} ${r.toolCalls.length} calls  $${r.costUsd.toFixed(4)}  ${r.seconds.toFixed(1)}s${r.pass ? '' : `  (${r.reason})`}`);
    return r;
  } catch (err) {
    if (err instanceof Anthropic.APIError) throw err; // auth, billing or rate problems: stop the run
    console.log(`ERROR ${q.id}: ${(err as Error).message}`);
    return { ...q, answer: null, pass: false, reason: `error: ${(err as Error).message}`, toolCalls: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: 0, seconds: 0, reply: '' } as Result;
  }
});
await mcp.close();

const passed = results.filter(r => r.pass).length;
const answerable = results.filter(r => r.kind !== 'refuse');
const refusals = results.filter(r => r.kind === 'refuse');
const seconds = results.map(r => r.seconds).sort((a, b) => a - b);
const summary = {
  model,
  ranAt: new Date().toISOString(),
  questions: results.length,
  passed,
  answeredCorrectly: `${answerable.filter(r => r.pass).length}/${answerable.length}`,
  refusedCorrectly: `${refusals.filter(r => r.pass).length}/${refusals.length}`,
  toolCalls: results.reduce((t, r) => t + r.toolCalls.length, 0),
  costUsd: Math.round(spent * 10000) / 10000,
  medianSeconds: seconds[Math.floor(seconds.length / 2)] ?? 0
};
console.log(`\n${passed}/${results.length} passed. Answers ${summary.answeredCorrectly}, refusals ${summary.refusedCorrectly}. Cost $${spent.toFixed(4)}.`);

const outDir = new URL('eval/results/', root);
mkdirSync(outDir, { recursive: true });
const stamp = summary.ranAt.slice(0, 19).replace(/:/g, '-');
writeFileSync(new URL(`${stamp}.json`, outDir), JSON.stringify({ summary, results }, null, 2));
if (!args.only && !args.limit) writeFileSync(new URL('latest.md', outDir), report(summary, results));
process.exit(passed === results.length ? 0 : 1);

function report(s: typeof summary, rs: Result[]): string {
  const rows = rs.map(r => `| ${r.pass ? '✅' : '❌'} | ${r.question} | ${fmt(r)} | ${r.answer ?? '-'} | ${r.toolCalls.length} |`).join('\n');
  return `# Eval results

${s.passed}/${s.questions} passed with \`${s.model}\` on ${s.ranAt.slice(0, 10)}: ${s.answeredCorrectly} answers correct, ${s.refusedCorrectly} unanswerable questions correctly refused. ${s.toolCalls} tool calls, median ${s.medianSeconds.toFixed(1)} s per question, $${s.costUsd.toFixed(2)} for the run.

| | Question | Expected | Claude's answer | Tool calls |
|---|---|---|---|---|
${rows}
`;
}

function fmt(r: Result): string {
  if (r.kind === 'refuse') return 'cannot answer';
  if (r.kind === 'text') return (r.expected as string[])[0];
  const n = r.expected as number;
  if (r.kind === 'ratio') return `${(n * 100).toFixed(1)}%`;
  if (r.kind === 'currency') return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return n.toLocaleString('en-US');
}
