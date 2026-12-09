import {
  nativeIndexedReadTargets,
  atlasDiscoveryFileTargets,
  ATLAS_CHAIN_READ_MAX_LINES,
  isEmptySourceFileForGate,
  sourceFileVersionForGate,
} from "../../../domains/integrations/functions/deterministic-mcp/source-file-gate.js";
import { atlasNestedAction } from "../functions/atlas-nested-action.js";
import { commandToolCallIsListing } from "../functions/command-tool-calls.js";
import { ATLAS_GATEWAY_FAMILIES } from "../../../catalog/atlas-tools.js";

export { ATLAS_CHAIN_READ_MAX_LINES } from "../../../domains/integrations/functions/deterministic-mcp/source-file-gate.js";

function stripAtlasPrefix(action) {
  const raw = String(action || "");
  return raw.startsWith("atlas.") ? raw.slice("atlas.".length) : raw;
}

const ATLAS_GATEWAY_TOOL_NAMES = new Set(ATLAS_GATEWAY_FAMILIES);
// code.survey is orientation: its previews and symbol inventory do not prove
// that the exact body of every surveyed file was supplied. Only exact-code
// retrieval should trigger the narrower repeat-read policy.
const ATLAS_SOURCE_CONTENT_ACTIONS = new Set(["code.window", "code.lens"]);

function effectiveAtlasAction(action, args = {}) {
  const normalized = stripAtlasPrefix(action);
  if (!ATLAS_GATEWAY_TOOL_NAMES.has(normalized)) return normalized;
  // Credit the action dispatch runs, read the way the session policy reads it.
  return atlasNestedAction(args) || normalized;
}

function normalizeIssuedAtlasAction(name) {
  const raw = String(name || "").trim();
  if (raw.startsWith("atlas_")) return raw.slice("atlas_".length).replace(/_/g, ".");
  return stripAtlasPrefix(raw).replace(/_/g, ".");
}

// Model-visible redirect for a denied indexed-source read. It names only the
// exact-source tools this recipient was issued: a planner is never issued
// code.window, and naming it there invites calls to a tool that does not
// exist. Without a known issued set the redirect stays tool-neutral.
function indexedSourceReadGuidance(issuedAtlasActions, label) {
  const issued = new Set(
    (issuedAtlasActions instanceof Set ? [...issuedAtlasActions] : (Array.isArray(issuedAtlasActions) ? issuedAtlasActions : []))
      .map(normalizeIssuedAtlasAction)
      .filter(Boolean),
  );
  const clauses = [];
  if (issued.has("code.window")) {
    clauses.push(
      "use code.window in file mode with anchors (a fitting file returns whole)",
      "follow its continuation handle for withheld ranges",
    );
  }
  if (issued.has("symbol.get")) clauses.push("use symbol.get for complete declaration bodies");
  if (issued.has("code.lens")) clauses.push("use code.lens");
  if (clauses.length === 0) return `Use an issued ${label} exact-source tool.`;
  const series = clauses.length === 1
    ? clauses[0]
    : `${clauses.slice(0, -1).join(", ")}, or ${clauses[clauses.length - 1]}`;
  return `${series.charAt(0).toUpperCase()}${series.slice(1)}.`;
}

function isUnavailableUnlockReason(reason) {
  const normalized = String(reason || "");
  return normalized.startsWith("atlas_")
    || normalized.startsWith("prefetch_")
    || normalized === "atlas_unavailable"
    || normalized === "fallback";
}

export class ToolGate {
  constructor({
    role = null,
    atlasAvailable = false,
    gatedRoles = new Set(),
    gatedTools = new Set(),
    meaningfulAtlasActions = new Set(),
    fallbackStrikeLimit = 3,
    requiredMeaningfulAtlasCalls = 3,
    atlasLabel = "ATLAS",
  } = {}) {
    this._gatedRoles = gatedRoles instanceof Set ? gatedRoles : new Set(gatedRoles || []);
    this._gatedTools = gatedTools instanceof Set ? gatedTools : new Set(gatedTools || []);
    this._meaningfulAtlasActions = meaningfulAtlasActions instanceof Set
      ? meaningfulAtlasActions
      : new Set(meaningfulAtlasActions || []);
    this._requiredMeaningfulAtlasCalls = Number.isFinite(Number(requiredMeaningfulAtlasCalls))
      ? Math.max(1, Number(requiredMeaningfulAtlasCalls))
      : 3;
    this._fallbackStrikeLimit = Number.isFinite(Number(fallbackStrikeLimit))
      ? Math.max(this._requiredMeaningfulAtlasCalls, Number(fallbackStrikeLimit))
      : this._requiredMeaningfulAtlasCalls;
    this.configure({ role, atlasAvailable, atlasLabel });
  }

