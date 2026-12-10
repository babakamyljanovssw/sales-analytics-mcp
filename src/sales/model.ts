import type { Customer, Dataset, ReturnLine, SaleLine } from './data.js';

/**
 * A small semantic layer over the Gold star schema. Every metric is the same calculation as
 * the measure of the same name in the Power BI model (powerbi/measures.dax in
 * fabric-sales-analytics), so an answer from Claude matches the dashboard.
 */

export class QueryError extends Error {}

// ---------- dimensions ----------

/** What a dimension can be read from. */
type Scope = 'time' | 'calendar' | 'product' | 'channel' | 'customer' | 'return';

interface FactRow {
  date: string;
  productKey?: number;
  channelKey?: number;
  customerKey?: number;
  reason?: string;
}

export interface Dimension {
  key: string;
  label: string;
  description: string;
  scope: Scope;
  /** Columns in the Power BI model. */
  dax: string[];
  /** How a value is written in a DAX filter, when it is not the column's own text. */
  daxValue?: (value: string) => string;
  get(row: FactRow, ds: Dataset): string | undefined;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const weekdayOf = (date: string) => WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()];

const quarterOf = (date: string) => `${date.slice(0, 4)}-Q${Math.ceil(Number(date.slice(5, 7)) / 3)}`;

export const DIMENSIONS: Dimension[] = [
  { key: 'year', label: 'Year', description: 'Calendar year, e.g. "2025"', scope: 'time', dax: ["'Calendar'[year]"], get: r => r.date.slice(0, 4) },
  {
    key: 'quarter',
    label: 'Quarter',
    description: 'Calendar quarter with its year, e.g. "2025-Q3"',
    scope: 'time',
    dax: ["'Calendar'[year]", "'Calendar'[quarter]"],
    get: r => quarterOf(r.date)
  },
  { key: 'month', label: 'Month', description: 'Calendar month, e.g. "2025-07"', scope: 'time', dax: ["'Calendar'[year_month]"], get: r => r.date.slice(0, 7) },
  { key: 'weekday', label: 'Weekday', description: 'Day of the week the order was placed, e.g. "Sat"', scope: 'calendar', dax: ["'Calendar'[weekday_name]"], get: r => weekdayOf(r.date) },
  {
    key: 'day_type',
    label: 'Day type',
    description: '"Weekend" (Saturday and Sunday) or "Weekday"',
    scope: 'calendar',
    dax: ["'Calendar'[is_weekend]"],
    daxValue: v => (v === 'Weekend' ? 'TRUE ()' : 'FALSE ()'),
    get: r => (['Sat', 'Sun'].includes(weekdayOf(r.date)) ? 'Weekend' : 'Weekday')
  },
  { key: 'category', label: 'Category', description: 'Product category', scope: 'product', dax: ["'Product'[category]"], get: (r, ds) => ds.products.get(r.productKey!)?.category },
  { key: 'subcategory', label: 'Subcategory', description: 'Product subcategory', scope: 'product', dax: ["'Product'[subcategory]"], get: (r, ds) => ds.products.get(r.productKey!)?.subcategory },
  { key: 'product', label: 'Product', description: 'Product name', scope: 'product', dax: ["'Product'[product_name]"], get: (r, ds) => ds.products.get(r.productKey!)?.name },
  { key: 'price_band', label: 'Price band', description: 'List-price band of the product', scope: 'product', dax: ["'Product'[price_band]"], get: (r, ds) => ds.products.get(r.productKey!)?.priceBand },
  { key: 'channel', label: 'Channel', description: 'Sales channel', scope: 'channel', dax: ["'Channel'[channel]"], get: (r, ds) => ds.channels.get(r.channelKey!)?.name },
  { key: 'channel_type', label: 'Channel type', description: 'Direct (own channels) or Partner', scope: 'channel', dax: ["'Channel'[channel_type]"], get: (r, ds) => ds.channels.get(r.channelKey!)?.type },
  { key: 'country', label: 'Country', description: "Customer's country", scope: 'customer', dax: ["'Customer'[country]"], get: (r, ds) => ds.customers.get(r.customerKey!)?.country },
  { key: 'region', label: 'Region', description: "Customer's region", scope: 'customer', dax: ["'Customer'[region]"], get: (r, ds) => ds.customers.get(r.customerKey!)?.region },
  { key: 'segment', label: 'Customer segment', description: "Customer's segment", scope: 'customer', dax: ["'Customer'[segment]"], get: (r, ds) => ds.customers.get(r.customerKey!)?.segment },
  { key: 'return_reason', label: 'Return reason', description: 'Why the item was returned (refund metrics only)', scope: 'return', dax: ["'Returns'[reason]"], get: r => r.reason }
];

