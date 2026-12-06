// Rubik's Cube solver: Kociemba's two-phase algorithm, written from scratch.
// Single file, zero dependencies, runs as `node main.ts` on Node 22/24.
// Input:  /input/<id>/cube.txt  (54-letter facelet string, Kociemba order U R F D L B)
// Output: /output/<id>/solution.txt (moves separated by spaces, half-turn metric)
// The program reads no clock and no environment: every run is deterministic,
// all search limits are node budgets, never wall time.
//
// Phase 1 drives the cube into the <U, D, R2, L2, F2, B2> subgroup (twist 0,
// flip 0, UD-slice edges in their slice). Phase 2 solves from there. Both
// phases are IDA* over corner/edge orientation and permutation coordinates,
// guided by pruning tables built once at start-up by breadth-first search.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- cube model

const FACES = 'URFDLB';
const OPP = [3, 4, 5, 0, 1, 2]; // opposite face of U R F D L B

const MOVE_NAMES: string[] = [];
for (let f = 0; f < 6; f++) MOVE_NAMES.push(FACES[f], FACES[f] + '2', FACES[f] + "'");
// Phase-2 moves (as indices into the 18): U U2 U' D D2 D' R2 L2 F2 B2
const P2_MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];

// The six clockwise face turns, as cubie permutations and orientation deltas.
// Corners URF UFL ULB UBR DFR DLF DBL DRB; edges UR UF UL UB DR DF DL DB FR FL BL BR.
const BASIC_CP = [
  [3, 0, 1, 2, 4, 5, 6, 7],
  [4, 1, 2, 0, 7, 5, 6, 3],
  [1, 5, 2, 3, 0, 4, 6, 7],
  [0, 1, 2, 3, 5, 6, 7, 4],
  [0, 2, 6, 3, 4, 1, 5, 7],
  [0, 1, 3, 7, 4, 5, 2, 6],
];
const BASIC_CO = [
  [0, 0, 0, 0, 0, 0, 0, 0],
  [2, 0, 0, 1, 1, 0, 0, 2],
  [1, 2, 0, 0, 2, 1, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 0, 0, 2, 1, 0],
  [0, 0, 1, 2, 0, 0, 2, 1],
];
const BASIC_EP = [
  [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11],
  [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0],
  [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11],
  [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11],
  [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11],
  [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7],
];
const BASIC_EO = [
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1],
];

type Move = { cp: number[]; co: number[]; ep: number[]; eo: number[] };

// Compose two moves: apply a, then b.
function composeMove(a: Move, b: Move): Move {
  const cp = new Array(8);
  const co = new Array(8);
  const ep = new Array(12);
  const eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    cp[i] = a.cp[b.cp[i]];
    co[i] = (a.co[b.cp[i]] + b.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    ep[i] = a.ep[b.ep[i]];
    eo[i] = (a.eo[b.ep[i]] + b.eo[i]) % 2;
  }
  return { cp, co, ep, eo };
}

// The 18 moves: move m is face (m/3) turned (m%3)+1 quarter turns clockwise.
const MOVES18: Move[] = [];
for (let f = 0; f < 6; f++) {
  let m: Move = { cp: BASIC_CP[f], co: BASIC_CO[f], ep: BASIC_EP[f], eo: BASIC_EO[f] };
  for (let p = 0; p < 3; p++) {
    MOVES18.push(m);
    m = composeMove(m, { cp: BASIC_CP[f], co: BASIC_CO[f], ep: BASIC_EP[f], eo: BASIC_EO[f] });
  }
}

