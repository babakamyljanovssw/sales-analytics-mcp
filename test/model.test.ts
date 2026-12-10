import { describe, expect, it } from 'vitest';
import { toDax } from '../src/sales/dax.js';
import { QueryError, resolveQuery, runQuery, shiftMonths, shiftYears, type Query } from '../src/sales/model.js';
import { RECONCILED_REVENUE_CENTS, describeModel } from '../src/mcp/server.js';
import { dataset } from './helpers.js';

const ds = dataset();
const run = (q: Query) => runQuery(q, ds);

// Reference figures were worked out with awk straight from the CSV files, not with this code.
describe('metrics match figures computed independently from the Gold CSVs', () => {
  it('total revenue reconciles to the lakehouse to the cent', () => {
    expect(run({ metrics: ['revenue'] }).totals.revenue).toBe(12_546_617.24);
    expect(describeModel(ds).checks).toEqual({ revenueReconcilesToLakehouse: true, totalRevenue: RECONCILED_REVENUE_CENTS / 100 });
  });

  it('2025 revenue by category', () => {
    const r = run({ metrics: ['revenue'], groupBy: ['category'], period: '2025' });
    expect(r.rows).toEqual([
      { category: 'Camping', revenue: 3_175_545.14 },
      { category: 'Clothing', revenue: 1_551_341.54 },
      { category: 'Footwear', revenue: 1_064_465.64 },
      { category: 'Packs', revenue: 863_692.59 },
      { category: 'Electronics', revenue: 301_907.02 }
    ]);
    expect(r.checks.groupsAddUpToTotal).toBe(true);
  });

  it('distinct orders per year', () => {
    const r = run({ metrics: ['orders'], groupBy: ['year'] });
    expect(r.rows).toEqual([
      { year: '2024', orders: 13_264 },
      { year: '2025', orders: 15_327 }
    ]);
  });

  it('weekend revenue in one query', () => {
    const r = run({ metrics: ['revenue'], filters: { day_type: ['Weekend'] }, period: '2025' });
    expect(r.totals.revenue).toBe(2_104_423.24); // same figure eval/expected.py gets from the CSVs
    expect(toDax(resolveQuery({ metrics: ['revenue'], filters: { day_type: ['Weekend'] } }, ds))).toContain("TREATAS ( { TRUE () }, 'Calendar'[is_weekend] )");
    const days = run({ metrics: ['orders'], groupBy: ['weekday'], period: '2025' });
    expect(days.groupCount).toBe(7);
  });

  it('refunds are dated by return date', () => {
    expect(run({ metrics: ['refunds'], period: '2025' }).totals.refunds).toBe(226_402.3);
  });

  it('new customers count first orders in the period', () => {
    expect(run({ metrics: ['new_customers'], period: '2025' }).totals.new_customers).toBe(2_656);
  });
});

describe('query behaviour', () => {
  it('ratios are recomputed from totals, not averaged across groups', () => {
    const all = run({ metrics: ['revenue', 'gross_margin', 'gross_margin_pct'] }).totals;
    expect(all.gross_margin_pct).toBeCloseTo(all.gross_margin! / all.revenue!, 6);
  });

  it('compares with the previous year', () => {
    const r = run({ metrics: ['revenue'], period: '2025', compare: 'previous_year' });
    const y2024 = run({ metrics: ['revenue'], period: '2024' }).totals.revenue!;
    expect(r.comparedWith).toEqual({ from: '2024-01-01', to: '2024-12-31' });
    expect(r.totals.revenue_previous).toBe(y2024);
    expect(r.totals.revenue_change_pct).toBeCloseTo((r.totals.revenue! - y2024) / y2024, 5);
  });

  it('lines up grouped months with the same month last year', () => {
    const r = run({ metrics: ['revenue'], groupBy: ['month'], period: '2025-Q1', compare: 'previous_year' });
    const jan24 = run({ metrics: ['revenue'], period: '2024-01' }).totals.revenue;
    expect(r.rows[0]).toMatchObject({ month: '2025-01', revenue_previous: jan24 });
  });

  it('previous_period of a quarter or month is the whole quarter or month before', () => {
    const q3 = resolveQuery({ metrics: ['revenue'], period: '2025-Q3', compare: 'previous_period' }, ds);
    expect([q3.compareFrom, q3.compareTo]).toEqual(['2025-04-01', '2025-06-30']);
    expect(toDax(q3)).toContain("DATEADD ( 'Calendar'[date], -1, QUARTER )");
    const mar = resolveQuery({ metrics: ['revenue'], period: '2025-03', compare: 'previous_period' }, ds);
    expect([mar.compareFrom, mar.compareTo]).toEqual(['2025-02-01', '2025-02-28']);
    const q2 = run({ metrics: ['revenue'], period: '2025-Q2' }).totals.revenue;
    expect(run({ metrics: ['revenue'], period: '2025-Q3', compare: 'previous_period' }).totals.revenue_previous).toBe(q2);
  });

  it('previous_period of custom dates is the same number of days just before', () => {
    const r = resolveQuery({ metrics: ['revenue'], from: '2025-03-10', to: '2025-03-19', compare: 'previous_period' }, ds);
    expect([r.compareFrom, r.compareTo]).toEqual(['2025-02-28', '2025-03-09']);
  });

  it('filters are case-insensitive and echoed in their canonical form', () => {
    const r = run({ metrics: ['revenue'], filters: { channel: ['online'] } });
    expect(r.filters).toEqual({ channel: ['Online'] });
  });

  it('sorts, limits and reports truncation while totals cover everything', () => {
    const r = run({ metrics: ['revenue'], groupBy: ['product'], limit: 3 });
    expect(r.rows).toHaveLength(3);
    expect(r.truncated).toBe(true);
    expect(r.groupCount).toBe(36);
    expect(r.rows[0].revenue! >= r.rows[1].revenue!).toBe(true);
    expect(r.totals.revenue).toBe(12_546_617.24);
  });

  it('shifts 29 February like DAX does', () => {
    expect(shiftYears('2024-02-29', 1)).toBe('2025-02-28');
    expect(shiftYears('2025-03-01', -1)).toBe('2024-03-01');
    expect(shiftMonths('2025-05-31', -3)).toBe('2025-02-28');
    expect(shiftMonths('2025-06-30', -3, true)).toBe('2025-03-31');
  });
});

