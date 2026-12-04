import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { dispatchFailureMessage } from '../../agents/functions/dispatch-cli.js';

// A provider that declines a prompt outright (a policy or safety screen)
// answers before any generation, so no usage comes back. That is a different
// event from lost accounting, and one false positive must not cost a run.
// Matched on the provider's own wording only.
const REFUSED = /flagged as potentially violating|usage polic(?:y|ies)|content[_ ]policy|content management policy|safety system|invalid prompt/i;
export const PROVIDER_REFUSAL_LIMITS = { consecutive: 2, kept: 8, reasonChars: 500 };
export const PROVIDER_REFUSED = 'provider_refused';
export const PROVIDER_REFUSED_REPEATEDLY = 'provider_refused_repeatedly';

export function providerRefusalReason(error) {
  const reason = dispatchFailureMessage(error).replace(/\s+/g, ' ').slice(0, PROVIDER_REFUSAL_LIMITS.reasonChars);
  return REFUSED.test(reason) ? reason : null;
}

const digest = text => createHash('sha256').update(String(text ?? '')).digest('hex');
const part = text => ({ chars: String(text ?? '').length, sha256: digest(text) });

// What was sent, in parts, so the part a provider objected to can be found:
// identical digests across refusals point at fixed text, differing ones at
// the turn's own content.
export function refusalEntry({ id, role, call, iteration, request, reason, at }) {
  return { at, experiment: id, role, call, agent_call_id: `experiment-${id}-${role}-${call}`, ...(iteration ? { iteration } : {}),
    model: request.model, reasoning_effort: request.reasoning_effort ?? null, reason,
    system_prompt: part(request.system_prompt),
    messages: request.messages.map(message => ({ role: message.role, ...part(typeof message.content === 'string' ? message.content : JSON.stringify(message.content)) })),
    tools: request.tools.map(tool => tool.name),
    images: (request.images || []).map(image => ({ mime_type: image.mimeType, base64_chars: image.data.length, sha256: digest(image.data) })) };
}

// Kept beside the prompt log: one summary line per refusal, and the refused
// request whole (pictures as digests) so it can be read, bisected or resent.
// Never throws: a log that cannot be written must not turn a survivable
// refusal into a failure.
export async function logProviderRefusal(dir, entry, request) {
  if (!dir) return null;
  try {
    const folder = path.join(dir, 'provider-refusals'); await fs.mkdir(folder, { recursive: true, mode: 0o700 });
    const file = path.join(folder, `${entry.agent_call_id}.json`);
    await fs.writeFile(file, JSON.stringify({ ...entry, request: { ...request, images: entry.images } }, null, 1), { mode: 0o600 });
    await fs.appendFile(path.join(dir, 'provider-refusals.jsonl'), `${JSON.stringify({ ...entry, request_file: file })}\n`, { mode: 0o600 });
    return file;
  } catch { return null; }
}