// Facelet numbers: face f (0=U .. 5=B), position n (1..9) -> index 9*f+n-1.
const FL = (face: number, n: number): number => 9 * face + n - 1;
const CORNER_FACELET = [
  [FL(0, 9), FL(1, 1), FL(2, 3)],
  [FL(0, 7), FL(2, 1), FL(4, 3)],
  [FL(0, 1), FL(4, 1), FL(5, 3)],
  [FL(0, 3), FL(5, 1), FL(1, 3)],
  [FL(3, 3), FL(2, 9), FL(1, 7)],
  [FL(3, 1), FL(4, 9), FL(2, 7)],
  [FL(3, 7), FL(5, 9), FL(4, 7)],
  [FL(3, 9), FL(1, 9), FL(5, 7)],
];
const EDGE_FACELET = [
  [FL(0, 6), FL(1, 2)],
  [FL(0, 8), FL(2, 2)],
  [FL(0, 4), FL(4, 2)],
  [FL(0, 2), FL(5, 2)],
  [FL(3, 6), FL(1, 8)],
  [FL(3, 2), FL(2, 8)],
  [FL(3, 4), FL(4, 8)],
  [FL(3, 8), FL(5, 8)],
  [FL(2, 6), FL(1, 4)],
  [FL(2, 4), FL(4, 6)],
  [FL(5, 6), FL(4, 4)],
  [FL(5, 4), FL(1, 6)],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

type CubeState = { cp: number[]; co: number[]; ep: number[]; eo: number[] };

// Parse a 54-letter facelet string into cubie form; null when it names no cube.
function fromFacelets(s: string): CubeState | null {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const cp = new Array(8);
  const co = new Array(8);
  const ep = new Array(12);
  const eo = new Array(12);
  const seenC = new Set<number>();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const a = s[CORNER_FACELET[i][ori]];
    const b = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const c = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === a && cc[1] === b && cc[2] === c);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    cp[i] = j;
    co[i] = ori;
  }
  const seenE = new Set<number>();
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]];
    const b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) {
      j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a);
      o = 1;
    }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    ep[i] = j;
    eo[i] = o;
  }
  return { cp, co, ep, eo };
}

function applyMoves(state: CubeState, moves: number[]): CubeState {
  let { cp, co, ep, eo } = state;
  for (const m of moves) {
    const mv = MOVES18[m];
    const ncp = new Array(8);
    const nco = new Array(8);
    const nep = new Array(12);
    const neo = new Array(12);
    for (let i = 0; i < 8; i++) {
      ncp[i] = cp[mv.cp[i]];
      nco[i] = (co[mv.cp[i]] + mv.co[i]) % 3;
    }
    for (let i = 0; i < 12; i++) {
      nep[i] = ep[mv.ep[i]];
      neo[i] = (eo[mv.ep[i]] + mv.eo[i]) % 2;
    }
    cp = ncp;
    co = nco;
    ep = nep;
    eo = neo;
  }
  return { cp, co, ep, eo };
}

function isSolved(s: CubeState): boolean {
  for (let i = 0; i < 8; i++) if (s.cp[i] !== i || s.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (s.ep[i] !== i || s.eo[i] !== 0) return false;
  return true;
}

// ---------------------------------------------------------------- coordinates

const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const CNK: number[][] = [];
for (let n = 0; n <= 12; n++) {
  const row = new Array(5).fill(0);
  for (let k = 0; k <= 4; k++) row[k] = k === 0 ? 1 : k > n ? 0 : CNK[n - 1][k - 1] + CNK[n - 1][k];
  CNK.push(row);
}

// Corner twist: base-3 number of co[0..6]; solved = 0.
function twistOf(co: number[]): number {
  let v = 0;
  for (let i = 6; i >= 0; i--) v = v * 3 + co[i];
  return v;
}
// Edge flip: base-2 number of eo[0..10]; solved = 0.
function flipOf(eo: number[]): number {
  let v = 0;
  for (let i = 10; i >= 0; i--) v = v * 2 + eo[i];
  return v;
}
// UD-slice coordinate: which 4 of the 12 edge slots hold slice edges (FR FL BL BR).
// Solved = 494 (positions 8,9,10,11).
function sliceOf(ep: number[]): number {
  let s = 0;
  let k = 0;
  for (let i = 0; i < 12; i++) {
    if (ep[i] >= 8) {
      s += CNK[i][k + 1];
      k++;
    }
  }
  return s;
}
// Factorial number system index of a permutation of 0..n-1; solved = 0.
function permIndex(p: number[]): number {
  let idx = 0;
  const n = p.length;
  for (let i = 0; i < n; i++) {
    let c = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) c++;
    idx += c * FACT[n - 1 - i];
  }
  return idx;
}
function permFromIndex(idx: number, n: number): number[] {
  const avail: number[] = [];
  for (let i = 0; i < n; i++) avail.push(i);
  const p: number[] = [];
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const c = (idx / f) | 0;
    idx -= c * f;
    p.push(avail.splice(c, 1)[0]);
  }
  return p;
}
// Permutation index of the 8 UD edges (ep[0..7]); solved = 0.
function epIndexUD(ep: number[]): number {
  return permIndex(ep.slice(0, 8));
}
// Permutation index of the 4 slice edges within their slice (ep[8..11] - 8).
function slicePermIndex(ep: number[]): number {
  return permIndex([ep[8] - 8, ep[9] - 8, ep[10] - 8, ep[11] - 8]);
}