describe('refuses what it cannot answer', () => {
  const fails = (q: Query, message: RegExp) => expect(() => run(q)).toThrow(message);

  it('unknown metric, dimension or value', () => {
    fails({ metrics: ['marketing_spend'] }, /Unknown metric "marketing_spend"/);
    fails({ metrics: ['revenue'], groupBy: ['sales_rep'] }, /Unknown dimension/);
    fails({ metrics: ['revenue'], filters: { country: ['Brazil'] } }, /"Brazil" is not a country/);
  });

  it('periods outside the data', () => {
    fails({ metrics: ['revenue'], period: '2026' }, /no data/);
    fails({ metrics: ['revenue'], period: '2024', compare: 'previous_year' }, /nothing to compare/);
    fails({ metrics: ['revenue'], from: '2025-06-01', to: '2026-01-31' }, /partly covered/);
  });

  it('splits a metric does not support', () => {
    fails({ metrics: ['new_customers'], groupBy: ['category'] }, /cannot be split or filtered by category/);
    fails({ metrics: ['revenue'], groupBy: ['return_reason'] }, /cannot be split/);
  });

  it('throws QueryError, not a crash', () => {
    expect(() => run({ metrics: [] })).toThrow(QueryError);
  });
});

describe('DAX', () => {
  it('writes the same query for the Power BI model', () => {
    const dax = toDax(resolveQuery({ metrics: ['revenue', 'gross_margin_pct'], groupBy: ['category'], filters: { channel: ['Online'] }, period: '2025', compare: 'previous_year', limit: 3 }, ds));
    expect(dax).toBe(`EVALUATE
TOPN (
    3,
    SUMMARIZECOLUMNS (
        'Product'[category],
        KEEPFILTERS ( TREATAS ( { "Online" }, 'Channel'[channel] ) ),
        KEEPFILTERS ( DATESBETWEEN ( 'Calendar'[date], DATE ( 2025, 1, 1 ), DATE ( 2025, 12, 31 ) ) ),
        "Revenue", [Revenue],
        "Revenue (previous)", CALCULATE ( [Revenue], SAMEPERIODLASTYEAR ( 'Calendar'[date] ) ),
        "Gross Margin %", [Gross Margin %],
        "Gross Margin % (previous)", CALCULATE ( [Gross Margin %], SAMEPERIODLASTYEAR ( 'Calendar'[date] ) )
    ),
    [Revenue], DESC
)
ORDER BY [Revenue] DESC`);
  });

  it('orders by every column of a time dimension', () => {
    const dax = toDax(resolveQuery({ metrics: ['orders'], groupBy: ['quarter'] }, ds));
    expect(dax).toContain("ORDER BY 'Calendar'[year] ASC, 'Calendar'[quarter] ASC");
  });

  it('a total needs no TOPN', () => {
    expect(toDax(resolveQuery({ metrics: ['revenue'] }, ds))).toBe(`EVALUATE
SUMMARIZECOLUMNS (
    KEEPFILTERS ( DATESBETWEEN ( 'Calendar'[date], DATE ( 2024, 1, 1 ), DATE ( 2025, 12, 31 ) ) ),
    "Revenue", [Revenue]
)`);
  });
});