const DIM = new Map(DIMENSIONS.map(d => [d.key, d]));

// ---------- metrics ----------

type Source = 'sales' | 'returns' | 'sales+returns' | 'customers';
export type Format = 'currency' | 'ratio' | 'count';

interface Bucket {
  sales: SaleLine[];
  returns: ReturnLine[];
  customers: Customer[];
}

export interface Metric {
  key: string;
  /** Measure name in the Power BI model. */
  name: string;
  description: string;
  format: Format;
  source: Source;
  /** True when the metric of a whole equals the sum of its parts. */
  additive: boolean;
  dax: string;
  /** Currency in cents; null where DAX DIVIDE would return blank. */
  compute(b: Bucket): number | null;
}

const sum = <T>(rows: T[], f: (r: T) => number) => rows.reduce((t, r) => t + f(r), 0);
const distinct = <T>(rows: T[], f: (r: T) => unknown) => new Set(rows.map(f)).size;
const divide = (a: number, b: number) => (b === 0 ? null : a / b);

const revenue = (b: Bucket) => sum(b.sales, s => s.netCents);
const refunds = (b: Bucket) => sum(b.returns, r => r.refundCents);

export const METRICS: Metric[] = [
  { key: 'revenue', name: 'Revenue', description: 'Net revenue after discounts, before returns', format: 'currency', source: 'sales', additive: true, dax: 'SUM ( Sales[net_revenue] )', compute: revenue },
  { key: 'gross_sales', name: 'Gross Sales', description: 'Revenue at list price, before discounts', format: 'currency', source: 'sales', additive: true, dax: 'SUM ( Sales[gross_amount] )', compute: b => sum(b.sales, s => s.grossCents) },
  { key: 'discounts', name: 'Discounts', description: 'Total discount given', format: 'currency', source: 'sales', additive: true, dax: 'SUM ( Sales[discount_amount] )', compute: b => sum(b.sales, s => s.discountCents) },
  {
    key: 'discount_pct',
    name: 'Discount %',
    description: 'Discounts as a share of gross sales',
    format: 'ratio',
    source: 'sales',
    additive: false,
    dax: 'DIVIDE ( [Discounts], [Gross Sales] )',
    compute: b => divide(sum(b.sales, s => s.discountCents), sum(b.sales, s => s.grossCents))
  },
  { key: 'orders', name: 'Orders', description: 'Number of distinct orders', format: 'count', source: 'sales', additive: false, dax: 'DISTINCTCOUNT ( Sales[order_id] )', compute: b => distinct(b.sales, s => s.orderId) },
  { key: 'units', name: 'Units', description: 'Units sold', format: 'count', source: 'sales', additive: true, dax: 'SUM ( Sales[qty] )', compute: b => sum(b.sales, s => s.qty) },
  {
    key: 'avg_order_value',
    name: 'Avg Order Value',
    description: 'Revenue per distinct order',
    format: 'currency',
    source: 'sales',
    additive: false,
    dax: 'DIVIDE ( [Revenue], [Orders] )',
    compute: b => divide(revenue(b), distinct(b.sales, s => s.orderId))
  },
  { key: 'customers', name: 'Customers', description: 'Distinct customers who bought', format: 'count', source: 'sales', additive: false, dax: 'DISTINCTCOUNT ( Sales[customer_key] )', compute: b => distinct(b.sales, s => s.customerKey) },
  {
    key: 'revenue_per_customer',
    name: 'Revenue per Customer',
    description: 'Revenue per distinct buying customer',
    format: 'currency',
    source: 'sales',
    additive: false,
    dax: 'DIVIDE ( [Revenue], [Customers] )',
    compute: b => divide(revenue(b), distinct(b.sales, s => s.customerKey))
  },
  { key: 'cogs', name: 'Total COGS', description: 'Cost of goods sold', format: 'currency', source: 'sales', additive: true, dax: 'SUM ( Sales[cogs] )', compute: b => sum(b.sales, s => s.cogsCents) },
  { key: 'gross_margin', name: 'Gross Margin', description: 'Revenue minus cost of goods sold', format: 'currency', source: 'sales', additive: true, dax: 'SUM ( Sales[gross_margin] )', compute: b => sum(b.sales, s => s.marginCents) },
  {
    key: 'gross_margin_pct',
    name: 'Gross Margin %',
    description: 'Gross margin as a share of revenue',
    format: 'ratio',
    source: 'sales',
    additive: false,
    dax: 'DIVIDE ( [Gross Margin], [Revenue] )',
    compute: b => divide(sum(b.sales, s => s.marginCents), revenue(b))
  },
  { key: 'refunds', name: 'Refunds', description: 'Money refunded for returns, dated by return date', format: 'currency', source: 'returns', additive: true, dax: 'SUM ( Returns[refund_amount] )', compute: refunds },
  {
    key: 'return_rate_pct',
    name: 'Return Rate %',
    description: 'Refunds as a share of revenue',
    format: 'ratio',
    source: 'sales+returns',
    additive: false,
    dax: 'DIVIDE ( [Refunds], [Revenue] )',
    compute: b => divide(refunds(b), revenue(b))
  },
  {
    key: 'revenue_after_returns',
    name: 'Revenue After Returns',
    description: 'Revenue minus refunds',
    format: 'currency',
    source: 'sales+returns',
    additive: true,
    dax: '[Revenue] - [Refunds]',
    compute: b => revenue(b) - refunds(b)
  },
  {
    key: 'new_customers',
    name: 'New Customers',
    description: 'Customers whose first order falls in the period. Can be split by time, weekday, country, region and segment only.',
    format: 'count',
    source: 'customers',
    additive: true,
    dax: "CALCULATE ( COUNTROWS ( Customer ), TREATAS ( VALUES ( 'Calendar'[date] ), Customer[first_order_date] ) )",
    compute: b => b.customers.length
  }
];

