import { EXPERIMENT_BUILD_AHEAD_LIMITS as L } from '../../../catalog/experiment-runner.js';

// Mechanical rebase of a candidate built against an older accepted snapshot.
// No model is involved: a clean merge keeps the candidate's own change on top of
// the newly accepted files; anything ambiguous is reported as a conflict.

// Longest-common-subsequence line pairs, after trimming the common prefix and
// suffix. A middle too large to compare within the bound returns null, which
// callers treat as a conflict rather than guess.
function matchedLines(a, b) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const n = endA - start, m = endB - start;
  if (n * m > L.mergeCells) return null;
  const width = m + 1, lengths = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    lengths[i * width + j] = a[start + i] === b[start + j] ? lengths[(i + 1) * width + j + 1] + 1 : Math.max(lengths[(i + 1) * width + j], lengths[i * width + j + 1]);
  }
  const pairs = new Map();
  for (let k = 0; k < start; k++) pairs.set(k, k);
  for (let i = 0, j = 0; i < n && j < m;) {
    if (a[start + i] === b[start + j]) { pairs.set(start + i, start + j); i++; j++; }
    else if (lengths[(i + 1) * width + j] >= lengths[i * width + j + 1]) i++;
    else j++;
  }
  for (let k = 0; k < a.length - endA; k++) pairs.set(endA + k, endB + k);
  return pairs;
}

const same = (x, y) => x.length === y.length && x.every((line, index) => line === y[index]);

// Line-based three-way merge. Regions between lines both sides kept unchanged
// take whichever side changed them; both sides changing one region differently
// is a conflict, even when the edits are merely adjacent.
export function mergeText(base, accepted, candidate) {
  const b = base.split('\n'), a = accepted.split('\n'), c = candidate.split('\n');
  const ours = matchedLines(b, a), theirs = matchedLines(b, c);
  if (!ours || !theirs) return null;
  const out = [];
  let i = 0, x = 0, y = 0;
  for (const stable of [...b.keys()].filter(index => ours.has(index) && theirs.has(index)).concat(b.length)) {
    const endA = stable === b.length ? a.length : ours.get(stable), endC = stable === b.length ? c.length : theirs.get(stable);
    const region = b.slice(i, stable), left = a.slice(x, endA), right = c.slice(y, endC);
    if (same(left, region)) out.push(...right);
    else if (same(right, region) || same(left, right)) out.push(...left);
    else return null;
    if (stable < b.length) out.push(b[stable]);
    i = stable + 1; x = endA + 1; y = endC + 1;
  }
  return out.join('\n');
}

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const equal = (x, y) => JSON.stringify(x) === JSON.stringify(y);

// Key-level merge for structured option files. Arrays and scalars are leaves.
// state.shared records a leaf both sides changed, even to the same value.
function mergeJson(base, accepted, candidate, state) {
  if (equal(candidate, base)) return accepted;
  if (equal(accepted, base)) return candidate;
  if ([base, accepted, candidate].every(plain)) {
    const out = {};
    for (const key of [...Object.keys(accepted), ...Object.keys(candidate).filter(key => !Object.hasOwn(accepted, key))]) {
      const value = mergeJson(base[key], accepted[key], candidate[key], state);
      // Defined, not assigned, so an option named __proto__ stays an option.
      if (value !== undefined) Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  state.shared = true;
  if (!equal(accepted, candidate)) state.conflict = true;
  return accepted;
}

function parsedObject(text) {
  try { const value = JSON.parse(text); return plain(value) ? value : null; } catch { return null; }
}

function serialize(value, like) {
  const indent = /\n([ \t]+)"/.exec(like)?.[1];
  return JSON.stringify(value, null, indent) + (like.endsWith('\n') ? '\n' : '');
}

// Returns the rebased files, the paths that could not be merged, and the paths
// both sides changed: any shared text file, or a shared option in a JSON file.
// Those need a fresh review, because the earlier one judged the change alone.
export function rebaseCandidate(base, accepted, candidate) {
  const files = {}, conflicts = [], shared = [];
  for (const path of new Set([...Object.keys(accepted), ...Object.keys(candidate)])) {
    const b = base[path] ?? '', a = accepted[path] ?? '', c = candidate[path] ?? '';
    if (c === b || c === a) { files[path] = a; continue; }
    if (a === b) { files[path] = c; continue; }
    const objects = [b, a, c].map(parsedObject);
    if (objects.every(Boolean)) {
      const state = {}, merged = mergeJson(...objects, state);
      if (state.conflict) { conflicts.push(path); continue; }
      // Keep the accepted formatting when a line merge agrees with the key merge.
      // Otherwise the key merge rewrites the file, which is safe only when the
      // serializer reproduces every side exactly: a rewrite would also change
      // numbers or layout neither side touched, so that goes to the fix-it draft.
      const text = mergeText(b, a, c);
      if (text !== null && equal(parsedObject(text), merged)) files[path] = text;
      else if ([b, a, c].every((side, index) => serialize(objects[index], a) === side)) files[path] = serialize(merged, a);
      else { conflicts.push(path); continue; }
      if (state.shared) shared.push(path);
      continue;
    }
    const text = mergeText(b, a, c);
    if (text === null) conflicts.push(path);
    else { files[path] = text; shared.push(path); }
  }
  return { files, conflicts, shared };
}
