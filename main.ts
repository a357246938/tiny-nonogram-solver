// tiny-nonogram-solver: a deterministic nonogram solver for make.fun.
//
// Reads every /input/<id>/puzzle.txt and writes /output/<id>/solution.txt.
// Method: exact line solving (forward/backward dynamic programming over each
// row and column, iterated to a fixed point), then full probing (every
// unknown cell tried both ways, contradictions ruled out, agreed cells
// kept), then depth-first search branching on single cells of the most
// constrained line. A per-puzzle work cap keeps one hard puzzle from
// starving the rest of the set.
// The search budget is counted in work units (line solves and placement
// enumerations), never in wall-clock time, so two runs always produce the
// same bytes. No clock, no randomness, no environment reads beyond the
// input/output directory overrides the harness documents.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const U = 0; // unknown
const F = 1; // filled
const E = 2; // empty

// Total work allowed for the whole set of 10 puzzles, and the cap for any
// single puzzle (so one hard puzzle cannot starve the rest). One unit is
// roughly one line solve; placement enumerations add their placement count.
// Tuned so the practice set finishes well inside the 60 s wall budget
// on one CPU while leaving headroom for a harder drawn set.
const WORK_LIMIT = 500000;
let work = 0;
let exhausted = false;
// Absolute work value this puzzle may spend up to; set per puzzle.
let puzzleLimit = Infinity;
let puzzleExhausted = false;
let dfsNodes = 0;
let dfsDepth = 0;
let dfsMaxDepth = 0;

function parseClue(text) {
  const s = text.trim();
  if (s === '0' || s === '') return [];
  return s.split(/\s+/).map(Number);
}

function parsePuzzle(text) {
  const lines = text.trim().split('\n');
  const [W, H] = lines[0].trim().split(/\s+/).map(Number);
  const rows = [];
  const cols = [];
  for (let y = 0; y < H; y++) rows.push(parseClue(lines[1 + y]));
  for (let x = 0; x < W; x++) cols.push(parseClue(lines[1 + H + x]));
  return { W, H, rows, cols };
}

/**
 * Solve one line exactly: `line` holds U/F/E per cell, `clue` the block
 * lengths. Writes into `out` the value of every cell all feasible
 * placements agree on (U where they disagree). Returns false when no
 * placement fits the known cells (contradiction).
 */
// Scratch buffers reused by every solveLine call: line solving is never
// re-entrant, so sharing them avoids per-call allocation churn.
let scratchEmpty = new Int32Array(256);
let scratchFill = new Int32Array(256);
let scratchFwd = new Uint8Array(64 * 256);
let scratchBwd = new Uint8Array(64 * 256);
let scratchCanEmpty = new Uint8Array(256);
let scratchFillMark = new Int32Array(257);