const METRIC = new Map(METRICS.map(m => [m.key, m]));

const ALLOWED_SCOPES: Record<Source, Scope[]> = {
  sales: ['time', 'calendar', 'product', 'channel', 'customer'],
  returns: ['time', 'calendar', 'product', 'channel', 'customer', 'return'],
  'sales+returns': ['time', 'calendar', 'product', 'channel', 'customer'],
  customers: ['time', 'calendar', 'customer']
};

// ---------- query ----------

export type Compare = 'none' | 'previous_year' | 'previous_period';

export interface Query {
  metrics: string[];
  groupBy?: string[];
  filters?: Record<string, string[]>;
  /** "2025", "2025-Q3" or "2025-07". Use instead of from/to. */
  period?: string;
  from?: string;
  to?: string;
  compare?: Compare;
  sortBy?: string;
  order?: 'asc' | 'desc';
  limit?: number;
}

export interface ResolvedQuery {
  metrics: Metric[];
  groupBy: Dimension[];
  filters: { dim: Dimension; values: string[] }[];
  from: string;
  to: string;
  compare: Compare;
  compareFrom?: string;
  compareTo?: string;
  /** How far back the comparison is: whole months (12 for a year) or a number of days. */
  shift?: { months: number } | { days: number };
  sortBy: string;
  order: 'asc' | 'desc';
  limit: number;
}

export interface QueryResult {
  period: { from: string; to: string };
  comparedWith: { from: string; to: string } | null;
  filters: Record<string, string[]>;
  groupBy: string[];
  units: Record<string, string>;
  rows: Record<string, string | number | null>[];
  totals: Record<string, number | null>;
  groupCount: number;
  truncated: boolean;
  checks: { groupsAddUpToTotal: boolean | 'not applicable' };
}

export const MAX_LIMIT = 100;

