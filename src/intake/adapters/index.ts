import type { SourceAdapter } from './adapter.js';
import { landlordEntryAdapter } from './landlord-entry.js';
import { managerSyncAdapter } from './manager-sync.js';
import { reconciliationAdapter } from './reconciliation.js';
import { resoAdapter } from './reso.js';

const ADAPTERS: readonly SourceAdapter[] = [landlordEntryAdapter, managerSyncAdapter, resoAdapter, reconciliationAdapter];

/** The adapter that reads records stored under this format name, if we still have one. */
export function adapterForFormat(format: string): SourceAdapter | null {
  return ADAPTERS.find((a) => a.format === format) ?? null;
}
