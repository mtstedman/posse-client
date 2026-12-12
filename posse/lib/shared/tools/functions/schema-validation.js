import { canonicalToolNameForBatching, PARTIAL_RESULT_BATCH_FIELDS } from "../../../catalog/tool-surface/batching.js";
import Ajv from "ajv";

const validator = new Ajv({
  allErrors: true,
  allowUnionTypes: true,
  strictSchema: true,
  strictTypes: false,
  strictRequired: false,
});

validator.addKeyword({
  keyword: "internalOnly",
  schemaType: "boolean",
  valid: true,
});

const compiledSchemas = new WeakMap();

function schemaForDefinition(definition = {}) {
  return definition?.parameters
    || definition?.inputSchema
    || definition?.input_schema
    || { type: "object" };
}

function compiledValidator(schema) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    throw new TypeError("Tool argument schemas must be JSON Schema objects");
  }
  let compiled = compiledSchemas.get(schema);
  if (!compiled) {
    compiled = validator.compile(schema);
    compiledSchemas.set(schema, compiled);
  }
  return compiled;
}

function displayPath(instancePath = "", missingProperty = null) {
  const segments = String(instancePath || "")
    .split("/")
    .slice(1)
    .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
  if (missingProperty) segments.push(String(missingProperty));
  return segments.length > 0
    ? `arguments.${segments.map((segment) => (
      /^[A-Za-z_$][\w$]*$/.test(segment)
        ? segment
        : (/^\d+$/.test(segment) ? `[${segment}]` : `[${JSON.stringify(segment)}]`)
    )).join(".").replaceAll(".[", "[")}`
    : "arguments";
}

export function formatSchemaValidationError(error = {}) {
  const missing = error?.keyword === "required" ? error?.params?.missingProperty : null;
  const path = displayPath(error?.instancePath, missing);
  if (error?.keyword === "required") return `${path} is required`;
  if (error?.keyword === "additionalProperties") {
    return `${displayPath(error?.instancePath, error?.params?.additionalProperty)} is not allowed`;
  }
  if (error?.keyword === "type") {
    const type = String(error?.params?.type || "value");
    const article = /^[aeiou]/i.test(type) ? "an" : "a";
    return `${path} must be ${article} ${type}`;
  }
  return `${path} ${String(error?.message || "is invalid")}`;
}

const batchEnvelopeSchemas = new WeakMap();

function runtimeBatchSchema(definition) {
  const schema = schemaForDefinition(definition);
  const fields = PARTIAL_RESULT_BATCH_FIELDS[canonicalToolNameForBatching(definition?.name).replaceAll(".", "_")];
  if (!fields) return schema;
  let variants = batchEnvelopeSchemas.get(schema);
  if (!variants) { variants = new Map(); batchEnvelopeSchemas.set(schema, variants); }
  const key = fields.join(",");
  if (!variants.has(key)) {
    const copy = structuredClone(schema);
    const relaxItems = (node) => {
      for (const field of fields) {
        const relaxField = (value) => {
          if (!value || typeof value !== "object") return;
          if (value.items) value.items = {};
          for (const operator of ["oneOf", "anyOf", "allOf"]) {
            for (const child of value[operator] || []) relaxField(child);
          }
        };
        relaxField(node.properties?.[field]);
      }
      for (const operator of ["oneOf", "anyOf", "allOf"]) {
        for (const child of node[operator] || []) relaxItems(child);
      }
    };
    relaxItems(copy);
    variants.set(key, copy);
  }
  return variants.get(key);
}

export function validateToolArguments(definition, args, { deferBatchItems = false } = {}) {
  const validate = compiledValidator(deferBatchItems ? runtimeBatchSchema(definition) : schemaForDefinition(definition));
  const ok = validate(args);
  const errors = ok ? [] : (validate.errors || []).map((error) => ({ ...error, params: { ...(error.params || {}) } }));
  return {
    ok: !!ok,
    errors,
    message: errors.length > 0 ? formatSchemaValidationError(errors[0]) : null,
  };
}

