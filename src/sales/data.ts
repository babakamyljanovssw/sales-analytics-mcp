import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The Gold star schema from the Fabric lakehouse (fabric-sales-analytics), exported as CSV.
 * Money is held in whole cents so totals add up exactly.
 */

export interface Product {
  key: number;
  sku: string;
  name: string;
  category: string;
  subcategory: string;
  priceBand: string;
}

export interface Customer {
  key: number;
  country: string;
  region: string;
  segment: string;
  firstOrderDate: string | null;
}

export interface Channel {
  key: number;
  name: string;
  type: string;
}

/** One order line from the Sales fact. */
export interface SaleLine {
  orderId: string;
  date: string;
  productKey: number;
  customerKey: number;
  channelKey: number;
  qty: number;
  grossCents: number;
  discountCents: number;
  netCents: number;
  cogsCents: number;
  marginCents: number;
}

/** One returned line from the Returns fact, dated by the return date. */
export interface ReturnLine {
  orderId: string;
  date: string;
  productKey: number;
  customerKey: number;
  channelKey: number;
  qty: number;
  reason: string;
  refundCents: number;
}

export interface Dataset {
  sales: SaleLine[];
  returns: ReturnLine[];
  products: Map<number, Product>;
  customers: Map<number, Customer>;
  channels: Map<number, Channel>;
  /** First and last day of the Calendar table. */
  from: string;
  to: string;
}

export const DEFAULT_DATA_DIR = new URL('../../data/', import.meta.url).pathname;

export function loadDataset(dir = DEFAULT_DATA_DIR): Dataset {
  const read = (name: string) => readCsv(join(dir, `${name}.csv`));

  const products = new Map<number, Product>();
  for (const r of read('Product')) {
    products.set(Number(r.product_key), {
      key: Number(r.product_key),
      sku: r.sku,
      name: r.product_name,
      category: r.category,
      subcategory: r.subcategory,
      priceBand: r.price_band
    });
  }

  const customers = new Map<number, Customer>();
  for (const r of read('Customer')) {
    customers.set(Number(r.customer_key), {
      key: Number(r.customer_key),
      country: r.country,
      region: r.region,
      segment: r.segment,
      firstOrderDate: r.first_order_date || null
    });
  }

  const channels = new Map<number, Channel>();
  for (const r of read('Channel')) {
    channels.set(Number(r.channel_key), { key: Number(r.channel_key), name: r.channel, type: r.channel_type });
  }

  const sales: SaleLine[] = read('Sales').map(r => ({
    orderId: r.order_id,
    date: r.order_date,
    productKey: Number(r.product_key),
    customerKey: Number(r.customer_key),
    channelKey: Number(r.channel_key),
    qty: Number(r.qty),
    grossCents: cents(r.gross_amount),
    discountCents: cents(r.discount_amount),
    netCents: cents(r.net_revenue),
    cogsCents: cents(r.cogs),
    marginCents: cents(r.gross_margin)
  }));

  const returns: ReturnLine[] = read('Returns').map(r => ({
    orderId: r.order_id,
    date: r.return_date,
    productKey: Number(r.product_key),
    customerKey: Number(r.customer_key),
    channelKey: Number(r.channel_key),
    qty: Number(r.qty),
    reason: r.reason,
    refundCents: cents(r.refund_amount)
  }));

  const dates = read('Calendar').map(r => r.date).sort();
  return { sales, returns, products, customers, channels, from: dates[0], to: dates[dates.length - 1] };
}

function cents(value: string): number {
  return Math.round(Number(value) * 100);
}

/** The Gold exports have no quoted fields, so a plain split is enough. */
function readCsv(path: string): Record<string, string>[] {
  const [header, ...lines] = readFileSync(path, 'utf8').trim().split(/\r?\n/);
  const cols = header.split(',');
  return lines.map(line => {
    const cells = line.split(',');
    if (cells.length !== cols.length) throw new Error(`${path}: expected ${cols.length} columns, got ${cells.length}: ${line}`);
    return Object.fromEntries(cols.map((c, i) => [c, cells[i]]));
  });
}