export function resolveQuery(q: Query, ds: Dataset): ResolvedQuery {
  if (!q.metrics?.length) throw new QueryError('Ask for at least one metric. Call describe_model to see them.');
  const metrics = unique(q.metrics).map(key => {
    const m = METRIC.get(key);
    if (!m) throw new QueryError(`Unknown metric "${key}". Available: ${METRICS.map(x => x.key).join(', ')}.`);
    return m;
  });

  const groupBy = unique(q.groupBy ?? []).map(key => dimension(key));
  if (groupBy.length > 2) throw new QueryError('Group by at most 2 dimensions.');

  const filters = Object.entries(q.filters ?? {}).map(([key, values]) => {
    const dim = dimension(key);
    if (dim.scope === 'time') throw new QueryError(`Filter time with "period" or "from"/"to", not with a "${key}" filter.`);
    if (!values.length) throw new QueryError(`Filter "${key}" has no values.`);
    const known = dimensionValues(dim, ds);
    return {
      dim,
      values: values.map(v => {
        const hit = known.find(k => k.toLowerCase() === v.trim().toLowerCase());
        if (!hit) throw new QueryError(`"${v}" is not a ${dim.label.toLowerCase()} in this data. Valid values: ${known.join(', ')}.`);
        return hit;
      })
    };
  });

  for (const m of metrics) {
    for (const dim of [...groupBy, ...filters.map(f => f.dim)]) {
      if (!ALLOWED_SCOPES[m.source].includes(dim.scope)) {
        throw new QueryError(`${m.name} (${m.key}) cannot be split or filtered by ${dim.label.toLowerCase()}. ${m.description}.`);
      }
    }
  }

  const { from, to, months } = resolvePeriod(q, ds);
  const compare = q.compare ?? 'none';
  let shift: ResolvedQuery['shift'];
  if (compare === 'previous_year') shift = { months: 12 };
  else if (compare === 'previous_period') shift = months ? { months } : { days: dayDiff(from, to) + 1 };
  const compareFrom = shift ? shiftBack(from, shift, false) : undefined;
  const compareTo = shift ? shiftBack(to, shift, true) : undefined;
  if (compareFrom && compareFrom < ds.from) {
    throw new QueryError(`The comparison period would start on ${compareFrom}, but the data starts on ${ds.from}, so there is nothing to compare with.`);
  }

  const sortable = [...metrics.map(m => m.key), ...groupBy.map(d => d.key)];
  if (q.sortBy && !sortable.includes(q.sortBy)) throw new QueryError(`Sort by one of the requested metrics or groupings: ${sortable.join(', ')}.`);
  const timeFirst = groupBy[0]?.scope === 'time';
  const sortBy = q.sortBy ?? (timeFirst ? groupBy[0].key : metrics[0].key);
  const order = q.order ?? (q.sortBy ? 'desc' : timeFirst ? 'asc' : 'desc');
  const limit = Math.min(Math.max(1, q.limit ?? 25), MAX_LIMIT);

  return { metrics, groupBy, filters, from, to, compare, compareFrom, compareTo, shift, sortBy, order, limit };
}

export function runQuery(q: Query, ds: Dataset): QueryResult {
  const r = resolveQuery(q, ds);
  const current = aggregate(r, ds, r.from, r.to, d => d);
  // Rows of the earlier period are labelled with the dates they are compared against.
  const previous = r.shift ? aggregate(r, ds, r.compareFrom!, r.compareTo!, d => shiftForward(d, r.shift!)) : undefined;

  const rows: Record<string, string | number | null>[] = [];
  for (const [key, bucket] of current.groups) {
    const row: Record<string, string | number | null> = {};
    key.split('\u0000').forEach((v, i) => {
      if (r.groupBy[i]) row[r.groupBy[i].key] = v;
    });
    const prev = previous?.groups.get(key);
    for (const m of r.metrics) {
      const value = m.compute(bucket);
      row[m.key] = present(m, value);
      if (previous) addComparison(row, m, value, prev ? m.compute(prev) : null);
    }
    rows.push(row);
  }
  sortRows(rows, r.sortBy, r.order);

  const totals: Record<string, number | null> = {};
  for (const m of r.metrics) {
    const value = m.compute(current.all);
    totals[m.key] = present(m, value);
    if (previous) addComparison(totals, m, value, m.compute(previous.all));
  }

  const additive = r.metrics.filter(m => m.additive);
  const checkable = r.groupBy.length > 0 && additive.length > 0;
  const groupsAddUpToTotal = checkable
    ? additive.every(m => [...current.groups.values()].reduce((t, b) => t + (m.compute(b) ?? 0), 0) === m.compute(current.all))
    : 'not applicable';

  return {
    period: { from: r.from, to: r.to },
    comparedWith: r.compareFrom ? { from: r.compareFrom, to: r.compareTo! } : null,
    filters: Object.fromEntries(r.filters.map(f => [f.dim.key, f.values])),
    groupBy: r.groupBy.map(d => d.key),
    units: Object.fromEntries(r.metrics.map(m => [m.key, unitLabel(m.format)])),
    rows: rows.slice(0, r.limit),
    totals,
    groupCount: rows.length,
    truncated: rows.length > r.limit,
    checks: { groupsAddUpToTotal }
  };
}

