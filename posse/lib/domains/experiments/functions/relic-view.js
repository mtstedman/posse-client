import { EXPERIMENT_RELIC_LIMITS as L, EXPERIMENT_RELIC_VERSIONS } from '../../../catalog/experiment-relics.js';
import { relicContract, normalAnnotations, ANNOTATION_COLOUR_NAMES } from './relics.js';
import { previewImageBytes } from './corpus-inspection.js';
import { readCorpusResource, validResourceBinding } from './corpus-inputs.js';

function kept(store, runs, version) {
  if (!EXPERIMENT_RELIC_VERSIONS.includes(version)) throw new Error('Select latest, accepted or baseline.');
  const runId = runs[version], manifest = store && runId ? store.manifest(runId) : null;
  if (!manifest) throw new Error(`No relics are kept for the ${version} version.`);
  return { runId, manifest };
}

// What one measured version has, counted over the cases a role may study.
export function listRelics({ plan, evaluation, store, runs }, { version }) {
  const { manifest } = kept(store, runs, version), visible = new Set(evaluation.cases.map(item => item.id));
  const rows = relicContract(plan).map(item => {
    const entries = Object.keys(manifest.relics[item.id]?.entries || {});
    return [item.id, item.scope, item.media, item.scope === 'case' ? entries.filter(id => visible.has(id)).length : null, item.scope === 'run' ? entries : null];
  });
  const dropped = Object.entries(manifest.rejected || {}).filter(([, count]) => count > 0);
  return { version, studied_cases: visible.size, columns: ['relic', 'scope', 'media', 'cases_with_relic', 'names'], rows,
    ...(dropped.length ? { dropped: Object.fromEntries(dropped), dropped_note: 'Relics the program wrote that were not kept: undeclared id, malformed content or over a size limit.' } : {}) };
}

function boundingRegion(shapes, width, height) {
  const xs = shapes.flatMap(points => points.map(point => point[0])), ys = shapes.flatMap(points => points.map(point => point[1]));
  if (!xs.length) return null;
  const pad = 32, x = Math.max(0, Math.floor(Math.min(...xs)) - pad), y = Math.max(0, Math.floor(Math.min(...ys)) - pad);
  return [x, y, Math.max(1, Math.min(width, Math.ceil(Math.max(...xs)) + pad) - x), Math.max(1, Math.min(height, Math.ceil(Math.max(...ys)) + pad) - y)];
}

// One relic for a role. Case relics are addressed by the case's position in
// the evaluation the role may study, so a held-out case can never be named.
export async function viewRelic({ plan, evaluation, store, runs }, args, options = {}) {
  const relic = relicContract(plan).find(item => item.id === args.relic);
  if (!relic) throw new Error(`Unknown relic. Declared relics: ${relicContract(plan).map(item => item.id).join(', ')}.`);
  const { runId } = kept(store, runs, args.version);
  let entry, item = null;
  if (relic.scope === 'case') {
    if (!Number.isInteger(args.case_index) || args.case_index < 0 || args.case_index >= evaluation.cases.length || args.name !== undefined) throw new Error('A case relic needs a valid case_index.');
    item = evaluation.cases[args.case_index]; entry = item.id;
  } else {
    if (args.case_index !== undefined) throw new Error('A run-wide relic is addressed by name, not case_index.');
    entry = args.name ?? 'run';
  }
  if ((args.region !== undefined || args.compare !== undefined || args.detail !== undefined) && !['image', 'annotations'].includes(relic.media)) throw new Error('region and compare apply to image and annotations relics.');
  const bytes = store.read(runId, relic.id, entry);
  if (!bytes) throw new Error(`The ${args.version} version kept no "${relic.id}" relic ${item ? 'for that case' : `named ${entry}`}.`);
  const described = { relic: relic.id, version: args.version, media: relic.media, ...(item ? { case_index: args.case_index } : { name: entry }) };
  if (['text', 'json'].includes(relic.media)) {
    const offset = args.offset || 0;
    if (offset > bytes.length) throw new Error('Invalid relic offset.');
    const end = Math.min(bytes.length, offset + L.textBytes);
    return { result: { ...described, bytes: bytes.length, offset, content: bytes.subarray(offset, end).toString('utf8'), next_offset: end < bytes.length ? end : null }, images: [] };
  }
  if (args.offset) throw new Error('Only text and json relics are paged.');
  if (relic.media === 'image') {
    if (args.compare !== undefined) throw new Error('compare applies to annotations relics.');
    const shown = await previewImageBytes(bytes, { region: args.region, detail: args.detail, ...options });
    return { result: { ...described, ...shown.described }, images: shown.images };
  }
  // annotations: the shapes of every studied case on the same resource, drawn
  // on that resource, optionally with a second version beside them.
  // A picture over the resource size limit is carried as parts; joined in order they are the picture.
  const names = Object.hasOwn(item.resources, relic.resource) ? [relic.resource] : relic.resource_parts || [];
  const bindings = names.map(name => Object.hasOwn(item.resources, name) && item.resources[name]);
  if (!bindings.length || bindings.some(part => !validResourceBinding(part) || !evaluation.resources[part.resource_id])) throw new Error('The relic\'s resource is not available for that case.');
  const binding = bindings[0];
  const own = normalAnnotations(JSON.parse(bytes.toString('utf8')));
  if (!own) throw new Error('The kept relic is not readable.');
  const sharing = evaluation.cases.filter(other => other.resources[names[0]]?.resource_id === binding.resource_id).slice(0, L.overlayCases);
  const layer = run => {
    const seen = new Set(), shapes = [];
    for (const other of sharing) {
      const raw = store.read(run, relic.id, other.id);
      const value = raw ? normalAnnotations(JSON.parse(raw.toString('utf8'))) : null;
      for (const points of value?.shapes || []) { const key = JSON.stringify(points); if (!seen.has(key)) { seen.add(key); shapes.push(points); } }
    }
    return { shapes };
  };
  const versions = [args.version, ...(args.compare !== undefined && args.compare !== args.version ? [args.compare] : [])];
  const layers = versions.map(version => layer(kept(store, runs, version).runId));
  let image;
  try {
    const read = options.readResource || readCorpusResource, parts = [];
    for (const part of bindings) parts.push(await read(evaluation.resources[part.resource_id]));
    image = parts.length === 1 ? parts[0] : Buffer.concat(parts);
  } catch { throw new Error('Corpus resource is unavailable or failed integrity checks.'); }
  const region = args.region || own.view || undefined;
  const shown = await previewImageBytes(image, { region, detail: args.detail, annotate: { layers }, ...options });
  return { result: { ...described, resource: relic.resource, shapes_for_case: own.shapes.length,
    colours: Object.fromEntries(versions.map((version, index) => [version, ANNOTATION_COLOUR_NAMES[index]])), ...shown.described,
    ...(!region && own.shapes.length ? { region_of_this_case: boundingRegion(own.shapes, 1e9, 1e9) } : {}) }, images: shown.images };
}
