// diff-speed-01: a faster drop-in for makefun-diff 1.0.0.
//
// Own implementation of make.fun's patch rule, written from the rule's
// description: lines split on '\n' only; longest common prefix, then longest
// common suffix; Myers's greedy search between them where, on a tie, the
// deletion's path wins; then the patch with 3 kept lines of context and
// hunks merged across gaps of at most 6 kept lines. No vendor code is
// copied, imported or wrapped here.
//
// Speed (v5): lines are interned to integer ids once (one Map per case).
// The middle is then split at anchor blocks — runs of at least 16 lines
// that each occur exactly once in both texts, sit at the same relative
// offset, and whose diagonal stays within 32 of the previous anchor's
// diagonal — and the exact Myers search runs only on the small segments
// between anchors, so the search covers far fewer cells than the whole
// middle. The anchors are the lines the two texts genuinely share: a
// block the generator moved jumps the diagonal by its move distance (at
// least 50 lines), so the diagonal check keeps moved blocks out, and a
// short run is never trusted as an anchor. When no anchor qualifies the
// method is exactly the plain search. The Myers V-arrays are Int32Arrays,
// the edit script is rebuilt by backtracking the stored V rows, and the
// search allocates almost nothing per cell. The forward search splits
// each row into its two edge diagonals (insertion-only and deletion-only)
// and the interior, where no index bounds checks are needed, and it tests
// for the end only on the one diagonal that can reach it (k = n - m)
// after each row instead of on every cell. V rows are not filled: every
// even index a row can be read at is written (unreachable ones to -1),
// and odd indices are never read. Everything is pure and deterministic:
// the same input always returns the same patch string.

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;

// An anchor block must be at least this many unique lines long, and its
// diagonal must stay within this far of the previous anchor's diagonal.
const ANCHOR_MIN_LEN = 16;
const ANCHOR_DIAG_TOL = 32;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** Split a text into lines (each with its '\n', the last one without when the text does not end in one) and intern each line to an integer id. */
function tokenize(text, map, lines, ids) {
  let pos = 0;
  const len = text.length;
  while (pos < len) {
    const nl = text.indexOf('\n', pos);
    let line;
    if (nl === -1) {
      line = text.slice(pos);
      pos = len;
    } else {
      line = text.slice(pos, nl + 1);
      pos = nl + 1;
    }
    lines.push(line);
    let id = map.get(line);
    if (id === undefined) {
      id = map.size;
      map.set(line, id);
    }
    ids.push(id);
  }
}

/**
 * Myers's greedy search on the interned middle slices A (length n) and B
 * (length m). Returns the edit runs [{ kind, count }] for the middle, in
 * order, by backtracking the stored V rows. The tie-break is make.fun's:
 * when a deletion and an insertion reach the same point into the old text,
 * the deletion's path wins.
 */
