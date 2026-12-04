import { EXPERIMENT_RELIC_LIMITS as L, EXPERIMENT_RETURNED_RELIC, EXPERIMENT_RELIC_VERSIONS } from '../../../catalog/experiment-relics.js';

// The relics a role can expect from every measurement of this plan.
export function relicContract(plan) {
  const declared = (plan.relics || []).map(item => ({ ...item, source: 'program' }));
  return [EXPERIMENT_RETURNED_RELIC, ...declared.filter(item => item.id !== EXPERIMENT_RETURNED_RELIC.id)];
}

export function relicContext(plan) {
  return { columns: ['id', 'scope', 'media', 'source', 'description'], rows: relicContract(plan).map(item => [item.id, item.scope, item.media, item.source, item.description]),
    versions: EXPERIMENT_RELIC_VERSIONS,
    rule: 'Run relics are kept from every measurement: the tested program\'s own output and working state, never an expected answer. test.relics lists what a version has; test.relic shows one. Prefer a relic to guessing what the program did.' };
}

// The accepted version's copy of every preloaded run relic, for a role's context. It is the program's own
// output from its latest accepted measurement, so it describes the code the roles are about to change.
export function preloadedRelics({ plan, store, runs }) {
  const out = []; let spent = 0;
  for (const item of (plan.relics || []).filter(relic => relic.preload)) {
    // Every named entry of the relic, in name order: a program may emit one per input it processes.
    const names = runs.accepted ? Object.keys(store.manifest(runs.accepted)?.relics?.[item.id]?.entries || {}).sort() : [];
    for (const name of names) {
      const bytes = store.read(runs.accepted, item.id, name);
      const room = L.preloadBytes - spent; if (!bytes || room <= 0) continue;
      const cut = bytes.length > room; spent += Math.min(bytes.length, room);
      out.push({ relic: item.id, name, version: 'accepted', content: bytes.subarray(0, room).toString('utf8'), ...(cut ? { truncated: true } : {}) });
    }
  }
  return out.length ? { run_reference: out } : {};
}

// A declared annotations relic needs its resource; nothing else is checked here
// that the schema does not already check.
export function relicPlanErrors(plan) {
  const errors = [], seen = new Set();
  for (const [index, item] of (plan.relics || []).entries()) {
    if (item.id === EXPERIMENT_RETURNED_RELIC.id || seen.has(item.id)) errors.push(`/relics/${index}: relic ids are unique and "returned" is reserved.`);
    seen.add(item.id);
    if (item.media === 'annotations' && (!item.resource || item.scope !== 'case')) errors.push(`/relics/${index}: an annotations relic is case-scoped and names the resource its shapes are drawn on.`);
    if (item.media !== 'annotations' && (item.resource || item.resource_parts)) errors.push(`/relics/${index}: only an annotations relic names a resource.`);
    if (item.resource_parts?.includes(item.resource)) errors.push(`/relics/${index}: resource_parts names the parts of the resource, not the resource itself.`);
    if (item.preload && (item.scope !== 'run' || item.media !== 'text')) errors.push(`/relics/${index}: only a run-scoped text relic can be preloaded.`);
  }
  return errors;
}

const finite = value => typeof value === 'number' && Number.isFinite(value);
function shapePoints(shape) {
  if (Array.isArray(shape?.box) && shape.box.length === 4 && shape.box.every(finite)) {
    const [x, y, w, h] = shape.box; return [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
  }
  if (Array.isArray(shape?.points) && shape.points.length >= 2 && shape.points.length <= L.points
    && shape.points.every(point => Array.isArray(point) && point.length === 2 && point.every(finite))) return shape.points.map(([x, y]) => [x, y]);
  return null;
}

// Only closed outlines of plain numbers survive: nothing a program writes
// here reaches a converter command line or an agent as text.
export function normalAnnotations(content) {
  if (!content || typeof content !== 'object' || !Array.isArray(content.shapes) || content.shapes.length > L.shapes) return null;
  const shapes = content.shapes.map(shapePoints);
  if (shapes.some(points => !points)) return null;
  const view = Array.isArray(content.view) && content.view.length === 4 && content.view.every(value => Number.isInteger(value) && value >= 0) && content.view[2] > 0 && content.view[3] > 0 ? content.view : null;
  return { shapes, ...(view ? { view } : {}) };
}

const COLOURS = [[255, 214, 0], [0, 200, 255]];
// Draw closed outlines on RGBA pixels. Each layer is { shapes, colour index };
// positions map from resource pixels through the viewed region and its scale.
export function drawAnnotations(rgba, width, height, layers, region, scale) {
  const put = (x, y, colour) => {
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const px = x + dx, py = y + dy;
      if (px < 0 || py < 0 || px >= width || py >= height) continue;
      const at = (py * width + px) * 4;
      rgba[at] = colour[0]; rgba[at + 1] = colour[1]; rgba[at + 2] = colour[2]; rgba[at + 3] = 255;
    }
  };
  const line = (x0, y0, x1, y1, colour) => {
    // Clip to a margin first, so a far-away shape costs nothing.
    if (Math.max(x0, x1) < -2 || Math.max(y0, y1) < -2 || Math.min(x0, x1) > width + 2 || Math.min(y0, y1) > height + 2) return;
    const steps = Math.min(8192, Math.max(1, Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)))));
    for (let step = 0; step <= steps; step++) put(Math.round(x0 + (x1 - x0) * step / steps), Math.round(y0 + (y1 - y0) * step / steps), colour);
  };
  let drawn = 0;
  for (const [index, layer] of layers.entries()) {
    const colour = COLOURS[index % COLOURS.length];
    for (const points of layer.shapes) {
      const mapped = points.map(([x, y]) => [(x - region[0]) / scale, (y - region[1]) / scale]);
      if (mapped.every(([x, y]) => x < 0 || y < 0 || x > width || y > height)) continue;
      drawn++;
      for (let i = 0; i < mapped.length; i++) { const a = mapped[i], b = mapped[(i + 1) % mapped.length]; line(a[0], a[1], b[0], b[1], colour); }
    }
  }
  return drawn;
}
export const ANNOTATION_COLOUR_NAMES = ['yellow', 'cyan'];
