import { EXPERIMENT_DIRECT_EDIT_LIMITS as L } from '../../../catalog/experiments.js';

// A brief whose whole change is new values for keys of an editable JSON file
// needs no writer: the harness applies exactly what the brief names. Values
// arrive as JSON text ("0.6", "false", "\"name\""); text that is not JSON is
// taken as a plain string.
export const directValue = text => { try { return JSON.parse(text); } catch { return String(text); } };

function settings(plan, files, path) {
  const file = plan.files.find(item => item.path === path);
  if (!file || file.mode === 'read' || typeof files[path] !== 'string') throw new Error(`set names "${path}", which is not an editable file.`);
  let parsed; try { parsed = JSON.parse(files[path].trim() || '{}'); } catch { parsed = null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`set needs "${path}" to hold one JSON object.`);
  return parsed;
}

// Keeps the file's own layout so a value change stays a one-line difference.
function written(original, value) {
  const indent = /^\{\r?\n([ \t]+)"/.exec(original)?.[1];
  return JSON.stringify(value, null, indent) + (original.endsWith('\n') ? '\n' : '');
}

function applied(plan, files, set) {
  const next = {};
  for (const { path, key, value } of set) {
    const object = next[path] || (next[path] = settings(plan, files, path));
    object[key] = directValue(value);
  }
  const changes = Object.fromEntries(Object.entries(next).map(([path, object]) => [path, written(files[path], object)]).filter(([path, content]) => JSON.stringify(JSON.parse(content)) !== JSON.stringify(JSON.parse(files[path].trim() || '{}'))));
  return changes;
}

// The candidate a brief's set describes, and one more per further sweep value.
// A sweep gives the values of the single key the brief sets.
export function directCandidate(plan, files, set, sweep = null) {
  if (!Array.isArray(set) || !set.length || set.length > L.keys) throw new Error(`set takes 1 to ${L.keys} entries.`);
  if (sweep && set.length !== 1) throw new Error('A sweep needs set to name exactly one key: sweep_values are that key\'s values.');
  const build = value => applied(plan, files, sweep ? [{ ...set[0], value }] : set);
  const changes = build(sweep ? sweep[0] : null);
  if (!Object.keys(changes).length) throw new Error('set changes nothing: every key already has that value.');
  const variants = [];
  for (const value of sweep ? sweep.slice(1) : []) {
    const other = build(value);
    if (Object.keys(other).length && !variants.some(item => JSON.stringify(item.changes) === JSON.stringify(other)) && JSON.stringify(other) !== JSON.stringify(changes)) variants.push({ label: value, changes: other });
  }
  return { changes, files: { ...files, ...changes }, variants,
    summary: (sweep ? [{ ...set[0], value: sweep[0] }] : set).map(item => `${item.key} = ${JSON.stringify(directValue(item.value))}`).join(', ') };
}
