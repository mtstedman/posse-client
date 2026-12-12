import { EXPERIMENT_CORPUS_EVALUATION_SCHEMA } from '../../../catalog/experiment-corpus.js';
import { stageCorpusInputs } from '../functions/corpus-inputs.js';
import { runtimeModuleRoots, stageRuntimeModules } from '../functions/runtime-modules.js';
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { experimentDigest } from "../functions/snapshots.js";
import { scorePrediction, hasLatencyMeasurement } from "../functions/evaluation.js";
import { EXPERIMENT_SANDBOX_LIMITS as L, EXPERIMENT_BUILD_LIMITS as B } from "../../../catalog/experiments.js";
import { createWriteStream } from "node:fs";
import { EXPERIMENT_LATENCY_METRIC as LATENCY, EXPERIMENT_TIMED_CORPUS_PROTOCOL } from '../../../catalog/experiment-measurement.js';

const exec = promisify(execFile);
const docker = "/usr/bin/docker";
const environment = () => ({ PATH: "/usr/bin:/bin", HOME: os.homedir(), XDG_RUNTIME_DIR: `/run/user/${process.getuid()}`, DOCKER_HOST: "unix:///var/run/docker.sock" });

// Operator-provisioned Linux backend. The guest receives payload + case inputs;
// the scoring code, labels, receipts, Docker socket and owner state stay outside.
// A transient systemd service owns the deadline even if the Node owner dies.
export class ExperimentSandbox {
  // `spawn` starts the systemd-run that supervises a container (replaceable in tests).
  constructor({ images = {}, artifactRoot = path.join(os.tmpdir(), `posse-experiment-builds-${process.getuid?.() ?? 0}`), spawn: start = spawn } = {}) { this.images = structuredClone(images); this.moduleRoots = new Map(); this.artifactRoot = artifactRoot; this.spawn = start; }
  fingerprint(plan, evaluation) { return experimentDigest({ profile: plan.runtime.profile, image: this.images[plan.runtime.profile], evaluation: plan.evaluation.digest, scratch_mb: plan.resources.scratch_mb, ...(plan.build ? { build: plan.build } : {}), protocol: hasLatencyMeasurement(evaluation) ? EXPERIMENT_TIMED_CORPUS_PROTOCOL : evaluation?.schema === EXPERIMENT_CORPUS_EVALUATION_SCHEMA ? "jsonl.corpus.v1" : "jsonl.numeric.v1" }); }
  async command(file, args, { timeout = 15000 } = {}) { return (await exec(file, args, { env: environment(), timeout, maxBuffer: 1048576 })).stdout.trim(); }
  identity(runId) {
    if (!/^[a-f0-9-]{36}$/.test(runId)) throw new Error("Invalid sandbox identity.");
    return `posse-experiment-${runId}`;
  }
  async preflight(plan) {
    // The setup schema allows more than an owner provisions; name what is over.
    for (const [field, limit] of [["cpu_count", L.cpus], ["memory_mb", L.memoryMB], ["wall_seconds", L.wallSeconds]])
      if (plan.resources[field] > limit) throw new Error(`Runtime profile is not provisioned within owner limits: plan.resources.${field} is ${plan.resources[field]}, above this owner's limit of ${limit}.`);
    const image = this.images[plan.runtime.profile];
    const scratch = plan.resources.scratch_mb ?? L.defaultScratchMB;
    if (process.platform !== "linux" || !/^sha256:[a-f0-9]{64}$/.test(image || "") || plan.runtime.dependencies.length
      || plan.resources.cpu_count > L.cpus || plan.resources.memory_mb > L.memoryMB || plan.resources.wall_seconds > L.wallSeconds
      || !Number.isInteger(scratch) || scratch < 1 || scratch > L.scratchMB
      || (plan.resources.scratch_mb !== undefined && scratch > plan.resources.memory_mb)) throw new Error("Runtime profile is not provisioned within owner limits.");
    if (plan.build && (!path.isAbsolute(plan.build.command[0]) || plan.build.wall_seconds > B.wallSeconds || plan.build.scratch_mb > L.scratchMB || plan.build.scratch_mb > plan.resources.memory_mb
      || plan.build.artifact.split("/").includes("..") || !path.basename(plan.build.artifact)))
      throw new Error("Build step is not within owner limits: it needs an absolute program, a deadline and scratch within limits, and an artifact path without \"..\".");
    const info = JSON.parse(await this.command(docker, ["info", "--format", "{{json .}}"]));
    if (info.OSType !== "linux" || info.CgroupVersion !== "2" || !info.MemoryLimit || !info.SwapLimit || !info.PidsLimit || !info.CpuCfsQuota
      || !info.SecurityOptions.some(option => option.startsWith("name=seccomp"))) throw new Error("Required sandbox isolation is unavailable.");
    const details = JSON.parse(await this.command(docker, ["image", "inspect", image]))[0];
    if (details.Id !== image || Object.keys(details.Config.Volumes || {}).length) throw new Error("Runtime image is not a supported immutable image.");
    this.moduleRoots.set(image, runtimeModuleRoots(details.Config.Labels));
    await this.command("/usr/bin/systemctl", ["--user", "show-environment"]);
  }
  async cleanup(runId) {
    const name = this.identity(runId);
    // Stop the independent supervisor before removing its container. Missing
    // resources are fine, but a daemon/query failure cannot prove cleanup.
    for (const unit of [name, `${name}-build`]) {
      await this.command("/usr/bin/systemctl", ["--user", "stop", `${unit}.service`]).catch(() => {});
      await this.command(docker, ["rm", "--force", unit]).catch(() => {});
    }
    const remaining = await this.command(docker, ["ps", "--all", "--quiet", "--filter", `name=^/${name}(-build)?$`]);
    if (remaining) throw Object.assign(new Error("Sandbox cleanup is unconfirmed."), { cleanupUnconfirmed: true });
    for (const entry of await fs.readdir(os.tmpdir())) {
      if (entry.startsWith(`${name}-`)) await fs.rm(path.join(os.tmpdir(), entry), { recursive: true, force: true });
    }
  }
  async run({ runId, plan, files, evaluation, signal, onObservation, onDiagnostic, onRelic, onPrediction }) {
    const name = this.identity(runId);
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), `${name}-`));
    let failure = null; let result;
    try {
      await fs.chmod(directory, 0o755);
      for (const [filename, content] of Object.entries(files)) {
        const destination = path.join(directory, filename);
        await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o755 });
        await fs.writeFile(destination, content, { flag: "wx", mode: 0o444 });
      }
      await stageRuntimeModules(directory, this.moduleRoots.get(this.images[plan.runtime.profile]) || {});
      const corpus = evaluation.schema === EXPERIMENT_CORPUS_EVALUATION_SCHEMA ? await stageCorpusInputs(evaluation, directory) : null;
      const built = plan.build ? await this.build({ runId, plan, files, signal, onDiagnostic }) : null;
      if (signal.aborted) throw new Error("Cancelled.");
      const executable = plan.runtime.profile === "node" ? "/usr/local/bin/node" : "/usr/local/bin/python3";
      await this.command(docker, ["create", "--name", name, "--pull=never", "--network=none", "--read-only", "--user=65534:65534",
        "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=64", `--memory=${plan.resources.memory_mb}m`,
        `--memory-swap=${plan.resources.memory_mb}m`, `--cpus=${plan.resources.cpu_count}`, "--ipc=private", "--cgroupns=private",
        `--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=${plan.resources.scratch_mb ?? L.defaultScratchMB}m`, "--shm-size=8m", "--ulimit=nofile=256:256", "--ulimit=core=0:0",
        "--log-driver=none", "--no-healthcheck", "--init", "--interactive", "--workdir=/payload", "--env=HOME=/tmp", "--env=PYTHONDONTWRITEBYTECODE=1",
        "--mount", `type=bind,src=${directory},dst=/payload,readonly,bind-propagation=rprivate`,
        ...(corpus ? ["--mount", `type=bind,src=${corpus.directory},dst=/input-files,readonly,bind-propagation=rprivate`] : []),
        ...(built ? ["--mount", `type=bind,src=${built.directory},dst=${B.mount},readonly,bind-propagation=rprivate`] : []),
        "--entrypoint", executable, this.images[plan.runtime.profile], ...(plan.runtime.profile === "python" ? ["-I", "-u"] : []), `/payload/${plan.entrypoint}`]);
      if (signal.aborted) throw new Error("Cancelled.");
      const child = this.spawn("/usr/bin/systemd-run", ["--user", "--quiet", "--pipe", "--wait", "--collect", `--unit=${name}`,
        `--property=RuntimeMaxSec=${plan.resources.wall_seconds}`, "--property=TimeoutStopSec=5",
        `--property=ExecStopPost=/bin/sh -c '${docker} rm -f ${name} >/dev/null 2>&1'`, "--", docker, "start", "--attach", "--interactive", name],
      { env: environment(), stdio: ["pipe", "pipe", "pipe"] });
      const { messages, observations } = await this.exchange(child, { runId, plan, evaluation, corpus, signal, onObservation, onDiagnostic, onRelic, onPrediction });
      result = { evidence_digest: experimentDigest({ evaluation: plan.evaluation.digest, image: this.images[plan.runtime.profile], files, messages,
        ...(hasLatencyMeasurement(evaluation) ? { protocol: EXPERIMENT_TIMED_CORPUS_PROTOCOL, observations } : {}) }) };
    } catch (error) { failure = error; }
    try { await this.cleanup(runId); } catch { throw Object.assign(new Error("Sandbox cleanup is unconfirmed."), { cleanupUnconfirmed: true }); }
    await fs.rm(directory, { recursive: true, force: true });
    if (failure) throw failure;
    return result;
  }
  // Compiles a candidate in its own container and keeps the one file it hands
  // over, by the digest of everything that went in. Same isolation as a
  // measurement (no network, read-only root, unprivileged user, no
  // capabilities) with two differences a compiler needs: scratch it may
  // execute from, and more processes. Nothing on the host is writable to it:
  // the artifact leaves on stdout, capped, and is written by the owner.
  async build({ runId, plan, files, signal, onDiagnostic }) {
    const image = this.images[plan.runtime.profile], spec = plan.build;
    const key = experimentDigest({ image, build: spec, files, memory_mb: plan.resources.memory_mb, cpu_count: plan.resources.cpu_count });
    const kept = path.join(this.artifactRoot, key), file = path.join(kept, path.basename(spec.artifact));
    try { await fs.access(file); await fs.utimes(kept, new Date(), new Date()); return { directory: kept, digest: key, reused: true }; } catch { /* Not built yet. */ }
    const name = `${this.identity(runId)}-build`;
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), `${name}-`));
    let failure = null, tail = "";
    const partial = path.join(directory, ".artifact");
    try {
      await fs.chmod(directory, 0o755);
      const payload = path.join(directory, "payload"); await fs.mkdir(payload, { mode: 0o755 });
      for (const [filename, content] of Object.entries(files)) {
        const destination = path.join(payload, filename);
        await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o755 });
        await fs.writeFile(destination, content, { flag: "wx", mode: 0o444 });
      }
      if (signal?.aborted) throw new Error("Cancelled.");
      await this.command(docker, ["create", "--name", name, "--pull=never", "--network=none", "--read-only", "--user=65534:65534",
        "--cap-drop=ALL", "--security-opt=no-new-privileges", `--pids-limit=${B.pids}`, `--memory=${plan.resources.memory_mb}m`,
        `--memory-swap=${plan.resources.memory_mb}m`, `--cpus=${plan.resources.cpu_count}`, "--ipc=private", "--cgroupns=private",
        `--tmpfs=/tmp:rw,exec,nosuid,nodev,size=${spec.scratch_mb}m`, "--shm-size=8m", "--ulimit=nofile=4096:4096", "--ulimit=core=0:0",
        "--log-driver=none", "--no-healthcheck", "--init", "--workdir=/payload", "--env=HOME=/tmp", "--env=TMPDIR=/tmp", "--env=CI=1", "--env=NO_COLOR=1",
        `--env=POSSE_BUILD_ARTIFACT=${spec.artifact}`, `--env=POSSE_BUILD_CPUS=${plan.resources.cpu_count}`,
        "--mount", `type=bind,src=${payload},dst=/payload,readonly,bind-propagation=rprivate`,
        // The command's own output is diagnostics; only the artifact goes to stdout.
        "--entrypoint", "/bin/sh", image, "-c", 'set -e; "$@" 1>&2; cat -- "$POSSE_BUILD_ARTIFACT"', "posse-build", ...spec.command]);
      if (signal?.aborted) throw new Error("Cancelled.");
      const child = this.spawn("/usr/bin/systemd-run", ["--user", "--quiet", "--pipe", "--wait", "--collect", `--unit=${name}`,
        `--property=RuntimeMaxSec=${spec.wall_seconds}`, "--property=TimeoutStopSec=5",
        `--property=ExecStopPost=/bin/sh -c '${docker} rm -f ${name} >/dev/null 2>&1'`, "--", docker, "start", "--attach", name],
      { env: environment(), stdio: ["ignore", "pipe", "pipe"] });
      await new Promise((resolve, reject) => {
        let bytes = 0, error = null;
        const out = createWriteStream(partial, { mode: 0o600 });
        // Killing systemd-run leaves its unit running, and the unit holds the pipes open until the build ends:
        // the unit is stopped and its container removed too, as a measurement's are.
        const stop = reason => {
          error ||= reason; child.kill("SIGTERM");
          void this.command("/usr/bin/systemctl", ["--user", "stop", `${name}.service`]).catch(() => {})
            .then(() => this.command(docker, ["rm", "--force", name])).catch(() => {});
        };
        const abort = () => stop(new Error("Cancelled."));
        signal?.addEventListener("abort", abort, { once: true });
        const timer = setTimeout(() => stop(new Error(`Build deadline of ${spec.wall_seconds} seconds exceeded.`)), (spec.wall_seconds + 10) * 1000);
        child.stdout.on("data", chunk => { bytes += chunk.length; if (bytes > B.artifactBytes) stop(new Error(`Build artifact exceeds ${B.artifactBytes} bytes.`)); else out.write(chunk); });
        child.stderr.on("data", chunk => { tail = (tail + chunk.toString("utf8")).slice(-B.diagnosticBytes); });
        child.on("error", reject);
        child.on("close", code => {
          clearTimeout(timer); signal?.removeEventListener("abort", abort);
          out.end(() => error ? reject(error) : code !== 0 ? reject(new Error(`Build failed (exit ${code}).`)) : bytes === 0 ? reject(new Error("Build produced an empty artifact.")) : resolve());
        });
      });
      await fs.mkdir(this.artifactRoot, { recursive: true, mode: 0o755 });
      const staging = await fs.mkdtemp(path.join(this.artifactRoot, ".staging-"));
      await fs.chmod(staging, 0o755);
      await fs.copyFile(partial, path.join(staging, path.basename(spec.artifact)));
      await fs.chmod(path.join(staging, path.basename(spec.artifact)), 0o555);
      try { await fs.rename(staging, kept); } catch { await fs.rm(staging, { recursive: true, force: true }); }
      await this.pruneArtifacts();
    } catch (error) { failure = Object.assign(error, { code: error.code || "experiment_build_failed", diagnostic: tail }); }
    await this.command("/usr/bin/systemctl", ["--user", "stop", `${name}.service`]).catch(() => {});
    await this.command(docker, ["rm", "--force", name]).catch(() => {});
    await fs.rm(directory, { recursive: true, force: true });
    if (failure) { if (tail) onDiagnostic?.(tail); throw failure; }
    return { directory: kept, digest: key, reused: false };
  }
  async pruneArtifacts() {
    const entries = [];
    for (const entry of await fs.readdir(this.artifactRoot)) {
      const stat = await fs.stat(path.join(this.artifactRoot, entry)).catch(() => null);
      if (stat?.isDirectory() && /^[a-f0-9]{64}$/.test(entry)) entries.push([entry, stat.mtimeMs]);
    }
    for (const [entry] of entries.sort((a, b) => b[1] - a[1]).slice(B.kept)) await fs.rm(path.join(this.artifactRoot, entry), { recursive: true, force: true });
  }
  // The owner times the entire response boundary, including input transport and
  // first-case startup. The guest can never supply its own elapsed duration.
  exchange(child, { runId, plan, evaluation, corpus, signal, onObservation, onDiagnostic, onRelic, onPrediction }) {
    const timed = hasLatencyMeasurement(evaluation), messages = [], observations = [];
    return new Promise((resolve, reject) => {
      let bytes = 0, buffer = '', error = null, pending = null, next = 0, advance = null, processing = false, closed = false, receivedAt;
      const stop = reason => { error ||= reason; child.kill('SIGTERM'); void this.cleanup(runId).catch(() => {}); };
      const abort = () => stop(new Error('Cancelled.'));
      signal.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(() => stop(Object.assign(new Error('Sandbox deadline exceeded.'), { kind: 'timeout' })), (plan.resources.wall_seconds + 10) * 1000);
      const started = process.hrtime.bigint();
      const input = item => JSON.stringify({ case_id: item.id, input: item.input, ...(corpus ? { files: corpus.cases.get(item.id) } : {}) }) + '\n';
      const admit = () => {
        advance = null;
        if (error || closed || pending) return;
        // A partial line or already-buffered output belongs to the previous
        // admission. It must never acquire the timer of a newly written input.
        if (buffer.trim() || child.stdout.readableLength) { stop(new Error('Unsolicited sandbox output.')); return; }
        buffer = '';
        if (next === evaluation.cases.length) { child.stdin.end(); return; }
        const item = evaluation.cases[next++];
        const line = input(item);
        pending = { id: item.id, started: process.hrtime.bigint() };
        child.stdin.write(line);
      };
      const consume = (line, received) => {
        if (!line.trim()) return;
        const message = JSON.parse(line);
        // A run relic is feedback beside the evidence: it is neither a prediction
        // nor part of the evidence digest, and a bad one cannot fail the run.
        if (message && typeof message.relic === 'string') { try { onRelic?.(message); } catch { /* Dropped. */ } return; }
        let measurement;
        if (timed) {
          if (!pending || message.case_id !== pending.id) throw new Error('Unsolicited or out-of-order prediction.');
          measurement = { [LATENCY]: Number(received - pending.started) / 1000000 };
          pending = null;
        }
        const observation = scorePrediction(evaluation, message, measurement);
        if (messages.some(item => item.case_id === message.case_id)) throw new Error('Duplicate prediction.');
        messages.push(message); observations.push(observation); onObservation(observation);
        try { onPrediction?.(message); } catch { /* The returned-answer relic is optional. */ }
      };
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        if (error) return;
        // Do not let callbacks or a synchronous stream write re-enter parsing
        // and release a new case while this chunk still contains old bytes.
        if (processing) { stop(new Error('Reentrant sandbox output.')); return; }
        processing = true;
        const received = receivedAt = process.hrtime.bigint();
        bytes += Buffer.byteLength(chunk); buffer += chunk;
        try {
          if (bytes > plan.resources.max_output_bytes) throw Object.assign(new Error('Output limit exceeded.'), { kind: 'output' });
          let newline;
          while (!error && (newline = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
            if (Buffer.byteLength(line) > 65536) throw Object.assign(new Error('Output limit exceeded.'), { kind: 'output' });
            consume(line, received);
          }
          if (Buffer.byteLength(buffer) > 65536) throw Object.assign(new Error('Output limit exceeded.'), { kind: 'output' });
          if (timed && !pending && buffer.trim()) throw new Error('Unsolicited sandbox output.');
          // Consume the complete chunk before deferring the next admission to
          // the event loop. Extra complete or partial predictions fail first.
          if (timed && !pending && !advance && !error) advance = setImmediate(admit);
        } catch (err) { stop(err); }
        finally { processing = false; }
      });
      child.stderr.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > plan.resources.max_output_bytes) stop(Object.assign(new Error('Output limit exceeded.'), { kind: 'output' }));
        else if (onDiagnostic) { try { onDiagnostic(chunk); } catch (error) { stop(error); } }
      });
      child.stdin.on('error', err => stop(err));
      child.on('error', err => { error ||= err; });
      child.on('close', code => {
        closed = true; clearTimeout(timer); if (advance) clearImmediate(advance); signal.removeEventListener('abort', abort);
        try { if (!error && buffer) consume(buffer, receivedAt); } catch (err) { error = err; }
        // The unit's RuntimeMaxSec ends an overrunning payload before the owner timer.
        const overran = Number(process.hrtime.bigint() - started) / 1e9 >= plan.resources.wall_seconds;
        if (error || code !== 0 || messages.length !== evaluation.cases.length) reject(error || Object.assign(new Error('Incomplete or failed test execution.'), overran ? { kind: 'timeout' } : {}));
        else resolve({ messages, observations });
      });
      if (signal.aborted) abort();
      else if (timed) admit();
      else child.stdin.end(evaluation.cases.map(input).join(''));
    });
  }
}