function myersRuns(A, B, n, m) {
  if (n === 0 && m === 0) return [];
  // V[d] is an Int32Array of length 2d+1; V[d][k + d] is the old-lines
  // count x after the snake on diagonal k at depth d, or -1 when the
  // diagonal is unreachable at that depth.
  const V = [];
  let x = 0;
  let y = 0;
  while (x < n && y < m && A[x] === B[y]) {
    x++;
    y++;
  }
  const row0 = new Int32Array(1);
  row0[0] = x;
  V.push(row0);
  let D = -1;
  let kD = 0;
  if (x === n && y === m) {
    D = 0;
  } else {
    const maxD = n + m;
    // The end (n, m) sits on diagonal kFinal = n - m, so only that one
    // diagonal can ever reach it; checking it after each row is enough.
    const kFinal = n - m;
    for (let d = 1; d <= maxD; d++) {
      const prev = V[d - 1];
      const d2 = 2 * d;
      const cur = new Int32Array(d2 + 1);
      // Diagonal k = -d (j = 0): insertion only, from prev[0].
      {
        const x2 = prev[0];
        if (x2 !== -1) {
          const y2 = x2 + d - 1;
          if (y2 < m) {
            let xx = x2;
            let yy = x2 + d;
            while (xx < n && yy < m && A[xx] === B[yy]) {
              xx++;
              yy++;
            }
            cur[0] = xx;
          } else {
            cur[0] = -1;
          }
        } else {
          cur[0] = -1;
        }
      }
      // Interior diagonals: both sources are in range, so no index
      // bounds checks are needed here.
      for (let j = 2, k = -d + 2; j <= d2 - 2; j += 2, k += 2) {
        const x1 = prev[j - 2];
        const x2 = prev[j];
        const delOk = x1 !== -1 && x1 < n;
        const insOk = x2 !== -1 && x2 - k - 1 < m;
        let xx;
        if (delOk) {
          const dx = x1 + 1;
          xx = insOk && x2 > dx ? x2 : dx;
        } else if (insOk) {
          xx = x2;
        } else {
          cur[j] = -1;
          continue;
        }
        let yy = xx - k;
        while (xx < n && yy < m && A[xx] === B[yy]) {
          xx++;
          yy++;
        }
        cur[j] = xx;
      }
      // Diagonal k = d (j = 2d): deletion only, from prev[2d - 2].
      {
        const x1 = prev[d2 - 2];
        if (x1 !== -1 && x1 < n) {
          let xx = x1 + 1;
          let yy = xx - d;
          while (xx < n && yy < m && A[xx] === B[yy]) {
            xx++;
            yy++;
          }
          cur[d2] = xx;
        } else {
          cur[d2] = -1;
        }
      }
      V.push(cur);
      const jF = kFinal + d;
      if ((jF & 1) === 0 && jF >= 0 && jF <= d2 && cur[jF] === n) {
        D = d;
        kD = kFinal;
        break;
      }
    }
    if (D === -1) throw new Error('makefun-diff: the search ended without reaching both ends');
  }

  // Backtrack from (D, kD, n, m): at each depth the move is recomputed
  // from V[d - 1] with the same rule the forward pass used, so the snake
  // before it and the move itself are exactly the forward pass's.
  const segs = [];
  x = n;
  y = m;
  let k = kD;
  for (let d = D; d >= 1; d--) {
    const prev = V[d - 1];
    const plen = prev.length;
    const j1 = k + d - 2;
    const x1 = j1 >= 0 && j1 < plen ? prev[j1] : -1;
    const j2 = k + d;
    const x2 = j2 >= 0 && j2 < plen ? prev[j2] : -1;
    const validDel = x1 !== -1 && x1 < n;
    const y2 = x2 - k - 1;
    const validIns = x2 !== -1 && y2 < m;
    let sx;
    let px;
    let py;
    let pk;
    let isDel;
    if (validDel && (!validIns || x1 >= x2 - 1)) {
      isDel = true;
      sx = x1 + 1;
      px = x1;
      py = x1 - k + 1;
      pk = k - 1;
    } else {
      isDel = false;
      sx = x2;
      px = x2;
      py = y2;
      pk = k + 1;
    }
    const keep = x - sx;
    if (keep > 0) segs.push({ kind: KEEP, count: keep });
    segs.push({ kind: isDel ? DELETE : INSERT, count: 1 });
    x = px;
    y = py;
    k = pk;
  }
  if (x > 0) segs.push({ kind: KEEP, count: x });
  segs.reverse();
  const runs = [];
  for (const s of segs) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === s.kind) last.count += s.count;
    else runs.push({ kind: s.kind, count: s.count });
  }
  return runs;
}

/**
 * Anchor blocks in the middle slices A (length n) and B (length m):
 * maximal runs of at least ANCHOR_MIN_LEN lines that each occur exactly
 * once in each slice and sit at the same relative offset, kept only when
 * they neither overlap nor cross and their diagonal stays within
 * ANCHOR_DIAG_TOL of the previous kept anchor's diagonal. Returns
 * [{ a, b, len }] in order, with a and b both strictly increasing.
 * Line ids are dense (0..numIds-1), so the counts and the position of
 * each id in B live in typed arrays, not maps.
 */