function solveLine(line, clue, out) {
  const L = line.length;
  const k = clue.length;
  if (L + 1 > scratchEmpty.length) {
    const n = L + 256;
    scratchEmpty = new Int32Array(n);
    scratchFill = new Int32Array(n);
    scratchCanEmpty = new Uint8Array(n);
    scratchFillMark = new Int32Array(n + 1);
  }
  const needFwd = (k + 1) * (L + 1);
  const needBwd = (k + 1) * (L + 2);
  if (needFwd > scratchFwd.length || needBwd > scratchBwd.length) {
    const n = Math.max(needFwd, needBwd) + 256;
    scratchFwd = new Uint8Array(n);
    scratchBwd = new Uint8Array(n);
  }
  const emptyPref = scratchEmpty;
  const fillPref = scratchFill;
  // The shared buffers keep values from earlier calls: reset every slot
  // the DP below does not write itself (prefix starts, fwd column 0,
  // bwd column L, and the can-empty flags).
  emptyPref[0] = 0;
  fillPref[0] = 0;
  for (let j = 1; j <= k; j++) scratchFwd[j * (L + 1)] = 0;
  for (let j = 0; j < k; j++) scratchBwd[j * (L + 2) + L] = 0;
  scratchCanEmpty.fill(0, 0, L);
  for (let i = 0; i < L; i++) {
    emptyPref[i + 1] = emptyPref[i] + (line[i] === E ? 1 : 0);
    fillPref[i + 1] = fillPref[i] + (line[i] === F ? 1 : 0);
  }
  const noEmpty = (a, b) => emptyPref[b] - emptyPref[a] === 0;
  const noFill = (a, b) => fillPref[b] - fillPref[a] === 0;

  // fwd[j * (L+1) + i]: blocks 0..j-1 fit inside [0, i).
  const W1 = L + 1;
  const fwd = scratchFwd;
  for (let i = 0; i <= L; i++) fwd[i] = noFill(0, i) ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    const base = j * W1;
    const prev = (j - 1) * W1;
    for (let i = 1; i <= L; i++) {
      let ok = 0;
      // Cell i-1 left empty, blocks 0..j-1 already inside [0, i-1).
      if (fwd[base + i - 1] && line[i - 1] !== F) ok = 1;
      if (!ok) {
        // Block j-1 ends at i, so it occupies [i-len, i).
        const s = i - len;
        if (s >= 0 && noEmpty(s, i)) {
          if (j === 1) ok = fwd[s] ? 1 : 0;
          else if (s >= 1 && line[s - 1] !== F && fwd[prev + s - 1]) ok = 1;
        }
      }
      fwd[base + i] = ok;
    }
  }
  if (!fwd[k * W1 + L]) return false;

  // bwd[j * (L+2) + i]: blocks j..k-1 fit inside [i, L).
  const W2 = L + 2;
  const bwd = scratchBwd;
  for (let i = 0; i <= L; i++) bwd[k * W2 + i] = noFill(i, L) ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j];
    const base = j * W2;
    const next = (j + 1) * W2;
    for (let i = L - 1; i >= 0; i--) {
      let ok = 0;
      // Cell i left empty, blocks j..k-1 inside [i+1, L).
      if (line[i] !== F && bwd[base + i + 1]) ok = 1;
      if (!ok) {
        // Block j starts at i, occupying [i, i+len).
        const e = i + len;
        if (e <= L && noEmpty(i, e)) {
          if (j === k - 1) ok = bwd[k * W2 + e] ? 1 : 0;
          else if (e < L && line[e] !== F && bwd[next + e + 1]) ok = 1;
        }
      }
      bwd[base + i] = ok;
    }
  }

  // A cell may stay empty when some split of the blocks leaves it out.
  const canEmpty = scratchCanEmpty;
  for (let c = 0; c < L; c++) {
    if (line[c] === F) continue;
    for (let j = 0; j <= k; j++) {
      if (fwd[j * W1 + c] && bwd[j * W2 + c + 1]) {
        canEmpty[c] = 1;
        break;
      }
    }
  }
  // Mark every cell some feasible placement of a block covers.
  const fillMark = scratchFillMark;
  fillMark.fill(0, 0, L + 1);
  for (let j = 0; j < k; j++) {
    const len = clue[j];
    for (let s = 0; s + len <= L; s++) {
      if (!noEmpty(s, s + len)) continue;
      const left =
        j === 0 ? (fwd[s] ? 1 : 0) : s >= 1 && line[s - 1] !== F && fwd[j * W1 + s - 1] ? 1 : 0;
      if (!left) continue;
      const e = s + len;
      const right =
        j === k - 1
          ? bwd[k * W2 + e]
            ? 1
            : 0
          : e < L && line[e] !== F && bwd[(j + 1) * W2 + e + 1]
            ? 1
            : 0;
      if (!right) continue;
      fillMark[s]++;
      fillMark[e]--;
    }
  }
  let run = 0;
  for (let c = 0; c < L; c++) {
    run += fillMark[c];
    const mustFill = run > 0;
    const mayEmpty = canEmpty[c] === 1;
    if (!mustFill && !mayEmpty) return false;
    out[c] = mustFill && mayEmpty ? U : mustFill ? F : E;
  }
  return true;
}

/**
 * Line solving to a fixed point over the dirty lines only.
 * Returns 'solved' | 'stuck' | 'contradiction' | 'budget'.
 */
let propRowBuf = new Int8Array(256);
let propRowOut = new Int8Array(256);
let propColBuf = new Int8Array(256);
let propColOut = new Int8Array(256);
// Cells the most recent propagate call settled (each at most once).
let propChangedCells = new Int32Array(8192);
let propChangedCount = 0;

