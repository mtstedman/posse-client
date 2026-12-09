// ATLAS owns source retrieval when available; directory browsing stays native.
export const ATLAS_REPLACED_NATIVE_TOOLS = Object.freeze(["read", "search"]);

// Literal occurrence search complements semantic Atlas retrieval for research.
// The developer (and the fix role, which runs on the dev surface) keeps exact
// reads and literal search beside Atlas retrieval too: it edits whole files,
// Atlas windows need identifier anchors, and templates, styles and config are
// not indexed (operator decision 2026-10-19). This retains an existing Remote
// grant; it never creates one locally.
export const ATLAS_COMPLEMENTARY_NATIVE_TOOLS_BY_ROLE = Object.freeze({
  researcher: Object.freeze(["search", "read"]),
  dev: Object.freeze(["search", "read"]),
  fix: Object.freeze(["search", "read"]),
});

export function atlasNativeToolIsComplementary(name, role = "") {
  return Object.hasOwn(ATLAS_COMPLEMENTARY_NATIVE_TOOLS_BY_ROLE, role)
    && ATLAS_COMPLEMENTARY_NATIVE_TOOLS_BY_ROLE[role].includes(name);
}

export function atlasReplacesNativeTool(name, role = "") {
  return ATLAS_REPLACED_NATIVE_TOOLS.includes(name)
    && !atlasNativeToolIsComplementary(name, role);
}

// Which kinds of command a role's `read` and `search` carry out. Listing (ls,
// find) rides on whichever of the two the role holds, so each role keeps
// exactly what it had when listing was a tool of its own:
// - a planner's dispatched code investigation never listed directories;
// - on the local surface Atlas replaces file reading and content search for
//   roles it is not complementary to, and they keep `read` to list with. A
//   surface Remote issued names the tools it grants, and nothing is withheld
//   from those here.
export function commandToolKinds({
  role = "", atlasAvailable = false, disableSystemTools = false, researchInvestigation = false, localSurface = false,
} = {}) {
  const replaced = (name) => localSurface && atlasAvailable && atlasReplacesNativeTool(name, role)
    // Planners retain exact file access alongside Atlas retrieval.
    && !(role === "planner" && name === "read");
  return {
    read: !replaced("read"),
    search: !replaced("search"),
    list: !(role === "researcher" && atlasAvailable && disableSystemTools && researchInvestigation),
  };
}

// File-read size policy, in bytes.
export const READ_FILE_LIMITS = Object.freeze({
  // jsonPath/search/maxBytes reads parse or scan the whole file, so they get a
  // bounded ceiling above the plain-read limit: an 8.9 MB single-line JSON file
  // (2026-10-01) could not be read at all, by line paging or structured modes.
  structuredMaxSizeBytes: 64 * 1024 * 1024,
  largeStructuredContentBytes: 2 * 1024,
  // Bound the rendered response before observation/context accounting. File-size
  // limits alone do not bound a page of minified text or structured match output
  // (two research children each took a 1.6M-char page of one, 2026-10-01).
  maxResultBytes: 128 * 1024,
});