// ---------------------------------------------------------------- move tables

// Coordinate move tables: coordinate value after applying move m.
let twistMove: Uint16Array;
let flipMove: Uint16Array;
let sliceMove: Uint16Array;
let cpMove: Uint16Array; // phase-2 moves only (10 per state)
let epMove: Uint16Array; // phase-2 moves only
let slicePermMove: Uint8Array; // phase-2 moves only

function decodeTwist(t: number): number[] {
  const co = new Array(8).fill(0);
  let sum = 0;
  for (let i = 0; i < 7; i++) {
    co[i] = t % 3;
    sum += co[i];
    t = (t / 3) | 0;
  }
  co[7] = (3 - (sum % 3)) % 3;
  return co;
}
function decodeFlip(f: number): number[] {
  const eo = new Array(12).fill(0);
  let sum = 0;
  for (let i = 0; i < 11; i++) {
    eo[i] = f % 2;
    sum += eo[i];
    f = (f / 2) | 0;
  }
  eo[11] = sum % 2;
  return eo;
}
function decodeSlice(s: number): number[] {
  const pos: number[] = [];
  for (let k = 3; k >= 0; k--) {
    let p = 11;
    while (p >= 0 && CNK[p][k + 1] > s) p--;
    pos.push(p);
    s -= CNK[p][k + 1];
  }
  pos.reverse();
  const ep = new Array(12);
  let u = 0;
  for (let i = 0; i < 12; i++) {
    if (pos.includes(i)) ep[i] = 8 + pos.indexOf(i);
    else ep[i] = u++;
  }
  return ep;
}

function buildMoveTables(): void {
  twistMove = new Uint16Array(2187 * 18);
  for (let t = 0; t < 2187; t++) {
    const co = decodeTwist(t);
    for (let m = 0; m < 18; m++) {
      const mv = MOVES18[m];
      let v = 0;
      for (let i = 6; i >= 0; i--) v = v * 3 + ((co[mv.cp[i]] + mv.co[i]) % 3);
      twistMove[t * 18 + m] = v;
    }
  }
  flipMove = new Uint16Array(2048 * 18);
  for (let f = 0; f < 2048; f++) {
    const eo = decodeFlip(f);
    for (let m = 0; m < 18; m++) {
      const mv = MOVES18[m];
      let v = 0;
      for (let i = 10; i >= 0; i--) v = v * 2 + ((eo[mv.ep[i]] + mv.eo[i]) % 2);
      flipMove[f * 18 + m] = v;
    }
  }
  sliceMove = new Uint16Array(495 * 18);
  for (let s = 0; s < 495; s++) {
    const ep = decodeSlice(s);
    for (let m = 0; m < 18; m++) {
      const mv = MOVES18[m];
      const nep = new Array(12);
      for (let i = 0; i < 12; i++) nep[i] = ep[mv.ep[i]];
      sliceMove[s * 18 + m] = sliceOf(nep);
    }
  }
  cpMove = new Uint16Array(40320 * 10);
  for (let c = 0; c < 40320; c++) {
    const cp = permFromIndex(c, 8);
    for (let pi = 0; pi < 10; pi++) {
      const mv = MOVES18[P2_MOVES[pi]];
      const ncp = new Array(8);
      for (let i = 0; i < 8; i++) ncp[i] = cp[mv.cp[i]];
      cpMove[c * 10 + pi] = permIndex(ncp);
    }
  }
  epMove = new Uint16Array(40320 * 10);
  for (let e = 0; e < 40320; e++) {
    const ep = permFromIndex(e, 8).concat([8, 9, 10, 11]);
    for (let pi = 0; pi < 10; pi++) {
      const mv = MOVES18[P2_MOVES[pi]];
      const nep = new Array(12);
      for (let i = 0; i < 12; i++) nep[i] = ep[mv.ep[i]];
      epMove[e * 10 + pi] = permIndex(nep.slice(0, 8));
    }
  }
  slicePermMove = new Uint8Array(24 * 10);
  for (let s = 0; s < 24; s++) {
    const ep = [0, 1, 2, 3, 4, 5, 6, 7].concat(permFromIndex(s, 4).map((v) => v + 8));
    for (let pi = 0; pi < 10; pi++) {
      const mv = MOVES18[P2_MOVES[pi]];
      const nep = new Array(12);
      for (let i = 0; i < 12; i++) nep[i] = ep[mv.ep[i]];
      slicePermMove[s * 10 + pi] = permIndex([nep[8] - 8, nep[9] - 8, nep[10] - 8, nep[11] - 8]);
    }
  }
}

