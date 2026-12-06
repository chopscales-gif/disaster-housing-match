import { describe, expect, it } from 'vitest';
import { assign, FORBIDDEN } from '../../../src/matching/assignment.js';
import { assignBeforeNarrowing } from './assignment-before-narrowing.js';

function problem(matrix: number[][]) {
  const rows = matrix.length;
  const cols = rows === 0 ? 0 : matrix[0]!.length;
  return { rows, cols, costs: Int32Array.from(matrix.flat()) };
}

function totalCost(matrix: number[][], assignment: Int32Array): number {
  let total = 0;
  assignment.forEach((c, r) => {
    if (c !== -1) total += matrix[r]![c]!;
  });
  return total;
}

/**
 * Independent reference: tries every possible assignment. Best is the one whose
 * placed rows come first under strict priority, then the lowest total cost.
 */
function bruteForce(matrix: number[][]): { placed: boolean[]; cost: number } {
  const rows = matrix.length;
  const cols = rows === 0 ? 0 : matrix[0]!.length;
  let best: { placed: boolean[]; cost: number } | null = null;
  const current = new Array<number>(rows).fill(-1);
  const taken = new Array<boolean>(cols).fill(false);

  const better = (placed: boolean[], cost: number): boolean => {
    if (best === null) return true;
    for (let r = 0; r < rows; r++) {
      if (placed[r] !== best.placed[r]) return placed[r]!;
    }
    return cost < best.cost;
  };

  const walk = (r: number): void => {
    if (r === rows) {
      const placed = current.map((c) => c !== -1);
      const cost = current.reduce((sum, c, row) => (c === -1 ? sum : sum + matrix[row]![c]!), 0);
      if (better(placed, cost)) best = { placed, cost };
      return;
    }
    current[r] = -1;
    walk(r + 1);
    for (let c = 0; c < cols; c++) {
      if (taken[c] || matrix[r]![c] === FORBIDDEN) continue;
      taken[c] = true;
      current[r] = c;
      walk(r + 1);
      taken[c] = false;
    }
    current[r] = -1;
  };
  walk(0);
  return best!;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('assign', () => {
  it('handles empty problems', () => {
    expect([...assign({ rows: 0, cols: 0, costs: new Int32Array(0) })]).toEqual([]);
    expect([...assign({ rows: 2, cols: 0, costs: new Int32Array(0) })]).toEqual([-1, -1]);
  });

  it('picks the lowest total cost, not each row\'s nearest column', () => {
    const matrix = [
      [1, 2],
      [1, 100],
    ];
    expect([...assign(problem(matrix))]).toEqual([1, 0]);
  });

  it('never uses a forbidden pairing', () => {
    const matrix = [
      [FORBIDDEN, 5],
      [FORBIDDEN, 1],
    ];
    expect([...assign(problem(matrix))]).toEqual([1, -1]);
  });

  it('places the higher-priority row when only one can be placed', () => {
    const matrix = [[900], [1]];
    expect([...assign(problem(matrix))]).toEqual([0, -1]);
  });

  it('moves a higher-priority row to another column so a lower one can also be placed', () => {
    const matrix = [
      [1, 50],
      [1, FORBIDDEN],
    ];
    expect([...assign(problem(matrix))]).toEqual([1, 0]);
  });

  it('does not place a lower-priority row at the expense of a higher one', () => {
    // Row 0 can only use column 0. Rows 1 and 2 compete for what is left.
    const matrix = [
      [5, FORBIDDEN],
      [1, FORBIDDEN],
      [1, 1],
    ];
    expect([...assign(problem(matrix))]).toEqual([0, -1, 1]);
  });

  it('rejects malformed input', () => {
    expect(() => assign({ rows: 2, cols: 2, costs: new Int32Array(3) })).toThrow();
    expect(() => assign({ rows: 1, cols: 1, costs: Int32Array.from([-7]) })).toThrow();
  });

  it('matches an exhaustive search on 2,000 random problems', () => {
    const rand = mulberry32(20261121);
    for (let trial = 0; trial < 2000; trial++) {
      const rows = Math.floor(rand() * 6);
      const cols = Math.floor(rand() * 6);
      const density = rand();
      const matrix = Array.from({ length: rows }, () =>
        Array.from({ length: cols }, () => (rand() < density ? Math.floor(rand() * 20) : FORBIDDEN)),
      );
      const result = assign(problem(matrix));
      const expected = bruteForce(matrix);

      const usedCols = [...result].filter((c) => c !== -1);
      expect(new Set(usedCols).size, 'a column is used at most once').toBe(usedCols.length);
      result.forEach((c, r) => {
        if (c !== -1) expect(matrix[r]![c], 'no forbidden pairing').not.toBe(FORBIDDEN);
      });
      expect([...result].map((c) => c !== -1), `placed set, trial ${trial}`).toEqual(expected.placed);
      expect(totalCost(matrix, result), `total cost, trial ${trial}`).toBe(expected.cost);
    }
  });

  it('chooses exactly the columns it chose before step 2 was narrowed, ties included, on 3,000 random problems', () => {
    const rand = mulberry32(20261124);
    for (let trial = 0; trial < 3000; trial++) {
      const rows = 1 + Math.floor(rand() * 40);
      const cols = 1 + Math.floor(rand() * 40);
      // Many columns no row may take, and costs from a handful of values, so ties are everywhere.
      const deadCol = Array.from({ length: cols }, () => rand() < 0.5);
      const density = rand();
      const spread = trial % 3 === 0 ? 1_000_000 : 4;
      const costs = new Int32Array(rows * cols);
      for (let i = 0; i < costs.length; i++) {
        costs[i] = !deadCol[i % cols] && rand() < density ? Math.floor(rand() * spread) : FORBIDDEN;
      }
      const p = { rows, cols, costs };
      expect([...assign(p)], `trial ${trial}`).toEqual([...assignBeforeNarrowing(p)]);
    }
  });

  it('gives the same answer every time', () => {
    const matrix = [
      [3, 3, 3],
      [3, 3, 3],
      [3, 3, 3],
    ];
    const first = [...assign(problem(matrix))];
    for (let i = 0; i < 5; i++) expect([...assign(problem(matrix))]).toEqual(first);
  });
});
