import { landlordEntryAdapter } from './landlord-entry.js';
import type { SourceAdapter } from './adapter.js';

/**
 * A unit sent by a manager's software through the manager API (src/manager).
 * The record is the same shape as an owner's entry (landlord-entry.ts): our
 * own format, so a manager's software and the owner screen describe a unit
 * the same way. It is stored under its own format name, so every record shows
 * which route it came by. The accessibility answers are the manager's word,
 * as an owner's are.
 */
export const managerSyncAdapter: SourceAdapter = {
  format: 'manager-sync-v1',
  parse: (payload) => landlordEntryAdapter.parse(payload),
};
