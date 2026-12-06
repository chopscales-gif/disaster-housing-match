import { deriveMaster, orderedOrigins } from '../registry/master.js';
import type { DisasterSession } from '../registry/repository.js';
import { addressKey } from './address.js';
import type { Address } from './canonical.js';
import { loadHeldUnit, loadLinks } from './store.js';
import { describeChange, diffMaster } from './updates.js';

/** A unit that does not say what its links say. */
export interface LinkMismatch {
  unitId: string;
  status: string;
  /** Each difference in plain words, the unit's value first. */
  differences: string[];
}

export interface LinksCheck {
  units: number;
  /** Units nothing can be said about: every source has said "gone", or none had its values kept. */
  silent: number;
  mismatches: LinkMismatch[];
  /**
   * Links filed under an address other than the one their own source states.
   * A unit is found for a new record through these keys, so one that is wrong
   * hides the unit from records it should be compared with.
   */
  misfiled: { unitId: string; sourceRef: string; filedUnder: string | null; states: string }[];
}

/**
 * Checks the rule that the same links always give the same unit: works every
 * unit of the disaster out again from its links and reports each one whose
 * stored values, or record of where they came from, differ. Changes nothing.
 *
 * An available or paused unit should never differ. One that is held, leased
 * or withdrawn keeps the values it had when a record that would have changed it
 * was sent to review, so a difference there is something waiting for a person,
 * not a fault.
 *
 * The rent limit and program fit are not compared: they are worked out from
 * rent data and review decisions, not from the links.
 *
 * Also checks that every link is filed under the address its source states.
 */
export async function checkUnitsAgainstLinks(s: DisasterSession): Promise<LinksCheck> {
  const ids = await s.client.query<{ id: string }>('SELECT id FROM units ORDER BY id');
  const out: LinksCheck = { units: ids.rows.length, silent: 0, mismatches: [], misfiled: [] };
  for (const { id } of ids.rows) {
    const unit = await loadHeldUnit(s, id);
    const master = deriveMaster(await loadLinks(s, id), unit);
    if (!master) {
      out.silent += 1;
      continue;
    }
    const differences = diffMaster(unit, master, unit)
      .filter((c) => c.field !== 'rentApprovalGranted')
      .map(describeChange);
    if (JSON.stringify(orderedOrigins(unit.origins)) !== JSON.stringify(orderedOrigins(master.origins))) differences.push('the record of where its values came from');
    if (differences.length > 0) out.mismatches.push({ unitId: id, status: unit.status, differences });
  }
  const links = await s.client.query<{ unit_id: string; source_ref: string; address_key: string | null; address: Address }>(
    `SELECT unit_id, source_ref, address_key, stated -> 'address' AS address FROM unit_sources
      WHERE jsonb_typeof(stated -> 'address') = 'object' ORDER BY unit_id, source_ref`,
  );
  for (const l of links.rows) {
    const states = addressKey(l.address);
    if (l.address_key !== states) out.misfiled.push({ unitId: l.unit_id, sourceRef: l.source_ref, filedUnder: l.address_key, states });
  }
  return out;
}
