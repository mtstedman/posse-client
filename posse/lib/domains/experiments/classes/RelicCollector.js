import { EXPERIMENT_RELIC_LIMITS as L, EXPERIMENT_RETURNED_RELIC, EXPERIMENT_RELIC_NAME_PATTERN } from '../../../catalog/experiment-relics.js';
import { normalAnnotations } from '../functions/relics.js';

// Collects the relic lines of one run. Problems are counted, never thrown:
// a relic is feedback and must not be able to fail a measurement.
export class RelicCollector {
  constructor(plan, evaluation) {
    this.declared = new Map((plan.relics || []).map(item => [item.id, item]));
    this.cases = new Set(evaluation.cases.map(item => item.id));
    this.entries = new Map(); this.parts = new Map(); this.bytes = 0;
    this.rejected = { undeclared: 0, invalid: 0, oversized: 0, run_limit: 0 };
  }
  key(relic, entry) { return `${relic}\n${entry}`; }
  add(message) {
    const relic = this.declared.get(message?.relic);
    if (!relic) { this.rejected.undeclared++; return; }
    const caseScoped = relic.scope === 'case';
    const entry = caseScoped ? message.case_id : message.name ?? 'run';
    if ((caseScoped && (!this.cases.has(entry) || message.name !== undefined)) || (!caseScoped && (message.case_id !== undefined || !new RegExp(EXPERIMENT_RELIC_NAME_PATTERN).test(String(entry))))) { this.rejected.invalid++; return; }
    const key = this.key(relic.id, entry), textual = ['text', 'image'].includes(relic.media);
    let content = message.content;
    if (textual) {
      if (typeof content !== 'string') { this.parts.delete(key); this.rejected.invalid++; return; }
      content = (this.parts.get(key) || '') + content;
      if (content.length > L.entryBytes * 2) { this.parts.delete(key); this.rejected.oversized++; return; }
      if (message.more === true) { this.parts.set(key, content); return; }
      this.parts.delete(key);
    } else if (message.more !== undefined) { this.rejected.invalid++; return; }
    let bytes;
    if (relic.media === 'image') {
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(content) || content.length % 4) { this.rejected.invalid++; return; }
      bytes = Buffer.from(content, 'base64');
    } else if (relic.media === 'text') bytes = Buffer.from(content, 'utf8');
    else {
      const value = relic.media === 'annotations' ? normalAnnotations(content) : content;
      if (value === null || value === undefined) { this.rejected.invalid++; return; }
      // Kept in the same form a program writes, so it reads back the same way.
      bytes = Buffer.from(JSON.stringify(relic.media === 'annotations' ? { shapes: value.shapes.map(points => ({ points })), ...(value.view ? { view: value.view } : {}) } : value), 'utf8');
    }
    if (!bytes.length || bytes.length > L.entryBytes) { this.rejected[bytes.length ? 'oversized' : 'invalid']++; return; }
    if (!caseScoped && !this.entries.has(key) && [...this.entries.keys()].filter(item => item.startsWith(`${relic.id}\n`)).length >= L.names) { this.rejected.run_limit++; return; }
    const previous = this.entries.get(key)?.bytes.length || 0;
    if (this.bytes - previous + bytes.length > L.runBytes) { this.rejected.run_limit++; return; }
    this.bytes += bytes.length - previous;
    this.entries.set(key, { relic: relic.id, entry, media: relic.media, bytes });
  }
  // The harness's own relic: what the program returned for the case.
  returned(caseId, prediction) {
    let text = JSON.stringify(prediction ?? null);
    if (Buffer.byteLength(text) > L.returnedBytes) text = JSON.stringify({ cut: true, bytes: Buffer.byteLength(text), start: text.slice(0, L.returnedBytes / 2) });
    const bytes = Buffer.from(text, 'utf8');
    if (this.bytes + bytes.length > L.runBytes) { this.rejected.run_limit++; return; }
    this.bytes += bytes.length;
    this.entries.set(this.key(EXPERIMENT_RETURNED_RELIC.id, caseId), { relic: EXPERIMENT_RETURNED_RELIC.id, entry: caseId, media: 'json', bytes });
  }
  result() { return { entries: [...this.entries.values()], rejected: { ...this.rejected, unfinished: this.parts.size } }; }
}