// ---------------------------------------------------------------- pruning tables

let flipSlicePrun: Uint8Array;
let twistSlicePrun: Uint8Array;
let cornSlicePrun: Uint8Array;
let edgeSlicePrun: Uint8Array;

// Breadth-first search over a combined coordinate; step maps (state, move) -> state.
function bfsPrun(nStates: number, start: number, nMoves: number, step: (idx: number, mi: number) => number): Uint8Array {
  const table = new Uint8Array(nStates).fill(255);
  const queue = new Int32Array(nStates);
  let head = 0;
  let tail = 0;
  queue[tail++] = start;
  table[start] = 0;
  let depth = 0;
  while (head < tail) {
    const levelEnd = tail;
    depth++;
    while (head < levelEnd) {
      const idx = queue[head++];
      for (let mi = 0; mi < nMoves; mi++) {
        const nidx = step(idx, mi);
        if (table[nidx] === 255) {
          table[nidx] = depth;
          queue[tail++] = nidx;
        }
      }
    }
  }
  return table;
}

function buildPruningTables(): void {
  flipSlicePrun = bfsPrun(2048 * 495, 494, 18, (idx, m) => {
    const f = (idx / 495) | 0;
    const s = idx % 495;
    return flipMove[f * 18 + m] * 495 + sliceMove[s * 18 + m];
  });
  twistSlicePrun = bfsPrun(2187 * 495, 494, 18, (idx, m) => {
    const t = (idx / 495) | 0;
    const s = idx % 495;
    return twistMove[t * 18 + m] * 495 + sliceMove[s * 18 + m];
  });
  cornSlicePrun = bfsPrun(40320 * 24, 0, 10, (idx, pi) => {
    const c = (idx / 24) | 0;
    const s = idx % 24;
    return cpMove[c * 10 + pi] * 24 + slicePermMove[s * 10 + pi];
  });
  edgeSlicePrun = bfsPrun(40320 * 24, 0, 10, (idx, pi) => {
    const e = (idx / 24) | 0;
    const s = idx % 24;
    return epMove[e * 10 + pi] * 24 + slicePermMove[s * 10 + pi];
  });
}

// ---------------------------------------------------------------- search

// Deterministic node budgets (never wall time, so two runs agree byte for byte).
const P1_FIND_BUDGET = 2000000; // nodes for finding the minimal phase-1 depth
const P1_COLLECT_BUDGET = 1500000; // nodes for collecting extra phase-1 endpoints
const P1_ENDPOINTS_D1 = 128; // extra endpoints tried at the minimal phase-1 depth
const P1_ENDPOINTS_D1P1 = 64; // extra endpoints tried one deeper
const P2_FIRST_BUDGET = 2000000; // nodes for phase 2 of the first endpoint
const P2_EXTRA_BUDGET = 1000000; // nodes for phase 2 of each extra endpoint

// Collect phase-1 move sequences that reach the subgroup at exactly `depth`
// (up to `cap` of them, in fixed move order, within `nodeBudget` nodes).
function collectPhase1(
  twist: number,
  flip: number,
  slice: number,
  depth: number,
  cap: number,
  nodeBudget: number,
): number[][] {
  const out: number[][] = [];
  const path: number[] = [];
  let nodes = 0;
  let aborted = false;
  const dfs = (t: number, f: number, s: number, d: number, lastFace: number): void => {
    if (aborted || out.length >= cap) return;
    if (d === 0) {
      if (t === 0 && f === 0 && s === 494) out.push(path.slice());
      return;
    }
    const h = Math.max(flipSlicePrun[f * 495 + s], twistSlicePrun[t * 495 + s]);
    if (h > d) return;
    if (++nodes > nodeBudget) {
      aborted = true;
      return;
    }
    for (let m = 0; m < 18; m++) {
      const face = (m / 3) | 0;
      if (face === lastFace) continue;
      if (lastFace >= 0 && face === OPP[lastFace] && face < lastFace) continue;
      path.push(m);
      dfs(twistMove[t * 18 + m], flipMove[f * 18 + m], sliceMove[s * 18 + m], d - 1, face);
      path.pop();
      if (aborted || out.length >= cap) return;
    }
  };
  dfs(twist, flip, slice, depth, -1);
  return out;
}

