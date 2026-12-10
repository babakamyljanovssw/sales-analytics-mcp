import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { Dataset } from '../sales/data.js';
import { toDax } from '../sales/dax.js';
import { DIMENSIONS, MAX_LIMIT, METRICS, QueryError, dimensionValues, resolveQuery, runQuery, type Query } from '../sales/model.js';

/** Net revenue of the Gold Sales table, as reconciled to Silver by the lakehouse pipeline. */
export const RECONCILED_REVENUE_CENTS = 1_254_661_724;

export const INSTRUCTIONS = `This server answers questions about the sales of a fictional outdoor-gear retailer (2024-2025) from a governed semantic model: the same metric definitions as the company's Power BI dashboard.
Call describe_model first to see the metrics, the ways to split them and the exact values (categories, channels, countries...). Then call query_metrics; never do arithmetic on revenue yourself when a metric exists for it.
The model has sales, discounts, cost of goods, gross margin, refunds/returns and customers. It has no marketing spend, inventory or stock levels, sales targets or budgets, staff or sales reps, shipping costs, web traffic, profit after overheads, or forecasts. If a question needs any of these, say plainly that the data can't answer it instead of estimating.`;

const readOnly = { readOnlyHint: true, openWorldHint: false } as const;

/**
 * Builds the MCP server. A new instance is created per request (stateless Streamable HTTP),
 * so nothing here may hold per-user state. The dataset is shared and read-only.
 */
export function createMcpServer(ds: Dataset): McpServer {
  const server = new McpServer({ name: 'sales-analytics', title: 'Sales Analytics', version: '1.0.0' }, { instructions: INSTRUCTIONS });

  server.registerTool(
    'describe_model',
    {
      title: 'Describe the sales model',
      description:
        'List every metric (with its exact definition and the DAX measure it matches), every way to split or filter the data with all valid values, and the dates the data covers. Call this before query_metrics.',
      annotations: { title: 'Describe model', ...readOnly }
    },
    async () => text(describeModel(ds))
  );

  server.registerTool(
    'query_metrics',
    {
      title: 'Query sales metrics',
      description:
        'Calculate one or more metrics for a period, optionally split by up to 2 dimensions, filtered to specific values, and compared with the previous year or previous period. Returns the rows, the totals, a check that the groups add up to the total, and the equivalent DAX query for the Power BI model. Percentages come back as ratios (0.25 = 25%).',
      inputSchema: {
        metrics: z.array(z.string()).min(1).max(6).describe('Metric keys from describe_model, e.g. ["revenue", "gross_margin_pct"]'),
        group_by: z.array(z.string()).max(2).optional().describe('Up to 2 dimension keys, e.g. ["category"] or ["month", "channel"]'),
        filters: z
          .record(z.string(), z.array(z.string()).min(1))
          .optional()
          .describe('Keep only these values, e.g. {"channel": ["Online"], "region": ["Europe"]}. Not for time: use period or from/to.'),
        period: z.string().optional().describe('A whole year, quarter or month: "2025", "2025-Q3" or "2025-07". Leave out for all data.'),
        from: z.string().optional().describe('Start date YYYY-MM-DD (instead of period)'),
        to: z.string().optional().describe('End date YYYY-MM-DD, inclusive (instead of period)'),
        compare: z
          .enum(['none', 'previous_year', 'previous_period'])
          .default('none')
          .describe('previous_year = same dates a year earlier (year-over-year); previous_period = the same number of days just before'),
        sort_by: z.string().optional().describe('A requested metric or group_by key. Default: time order when grouped by time, otherwise the first metric'),
        order: z.enum(['asc', 'desc']).optional().describe('Default desc for metrics, asc for time'),
        limit: z.number().int().min(1).max(MAX_LIMIT).default(25).describe(`Most rows to return (1-${MAX_LIMIT}); totals always cover every row`)
      },
      annotations: { title: 'Query metrics', ...readOnly }
    },
    async args => {
      const q: Query = {
        metrics: args.metrics,
        groupBy: args.group_by,
        filters: args.filters,
        period: args.period,
        from: args.from,
        to: args.to,
        compare: args.compare,
        sortBy: args.sort_by,
        order: args.order,
        limit: args.limit
      };
      try {
        const result = runQuery(q, ds);
        return text({ ...result, dax: toDax(resolveQuery(q, ds)) });
      } catch (err) {
        if (err instanceof QueryError) return { isError: true, content: [{ type: 'text', text: err.message }] };
        console.error(err);
        return { isError: true, content: [{ type: 'text', text: 'Unexpected error while running the query' }] };
      }
    }
  );

  server.registerTool(
    'whoami',
    {
      title: 'Show the current OAuth session',
      description:
        'Show who is signed in (when the server uses GitHub or Microsoft sign-in), which OAuth client and scopes this MCP session is authorized with, and when the access token expires.',
      annotations: { title: 'Who am I', ...readOnly }
    },
    async extra => {
      const auth = extra.authInfo;
      if (!auth) return text({ authenticated: false });
      const user = auth.extra?.user as { name: string; email?: string; username?: string; provider: string } | undefined;
      return text({
        authenticated: true,
        user: user ? { name: user.name, username: user.username ?? null, email: user.email ?? null, signedInWith: user.provider } : null,
        clientId: auth.clientId,
        clientName: (auth.extra?.clientName as string | undefined) ?? null,
        scopes: auth.scopes,
        resource: auth.resource?.href ?? null,
        expiresAt: auth.expiresAt ? new Date(auth.expiresAt * 1000).toISOString() : null
      });
    }
  );

  return server;
}

export function describeModel(ds: Dataset) {
  const revenueCents = ds.sales.reduce((t, s) => t + s.netCents, 0);
  return {
    business: 'Fictional outdoor-gear retailer selling camping, clothing, electronics, footwear and packs online, in retail stores and through marketplaces.',
    dataCovers: { from: ds.from, to: ds.to },
    currency: 'USD',
    rows: { orderLines: ds.sales.length, returnedLines: ds.returns.length, customers: ds.customers.size, products: ds.products.size },
    metrics: METRICS.map(m => ({
      key: m.key,
      powerBiMeasure: m.name,
      meaning: m.description,
      unit: m.format === 'currency' ? 'USD' : m.format === 'ratio' ? 'ratio (0.25 = 25%)' : 'count',
      dax: m.dax
    })),
    dimensions: DIMENSIONS.map(d => {
      const values = dimensionValues(d, ds);
      return {
        key: d.key,
        meaning: d.description,
        ...(values.length <= 40 ? { values } : { valueCount: values.length, examples: values.slice(0, 5) })
      };
    }),
    notes: [
      'Refunds are dated by the return date; revenue by the order date.',
      'new_customers can only be split by time, weekday, country, region and segment.',
      'return_reason only applies to refunds.',
      'Not in this data: marketing spend, inventory, targets or budgets, staff or sales reps, shipping costs, web traffic, profit after overheads, forecasts.'
    ],
    checks: {
      revenueReconcilesToLakehouse: revenueCents === RECONCILED_REVENUE_CENTS,
      totalRevenue: revenueCents / 100
    }
  };
}

function text(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}
