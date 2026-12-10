import type { ResolvedQuery } from './model.js';

/**
 * The DAX query that returns the same numbers from the Power BI semantic model. Every answer
 * carries it, so an analyst can paste it into DAX query view (or send it to the Power BI
 * executeQueries REST API) and check the figure against the dashboard.
 */
export function toDax(r: ResolvedQuery): string {
  const args: string[] = [];

  for (const d of r.groupBy) args.push(...d.dax);

  for (const f of r.filters) {
    const values = f.values.map(v => f.dim.daxValue?.(v) ?? `"${v.replace(/"/g, '""')}"`).join(', ');
    args.push(`KEEPFILTERS ( TREATAS ( { ${values} }, ${f.dim.dax[0]} ) )`);
  }
  args.push(`KEEPFILTERS ( DATESBETWEEN ( 'Calendar'[date], ${date(r.from)}, ${date(r.to)} ) )`);

  for (const m of r.metrics) {
    args.push(`"${m.name}", [${m.name}]`);
    if (r.compare !== 'none') args.push(`"${m.name} (previous)", CALCULATE ( [${m.name}], ${shift(r)} )`);
  }

  let table = `SUMMARIZECOLUMNS (\n    ${args.join(',\n    ')}\n)`;
  if (!r.groupBy.length) return `EVALUATE\n${table}`;

  const dir = r.order === 'asc' ? 'ASC' : 'DESC';
  const sortBy = sortColumns(r).map(c => `${c}, ${dir}`);
  table = `TOPN (\n    ${r.limit},\n    ${indent(table)},\n    ${sortBy.join(',\n    ')}\n)`;
  return `EVALUATE\n${table}\nORDER BY ${sortColumns(r).map(c => `${c} ${dir}`).join(', ')}`;
}

function shift(r: ResolvedQuery): string {
  if (r.compare === 'previous_year') return "SAMEPERIODLASTYEAR ( 'Calendar'[date] )";
  const shift = r.shift!;
  if ('days' in shift) return `DATEADD ( 'Calendar'[date], -${shift.days}, DAY )`;
  return shift.months === 3 ? "DATEADD ( 'Calendar'[date], -1, QUARTER )" : `DATEADD ( 'Calendar'[date], -${shift.months}, MONTH )`;
}

function sortColumns(r: ResolvedQuery): string[] {
  const metric = r.metrics.find(m => m.key === r.sortBy);
  if (metric) return [`[${metric.name}]`];
  return r.groupBy.find(d => d.key === r.sortBy)!.dax;
}

function date(d: string): string {
  const [y, m, day] = d.split('-').map(Number);
  return `DATE ( ${y}, ${m}, ${day} )`;
}

const indent = (s: string) => s.replace(/\n/g, '\n    ');

