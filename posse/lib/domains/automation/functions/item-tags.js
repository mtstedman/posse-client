import {
  ITEM_TAG_ERROR_CODE, ITEM_TAG_KIND_ORDER, ITEM_TAG_LIMITS, ITEM_TAG_NAME_PATTERN, ITEM_TAG_PATTERN,
} from "../../../catalog/item-tags.js";
import { demand } from "./policy.js";

/** One tag in its stored form: trimmed, lower-case, without a leading #. */
export function normalizeItemTag(value) {
  demand(typeof value === "string", "A tag must be a string", ITEM_TAG_ERROR_CODE);
  const tag = value.trim().replace(/^#/, "").toLowerCase();
  demand(tag.length > 0, "A tag cannot be empty", ITEM_TAG_ERROR_CODE);
  demand(tag.length <= ITEM_TAG_LIMITS.MAX_LENGTH, `Tag ${JSON.stringify(tag)} is longer than ${ITEM_TAG_LIMITS.MAX_LENGTH} characters`, ITEM_TAG_ERROR_CODE);
  demand(ITEM_TAG_PATTERN.test(tag), `Tag ${JSON.stringify(tag)} must be lower-case letters and digits, with . _ - inside`, ITEM_TAG_ERROR_CODE);
  return tag;
}

/** A tag list in stored form: each tag normalized, duplicates dropped, sorted. */
export function normalizeItemTags(values, { limit = true } = {}) {
  demand(Array.isArray(values), "tags must be an array of strings", ITEM_TAG_ERROR_CODE);
  const tags = [...new Set(values.map(normalizeItemTag))].sort();
  if (limit) demand(tags.length <= ITEM_TAG_LIMITS.MAX_TAGS, `An item can carry at most ${ITEM_TAG_LIMITS.MAX_TAGS} tags`, ITEM_TAG_ERROR_CODE);
  return tags;
}

export function validItemTagKind(kind) {
  demand(ITEM_TAG_KIND_ORDER.includes(kind), `Tag kind must be one of ${ITEM_TAG_KIND_ORDER.join(", ")}`, "invalid_request");
  return kind;
}

export function validItemTagName(name) {
  demand(typeof name === "string" && ITEM_TAG_NAME_PATTERN.test(name), `${JSON.stringify(name)} is not an item name`, "invalid_request");
  return name;
}

/** Flag values such as `--add a,b --add c` as one list of raw tags. */
export function splitTagArguments(values = []) {
  return values.flatMap(value => String(value).split(",")).map(value => value.trim()).filter(Boolean);
}
