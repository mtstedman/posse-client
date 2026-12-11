import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { SCRIPT_TOOL_ENTRY_EFFECTS, SCRIPT_TOOL_LIMITS, SCRIPT_TOOL_MANIFEST_FILE, SCRIPT_TOOL_MEDIA_KINDS, SCRIPT_TOOL_AGENT_TEMPLATE } from "../../../catalog/custom-tools.js";
import { automationDataDir, repositoryID } from "../functions/paths.js";
import { demand, digest, schemaCheck } from "../functions/policy.js";
import { normalizeScriptManifest, parseParamSpec, renderScriptTemplate, validScriptEnvName, validScriptToolName } from "../functions/script-tools.js";
import { runScriptTool } from "../functions/script-runner.js";
import { runMediaTool } from "../functions/media-runner.js";

const SECRET_KIND = "script_secrets";
// Per-run spend cap of an agent-invocation tool whose manifest sets none.
const AGENT_TOOL_DEFAULT_SPEND_CAP_USD = 1;

// Operator-authored script tools in <automation data dir>/tools/<name>/.
// A tool becomes an automation entry only after a passing test; the entry
// pins the digest of its manifest and script, so an edit needs a new test and
// new grants before agents can call it again. Secrets are owner-held and
// write-only: they are injected into the declaring tool's process and never
// returned by any operation.
export class ScriptToolRegistry {
  constructor(service, { dir = path.join(automationDataDir(), "tools"), now = () => Date.now(), mediaGenerators = undefined } = {}) {
    this.service = service; this.store = service.store; this.dir = dir; this.now = now; this.mediaGenerators = mediaGenerators;
    service.scripts = this;
  }
  entryID(name) { return `script:${name}`; }
  load(name) {
    demand(validScriptToolName(name), `${JSON.stringify(name)} is not a script tool name`, "script_invalid");
    const dir = path.join(this.dir, name), manifestPath = path.join(dir, SCRIPT_TOOL_MANIFEST_FILE);
    demand(fs.existsSync(manifestPath), `No script tool named ${name} (expected ${manifestPath})`, "script_not_found");
    const raw = readBounded(manifestPath, SCRIPT_TOOL_LIMITS.MAX_MANIFEST_BYTES);
    let parsed;
    try { parsed = JSON.parse(raw.toString("utf8")); } catch (error) { demand(false, `Script tool ${name}: ${SCRIPT_TOOL_MANIFEST_FILE} is not valid JSON (${error.message})`, "script_invalid"); }
    const manifest = normalizeScriptManifest(parsed);
    demand(manifest.name === name, `Script tool ${name}: manifest name ${JSON.stringify(manifest.name)} must match its folder`, "script_invalid");
    const realDir = fs.realpathSync(dir);
    // A media tool is its manifest: the owner generates, so no script exists.
    if (manifest.generate || manifest.invoke_agent) return { manifest, dir: realDir, entryPath: null, digest: digest({ manifest }) };
    let entryPath;
    try { entryPath = fs.realpathSync(path.join(dir, ...manifest.entry.split("/"))); } catch { demand(false, `Script tool ${name}: entry ${manifest.entry} does not exist`, "script_invalid"); }
    const relative = path.relative(realDir, entryPath);
    demand(relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative), `Script tool ${name}: entry must stay inside the tool folder`, "script_invalid");
    const info = fs.statSync(entryPath);
    demand(info.isFile(), `Script tool ${name}: entry ${manifest.entry} must be a regular file`, "script_invalid");
    const script = readBounded(entryPath, SCRIPT_TOOL_LIMITS.MAX_ENTRY_BYTES);
    const scriptDigest = createHash("sha256").update(script).digest("hex");
    return { manifest, dir: realDir, entryPath, digest: digest({ manifest, script_sha256: scriptDigest }) };
  }
  // Every tool folder with its load error, if any, plus test and secret state.
  list() {
    return this.names()
      .map(name => { try { return this.status(this.load(name)); } catch (error) { return { name, error: error.message, error_code: error.code || "script_invalid" }; } });
  }
  // Every tool folder's name, broken ones included, without loading any.
  names() {
    if (!fs.existsSync(this.dir)) return [];
    return fs.readdirSync(this.dir, { withFileTypes: true })
      .filter(item => item.isDirectory() && !item.name.startsWith("."))
      .map(item => item.name).sort();
  }
  status(tool) {
    const entry = this.store.get("entries", this.entryID(tool.manifest.name));
    const published = entry?.enabled ? entry.digest : null;
    const ready = published === tool.digest && (!tool.manifest.invoke_agent || this.agentTools?.available(tool.manifest.invoke_agent));
    return {
      name: tool.manifest.name, description: tool.manifest.description, effect: tool.manifest.effect, digest: tool.digest,
      published_digest: published, tested: Boolean(ready), stale: Boolean(published) && !ready,
      secrets: this.secretStatus(tool.manifest), dir: tool.dir,
      // An agent tool names the agent it runs, so a list can show subagents.
      ...(tool.manifest.invoke_agent ? { invoke_agent: tool.manifest.invoke_agent } : {}),
    };
  }
  // `repoPath` lets a client match grants to its repository without
  // re-deriving repository IDs.
  show(name, { repoPath = "" } = {}) {
    const tool = this.load(name);
    return {
      ...this.status(tool), manifest: tool.manifest, grants: this.store.list("grants").filter(grant => grant.tool === this.entryID(name)),
      ...(typeof repoPath === "string" && path.isAbsolute(repoPath) ? { context_repo_id: repositoryID(repoPath) } : {}),
    };
  }
  create(spec) {
    let { name, template = "bash", description, effect = "read", params = [], input_schema = null,
      inputs = null, output_schema = null, env = [], secrets = [], generate = null, invoke_agent = null, timeout_seconds } = spec || {};
    demand(validScriptToolName(name), "Tool name must be lower-case like orders.lookup", "script_invalid");
    demand(timeout_seconds === undefined || Number.isInteger(timeout_seconds), "timeout_seconds must be an integer", "script_invalid");
    // A media tool is only its generation settings; dropping these silently
    // would create a tool that is not what was asked for.
    demand(!SCRIPT_TOOL_MEDIA_KINDS.includes(template) || (!params.length && !env.length && !secrets.length && inputs == null),
      "An image or video tool takes no --param, --env, --secret or operator inputs; it has a prompt and its generation settings", "script_invalid");
    const variables = [
      ...env.map(item => typeof item === "string" ? { name: item.split("=")[0], ...(item.includes("=") ? { default: item.slice(item.indexOf("=") + 1) } : {}) } : item),
      ...secrets.map(secret => ({ name: secret, secret: true })),
    ];
    if (template === SCRIPT_TOOL_AGENT_TEMPLATE) {
      demand(this.agentTools, "Agent runtime is unavailable", "capability_unavailable");
      demand(!env.length && !secrets.length && !params.length && !generate, "An agent tool has no script, environment or generation settings", "script_invalid");
      invoke_agent = this.agentTools.pin(invoke_agent);
    } else demand(invoke_agent == null, "Only agent tools accept invoke_agent", "script_invalid");
    const rendered = renderScriptTemplate({
      name, template, effect, env: variables,
      description: String(description || "").trim() || `TODO: describe what ${name} does and when to use it`,
      params: params.map(param => typeof param === "string" ? parseParamSpec(param) : param),
      inputSchema: input_schema, userInputSchema: inputs, outputSchema: output_schema, generate, invokeAgent: invoke_agent,
    });
    const manifest = timeout_seconds === undefined ? rendered.manifest : normalizeScriptManifest({ ...rendered.manifest, timeout_seconds });
    const dir = path.join(this.dir, name);
    demand(!fs.existsSync(dir), `${dir} already exists; edit it or pick another name`, "script_invalid");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, SCRIPT_TOOL_MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    if (rendered.entry) fs.writeFileSync(path.join(dir, rendered.entry), rendered.script, { mode: 0o700, flag: "wx" });
    return { name, dir, entry: rendered.entry, manifest };
  }
  saveManifest(name, spec, expectedDigest) {
    const tool = this.load(name);
    demand(typeof expectedDigest === "string" && expectedDigest === tool.digest, "Tool changed since it was opened; reload before saving", "script_changed");
    const existing = tool.manifest;
    const fields = spec || {};
    const { description, effect = existing.effect, input_schema = null, inputs = null, output_schema = null, env, secrets, generate = null, invoke_agent = null, timeout_seconds } = fields;
    demand(timeout_seconds === undefined || Number.isInteger(timeout_seconds), "timeout_seconds must be an integer", "script_invalid");
    demand(existing.generate || generate == null, `${name} is a script tool; only image and video tools take generation settings`, "script_invalid");
    // A setting the spec does not name keeps its stored value. Environment
    // variables and secrets merge per kind. The agent-facing params, caller
    // inputs and output schema are one field set (inputs may not overlap the
    // params), so naming any of them rewrites all three, as the Bossy editor
    // sends them; naming none keeps the stored set.
    const variables = [
      ...(env === undefined ? existing.env.filter(item => !item.secret)
        : env.map(item => typeof item === "string" ? { name: item.split("=")[0], ...(item.includes("=") ? { default: item.slice(item.indexOf("=") + 1) } : {}) } : item)),
      ...(secrets === undefined ? existing.env.filter(item => item.secret) : secrets.map(secret => ({ name: secret, secret: true }))),
    ];
    const rewritesFields = ["input_schema", "inputs", "output_schema"].some(key => fields[key] !== undefined);
    // Re-render to normalize the edited schemas, then keep the tool's own
    // entry/interpreter so its existing script stays valid. The manifest is
    // part of the tool digest, so this write makes its test and grants stale.
    // A media tool keeps its kind; provider, model, folder and arguments
    // may change, and unsupplied ones stay as they are.
    // A new provider without a model takes that provider's default model:
    // the old provider's model name means nothing to it.
    const changesProvider = generate?.provider && String(generate.provider).trim().toLowerCase() !== existing.generate?.provider;
    demand(existing.invoke_agent || invoke_agent == null, "Cannot change a script into an agent tool", "script_invalid");
    const rendered = existing.invoke_agent ? renderScriptTemplate({
      name, template: SCRIPT_TOOL_AGENT_TEMPLATE, description: String(description || "").trim() || existing.description,
      inputSchema: input_schema || existing.params, userInputSchema: inputs || existing.inputs,
      outputSchema: output_schema || existing.output_schema, env: variables,
      invokeAgent: this.agentTools.pin(invoke_agent || existing.invoke_agent),
    }) : existing.generate ? renderScriptTemplate({
      name, template: existing.generate.kind, description: String(description || "").trim() || existing.description,
      inputSchema: input_schema || existing.params,
      generate: { ...existing.generate, ...(changesProvider && !generate.model ? { model: "" } : {}), ...(generate || {}), kind: existing.generate.kind },
    }) : renderScriptTemplate({
      name, template: "bash", effect,
      description: String(description || "").trim() || existing.description,
      params: [], inputSchema: rewritesFields ? input_schema : existing.params,
      userInputSchema: rewritesFields ? inputs : existing.inputs ?? null,
      outputSchema: rewritesFields ? output_schema : existing.output_schema ?? null, env: variables,
    });
    const spendCap = fields.spend_cap_usd === undefined ? existing.spend_cap_usd : fields.spend_cap_usd;
    const manifest = normalizeScriptManifest({
      ...rendered.manifest, name, ...(existing.generate || existing.invoke_agent ? {} : { entry: existing.entry, interpreter: existing.interpreter,
        exit_codes_are_data: spec?.exit_codes_are_data ?? existing.exit_codes_are_data }),
      timeout_seconds: timeout_seconds === undefined ? existing.timeout_seconds : timeout_seconds, max_output_bytes: existing.max_output_bytes,
      ...(spendCap === undefined ? {} : { spend_cap_usd: spendCap }),
    });
    const manifestPath = path.join(tool.dir, SCRIPT_TOOL_MANIFEST_FILE);
    const temporary = path.join(tool.dir, `.manifest-${randomUUID()}`);
    try {
      fs.writeFileSync(temporary, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      fs.renameSync(temporary, manifestPath);
    } finally { try { fs.unlinkSync(temporary); } catch {} }
    return this.show(name);
  }
  code(name) {
    const tool = this.load(name);
    demand(!tool.manifest.invoke_agent, `${name} invokes an agent and has no script`, "script_invalid");
    demand(!tool.manifest.generate, `${name} is a media tool and has no script; change its provider, model or folder in its settings`, "script_invalid");
    return { name, code: new TextDecoder("utf-8", { fatal: true }).decode(readBounded(tool.entryPath, SCRIPT_TOOL_LIMITS.MAX_ENTRY_BYTES)), digest: tool.digest };
  }
  saveCode(name, code, expectedDigest) {
    const tool = this.load(name);
    demand(!tool.manifest.invoke_agent, `${name} invokes an agent and has no script`, "script_invalid");
    demand(!tool.manifest.generate, `${name} is a media tool and has no script; change its provider, model or folder in its settings`, "script_invalid");
    demand(typeof expectedDigest === "string" && expectedDigest === tool.digest, "Tool changed since its code was opened; reload before saving", "script_changed");
    demand(typeof code === "string" && !code.includes("\0") && Buffer.byteLength(code) <= SCRIPT_TOOL_LIMITS.MAX_ENTRY_BYTES,
      `Tool code must be UTF-8 text of at most ${SCRIPT_TOOL_LIMITS.MAX_ENTRY_BYTES} bytes`, "script_invalid");
    const temporary = path.join(tool.dir, `.code-${randomUUID()}`);
    try {
      fs.writeFileSync(temporary, code, { mode: fs.statSync(tool.entryPath).mode & 0o777, flag: "wx" });
      fs.renameSync(temporary, tool.entryPath);
    } finally { try { fs.unlinkSync(temporary); } catch {} }
    return this.show(name);
  }
  validateOutput(tool, result) {
    if (result.ok && tool.manifest.output_schema) {
      demand(result.output_json !== undefined, `Script tool ${tool.manifest.name} must print one JSON object matching output_schema`, "script_output_invalid");
      schemaCheck(tool.manifest.output_schema, result.output_json);
    }
  }
  entryFor(tool) {
    return {
      id: this.entryID(tool.manifest.name), source: "script", kind: "script", script: tool.manifest.name,
      description: tool.manifest.description, input_schema: tool.manifest.params, output_schema: { type: "object" },
      effect: SCRIPT_TOOL_ENTRY_EFFECTS[tool.manifest.effect],
      // An agent tool's manifest may raise the default spend cap; each run
      // is still bounded by the caller's remaining budget (AutomationService).
      limits: { wall_time_seconds: Math.min(3600, tool.manifest.timeout_seconds + 10), calls: 1, turns: 1,
        spend_cap_usd: (tool.manifest.invoke_agent && tool.manifest.spend_cap_usd) || AGENT_TOOL_DEFAULT_SPEND_CAP_USD },
      enabled: true, digest: tool.digest,
    };
  }
  // The entry is callable only while the folder still holds the tested script.
  available(entry) {
    try { const tool = this.load(entry.script); return tool.digest === entry.digest && (!tool.manifest.invoke_agent || this.agentTools?.available(tool.manifest.invoke_agent)); } catch { return false; }
  }
  // Runs the tool against operator input; a pass publishes this exact digest
  // as the tool's entry and revokes grants that pinned an older version.
  async test(name, input = {}, privateInputs = {}, { signal } = {}) {
    const tool = this.load(name);
    schemaCheck(tool.manifest.params, input);
    const selected = this.selectInputs(tool, privateInputs);
    const result = tool.manifest.invoke_agent
      ? await this.agentTools.run(tool, input, { privateInputs: selected, signal, invocation: { unbudgeted: true } })
      : tool.manifest.generate
      ? await runMediaTool(tool, input, { signal, generators: this.mediaGenerators })
      : await runScriptTool(tool, { ...input, ...selected }, { secrets: this.secretValues(tool.manifest), privateInputs: selected, signal });
    signal?.throwIfAborted();
    if (!result.ok) return { tool: name, digest: tool.digest, result, published: null, revoked_grants: [] };
    this.validateOutput(tool, result);
    const entry = this.entryFor(tool);
    this.store.put("entries", entry.id, entry);
    this.store.put("tests", tool.digest, { passed: true, tool: entry.id, tested_at: new Date(this.now()).toISOString() });
    const revoked = this.store.list("grants").filter(grant => grant.tool === entry.id && grant.enabled && grant.digest !== tool.digest).map(grant => this.service.revoke(grant.id).id);
    return { tool: name, digest: tool.digest, result, published: { id: entry.id, digest: entry.digest }, revoked_grants: revoked };
  }
  // Grants the tested version to roles in one repository (by path, so
  // clients never re-derive repository IDs) or to standalone sessions. The
  // grant ID is stable per tool, scope, and roles, so re-granting after a
  // re-test replaces the revoked grant instead of piling up new ones.
  grant(name, { repoPath = "", standalone = false, roles = ["dev"], unattended = false } = {}) {
    const tool = this.load(name), entry = this.store.get("entries", this.entryID(name));
    demand(entry?.enabled && this.available(entry) && entry.digest === tool.digest, `${name} has no passing test for its current version; run \`posse tools test ${name}\` first`, "invalid_request");
    demand(standalone || (typeof repoPath === "string" && path.isAbsolute(repoPath)), "A repository grant needs an absolute repo path", "invalid_request");
    const roleList = [...new Set((Array.isArray(roles) ? roles : [roles]).map(role => String(role).trim()).filter(Boolean))].sort();
    demand(roleList.length > 0, "A grant needs at least one role", "invalid_request");
    const repoID = standalone ? undefined : repositoryID(repoPath);
    const id = `script-${name}-${createHash("sha256").update(JSON.stringify([repoID || "standalone", roleList])).digest("hex").slice(0, 10)}`;
    return this.service.grant({
      id, tool: entry.id, digest: entry.digest, scope: standalone ? "standalone" : "repository",
      ...(repoID ? { repo_id: repoID } : {}), roles: roleList, operations: ["describe", "invoke"], unattended: Boolean(unattended),
    });
  }
  // AutomationService execute() hook for kind "script".
  async run(entry, input, { signal, privateInputs = {}, invocation = null, check = undefined, usage = undefined } = {}) {
    const tool = this.load(entry.script);
    demand(tool.digest === entry.digest, `Script tool ${entry.script} changed since it was tested; run \`posse tools test ${entry.script}\``, "script_changed");
    schemaCheck(tool.manifest.params, input);
    const selected = this.selectInputs(tool, privateInputs);
    const result = tool.manifest.invoke_agent
      ? await this.agentTools.run(tool, input, { signal, privateInputs: selected, invocation, check, usage })
      : tool.manifest.generate
      ? await runMediaTool(tool, input, { signal, generators: this.mediaGenerators })
      : await runScriptTool(tool, { ...input, ...selected }, { secrets: this.secretValues(tool.manifest), privateInputs: selected, signal });
    demand(tool.manifest.invoke_agent || !result.timed_out, `Script tool ${entry.script} timed out after ${tool.manifest.timeout_seconds}s`, "script_timeout");
    // A failing script fails its run, so run history, schedules, recipe
    // steps and skill tests see it: killed by a signal, or a non-zero exit
    // the manifest does not declare as data (the runner then reports ok).
    // The result rides on the error for the run record and calling agents.
    // An agent tool reports its child's own status instead.
    if (!tool.manifest.invoke_agent && !result.ok) {
      throw Object.assign(new Error(result.signal ? `Script tool ${entry.script} was killed by ${result.signal}`
        : `Script tool ${entry.script} failed with exit code ${result.exit_code}`), { code: "script_failed", result });
    }
    this.validateOutput(tool, result);
    return result;
  }
  selectInputs(tool, supplied) {
    if (!tool.manifest.inputs) return {};
    const selected = Object.fromEntries(Object.keys(tool.manifest.inputs.properties)
      .filter(key => Object.hasOwn(supplied, key)).map(key => [key, supplied[key]]));
    schemaCheck(tool.manifest.inputs, selected);
    return selected;
  }
  declaredSecret(tool, name) {
    const manifest = this.load(tool).manifest;
    demand(validScriptEnvName(name) && manifest.env.some(item => item.secret && item.name === name), `${tool} does not declare a secret named ${name}; add {"name":"${name}","secret":true} to its env in ${SCRIPT_TOOL_MANIFEST_FILE}`, "script_invalid");
    return manifest;
  }
  setSecret(tool, name, value) {
    this.declaredSecret(tool, name);
    demand(typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= SCRIPT_TOOL_LIMITS.MAX_SECRET_BYTES && !value.includes("\0"), `A secret must be 1-${SCRIPT_TOOL_LIMITS.MAX_SECRET_BYTES} bytes without NUL characters`, "script_invalid");
    this.store.put(SECRET_KIND, `${tool}/${name}`, { value, set_at: new Date(this.now()).toISOString() });
    return { tool, name, set: true, fingerprint: fingerprint(value) };
  }
  unsetSecret(tool, name) {
    this.declaredSecret(tool, name);
    const existed = Boolean(this.store.get(SECRET_KIND, `${tool}/${name}`));
    if (existed) this.store.remove(SECRET_KIND, `${tool}/${name}`);
    return { tool, name, removed: existed };
  }
  secretStatus(manifest) {
    return manifest.env.filter(item => item.secret).map(item => {
      const stored = this.store.get(SECRET_KIND, `${manifest.name}/${item.name}`);
      return stored?.value ? { name: item.name, set: true, fingerprint: fingerprint(stored.value), set_at: stored.set_at } : { name: item.name, set: false };
    });
  }
  // Values for injection only; an unset declared secret fails closed.
  secretValues(manifest) {
    const values = {};
    for (const item of manifest.env.filter(variable => variable.secret)) {
      const stored = this.store.get(SECRET_KIND, `${manifest.name}/${item.name}`);
      demand(stored?.value, `${item.name} is not set; run \`posse tools secret set ${manifest.name} ${item.name}\``, "script_secret_missing");
      values[item.name] = stored.value;
    }
    return values;
  }
}

function fingerprint(value) { return `····${createHash("sha256").update(value).digest("hex").slice(0, 6)}`; }
function readBounded(file, limit) {
  const info = fs.statSync(file);
  demand(info.size <= limit, `${file} is larger than ${limit} bytes`, "script_invalid");
  return fs.readFileSync(file);
}