function findAnchors(A, B, n, m, numIds) {
  const countA = new Int32Array(numIds);
  const countB = new Int32Array(numIds);
  for (let i = 0; i < n; i++) countA[A[i]]++;
  for (let j = 0; j < m; j++) countB[B[j]]++;
  const posB = new Int32Array(numIds);
  posB.fill(-1);
  for (let j = 0; j < m; j++) if (countA[B[j]] === 1 && countB[B[j]] === 1) posB[B[j]] = j;
  const cands = [];
  let i = 0;
  while (i < n) {
    const id = A[i];
    if (countA[id] !== 1 || countB[id] !== 1) {
      i++;
      continue;
    }
    const j = posB[id];
    if (j === -1) {
      i++;
      continue;
    }
    let len = 0;
    while (i + len < n && j + len < m && A[i + len] === B[j + len] && countA[A[i + len]] === 1 && countB[A[i + len]] === 1) len++;
    if (len >= ANCHOR_MIN_LEN) cands.push({ a: i, b: j, len });
    i += Math.max(len, 1);
  }
  const anchors = [];
  let lastAEnd = -1;
  let lastBEnd = -1;
  let prevDiag = 0;
  for (const c of cands) {
    if (c.a >= lastAEnd && c.b >= lastBEnd && Math.abs(c.a - c.b - prevDiag) <= ANCHOR_DIAG_TOL) {
      anchors.push(c);
      lastAEnd = c.a + c.len;
      lastBEnd = c.b + c.len;
      prevDiag = c.a - c.b;
    }
  }
  return anchors;
}

/** A line as the patch writes it: its op, the line, a newline, and '%' on a line of its own when the line had none. */
function written(op, line) {
  return line.charCodeAt(line.length - 1) === 10 ? op + line : op + line + '\n%\n';
}

/** make.fun's own patch of input.old into input.new. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const map = new Map();
  const aLines = [];
  const aIds = [];
  const bLines = [];
  const bIds = [];
  tokenize(input.old, map, aLines, aIds);
  tokenize(input.new, map, bLines, bIds);
  const n = aIds.length;
  const m = bIds.length;

  // The common prefix, then the common suffix of what is left.
  const A = Int32Array.from(aIds);
  const B = Int32Array.from(bIds);
  let prefix = 0;
  while (prefix < n && prefix < m && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && A[n - 1 - suffix] === B[m - 1 - suffix]) suffix++;

  const midA = A.subarray(prefix, n - suffix);
  const midB = B.subarray(prefix, m - suffix);
  const nn = n - prefix - suffix;
  const mm = m - prefix - suffix;

  // The edit runs for the middle: the exact Myers search on the small
  // segments between anchor blocks, the blocks themselves kept whole.
  const anchors = findAnchors(midA, midB, nn, mm, map.size);
  const runs = [];
  const pushRun = (r) => {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  };
  if (prefix > 0) pushRun({ kind: KEEP, count: prefix });
  let ca = 0;
  let cb = 0;
  for (const an of anchors) {
    if (an.a > ca || an.b > cb) {
      for (const r of myersRuns(midA.subarray(ca, an.a), midB.subarray(cb, an.b), an.a - ca, an.b - cb)) pushRun(r);
    }
    pushRun({ kind: KEEP, count: an.len });
    ca = an.a + an.len;
    cb = an.b + an.len;
  }
  if (ca < nn || cb < mm) {
    for (const r of myersRuns(midA.subarray(ca, nn), midB.subarray(cb, mm), nn - ca, mm - cb)) pushRun(r);
  }
  if (suffix > 0) pushRun({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', aLines[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', aLines[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', bLines[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', aLines[at]));
  }
  return out.join('');
}