function propagate(puz, grid, rowDirty, colDirty) {
  const { W, H, rows, cols } = puz;
  propChangedCount = 0;
  if (W > propRowBuf.length) {
    propRowBuf = new Int8Array(W + 64);
    propRowOut = new Int8Array(W + 64);
  }
  if (H > propColBuf.length) {
    propColBuf = new Int8Array(H + 64);
    propColOut = new Int8Array(H + 64);
  }
  const rowBuf = propRowBuf;
  const rowOut = propRowOut;
  const colBuf = propColBuf;
  const colOut = propColOut;
  for (;;) {
    let changed = false;
    for (let y = 0; y < H; y++) {
      if (!rowDirty[y]) continue;
      rowDirty[y] = 0;
      let unk = 0;
      for (let x = 0; x < W; x++) {
        const v = grid[y * W + x];
        rowBuf[x] = v;
        if (v === U) unk++;
      }
      if (!unk) continue;
      if (++work > WORK_LIMIT) {
        exhausted = true;
        return 'budget';
      }
      if (work > puzzleLimit) {
        puzzleExhausted = true;
        return 'budget';
      }
      if (!solveLine(rowBuf.subarray(0, W), rows[y], rowOut.subarray(0, W))) return 'contradiction';
      for (let x = 0; x < W; x++) {
        if (rowOut[x] !== rowBuf[x]) {
          grid[y * W + x] = rowOut[x];
          if (propChangedCount >= propChangedCells.length) {
            const bigger = new Int32Array(propChangedCells.length * 2);
            bigger.set(propChangedCells);
            propChangedCells = bigger;
          }
          propChangedCells[propChangedCount++] = y * W + x;
          colDirty[x] = 1;
          changed = true;
        }
      }
    }
    for (let x = 0; x < W; x++) {
      if (!colDirty[x]) continue;
      colDirty[x] = 0;
      let unk = 0;
      for (let y = 0; y < H; y++) {
        const v = grid[y * W + x];
        colBuf[y] = v;
        if (v === U) unk++;
      }
      if (!unk) continue;
      if (++work > WORK_LIMIT) {
        exhausted = true;
        return 'budget';
      }
      if (work > puzzleLimit) {
        puzzleExhausted = true;
        return 'budget';
      }
      if (!solveLine(colBuf.subarray(0, H), cols[x], colOut.subarray(0, H))) return 'contradiction';
      for (let y = 0; y < H; y++) {
        if (colOut[y] !== colBuf[y]) {
          grid[y * W + x] = colOut[y];
          if (propChangedCount >= propChangedCells.length) {
            const bigger = new Int32Array(propChangedCells.length * 2);
            bigger.set(propChangedCells);
            propChangedCells = bigger;
          }
          propChangedCells[propChangedCount++] = y * W + x;
          rowDirty[y] = 1;
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  for (let i = 0; i < grid.length; i++) if (grid[i] === U) return 'stuck';
  // No unknown cell left, but a line filled in by perpendicular solves was
  // never checked against its own clue: verify the whole grid.
  return verifyGrid(puz, grid) ? 'solved' : 'contradiction';
}

// Whether a full grid satisfies every row and column clue.
function verifyGrid(puz, grid) {
  const { W, H, rows, cols } = puz;
  for (let y = 0; y < H; y++) {
    if (!lineMatches(grid, y * W, 1, W, rows[y])) return false;
  }
  for (let x = 0; x < W; x++) {
    if (!lineMatches(grid, x, W, H, cols[x])) return false;
  }
  return true;
}

// Whether the cells grid[start + i*step] (i = 0..len-1) have the given clue.
function lineMatches(grid, start, step, len, clue) {
  let bi = 0;
  let run = 0;
  for (let i = 0; i < len; i++) {
    if (grid[start + i * step] === F) {
      run++;
    } else {
      if (run > 0) {
        if (bi >= clue.length || clue[bi] !== run) return false;
        bi++;
        run = 0;
      }
    }
  }
  if (run > 0) {
    if (bi >= clue.length || clue[bi] !== run) return false;
    bi++;
  }
  return bi === clue.length;
}

// One trial: copy the grid, set one cell, propagate from that cell's
// row and column only. Returns the trial grid, its status, and whether
// propagation settled any cell beyond the trial cell itself.
function trial(puz, grid, cell, value) {
  const { W, H } = puz;
  const g = grid.slice();
  g[cell] = value;
  const rd = new Uint8Array(H);
  const cd = new Uint8Array(W);
  rd[(cell / W) | 0] = 1;
  cd[cell % W] = 1;
  const status = propagate(puz, g, rd, cd);
  // Snapshot the cells this trial settled (the list is overwritten by the
  // next propagate call). The trial cell itself was set before propagate.
  const changed = propChangedCount > 0;
  const cells = propChangedCells.slice(0, propChangedCount);
  return { status, grid: g, changed, cells };
}

/**
 * Probing: line solving, then every unknown cell tried both ways, one full
 * pass at a time. A value that contradicts is ruled out (the other trial's
 * propagated grid is adopted); cells both trials agree on are set. Passes
 * repeat until a full pass moves nothing. Returns the propagate status
 * ('solved' | 'stuck' | 'contradiction' | 'budget').
 */
function probe(puz, grid) {
  const { W, H } = puz;
  for (;;) {
    const rd = new Uint8Array(H).fill(1);
    const cd = new Uint8Array(W).fill(1);
    const st = propagate(puz, grid, rd, cd);
    if (st !== 'stuck') return st;
    if (exhausted) return 'budget';
    let moved = false;
    for (let cell = 0; cell < grid.length; cell++) {
      if (grid[cell] !== U) continue;
      const a = trial(puz, grid, cell, F);
      if (a.status === 'budget') return 'budget';
      if (a.status === 'solved') {
        grid.set(a.grid);
        return 'solved';
      }
      const b = trial(puz, grid, cell, E);
      if (b.status === 'budget') return 'budget';
      if (b.status === 'solved' && a.status === 'contradiction') {
        grid.set(b.grid);
        return 'solved';
      }
      if (a.status === 'contradiction' && b.status === 'contradiction') return 'contradiction';
      if (a.status === 'contradiction') {
        grid.set(b.grid);
        moved = true;
      } else if (b.status === 'contradiction') {
        grid.set(a.grid);
        moved = true;
      } else if (a.changed || b.changed) {
        // Only when a trial settled new cells can the two trials agree
        // on anything the grid does not already hold, and any such cell
        // must be one trial a settled, so scan only those.
        let changed = false;
        for (const i of a.cells) {
          if (grid[i] === U && b.grid[i] === a.grid[i]) {
            grid[i] = a.grid[i];
            changed = true;
          }
        }
        if (changed) {
          moved = true;
          const s = propagate(puz, grid, new Uint8Array(H).fill(1), new Uint8Array(W).fill(1));
          if (s !== 'stuck') return s;
        }
      }
    }
    if (!moved) return 'stuck';
  }
}

// The unknown cell to branch on: the first unknown cell of the line with
// the fewest unknown cells.
function branchCell(puz, grid) {
  const { W, H } = puz;
  let best = -1;
  let bestCount = Infinity;
  for (let y = 0; y < H; y++) {
    let n = 0;
    let first = -1;
    for (let x = 0; x < W; x++) {
      if (grid[y * W + x] === U) {
        n++;
        if (first < 0) first = y * W + x;
      }
    }
    if (n > 0 && n < bestCount) {
      bestCount = n;
      best = first;
    }
  }
  for (let x = 0; x < W; x++) {
    let n = 0;
    let first = -1;
    for (let y = 0; y < H; y++) {
      if (grid[y * W + x] === U) {
        n++;
        if (first < 0) first = y * W + x;
      }
    }
    if (n > 0 && n < bestCount) {
      bestCount = n;
      best = first;
    }
  }
  return best;
}

function dfs(puz, grid) {
  dfsNodes++;
  dfsDepth++;
  if (dfsDepth > dfsMaxDepth) dfsMaxDepth = dfsDepth;
  const st = probe(puz, grid);
  if (st === 'solved') {
    dfsDepth--;
    return grid;
  }
  if (st !== 'stuck') {
    dfsDepth--;
    return null; // contradiction or budget
  }
  const cell = branchCell(puz, grid);
  if (cell < 0) {
    dfsDepth--;
    return null;
  }
  for (const v of [F, E]) {
    if (exhausted) {
      dfsDepth--;
      return null;
    }
    const g2 = grid.slice();
    g2[cell] = v;
    const r = dfs(puz, g2);
    if (r) {
      dfsDepth--;
      return r;
    }
  }
  dfsDepth--;
  return null;
}

function solvePuzzle(puz) {
  const grid = new Int8Array(puz.W * puz.H);
  const sol = dfs(puz, grid);
  return sol ?? grid;
}

function main() {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const ids = readdirSync(I).sort();
  const jobs = ids.map((id) => ({
    id,
    puz: parsePuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8')),
  }));
  // Smallest puzzles first: cheap points banked before the big ones.
  jobs.sort((a, b) => a.puz.W * a.puz.H - b.puz.W * b.puz.H);
  for (const { id, puz } of jobs) {
    const before = work;
    // Per-puzzle cap by size: small puzzles need almost nothing, mid-size
    // ones the most they have ever needed, big ones a fixed share each.
    const cells = puz.W * puz.H;
    const cap = cells <= 800 ? 60000 : cells <= 2500 ? 200000 : 100000;
    puzzleLimit = before + cap;
    puzzleExhausted = false;
    // Once the global budget is spent, later puzzles still get a
    // well-formed (all-empty) answer so every instance is answered.
    const grid = exhausted ? new Int8Array(puz.W * puz.H) : solvePuzzle(puz);
    const solved = grid.every((v) => v !== U);
    const lines = [];
    for (let y = 0; y < puz.H; y++) {
      let s = '';
      for (let x = 0; x < puz.W; x++) s += grid[y * puz.W + x] === F ? '#' : '.';
      lines.push(s);
    }
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'solution.txt'), lines.join('\n') + '\n');
    process.stderr.write(
      `${id} ${puz.W}x${puz.H} ${solved ? 'solved' : 'unsolved'} work=${work - before} total=${work} nodes=${dfsNodes} maxDepth=${dfsMaxDepth}\n`,
    );
  }
}

main();
