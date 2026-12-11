# Sales Analytics MCP: ask the sales data in plain English, get the dashboard's numbers

A remote [MCP](https://modelcontextprotocol.io) server that lets Claude answer business questions from a **governed semantic model**: the same metric definitions as the company's Power BI dashboard. Claude never writes its own formula for revenue or margin. It picks a metric, and the server calculates it, checks it and returns the DAX that gives the same figure in Power BI.

**Eval result: 35/35.** Claude (Sonnet 5.5) answered all 28 business questions correctly, to the cent, and correctly refused all 7 questions the data cannot answer. The expected answers were worked out by a separate Python script straight from the raw tables. Median 4.4 s and about 2 cents per question. [Full results](eval/results/latest.md).

**Live:** https://sales-analytics-mcp.azurewebsites.net (fictional data, read-only)

## Why this exists

"Chat with your data" usually means letting a model write SQL against raw tables. It works in a demo and then quietly disagrees with the finance dashboard: net or gross revenue? Are refunds dated by order or by return? Is margin % averaged across rows or recomputed from totals? Every one of those is a chance for a confident wrong number.

This server puts a semantic layer in between:

- **One definition per metric.** 16 metrics, each the same calculation as the Power BI measure of the same name (`Revenue`, `Gross Margin %`, `Return Rate %`, `New Customers`...). Ratios are recomputed from totals, never averaged.
- **Every answer shows its working.** The response includes the period, filters, units and the DAX query to paste into Power BI's DAX query view to get the same figure.
- **Built-in checks.** Grouped rows must add up to the total, and total revenue must match the lakehouse reconciliation to the cent ($12,546,617.24).
- **Honest refusals.** The server tells Claude what the model does *not* contain (marketing spend, stock, targets, sales reps, forecasts), and rejects unknown metrics, values and dates with a message that says why. Claude answers "the data can't tell us that" instead of estimating.

The data is the Gold star schema from [fabric-sales-analytics](https://github.com/babakamyljanovssw/fabric-sales-analytics), a Microsoft Fabric lakehouse project (Bronze/Silver/Gold, Power BI model): a fictional outdoor-gear retailer, 51,443 order lines, 2024-2025.

```mermaid
flowchart LR
  C[Claude] -- "MCP + OAuth 2.1" --> S[Sales Analytics MCP]
  S --> M[Semantic layer<br/>16 metrics, 15 dimensions]
  M --> G[(Gold tables<br/>Fabric lakehouse export)]
  M -. "same DAX" .-> P[Power BI model]
```

## What an answer looks like

"Which category grew fastest in 2025, and did its margin hold up?" makes Claude call `query_metrics` with `revenue` and `gross_margin_pct`, grouped by `category`, for `2025`, compared with the previous year:

```json
{
  "rows": [
    { "category": "Camping", "revenue": 3175545.14, "revenue_previous": 2298759.11, "revenue_change_pct": 0.381417,
      "gross_margin_pct": 0.423205, "gross_margin_pct_previous": 0.424473, "gross_margin_pct_change_points": -0.001268 },
    ...
  ],
  "totals": { "revenue": 6956951.93, "revenue_change_pct": 0.24461, "gross_margin_pct": 0.440962 },
  "checks": { "groupsAddUpToTotal": true },
  "dax": "EVALUATE TOPN ( 2, SUMMARIZECOLUMNS ( 'Product'[category], ... \"Revenue\", [Revenue], \"Revenue (previous)\", CALCULATE ( [Revenue], SAMEPERIODLASTYEAR ( 'Calendar'[date] ) ), ... ) )"
}
```

So Claude can say: Camping grew 38.1% to $3.18M, and its margin held at 42.3% (down 0.1 points).

## Tools

| Tool | What it does |
|---|---|
| `describe_model` | Every metric with its meaning, unit and DAX; every dimension with its valid values; the dates covered; what the model does not contain |
| `query_metrics` | Up to 6 metrics for a year, quarter, month or date range, split by up to 2 dimensions, filtered, compared with the previous year or previous period, sorted and limited. Returns rows, totals, checks and the equivalent DAX |
| `whoami` | Who signed in and what the connection is allowed to do |

**Metrics:** revenue, gross sales, discounts, discount %, orders, units, average order value, customers, revenue per customer, COGS, gross margin, gross margin %, refunds, return rate %, revenue after returns, new customers.

**Dimensions:** year, quarter, month, weekday, weekday/weekend, category, subcategory, product, price band, channel, channel type, country, region, customer segment, return reason.

## The eval

[`eval/`](eval) asks Claude 35 questions with this server's real tools attached (connected in memory, so Claude sees exactly the tools and instructions a remote client gets) and grades the final answer:

- **28 answerable questions**, from "total revenue in 2025" to "return rate for Footwear", "best month", "fastest-growing category" and "December vs last December". The expected answers come from [`eval/expected.py`](eval/expected.py), which reads the CSVs with Python's `csv` module and shares no code with the server, so the eval tests the metric definitions as well as Claude. Money must be within 0.5%, percentages within 0.1 points, counts exact.
- **7 questions the data cannot answer:** marketing spend, shipping cost, stock levels, targets, sales reps, a 2026 forecast, 2023 revenue. Claude has to say so.

### What the eval found

The first full run scored 33/34. The miss was interesting: for "how much 2025 revenue came from weekend orders?", which I had labelled unanswerable, Claude made **54 tool calls**, one date range per weekend, and added them up to exactly the right figure ($2,104,423.24). Right answer, wrong path: 44 seconds and 9x the usual cost. The Power BI Calendar table has weekday columns the server did not expose, so I added `weekday` and `day_type` dimensions and relabelled the question. The same question now takes **2 calls and 4 seconds**, and the final run is [35/35](eval/results/latest.md) ($0.60 for the run). Both runs are kept in [`eval/results/`](eval/results).

The building blocks are tested too (73 tests): key figures against numbers computed separately with `awk`, comparisons (whole quarters compare with whole quarters, as `DATEADD` does, after a test caught a 92-day vs 91-day mistake), refusals, the exact DAX text, the eval grader, the full OAuth flow with the official MCP client, the transport rules (`405` for GET and DELETE on `/mcp`, `403` for a foreign `Origin`), and sign-ins surviving a restart.

Run it yourself (about $0.60 with Sonnet 5.5):

```bash
export ANTHROPIC_API_KEY=...   # or: ant auth login
npm run eval -- --limit 3      # a few questions first; prints the cost
npm run eval                   # all 35; writes eval/results/latest.md
npm run eval -- --model claude-haiku-5-5
```

## Run it

```bash
npm install
npm run dev     # http://localhost:3000, MCP endpoint http://localhost:3000/mcp
npm test
```

Connect Claude Code:

```bash
claude mcp add --transport http sales-analytics http://localhost:3000/mcp
```

Then run `/mcp`, choose Authenticate, and ask: *"Which category grew fastest in 2025, and did its margin hold up?"*

In Claude Desktop or claude.ai: Settings → Connectors → Add custom connector, paste the MCP address, Connect, then Allow.

## Point it at your own Fabric or Power BI model

The semantic layer runs in memory over the Gold tables (about 5 MB of CSV, loaded in under a second), which keeps the demo free to host and fully testable. For a real deployment the same interface has two natural back ends:

- **Power BI semantic model:** send the DAX that `toDax()` already writes for every query to the Power BI [`executeQueries`](https://learn.microsoft.com/rest/api/power-bi/datasets/execute-queries) REST API with a service principal. The metrics then come from the published model itself, so they cannot drift from the dashboard. The generated DAX is unit-tested as text against the model's measure names; it has not been run against a live tenant in this demo.
- **Fabric SQL analytics endpoint:** query the Gold Delta tables over the lakehouse SQL endpoint with the same metric definitions.

Either way, Claude's side does not change: same tools, same answers, same checks.

## Sign-in

The server is an OAuth 2.1 authorization server and MCP resource server in one (PKCE, dynamic client registration, resource indicators, rotating refresh tokens), with optional real sign-in before the consent screen. It is built on [remote-mcp-oauth](https://github.com/babakamyljanovssw/remote-mcp-oauth).

Without settings, the consent screen alone approves, which keeps local development and tests simple. To require sign-in:

- **GitHub:** create an OAuth app (GitHub → Settings → Developer settings → OAuth Apps) with the callback `https://your-host/auth/callback`, then set `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`.
- **Microsoft Entra ID:** register an app with redirect URI `https://your-host/auth/callback`, then set `ENTRA_CLIENT_ID`, `ENTRA_CLIENT_SECRET` and optionally `ENTRA_TENANT` to admit only your organization.

If both are set, `SIGN_IN_PROVIDER=github` or `entra` picks one. Other settings: `PUBLIC_URL` (the address clients use), `PORT`, `HOST`, `ALLOWED_ORIGINS` (browser origins, besides the server's own, allowed to call `/mcp`, such as the MCP Inspector), and `STATE_FILE` (a JSON file that keeps registered clients and token hashes, so a restart or redeploy does not sign everyone out).

## Deploy

The live demo runs on an Azure App Service free (F1) Linux plan with Node 22. Build, then deploy `dist/`, `data/`, `package.json` and production `node_modules`, with the start command `node dist/index.js` and `PUBLIC_URL`, `HOST=0.0.0.0` set. The [Dockerfile](Dockerfile) works for any container host.

On the free plan the first request after a quiet spell can take a few seconds.

## Files

| Path | What it is |
|---|---|
| `src/sales/model.ts` | The semantic layer: metrics, dimensions, query planning, checks |
| `src/sales/dax.ts` | Writes the equivalent DAX for every query |
| `src/sales/data.ts` | Loads the Gold tables (money held as whole cents) |
| `src/mcp/server.ts` | The MCP tools and the instructions Claude gets |
| `src/auth/`, `src/app.ts` | OAuth 2.1, sign-in, Streamable HTTP transport |
| `data/` | Gold star schema exported from the Fabric lakehouse |
| `eval/` | Questions, independent expected answers, the runner and results |

## License

MIT