  configure({ role = null, atlasAvailable = false, atlasLabel = "ATLAS" } = {}) {
    const nextRole = role || null;
    const nextAtlasAvailable = !!atlasAvailable;
    const nextAtlasLabel = String(atlasLabel || "ATLAS").trim() || "ATLAS";
    if (
      this._configured === true
      && this.role === nextRole
      && this.atlasAvailable === nextAtlasAvailable
      && this.atlasLabel === nextAtlasLabel
    ) {
      return;
    }
    this.role = role || null;
    this.atlasAvailable = nextAtlasAvailable;
    this.atlasLabel = nextAtlasLabel;
    this.unlocked = false;
    this.unlockReason = null;
    this.unhelpfulStrikes = 0;
    this.meaningfulAtlasCalls = 0;
    this.usefulAtlasCalls = 0;
    this.discoveredFiles = new Set();
    this.sourceEvidenceFiles = new Map();
    this._configured = true;
  }

  release() {
    this.role = null;
    this.atlasAvailable = false;
    this.unlocked = false;
    this.unlockReason = null;
    this.unhelpfulStrikes = 0;
    this.meaningfulAtlasCalls = 0;
    this.usefulAtlasCalls = 0;
    this.discoveredFiles = new Set();
    this.sourceEvidenceFiles = new Map();
    this._configured = false;
  }

  isActive() {
    return this._gatedRoles.has(this.role) && this.atlasAvailable;
  }

  isGatedTool(toolName) {
    return this._gatedTools.has(toolName);
  }

  isUnlocked() {
    return this.unlocked;
  }

  getUnlockReason() {
    return this.unlockReason;
  }

  getUnhelpfulStrikes() {
    return this.unhelpfulStrikes;
  }

  getMeaningfulAtlasCalls() {
    return this.meaningfulAtlasCalls;
  }

  getUsefulAtlasCalls() {
    return this.usefulAtlasCalls;
  }

  getFallbackStrikeLimit() {
    return this._fallbackStrikeLimit;
  }

  getRequiredMeaningfulAtlasCalls() {
    return this._requiredMeaningfulAtlasCalls;
  }

  noteAtlasCall({ action = "", ok = false, empty = false, args = {}, artifacts = null, cwd = null } = {}) {
    const normalized = effectiveAtlasAction(action, args);
    const meaningful = this._meaningfulAtlasActions.has(normalized);
    if (!meaningful) return;

    for (const filePath of atlasDiscoveryFileTargets(normalized, args, artifacts, { cwd })) {
      this.discoveredFiles.add(filePath.toLowerCase());
    }

    if (ok && !empty && ATLAS_SOURCE_CONTENT_ACTIONS.has(normalized)) {
      for (const filePath of atlasDiscoveryFileTargets(normalized, args, artifacts, { cwd })) {
        this.sourceEvidenceFiles.set(filePath.toLowerCase(), {
          path: filePath,
          version: sourceFileVersionForGate(filePath, { cwd }),
        });
      }
    }

    if (this.unlocked) return;

    this.meaningfulAtlasCalls += 1;
    if (ok && !empty) {
      this.usefulAtlasCalls += 1;
    } else {
      this.unhelpfulStrikes += 1;
    }

    if (this.meaningfulAtlasCalls >= this._requiredMeaningfulAtlasCalls) {
      this.unlocked = true;
      this.unlockReason = this.usefulAtlasCalls > 0 ? "primary" : "fallback";
      return;
    }

    if (this.unhelpfulStrikes >= this._fallbackStrikeLimit) {
      this.unlocked = true;
      this.unlockReason = "fallback";
    }
  }

  unlockForAtlasUnavailable({ reason = "atlas_unavailable" } = {}) {
    if (!this.isActive()) return;
    this.unlocked = true;
    this.unlockReason = reason;
  }

  unlockForAtlasPrefetch({ reason = "prefetch_ok" } = {}) {
    void reason;
    return false;
  }

  isFileDiscovered(filePath, { cwd = null } = {}) {
    return nativeIndexedReadTargets("read", { path: filePath }, { cwd })
      .some((target) => this.discoveredFiles.has(target.toLowerCase()));
  }

