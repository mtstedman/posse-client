import { AGENT_INPUT_IMAGES } from '../../../catalog/agent.js';
import { EXPERIMENT_RUNNER_STATES as R } from '../../../catalog/experiments.js';
import { EXPERIMENT_CORPUS_INSPECT_TOOL } from '../../../catalog/experiment-inspection.js';
import { EXPERIMENT_RELIC_TOOL } from '../../../catalog/experiment-relics.js';
import { validateToolArguments } from '../../../shared/tools/functions/schema-validation.js';

export const inlineImageAccepted = image => !!image && AGENT_INPUT_IMAGES.mimeTypes.includes(image.mimeType) && typeof image.data === "string"
  && image.data.length > 0 && image.data.length <= AGENT_INPUT_IMAGES.maxBase64Chars && image.data.length % 4 === 0;

export function evidenceFailure(operation, detail) {
  return Object.assign(new Error(String(detail).slice(0, 500)), { code: R.EVIDENCE, operation });
}

// These references originate only in a successful diagnostic view of the development split.
// Pin measured run IDs because "latest" and "accepted" can move before a queued brief runs.
export function viewedEvidence(access, args, view) {
  if (!Number.isInteger(args.case_index) || view.images?.length !== 1 || !inlineImageAccepted(view.images[0])) return null;
  const region = view.result?.view?.region || args.region;
  const runs = Object.fromEntries([args.version, args.compare].filter(Boolean).map(version => [version, access.runs?.[version]]));
  return { request: { ...args, ...(region ? { region } : {}) }, runs };
}

export function evidenceRunIds(record) {
  const refs = [...(record?.idea_queue?.proposals || []).map(p => p.evidence),
    ...Object.values(record?.development || {}).map(d => d.evidence),
    ...(record?.diagnoses?.at(-1)?.findings || []).map(f => f.view)].filter(Boolean);
  return refs.flatMap(ref => Object.values(ref.runs));
}

export async function openWriterEvidence(ref, tools, signal) {
  const images = [], labels = [];
  async function open(tool, args) {
    try {
      signal.throwIfAborted();
      const handler = tools.find(entry => entry.tool.name === tool.name);
      if (!handler) throw new Error('Required tool unavailable to the writer.');
      const validation = validateToolArguments(handler.tool, args);
      if (!validation.ok) throw new Error('Evidence arguments do not match the writer tool schema.');
      const view = await handler.run(args);
      if (view.images?.length !== 1 || !inlineImageAccepted(view.images[0])) throw new Error('No deliverable image returned.');
      return view;
    } catch (error) {
      signal.throwIfAborted();
      throw evidenceFailure(tool.name, error.message);
    }
  }
  const overlay = await open(EXPERIMENT_RELIC_TOOL, ref.request);
  if (overlay.result.resource) {
    const { case_index, detail } = ref.request;
    const region = overlay.result.view?.region || ref.request.region;
    const source = await open(EXPERIMENT_CORPUS_INSPECT_TOOL, { case_index, alias: overlay.result.resource, format: 'image', offset: 0,
      ...(region ? { region } : {}), ...(detail ? { detail } : {}) });
    labels.push('source'); images.push(source.images[0]);
  }
  labels.push(ref.request.relic); images.push(overlay.images[0]);
  return { images, receipt: { ...ref, images: labels } };
}