/** Every value a dimension takes in the data, sorted. */
export function dimensionValues(dim: Dimension, ds: Dataset): string[] {
  const values = new Set<string>();
  switch (dim.scope) {
    case 'product':
      for (const p of ds.products.values()) add(dim.get({ date: ds.from, productKey: p.key }, ds));
      break;
    case 'channel':
      for (const c of ds.channels.values()) add(dim.get({ date: ds.from, channelKey: c.key }, ds));
      break;
    case 'customer':
      for (const c of ds.customers.values()) add(dim.get({ date: ds.from, customerKey: c.key }, ds));
      break;
    case 'return':
      for (const r of ds.returns) add(r.reason);
      break;
    case 'time':
    case 'calendar':
      for (let d = ds.from; d <= ds.to; d = addDays(d, 1)) add(dim.get({ date: d }, ds));
  }
  return [...values].sort();
  function add(v: string | undefined) {
    if (v) values.add(v);
  }
}

export function dimension(key: string): Dimension {
  const d = DIM.get(key);
  if (!d) throw new QueryError(`Unknown dimension "${key}". Available: ${DIMENSIONS.map(x => x.key).join(', ')}.`);
  return d;
}

// ---------- internals ----------

interface Aggregation {
  all: Bucket;
  groups: Map<string, Bucket>;
}

function aggregate(r: ResolvedQuery, ds: Dataset, from: string, to: string, labelDate: (d: string) => string): Aggregation {
  const all: Bucket = { sales: [], returns: [], customers: [] };
  const groups = new Map<string, Bucket>();
  const need = new Set(r.metrics.flatMap(m => (m.source === 'sales+returns' ? ['sales', 'returns'] : [m.source])));

  const take = <K extends keyof Bucket>(kind: K, item: Bucket[K][number], row: FactRow) => {
    if (row.date < from || row.date > to) return;
    for (const f of r.filters) {
      if (!f.values.includes(f.dim.get(row, ds) ?? '')) return;
    }
    const labelled = { ...row, date: labelDate(row.date) };
    const key = r.groupBy.map(d => d.get(labelled, ds) ?? '(none)').join('\u0000');
    (all[kind] as unknown[]).push(item);
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { sales: [], returns: [], customers: [] }));
    (g[kind] as unknown[]).push(item);
  };

  if (need.has('sales')) for (const s of ds.sales) take('sales', s, s);
  if (need.has('returns')) for (const x of ds.returns) take('returns', x, x);
  if (need.has('customers')) {
    for (const c of ds.customers.values()) {
      if (c.firstOrderDate) take('customers', c, { date: c.firstOrderDate, customerKey: c.key });
    }
  }
  return { all, groups };
}

function present(m: Metric, value: number | null): number | null {
  if (value === null) return null;
  if (m.format === 'currency') return Math.round(value) / 100;
  if (m.format === 'ratio') return Math.round(value * 1e6) / 1e6;
  return value;
}

function addComparison(row: Record<string, string | number | null>, m: Metric, now: number | null, before: number | null) {
  row[`${m.key}_previous`] = present(m, before);
  if (now === null || before === null) {
    row[`${m.key}_change`] = null;
    return;
  }
  if (m.format === 'ratio') {
    row[`${m.key}_change_points`] = Math.round((now - before) * 1e6) / 1e6;
  } else {
    row[`${m.key}_change`] = present(m, now - before);
    row[`${m.key}_change_pct`] = before === 0 ? null : Math.round(((now - before) / before) * 1e6) / 1e6;
  }
}