  checkNativeToolAllowed(toolName, args = {}, { cwd = null } = {}) {
    if (!this.isActive() || !this.isGatedTool(toolName)) {
      return { allowed: true, reason: "not_gated" };
    }
    // A directory listing (ls, find) delivers no source, whichever tool
    // carries it: it was never gated as a tool of its own.
    if (commandToolCallIsListing(args)) {
      return { allowed: true, reason: "not_gated" };
    }
    // Text search discovers addresses; it does not deliver a governing body.
    // Keep it on the evidence/telemetry rails while allowing it before an
    // ATLAS call. Exact source reads remain subject to the ATLAS-first gate.
    if (toolName === "search") {
      return { allowed: true, reason: "search_discovery" };
    }
    if (toolName === "chain_verdict") {
      return { allowed: true, reason: "audit_verdict" };
    }

    const indexedReadTargets = nativeIndexedReadTargets(toolName, args, { cwd });
    const exactReadTool = toolName === "read" || toolName === "chain_read";
    if (indexedReadTargets.length > 0) {
      const gatedTargets = indexedReadTargets
        .filter((target) => !isEmptySourceFileForGate(target, { cwd }));
      if (gatedTargets.length === 0) {
        return { allowed: true, reason: "indexed_file_empty", targets: indexedReadTargets };
      }

      if (exactReadTool) {
        const evidence = this.sourceEvidenceFiles.get(gatedTargets[0].toLowerCase());
        if (evidence) {
          const currentVersion = sourceFileVersionForGate(evidence.path, { cwd });
          if (evidence.version && evidence.version !== currentVersion) {
            return { allowed: true, reason: "indexed_file_changed_since_atlas", targets: indexedReadTargets };
          }
        }
      }

      if (isUnavailableUnlockReason(this.unlockReason)) {
        return { allowed: true, reason: this.unlockReason || "atlas_unavailable", targets: indexedReadTargets };
      }

      const lockedTargets = gatedTargets
        .filter((target) => !this.discoveredFiles.has(target.toLowerCase()));
      if (lockedTargets.length > 0) {
        return {
          allowed: false,
          reason: "indexed_file_discovery_required",
          target: lockedTargets[0],
          targets: lockedTargets,
        };
      }
      if (exactReadTool) {
        return {
          allowed: false,
          reason: "atlas_indexed_read_disallowed",
          target: gatedTargets[0],
          targets: gatedTargets,
        };
      }
      return { allowed: true, reason: "indexed_file_discovered", targets: indexedReadTargets };
    }
    if (exactReadTool) {
      const requestedPath = String(args?.path || args?.file || args?.filePath || "").trim();
      if (!requestedPath) return { allowed: true, reason: "non_indexed_or_unresolved_read" };
      const requestedLimit = Number.parseInt(String(args?.limit ?? ""), 10);
      const effectiveLineLimit = Number.isFinite(requestedLimit) && requestedLimit > 0
        ? Math.min(requestedLimit, ATLAS_CHAIN_READ_MAX_LINES)
        : ATLAS_CHAIN_READ_MAX_LINES;
      return {
        allowed: true,
        reason: "non_indexed_read_limited",
        maxLines: ATLAS_CHAIN_READ_MAX_LINES,
        effectiveLineLimit,
      };
    }

    if (this.unlocked) {
      return { allowed: true, reason: this.unlockReason || "unlocked" };
    }

    return { allowed: false, reason: "global_atlas_first_required" };
  }

  buildLockedToolError(toolName, { args = {}, cwd = null, atlasNameStyle = "dotted", issuedAtlasActions = null } = {}) {
    void atlasNameStyle;
    const label = this.atlasLabel || "ATLAS";
    const decision = this.checkNativeToolAllowed(toolName, args, { cwd });
    if (decision.reason === "atlas_indexed_read_disallowed") {
      return `${label} indexed source ${decision.target} cannot be read with ${toolName}. ${indexedSourceReadGuidance(issuedAtlasActions, label)}`;
    }
    const indexedReadTargets = nativeIndexedReadTargets(toolName, args, { cwd });
    const lockedIndexedTargets = indexedReadTargets
      .filter((target) => !this.discoveredFiles.has(target.toLowerCase()));
    if (lockedIndexedTargets.length > 0) {
      const target = lockedIndexedTargets[0];
      return `Native source access is not yet available for ${target}. Inspect it with an available ${label} repository tool first.`;
    }
    return `Native repository access is not yet available. Use an available ${label} repository tool first.`;
  }

  snapshot() {
    return {
      role: this.role,
      atlasAvailable: this.atlasAvailable,
      atlasLabel: this.atlasLabel,
      unlocked: this.unlocked,
      unlockReason: this.unlockReason,
      unhelpfulStrikes: this.unhelpfulStrikes,
      meaningfulAtlasCalls: this.meaningfulAtlasCalls,
      usefulAtlasCalls: this.usefulAtlasCalls,
      discoveredFiles: [...this.discoveredFiles],
      sourceEvidenceFiles: [...this.sourceEvidenceFiles.values()].map((entry) => ({ ...entry })),
      fallbackStrikeLimit: this._fallbackStrikeLimit,
      requiredMeaningfulAtlasCalls: this._requiredMeaningfulAtlasCalls,
    };
  }

  static stripAtlasPrefix(action) {
    return stripAtlasPrefix(action);
  }
}