// A model's tool call over a size cap is fitted to it rather than refused: a refused call costs the model
// another whole turn on its full context, which is worth more than what the cap protects. What a fit may do:
//  - text over its maxLength is cut to it and ends in "…", unless the cap is over SOFT_TEXT_CAP_CHARS: that
//    cap bounds a payload such as code, which a cut would break;
//  - an array keeps its first maxItems items (tools ask for their best first), and drops repeats of an
//    item where items must be unique;
//  - a number named in `amounts` (a size, such as a line count) is moved inside its bounds; any other
//    number may refer to something, such as an index or an id, and is never moved.
// Bounds inside oneOf or anyOf are left alone, since which branch applies is not known. A call no fit
// makes valid is refused with the first remaining error, as validateToolArguments refuses it.
export const SOFT_TEXT_CAP_CHARS = 16384;
const FIT_PASSES = 3;

export function fitToolArguments(definition, args, { amounts = [] } = {}) {
  let checked = validateToolArguments(definition, args);
  if (checked.ok) return { ...checked, arguments: args, fitted: [] };
  let value = args;
  const fitted = [];
  for (let pass = 0; pass < FIT_PASSES && !checked.ok; pass++) {
    const next = structuredClone(value), changes = fitPass(next, checked.errors, new Set(amounts));
    if (!changes.length) break;
    value = next; fitted.push(...changes);
    checked = validateToolArguments(definition, value);
  }
  return checked.ok ? { ...checked, arguments: value, fitted } : { ...validateToolArguments(definition, args), arguments: args, fitted: [] };
}

function fitPass(value, errors, amounts) {
  const changes = [];
  const usable = errors.filter((error) => !/\/(?:oneOf|anyOf)\//.test(String(error.schemaPath || "")));
  const at = (error) => String(error.instancePath || "").split("/").slice(1).map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
  const locate = (segments) => {
    let parent = null, key = null, current = value;
    for (const segment of segments) {
      if (current === null || typeof current !== "object" || !(segment in current)) return null;
      parent = current; key = Array.isArray(current) ? Number(segment) : segment; current = current[key];
    }
    return { parent, key, current };
  };
  // Values first, then arrays, deepest first: removing items shifts the indices after them.
  for (const error of usable) {
    const found = locate(at(error));
    if (!found?.parent) continue;
    const { parent, key, current } = found, path = displayPath(error.instancePath), limit = error.params?.limit;
    if (error.keyword === "maxLength" && typeof current === "string" && limit <= SOFT_TEXT_CAP_CHARS) {
      const points = Array.from(current);
      if (points.length <= limit) continue;
      parent[key] = limit >= 2 ? `${points.slice(0, limit - 1).join("")}…` : points.slice(0, limit).join("");
      changes.push(`${path} was cut to ${limit} characters from ${points.length}`);
    } else if (["maximum", "minimum"].includes(error.keyword) && typeof current === "number" && amounts.has(String(key)) && Number.isFinite(limit)) {
      parent[key] = limit;
      changes.push(`${path} was set to ${limit} from ${current}`);
    }
  }
  const arrays = usable.filter((error) => ["uniqueItems", "maxItems"].includes(error.keyword))
    .sort((a, b) => at(b).length - at(a).length || (a.keyword === "uniqueItems" ? -1 : 1));
  for (const error of arrays) {
    const found = at(error).length ? locate(at(error)) : { parent: null, current: value };
    const current = found?.current;
    if (!Array.isArray(current)) continue;
    const path = displayPath(error.instancePath);
    if (error.keyword === "uniqueItems") {
      const seen = new Set(), kept = current.filter((item) => { const key = JSON.stringify(item); return !seen.has(key) && seen.add(key); });
      if (kept.length === current.length) continue;
      changes.push(`${path} dropped ${current.length - kept.length} repeated item(s)`);
      current.splice(0, current.length, ...kept);
    } else if (current.length > error.params?.limit) {
      changes.push(`${path} kept its first ${error.params.limit} of ${current.length} items`);
      current.length = error.params.limit;
    }
  }
  return changes;
}