function sortRows(rows: Record<string, string | number | null>[], key: string, order: 'asc' | 'desc') {
  const dir = order === 'asc' ? 1 : -1;
  rows.sort((a, b) => {
    const x = a[key];
    const y = b[key];
    if (x === null || x === undefined) return 1;
    if (y === null || y === undefined) return -1;
    return (x < y ? -1 : x > y ? 1 : 0) * dir;
  });
}

function unitLabel(format: Format) {
  return format === 'currency' ? 'USD' : format === 'ratio' ? 'ratio (0.25 = 25%)' : 'count';
}

function resolvePeriod(q: Query, ds: Dataset): { from: string; to: string; months?: number } {
  let from = q.from ?? ds.from;
  let to = q.to ?? ds.to;
  let months: number | undefined;
  if (q.period) {
    if (q.from || q.to) throw new QueryError('Use either "period" or "from"/"to", not both.');
    const p = q.period.trim().toUpperCase();
    let m: RegExpMatchArray | null;
    if ((m = p.match(/^(\d{4})$/))) {
      from = `${m[1]}-01-01`;
      to = `${m[1]}-12-31`;
      months = 12;
    } else if ((m = p.match(/^(\d{4})-Q([1-4])$/))) {
      const first = (Number(m[2]) - 1) * 3 + 1;
      from = `${m[1]}-${pad(first)}-01`;
      to = lastDayOfMonth(`${m[1]}-${pad(first + 2)}`);
      months = 3;
    } else if ((m = p.match(/^(\d{4})-(\d{2})$/)) && Number(m[2]) >= 1 && Number(m[2]) <= 12) {
      from = `${m[1]}-${m[2]}-01`;
      to = lastDayOfMonth(`${m[1]}-${m[2]}`);
      months = 1;
    } else {
      throw new QueryError(`Period "${q.period}" should look like "2025", "2025-Q3" or "2025-07".`);
    }
  }
  for (const d of [from, to]) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d))) throw new QueryError(`"${d}" is not a date in YYYY-MM-DD form.`);
  }
  if (from > to) throw new QueryError(`The period starts (${from}) after it ends (${to}).`);
  if (to < ds.from || from > ds.to) throw new QueryError(`There is no data for ${from} to ${to}. The data covers ${ds.from} to ${ds.to}.`);
  if (from < ds.from || to > ds.to) {
    throw new QueryError(`The data covers ${ds.from} to ${ds.to}, so ${from} to ${to} is only partly covered. Narrow the period to that range.`);
  }
  return { from, to, months };
}

const pad = (n: number) => String(n).padStart(2, '0');
const unique = <T>(xs: T[]) => [...new Set(xs)];

function lastDayOfMonth(ym: string): string {
  const [y, m] = ym.split('-').map(Number);
  return `${ym}-${pad(new Date(Date.UTC(y, m, 0)).getUTCDate())}`;
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function dayDiff(a: string, b: string): number {
  return Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
}

/**
 * Same day n months away, clamped to the month's last day (31 May - 3 months = 28/29 Feb).
 * With endOfMonth, a month's last day maps to the target month's last day, so a whole
 * month or quarter maps onto a whole month or quarter, as DAX DATEADD does.
 */
export function shiftMonths(date: string, months: number, endOfMonth = false): string {
  const [y, m, d] = date.split('-').map(Number);
  const index = y * 12 + (m - 1) + months;
  const ym = `${Math.floor(index / 12)}-${pad((index % 12) + 1)}`;
  const last = Number(lastDayOfMonth(ym).slice(8));
  const isLast = d === Number(lastDayOfMonth(date.slice(0, 7)).slice(8));
  return `${ym}-${pad(endOfMonth && isLast ? last : Math.min(d, last))}`;
}

/** Same day n years away; 29 February becomes 28 February in a non-leap year (as DAX does). */
export function shiftYears(date: string, years: number): string {
  return shiftMonths(date, years * 12);
}

function shiftBack(date: string, shift: NonNullable<ResolvedQuery['shift']>, endOfMonth: boolean): string {
  return 'months' in shift ? shiftMonths(date, -shift.months, endOfMonth) : addDays(date, -shift.days);
}

function shiftForward(date: string, shift: NonNullable<ResolvedQuery['shift']>): string {
  return 'months' in shift ? shiftMonths(date, shift.months) : addDays(date, shift.days);
}
