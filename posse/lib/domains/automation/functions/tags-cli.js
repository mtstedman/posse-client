import { ITEM_TAG_KINDS, ITEM_TAG_OPERATIONS } from "../../../catalog/item-tags.js";
import { splitTagArguments } from "./item-tags.js";

// `posse tools tag`, `posse tools sql|prompt tag`, `posse agent tag` and
// `posse tools tags`: the operator CLI over the owner's tag operations.

export const TAG_FLAGS_USAGE = "[--add TAG[,TAG]]... [--remove TAG[,TAG]]... [--set TAG[,TAG] | --clear] [--json]";
const KIND_LABELS = Object.freeze({
  [ITEM_TAG_KINDS.SCRIPT]: "tool",
  [ITEM_TAG_KINDS.SQL_CAPABILITY]: "sql",
  [ITEM_TAG_KINDS.PROMPT_TOOL]: "prompt",
  [ITEM_TAG_KINDS.AGENT]: "agent",
});

function usage(text) { return Object.assign(new Error(`usage: ${text}`), { code: "invalid_request" }); }

function parseTagArgs(argv, usageText) {
  const positional = [], add = [], remove = [];
  let set = null, clear = false, json = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = String(argv[index]);
    if (arg === "--add" || arg === "--remove" || arg === "--set") {
      const value = argv[++index];
      if (value === undefined) throw Object.assign(new Error(`${arg} needs a value`), { code: "invalid_request" });
      if (arg === "--add") add.push(String(value));
      else if (arg === "--remove") remove.push(String(value));
      else set = String(value);
    } else if (arg === "--clear") clear = true;
    else if (arg === "--json") json = true;
    else if (arg.startsWith("--")) throw Object.assign(new Error(`Unknown option ${arg}`), { code: "invalid_request" });
    else positional.push(arg);
  }
  if (positional.length !== 1) throw usage(usageText);
  if (clear && set !== null) throw Object.assign(new Error("Use --set or --clear, not both"), { code: "invalid_request" });
  return { name: positional[0], add, remove, set, clear, json };
}

/** Shows or changes one item's tags: set or clear first, then remove, then add. */
export async function runItemTagCommand({ kind, argv, request, print, usageText }) {
  const args = parseTagArgs(argv, usageText);
  let record = null;
  if (args.clear || args.set !== null) record = await request(ITEM_TAG_OPERATIONS.SET, { kind, name: args.name, tags: args.clear ? [] : splitTagArguments([args.set]) });
  if (args.remove.length) record = await request(ITEM_TAG_OPERATIONS.REMOVE, { kind, name: args.name, tags: splitTagArguments(args.remove) });
  if (args.add.length) record = await request(ITEM_TAG_OPERATIONS.ADD, { kind, name: args.name, tags: splitTagArguments(args.add) });
  record ||= (await request(ITEM_TAG_OPERATIONS.LIST, { kind, name: args.name })).items[0] || { kind, name: args.name, tags: [] };
  print(args.json ? JSON.stringify(record) : `${record.name}  ${record.tags.length ? record.tags.join(", ") : "no tags"}`);
  return 0;
}

/** Every tag with the tools and agents it labels. */
export async function runTagListCommand({ argv, request, print }) {
  const json = argv.includes("--json");
  const unknown = argv.find(arg => arg !== "--json");
  if (unknown !== undefined) throw usage("posse tools tags [--json]");
  const listed = await request(ITEM_TAG_OPERATIONS.LIST, {});
  if (json) { print(JSON.stringify(listed)); return 0; }
  const byTag = new Map();
  for (const item of listed.items) for (const tag of item.tags) (byTag.get(tag) || byTag.set(tag, []).get(tag)).push(item);
  if (!byTag.size) { print("No tags yet. Add one with: posse tools tag <name> --add <tag>  (or posse agent tag <name> --add <tag>)"); return 0; }
  for (const tag of [...byTag.keys()].sort()) {
    const items = byTag.get(tag);
    print(`${tag} (${items.length})`);
    for (const item of items) print(`  ${KIND_LABELS[item.kind].padEnd(7)} ${item.name}`);
  }
  return 0;
}

/**
 * Tags of every item of one kind by name, to decorate a list or show.
 * Tags are presentation only there, so an owner that cannot answer (one
 * that predates tags) leaves the output untagged instead of failing it.
 */
export async function itemTagsByName(request, kind) {
  try {
    const listed = await request(ITEM_TAG_OPERATIONS.LIST, { kind });
    return new Map((listed?.items || []).map(item => [item.name, item.tags]));
  } catch { return null; }
}

/** One item's tags for a show: a list, or null when the owner cannot say. */
export async function itemTagsOf(request, kind, name) {
  const tags = await itemTagsByName(request, kind);
  return tags ? tags.get(name) || [] : null;
}

/** A list row's tag suffix: `  #a #b`, or nothing. */
export function tagSuffix(tags) {
  return tags?.length ? `  ${tags.map(tag => `#${tag}`).join(" ")}` : "";
}
