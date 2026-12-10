import { loadDataset, type Dataset } from '../src/sales/data.js';

let cached: Dataset | undefined;

/** The real Gold tables, loaded once per test file. */
export function dataset(): Dataset {
  return (cached ??= loadDataset());
}
