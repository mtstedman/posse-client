import {
  ITEM_TAG_KIND_ORDER, ITEM_TAG_KINDS, ITEM_TAG_LIST_SCHEMA, ITEM_TAG_PATTERN, ITEM_TAG_STORE_KIND,
} from "../../../catalog/item-tags.js";
import { demand } from "../functions/policy.js";
import { normalizeItemTags, validItemTagKind, validItemTagName } from "../functions/item-tags.js";

const MISSING = Object.freeze({
  [ITEM_TAG_KINDS.SCRIPT]: ["script tool", "script_not_found"],
  [ITEM_TAG_KINDS.SQL_CAPABILITY]: ["SQL capability", "sql_capability_not_found"],
  [ITEM_TAG_KINDS.PROMPT_TOOL]: ["prompt tool", "prompt_tool_not_found"],
  [ITEM_TAG_KINDS.AGENT]: ["agent", "agent_not_found"],
});

// Operator tags for tools and agents, one record per tagged item in the
// owner's store. Tags sit outside every digest-pinned definition, so no tag
// change reaches a tool test, an agent pin or a registration. `sources` maps
// each kind to the names of the items that exist now; a record whose item is
// gone (a tool folder deleted by hand) is not listed, and a new item of that
// name starts untagged.
export class ItemTagRegistry {
  constructor(store, sources, { now = () => Date.now() } = {}) {
    for (const kind of ITEM_TAG_KIND_ORDER) demand(typeof sources?.[kind] === "function", `Tag source for ${kind} is missing`);
    this.store = store; this.sources = sources; this.now = now;
  }
  id(kind, name) { return `${kind}:${name}`; }
  names(kind) { return new Set(this.sources[kind]()); }
  tags(kind, name) { return storedTags(this.store.get(ITEM_TAG_STORE_KIND, this.id(kind, name))); }

  list({ kind = "", name = "", include_untagged = false } = {}) {
    if (name) demand(kind, "Name the kind of the item whose tags to list");
    const kinds = kind ? [validItemTagKind(kind)] : ITEM_TAG_KIND_ORDER;
    const records = new Map(this.store.list(ITEM_TAG_STORE_KIND).map(record => [this.id(record.kind, record.name), storedTags(record)]));
    const items = [];
    for (const itemKind of kinds) {
      const names = this.names(itemKind);
      if (name) {
        validItemTagName(name);
        this.require(itemKind, name, names);
      }
      for (const itemName of name ? [name] : [...names].sort()) {
        const tags = records.get(this.id(itemKind, itemName)) || [];
        if (tags.length || include_untagged || name) items.push({ kind: itemKind, name: itemName, tags });
      }
    }
    return { schema: ITEM_TAG_LIST_SCHEMA, items };
  }

  // set replaces an item's tags; an empty list clears them. Only clearing
  // and removing work on a tag record whose item is gone.
  set(kind, name, tags) {
    this.check(kind, name);
    const next = normalizeItemTags(tags);
    if (next.length) this.require(kind, name);
    else this.requireItemOrRecord(kind, name);
    return this.write(kind, name, next);
  }
  add(kind, name, tags) {
    this.check(kind, name);
    const adding = normalizeItemTags(tags, { limit: false });
    demand(adding.length > 0, "Name at least one tag to add", "tag_invalid");
    this.require(kind, name);
    return this.write(kind, name, normalizeItemTags([...this.tags(kind, name), ...adding]));
  }
  remove(kind, name, tags) {
    this.check(kind, name);
    const removing = new Set(normalizeItemTags(tags, { limit: false }));
    demand(removing.size > 0, "Name at least one tag to remove", "tag_invalid");
    this.requireItemOrRecord(kind, name);
    return this.write(kind, name, this.tags(kind, name).filter(tag => !removing.has(tag)));
  }

  // Item lifecycle: a removed item takes its tags with it, and a created
  // one starts untagged. `save` creates or updates the item.
  forget(kind, name) { this.store.remove(ITEM_TAG_STORE_KIND, this.id(kind, name)); }
  created(kind, name, save) {
    const existed = this.names(kind).has(name);
    const result = save();
    if (!existed) this.forget(kind, name);
    return result;
  }
  removed(kind, name, remove) {
    const result = remove();
    this.forget(kind, name);
    return result;
  }

  check(kind, name) { validItemTagKind(kind); validItemTagName(name); }
  require(kind, name, names = this.names(kind)) {
    const [label, code] = MISSING[kind];
    demand(names.has(name), `No ${label} named ${name}`, code);
  }
  requireItemOrRecord(kind, name) {
    if (!this.store.get(ITEM_TAG_STORE_KIND, this.id(kind, name))) this.require(kind, name);
  }
  write(kind, name, tags) {
    if (!tags.length) this.forget(kind, name);
    else this.store.put(ITEM_TAG_STORE_KIND, this.id(kind, name), { kind, name, tags, updated_at: new Date(this.now()).toISOString() });
    return { kind, name, tags };
  }
}

// A stored record is read leniently: a tag that no longer matches the
// syntax is dropped instead of failing every list.
function storedTags(record) {
  return Array.isArray(record?.tags) ? record.tags.filter(tag => typeof tag === "string" && ITEM_TAG_PATTERN.test(tag)) : [];
}
