import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { appendHashRefIfMajor } from "../../../../shared/tools/functions/hash-adder.js";
import { toolEvidenceSourcePath } from "../../../../shared/tools/functions/source-evidence.js";
import { resolveDeterministicReadableFile } from "../../../../shared/tools/functions/toolkit/path-policy.js";
import { splitEditableLines } from "../../../../shared/tools/functions/toolkit/structured-read.js";
import { deliveredSourceExcerptMatches } from "../../../handoff/functions/helpers/evidence-provenance.js";
import { CLIENT_RESULT_CLIP_CHARS } from "../../../../shared/tools/functions/mcp-owner-source-transport.js";

const INSPECT = "[Inspection only. For citable evidence, read a single file with cat or sed -n.]";

// Only the vetted, executed request can supply a path. Never split a transcript
// on a prompt, a file name, or something resembling a numbered source line.
export function renderCommandEvidence(parts, { context, scopePredicates, suffix = "" }) {
  if (parts.length === 1 && parts[0].text.startsWith("Error:")) return parts[0].text;
  const output = [];
  let remaining = CLIENT_RESULT_CLIP_CHARS - 1024;
  for (const { header, request, text } of parts) {
    const budget = remaining - header.length - 256;
    if (budget < 1) break;
    const clipped = text.length > budget;
    let body = clipped ? text.slice(0, budget) : text;
    if (request && clipped) body = body.slice(0, Math.max(0, body.lastIndexOf("\n")));
    const stamped = request && body ? stampRead(body, request, context, scopePredicates) : null;
    const rendered = header + (stamped || body + "\n" + INSPECT);
    output.push(rendered);
    remaining -= rendered.length + 2;
    if (clipped) { remaining = 0; break; }
  }
  if (remaining <= 0 || output.length < parts.length) output.push("[Output clipped. Reread missing ranges separately.]");
  return output.join("\n\n") + suffix;
}

function stampRead(body, request, context, scopePredicates) {
  const readable = resolveDeterministicReadableFile(context.cwd, request.path, scopePredicates);
  if (!readable.ok) return null;
  const file = toolEvidenceSourcePath(path.relative(context.cwd, readable.path), context.cwd);
  if (!file || /[\r\n]/.test(file)) return null;
  const rows = body.split("\n");
  if (/^\.\.\. \(\d+ more lines\)$/.test(rows.at(-1))) rows.pop();
  const start = request.offset || 1;
  if (!rows.length || rows.some((row, i) => !row.startsWith(String(start + i).padStart(6) + "\t"))) return null;
  let bytes;
  try { bytes = fs.readFileSync(readable.path); } catch { return null; }
  const lines = splitEditableLines(bytes.toString("utf8")).lines.slice(start - 1, start - 1 + rows.length);
  if (lines.length !== rows.length || !deliveredSourceExcerptMatches(lines.join("\n"),
    rows.map(row => row.slice(row.indexOf("\t") + 1)).join("\n"))) return null;
  const sourceVersion = "sha256:" + crypto.createHash("sha256").update(bytes).digest("hex");
  // Hash identities normally de-duplicate identical payloads. Include the path
  // so identical lines in two different files never share a bare handle.
  const payload = "[source " + JSON.stringify(file) + "]\n" + body;
  const stamped = appendHashRefIfMajor("read", payload, {
    args: { ...request, path: file }, minChars: 1, context, sourceVersion,
  });
  return stamped === payload ? null : stamped;
}
