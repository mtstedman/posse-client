import fs from 'node:fs';
import path from 'node:path';
import { EXPERIMENT_RELIC_ID_PATTERN, EXPERIMENT_RELIC_NAME_PATTERN, EXPERIMENT_RELIC_MANIFEST_SCHEMA } from '../../../catalog/experiment-relics.js';
import { detectImageFormat } from '../../../shared/tools/functions/toolkit/image-codec.js';

const RUN = /^[a-f0-9-]{36}$/, CASE = /^[a-f0-9]{64}$/;
const IMAGE_EXTENSIONS = { png: 'png', jpeg: 'jpg', webp: 'webp', gif: 'gif' };

// Where run relics live: <root>/<run id>/manifest.json and
// <root>/<run id>/<relic id>/<case id or name>.<ext>. One directory per
// measured run; <root>/index.json names the baseline, accepted and latest runs.
export class ExperimentRelics {
  constructor(root) { this.root = path.resolve(root); }
  directory(runId) {
    if (!RUN.test(runId || '')) throw new Error('Invalid relic run.');
    return path.join(this.root, runId);
  }
  // Written beside its final place and renamed, so a reader never sees half a run.
  save(campaignId, runId, { entries, rejected }, contract) {
    const final = this.directory(runId), staging = `${final}.writing`;
    fs.rmSync(staging, { recursive: true, force: true }); fs.rmSync(final, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
    const relics = Object.fromEntries(contract.map(item => [item.id, { scope: item.scope, media: item.media, source: item.source, entries: {}, bytes: 0 }]));
    for (const item of entries) {
      const relic = relics[item.relic];
      if (!relic || !new RegExp(EXPERIMENT_RELIC_ID_PATTERN).test(item.relic) || !(relic.scope === 'case' ? CASE : new RegExp(EXPERIMENT_RELIC_NAME_PATTERN)).test(item.entry)) continue;
      const extension = item.media === 'text' ? 'txt' : item.media === 'image' ? IMAGE_EXTENSIONS[detectImageFormat(item.bytes)] : 'json';
      if (!extension) { rejected = { ...rejected, invalid: (rejected.invalid || 0) + 1 }; continue; }
      fs.mkdirSync(path.join(staging, item.relic), { recursive: true, mode: 0o700 });
      const file = `${item.entry}.${extension}`;
      fs.writeFileSync(path.join(staging, item.relic, file), item.bytes, { mode: 0o600 });
      relic.entries[item.entry] = file; relic.bytes += item.bytes.length;
    }
    const manifest = { schema: EXPERIMENT_RELIC_MANIFEST_SCHEMA, campaign_id: campaignId, run_id: runId, relics, rejected };
    fs.writeFileSync(path.join(staging, 'manifest.json'), JSON.stringify(manifest), { mode: 0o600 });
    fs.renameSync(staging, final);
    return manifest;
  }
  manifest(runId) {
    try { const value = JSON.parse(fs.readFileSync(path.join(this.directory(runId), 'manifest.json'), 'utf8')); return value.schema === EXPERIMENT_RELIC_MANIFEST_SCHEMA ? value : null; }
    catch { return null; }
  }
  read(runId, relic, entry) {
    const file = this.manifest(runId)?.relics?.[relic]?.entries?.[entry];
    if (typeof file !== 'string' || path.basename(file) !== file) return null;
    try { return fs.readFileSync(path.join(this.directory(runId), relic, file)); } catch { return null; }
  }
  // Keep the named runs, drop every other run directory, and say which is which.
  retain(labels, keep) {
    const kept = new Set([...Object.values(labels), ...keep].filter(Boolean));
    let entries = [];
    try { entries = fs.readdirSync(this.root); } catch { return; }
    for (const name of entries) if (name !== 'index.json' && !kept.has(name)) fs.rmSync(path.join(this.root, name), { recursive: true, force: true });
    fs.writeFileSync(path.join(this.root, 'index.json'), JSON.stringify({ ...labels, runs: [...kept] }), { mode: 0o600 });
  }
}
