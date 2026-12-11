// Item tags: operator labels that organize tools and agents for display.
// A tag lives in the automation owner's database beside, never inside, the
// digest-pinned definition it labels (tool.json, an agent, SQL or prompt
// definition), so tagging never invalidates a test, a pin or a registration.
// An item may carry several tags, and one tag may label many items.

// The kinds of item a tag can label, named as their owner operations are
// (script.*, sql_capability.*, prompt_tool.*, agent.definition.*).
// @catalog-sync id=posse.item_tags.kinds role=authority relation=strict compare=names extract=strings projection_source=posse
// @linked_repos posse-bossy:catalog/item_tags.go
export const ITEM_TAG_KINDS = Object.freeze({
  SCRIPT: "script",
  SQL_CAPABILITY: "sql_capability",
  PROMPT_TOOL: "prompt_tool",
  AGENT: "agent",
});
// @catalog-sync end
export const ITEM_TAG_KIND_ORDER = Object.freeze(Object.values(ITEM_TAG_KINDS));

export const ITEM_TAG_OPERATIONS = Object.freeze({
  LIST: "tag.list",
  SET: "tag.set",
  ADD: "tag.add",
  REMOVE: "tag.remove",
});

export const ITEM_TAG_LIST_SCHEMA = "posse.item_tags.v1";
// The automation_objects kind holding one record per tagged item.
export const ITEM_TAG_STORE_KIND = "item_tags";
export const ITEM_TAG_ERROR_CODE = "tag_invalid";

// A tag is lower-case letters and digits, with . _ - inside. Input is
// trimmed, lower-cased and may start with one #.
export const ITEM_TAG_PATTERN = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;
export const ITEM_TAG_LIMITS = Object.freeze({ MAX_TAGS: 16, MAX_LENGTH: 32 });
// Any item name the tagged registries accept; existence is checked against
// the registry itself.
export const ITEM_TAG_NAME_PATTERN = /^[a-z][a-z0-9._-]{0,159}$/;
