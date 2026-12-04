// Run relics: cheap, declared by-products of a measurement that the roles may
// study afterwards. A relic is the tested program's own output or working
// state, never an expected answer. The plan declares which relics exist; the
// harness keeps them at one fixed place per run and serves them by name.
import { CORPUS_INSPECTION_DETAIL_SCHEMA } from './experiment-inspection.js';
export const EXPERIMENT_RELIC_MEDIA = ['text', 'json', 'image', 'annotations'];
export const EXPERIMENT_RELIC_SCOPES = ['case', 'run'];
export const EXPERIMENT_RELIC_VERSIONS = ['latest', 'accepted', 'baseline'];
export const EXPERIMENT_RELIC_ID_PATTERN = '^[a-z][a-z0-9_]{0,31}$';
export const EXPERIMENT_RELIC_NAME_PATTERN = '^[a-z0-9][a-z0-9_-]{0,31}$';
export const EXPERIMENT_RELIC_MANIFEST_SCHEMA = 'posse.experiment.relics.v1';
export const EXPERIMENT_RELIC_LIMITS = Object.freeze({
  declared: 8, entryBytes: 262144, runBytes: 64 * 1024 * 1024, returnedBytes: 8192, names: 16,
  shapes: 400, points: 64, textBytes: 4096, keptRuns: 3, overlayCases: 2000, preloadBytes: 16384 });

// Always present, with no work by the tested program.
export const EXPERIMENT_RETURNED_RELIC = Object.freeze({ id: 'returned', scope: 'case', media: 'json', source: 'harness',
  description: 'What the tested program returned for the case, exactly as it was scored. Very large answers are cut.' });

const text = maxLength => ({ type: 'string', minLength: 1, maxLength });
export const EXPERIMENT_RELICS_PLAN_SCHEMA = { type: 'array', maxItems: EXPERIMENT_RELIC_LIMITS.declared,
  description: `Run relics the tested program emits for the roles to study after a measurement. It writes one stdout line per relic, before the prediction of the case it belongs to: {"relic": id, "case_id": the case (case scope only), "name": short name (run scope, optional), "content": value}. content is a string for text, a base64 string for image, and a JSON value for json and annotations; a string longer than one line may be sent in parts by adding "more": true to every part but the last. annotations content is {"shapes": [{"points": [[x, y], ...]} or {"box": [x, y, width, height]}], "view": [x, y, width, height]} in pixels of the named resource; the harness draws the shapes on that resource when a role views the relic. Relics are feedback, not evidence: an undeclared, malformed or oversized relic is dropped and counted, and never fails the run. A relic must hold only what the program itself computed. The harness always adds the relic "returned": each case's returned answer.`,
  items: { type: 'object', additionalProperties: false, required: ['id', 'scope', 'media', 'description'], properties: {
    id: { type: 'string', pattern: EXPERIMENT_RELIC_ID_PATTERN }, scope: { enum: EXPERIMENT_RELIC_SCOPES }, media: { enum: EXPERIMENT_RELIC_MEDIA },
    description: text(300), preload: { type: 'boolean', description: 'Run-scoped text only: give the diagnostic and idea roles the accepted version\'s copy up front on every turn. For a short reference the program can recompute at each measurement, so it never goes stale.' }, resource: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,63}$', description: 'annotations only: the case resource alias the shapes are drawn on.' }, resource_parts: { type: 'array', minItems: 2, maxItems: 8, uniqueItems: true, items: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,63}$' }, description: 'annotations only: for cases that carry the resource as several files because it is over the resource size limit. The named resources, joined in this order, are the picture. Used for a case that does not carry resource itself.' } } } };

// Shown to the writer with the payload API, so a program can emit them.
export const EXPERIMENT_RELIC_PROTOCOL = Object.freeze({
  line: { relic: 'declared relic id', case_id: 'the case it belongs to (case scope only)', name: 'short name (run scope, optional)', content: 'string, base64 string or JSON value by media', more: 'true on every part of a long string but the last' },
  rules: 'One stdout line per relic, before the prediction of its case. Only declared relic ids are kept. Relics never affect scoring.' });

const integer = maximum => ({ type: 'integer', minimum: 0, maximum });
const version = { enum: EXPERIMENT_RELIC_VERSIONS, description: 'latest: the most recently measured candidate. accepted: the accepted version. baseline: the starting version.' };
export const EXPERIMENT_RELICS_TOOL = { name: 'test.relics', description: 'List the run relics kept for one measured version: per relic, how many of the cases you may study have one, and any named run-wide entries. See relics in the context for what each relic holds.',
  parameters: { type: 'object', additionalProperties: false, required: ['version'], properties: { version } } };
export const EXPERIMENT_RELIC_TOOL = { name: 'test.relic', description: 'View one run relic. Give case_index for a case relic or name for a run-wide one. text and json are paged with offset. An image is shown as pixels. annotations are drawn on their resource: region [x, y, width, height] in resource pixels chooses the area (default: the relic\'s own view) and includes the shapes of every studied case sharing that resource; compare draws a second version\'s shapes in another colour, so a change is visible at a glance.',
  parameters: { type: 'object', additionalProperties: false, required: ['relic', 'version'], properties: {
    relic: { type: 'string', pattern: EXPERIMENT_RELIC_ID_PATTERN }, version, case_index: integer(999999), name: { type: 'string', pattern: EXPERIMENT_RELIC_NAME_PATTERN },
    offset: integer(67108864), detail: CORPUS_INSPECTION_DETAIL_SCHEMA, region: { type: 'array', minItems: 4, maxItems: 4, items: integer(1000000) }, compare: { ...version, description: 'annotations only: a second version whose shapes are drawn in another colour.' } } } };