// Phase 2: IDA* from (cp, ep, slicePerm) to solved, at most maxDepth moves.
function searchPhase2(
  cp: number,
  ep: number,
  sp: number,
  lastFace: number,
  maxDepth: number,
  nodeBudget: number,
): number[] | null {
  const path: number[] = [];
  let nodes = 0;
  let aborted = false;
  const dfs = (c: number, e: number, s: number, d: number, last: number): boolean => {
    if (d === 0) return c === 0 && e === 0 && s === 0;
    const h = Math.max(cornSlicePrun[c * 24 + s], edgeSlicePrun[e * 24 + s]);
    if (h > d) return false;
    if (++nodes > nodeBudget) {
      aborted = true;
      return false;
    }
    for (let pi = 0; pi < 10; pi++) {
      const m = P2_MOVES[pi];
      const face = (m / 3) | 0;
      if (face === last) continue;
      if (last >= 0 && face === OPP[last] && face < last) continue;
      path.push(m);
      if (dfs(cpMove[c * 10 + pi], epMove[e * 10 + pi], slicePermMove[s * 10 + pi], d - 1, face)) return true;
      path.pop();
      if (aborted) return false;
    }
    return false;
  };
  for (let depth = 0; depth <= maxDepth; depth++) {
    path.length = 0;
    nodes = 0;
    aborted = false;
    if (dfs(cp, ep, sp, depth, lastFace)) return path.slice();
    if (aborted) return null;
  }
  return null;
}

// Solve one cube (facelet string) into a list of move indices.
function solve(facelets: string): number[] {
  const start = fromFacelets(facelets);
  if (start === null) return [];
  if (isSolved(start)) return [];
  const twist = twistOf(start.co);
  const flip = flipOf(start.eo);
  const slice = sliceOf(start.ep);

  // Phase 1 at the minimal depth.
  let d1 = -1;
  let first: number[][] = [];
  for (let d = 0; d <= 12; d++) {
    first = collectPhase1(twist, flip, slice, d, 1, P1_FIND_BUDGET);
    if (first.length > 0) {
      d1 = d;
      break;
    }
  }
  if (d1 < 0) return []; // unreachable: every cube reaches the subgroup in <= 12

  const finish = (moves1: number[], p2Budget: number): number[] | null => {
    const end = applyMoves(start, moves1);
    const lastFace = moves1.length > 0 ? ((moves1[moves1.length - 1] / 3) | 0) : -1;
    const m2 = searchPhase2(permIndex(end.cp), epIndexUD(end.ep), slicePermIndex(end.ep), lastFace, 18, p2Budget);
    return m2 === null ? null : moves1.concat(m2);
  };

  let best = finish(first[0], P2_FIRST_BUDGET);
  if (best === null) return []; // unreachable in practice

  // Shorten: other phase-1 endpoints often give a shorter phase 2, and a
  // slightly deeper phase 1 can trade one extra move there for several fewer
  // in phase 2. Stop early once the total is short enough to be near par.
  if (best.length > 16) {
    const tries: [number, number][] = [
      [d1, P1_ENDPOINTS_D1],
      [d1 + 1, P1_ENDPOINTS_D1P1],
    ];
    for (const [depth, cap] of tries) {
      if (best.length <= 16) break;
      const extra = collectPhase1(twist, flip, slice, depth, cap, P1_COLLECT_BUDGET);
      for (const e of extra) {
        const sol = finish(e, P2_EXTRA_BUDGET);
        if (sol !== null && sol.length < best.length) {
          best = sol;
          if (best.length <= 16) break;
        }
      }
    }
  }
  return best;
}

// ---------------------------------------------------------------- main

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

buildMoveTables();
buildPruningTables();

for (const id of readdirSync(INPUT).sort()) {
  const facelets = readFileSync(join(INPUT, id, 'cube.txt'), 'utf8').trim();
  const moves = solve(facelets);
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'solution.txt'), moves.map((m) => MOVE_NAMES[m]).join(' ') + '\n');
}
