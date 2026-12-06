/**
 * Assigns rows (households, already sorted highest priority first) to columns
 * (units) in two steps.
 *
 * Step 1 decides WHO is placed. Rows are taken in priority order and a row is
 * placed whenever that is possible without un-placing a row ahead of it. Rows
 * already placed may be moved to a different column to make room. The result is
 * the best possible set under strict priority: no other assignment places a
 * higher-priority row that this one leaves out without leaving out a row above it.
 *
 * Step 2 decides WHERE. Among every way of placing exactly that set of rows, it
 * picks the one with the lowest total cost (Hungarian method). It looks only
 * at the columns at least one placed row may take. The method never chooses
 * any other column, so leaving them out changes no result, and the time it
 * saves grows with every unit nobody can be offered.
 *
 * Both steps are deterministic for a given input order.
 */

/** Marks a row and column that may not be paired. */
export const FORBIDDEN = -1;

/** Larger than any real total cost, small enough that sums stay exact in a double. */
const BIG = 1e12;
const MAX_COST = 1e8;

export interface AssignmentProblem {
  rows: number;
  cols: number;
  /** Row-major costs, length rows * cols. Whole numbers from 0 to 1e8, or FORBIDDEN. */
  costs: Int32Array;
}

/** For each row, the assigned column, or -1 if the row is not placed. */
export function assign(problem: AssignmentProblem): Int32Array {
  const { rows, cols, costs } = problem;
  if (costs.length !== rows * cols) throw new Error('costs must have length rows * cols');
  for (const c of costs) {
    if (c !== FORBIDDEN && (c < 0 || c > MAX_COST)) throw new Error(`cost out of range: ${c}`);
  }

  const placed = choosePlacedRows(rows, cols, costs);
  const placedRows: number[] = [];
  for (let r = 0; r < rows; r++) if (placed[r] !== -1) placedRows.push(r);

  const result = new Int32Array(rows).fill(-1);
  if (placedRows.length === 0) return result;

  // The columns some placed row may take, in their order, and the placed rows' costs for those alone.
  const usable: number[] = [];
  for (let c = 0; c < cols; c++) {
    if (placedRows.some((r) => costs[r * cols + c] !== FORBIDDEN)) usable.push(c);
  }
  const narrowed = new Int32Array(placedRows.length * usable.length);
  placedRows.forEach((r, i) => {
    usable.forEach((c, k) => {
      narrowed[i * usable.length + k] = costs[r * cols + c]!;
    });
  });
  const columnOf = minimumCostPlacement(placedRows.map((_, i) => i), usable.length, narrowed);
  placedRows.forEach((r, i) => {
    result[r] = usable[columnOf[i]!]!;
  });
  return result;
}

/** Step 1: priority-ordered augmenting paths. Returns a column per row, or -1. */
function choosePlacedRows(rows: number, cols: number, costs: Int32Array): Int32Array {
  const allowed: number[][] = [];
  for (let r = 0; r < rows; r++) {
    const list: number[] = [];
    for (let c = 0; c < cols; c++) if (costs[r * cols + c] !== FORBIDDEN) list.push(c);
    allowed.push(list);
  }

  const rowOfCol = new Int32Array(cols).fill(-1);
  const colOfRow = new Int32Array(rows).fill(-1);
  const seen = new Int32Array(cols).fill(-1);
  // A column a failed search visited. Every such column is taken, and every
  // row holding one may take only columns of the same kind, so no later
  // search can get through it. Skipping it gives each later search the same
  // path it would have found, sooner.
  const dead = new Uint8Array(cols);
  const visited: number[] = [];

  const tryPlace = (r: number, stamp: number): boolean => {
    for (const c of allowed[r]!) {
      if (seen[c] === stamp || dead[c]) continue;
      seen[c] = stamp;
      visited.push(c);
      const holder = rowOfCol[c]!;
      if (holder === -1 || tryPlace(holder, stamp)) {
        rowOfCol[c] = r;
        colOfRow[r] = c;
        return true;
      }
    }
    return false;
  };

  for (let r = 0; r < rows; r++) {
    visited.length = 0;
    if (!tryPlace(r, r)) for (const c of visited) dead[c] = 1;
  }
  return colOfRow;
}

/** Step 2: Hungarian method over the placed rows. Returns a column per placed row. */
function minimumCostPlacement(placedRows: readonly number[], cols: number, costs: Int32Array): Int32Array {
  const n = placedRows.length;
  const m = cols;
  const cost = (i: number, j: number): number => {
    const c = costs[placedRows[i - 1]! * cols + (j - 1)]!;
    return c === FORBIDDEN ? BIG : c;
  };

  // 1-indexed potentials; index 0 is a sentinel.
  const u = new Float64Array(n + 1);
  const v = new Float64Array(m + 1);
  const rowAtCol = new Int32Array(m + 1);
  const way = new Int32Array(m + 1);
  const minv = new Float64Array(m + 1);
  const used = new Uint8Array(m + 1);

  for (let i = 1; i <= n; i++) {
    rowAtCol[0] = i;
    let j0 = 0;
    minv.fill(Infinity);
    used.fill(0);
    do {
      used[j0] = 1;
      const i0 = rowAtCol[j0]!;
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= m; j++) {
        if (used[j]) continue;
        const cur = cost(i0, j) - u[i0]! - v[j]!;
        if (cur < minv[j]!) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j]! < delta) {
          delta = minv[j]!;
          j1 = j;
        }
      }
      for (let j = 0; j <= m; j++) {
        if (used[j]) {
          u[rowAtCol[j]!]! += delta;
          v[j]! -= delta;
        } else {
          minv[j]! -= delta;
        }
      }
      j0 = j1;
    } while (rowAtCol[j0] !== 0);
    do {
      const j1 = way[j0]!;
      rowAtCol[j0] = rowAtCol[j1]!;
      j0 = j1;
    } while (j0 !== 0);
  }

  const columnOf = new Int32Array(n).fill(-1);
  for (let j = 1; j <= m; j++) {
    const i = rowAtCol[j]!;
    if (i !== 0) columnOf[i - 1] = j - 1;
  }
  for (let i = 0; i < n; i++) {
    const c = columnOf[i]!;
    if (c === -1 || costs[placedRows[i]! * cols + c] === FORBIDDEN) {
      throw new Error('assignment invariant violated: a placed row lost its allowed column');
    }
  }
  return columnOf;
}
