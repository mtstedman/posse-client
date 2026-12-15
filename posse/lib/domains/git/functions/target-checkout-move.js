// lib/domains/git/functions/target-checkout-move.js
// The one step in which a merge touches a target checkout, and the way back.
//
// A squash is built, verified and committed apart from the checkout it lands
// in. That checkout then goes from the target's tree to the squash's with
// Git's two-way `read-tree -m -u`, which refuses a path holding something
// else. Not every such path: it accepts an index entry that already equals
// its destination, takes a missing file as no change, and overwrites ignored
// files, whole directories of them included. An operator's work in any of
// those states was taken as the merge's own, and lost (19a0a31 isolated
// squash review 1 and 2). So every move, forward or back, first asks
// `checkoutCollisions` what is in its way, and goes only if nothing is: what
// it changes is then the merge's alone, and the same step undoes it.
//
// Names are repository-relative; Git runs at the checkout's root.

import fs from "node:fs";
import path from "node:path";

import { hasLossyDecodedContent } from "./handoff-conflict-resolution.js";
import { gitNameList, gitWorktreeRoot, topLiteralPathspec } from "./project-paths.js";
import { firstGitLine, isGitTimeoutError } from "./workflow-git-utils.js";

const named = (files) => `${files.slice(0, 10).join(", ")}${files.length > 10 ? ", ..." : ""}`;

const PATHSPEC_BATCH = 200;
const GITLINK = "160000 ";

function inBatches(items, use) {
  const found = [];
  for (let index = 0; index < items.length; index += PATHSPEC_BATCH) found.push(...use(items.slice(index, index + PATHSPEC_BATCH)));
  return found;
}

function lstatOrNull(target) {
  try { return fs.lstatSync(target); } catch { return null; }
}

function ancestorsOf(file) {
  const parts = file.split("/");
  return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join("/"));
}

/**
 * The paths a move between two trees changes: path -> `{ from, to }`, each
 * `mode oid`, or null where that tree has no such path.
 * @returns {Map<string, { from: string|null, to: string|null }>}
 */
export function treeChanges(exec, cwd, from, to) {
  const changes = new Map();
  if (from === to) return changes;
  const records = String(exec(["diff-tree", "-r", "--raw", "-z", "--no-renames", "--ignore-submodules=none", from, to],
    gitWorktreeRoot(exec, cwd), { trim: false }) || "").split("\0");
  for (let index = 0; index + 1 < records.length; index += 2) {
    const [fromMode, toMode, fromOid, toOid] = records[index].replace(/^:/u, "").split(" ");
    changes.set(records[index + 1], {
      from: fromMode === "000000" ? null : `${fromMode} ${fromOid}`,
      to: toMode === "000000" ? null : `${toMode} ${toOid}`,
    });
  }
  return changes;
}

// The names of `files` a move over `changes` would meet: a changed path, one
// above it (a file where it needs a directory) or one below it.
function meeting(changes, files) {
  const above = new Set([...changes.keys()].flatMap(ancestorsOf));
  return files.filter((file) => changes.has(file) || above.has(file) || ancestorsOf(file).some((ancestor) => changes.has(ancestor)));
}

function indexDifferences(exec, root, changes, tree) {
  return meeting(changes, gitNameList(exec, root, ["diff-index", "--cached", "--name-only", "--no-renames", "--ignore-submodules=none", tree]));
}

// Files changed or missing on disk against the index. A nested checkout on
// another commit than its gitlink is that repository's state.
function worktreeDifferences(exec, root, changes) {
  // Stat data alone must not read as an edit.
  try { exec(["update-index", "-q", "--refresh"], root); } catch { /* the comparison below reads the contents */ }
  return meeting(changes, gitNameList(exec, root, ["diff-files", "--name-only", "--no-renames", "--ignore-submodules=all"]));
}

// What is on disk, and in no index, where the move writes a new path: a file
// or link at it (a dangling one too), anything in a directory there, or a
// file or link where it needs a directory. Git reports the names, so what it
// tracks there, or names differing in case only on such a file system, are
// not among them.
function filesInTheWay(exec, root, changes) {
  const stats = new Map();
  const at = (file) => {
    if (!stats.has(file)) stats.set(file, lstatOrNull(path.join(root, file)));
    return stats.get(file);
  };
  const occupied = new Set();
  for (const [file, change] of changes) {
    if (!change.to || change.to.startsWith(GITLINK) || (change.from && !change.from.startsWith(GITLINK))) continue;
    const blocked = ancestorsOf(file).find((ancestor) => !at(ancestor)?.isDirectory());
    if (blocked ? at(blocked) : at(file)) occupied.add(blocked || file);
  }
  const listed = (flags) => inBatches([...occupied], (batch) => gitNameList(exec, root,
    ["ls-files", "--others", ...flags, "--", ...batch.map(topLiteralPathspec)]));
  if (occupied.size === 0) return { ignored: [], untracked: [] };
  const ignored = new Set(listed(["--ignored", "--exclude-standard"]));
  return { ignored: [...ignored], untracked: listed([]).filter((file) => !ignored.has(file)) };
}

/**
 * Everything in a checkout that is not `from`'s at the paths a move over
 * `changes` (treeChanges of `from` and its destination) touches: `staged`
 * index entries, even ones equal to the destination's; `edited` tracked
 * files, missing ones included; and `ignored` and `untracked` files in the
 * way. Changes anywhere else are not reported: the move leaves them alone.
 */
export function checkoutCollisions(exec, cwd, { from, changes }) {
  if (changes.size === 0) return { staged: [], edited: [], ignored: [], untracked: [] };
  const root = gitWorktreeRoot(exec, cwd);
  const staged = indexDifferences(exec, root, changes, from);
  const own = new Set(staged);
  return { staged, edited: worktreeDifferences(exec, root, changes).filter((file) => !own.has(file)), ...filesInTheWay(exec, root, changes) };
}

export function collidingPaths(collisions) {
  return [...new Set([...collisions.staged, ...collisions.edited, ...collisions.ignored, ...collisions.untracked])];
}

/**
 * Move the checkout's index and files from tree `from` to tree `to`. Callers
 * have found no collisions. The index changes all or nothing; the files do
 * not (a filter or a full disk can stop Git half way). `dryRun` asks only
 * whether Git would refuse.
 */
export function moveCheckout(exec, cwd, from, to, { dryRun = false } = {}) {
  exec(["read-tree", "-m", "-u", "--no-recurse-submodules", ...(dryRun ? ["-n"] : []), from, to], gitWorktreeRoot(exec, cwd));
}

// The checkout or its branch is no longer where the verified commit was
// built: nothing lands (19a0a31 review P1).
function targetMovedMergeError(message) {
  const error = new Error(message);
  error.code = "POSSE_MERGE_TARGET_MOVED";
  return error;
}

// The commit a branch holds, or null, and the ref it stands for when it is a
// symbolic one.
function branchTip(exec, cwd, ref) {
  const listing = String(exec(["for-each-ref", "--format=%(objectname) %(refname) %(symref)", ref], cwd, { trim: false }) || "");
  for (const line of listing.split("\n")) {
    const [oid, name, symref] = line.trim().split(" ");
    if (name === ref) return { tip: oid, symref: symref || null };
  }
  return { tip: null, symref: null };
}

// A branch made a symbolic ref stands for another one, which is not this
// merge's to move (a19aa6899 review D10).
function assertDirectBranch(branch, { symref }) {
  if (symref) throw targetMovedMergeError(`${branch} is a symbolic ref to ${symref.replace(/^refs\/heads\//u, "")}; nothing was committed, as that would move the other branch`);
}

/** The checkout at `cwd` is on `branch`, a branch of its own, at `parent`. */
export function assertBranchInPlace(exec, cwd, branch, parent) {
  const ref = `refs/heads/${branch}`;
  const found = branchTip(exec, cwd, ref);
  assertDirectBranch(branch, found);
  let headRef = null;
  try { headRef = exec(["symbolic-ref", "-q", "HEAD"], cwd); } catch { headRef = null; }
  if (headRef !== ref) {
    throw targetMovedMergeError(`The target checkout moved from ${branch} to ${headRef ? headRef.replace(/^refs\/heads\//u, "") : "a detached HEAD"} while the merge ran; nothing was committed`);
  }
  if (found.tip !== parent) {
    throw targetMovedMergeError(`${branch} moved from ${String(parent).slice(0, 12)} to ${String(found.tip || "nothing").slice(0, 12)} while the merge ran; nothing was committed`);
  }
}

/**
 * refs/heads/<branch>, and nothing else, goes from `parent` to `commit`
 * (19a0a31 review P1): not the branch HEAD names by now, and not one it was
 * made a symbolic ref to, even in the instant after the check here
 * (`--no-deref`).
 */
export function advanceBranch(exec, cwd, { branch, commit, parent, message }) {
  const ref = `refs/heads/${branch}`;
  assertDirectBranch(branch, branchTip(exec, cwd, ref));
  try {
    exec(["update-ref", "--no-deref", "-m", message, ref, commit, parent], cwd);
  } catch (error) {
    let tip = null;
    try { tip = branchTip(exec, cwd, ref).tip; } catch { tip = null; }
    // Still where it was: Git's own failure (a timeout is retried as one).
    if (tip === parent) throw error;
    if (tip !== commit) {
      throw targetMovedMergeError(`${branch} moved from ${String(parent).slice(0, 12)} to ${String(tip || "nothing").slice(0, 12)} as the merge committed; nothing was committed (${firstGitLine(error)})`);
    }
  }
}

/**
 * Land `commit`, built on `parent`, on `branch`, which a clean checkout has
 * out at `parent`. `git merge --ff-only` moves whichever branch HEAD names
 * when it runs; this moves that branch or nothing (a19aa6899 review D2). The
 * checkout takes the commit's tree first, and a refusal after that takes it
 * back.
 */
export function landOnCheckedOutBranch(exec, cwd, { branch, parent, commit, message }) {
  assertBranchInPlace(exec, cwd, branch, parent);
  const [from, to] = [parent, commit].map((revision) => exec(["rev-parse", `${revision}^{tree}`], cwd));
  const changes = treeChanges(exec, cwd, from, to);
  const inTheWay = collidingPaths(checkoutCollisions(exec, cwd, { from, changes }));
  if (inTheWay.length > 0) throw new Error(`Local changes in its checkout are in the way of the merge: ${named(inTheWay)}; nothing was merged there`);
  // What the move left where it does not belong, as the reason it stays.
  const takeBack = () => {
    try {
      const taken = takeBackUnfinishedMove(exec, cwd, { from, to });
      return taken.state === "blocked" ? taken.reason : null;
    } catch (error) { return firstGitLine(error); }
  };
  let moving = changes.size > 0;
  try {
    if (moving) moveCheckout(exec, cwd, from, to);
    moving = false;
    assertBranchInPlace(exec, cwd, branch, parent);
    advanceBranch(exec, cwd, { branch, commit, parent, message });
  } catch (error) {
    const left = moving && isGitTimeoutError(error)
      ? "its checkout may hold part of the merge, which was cut short; `git status` there lists it" : takeBack();
    if (left) error.message = `${error.message}; ${left}`;
    throw error;
  }
  // Switched in the instant the branch moved: the squash landed on its own,
  // and the branch now checked out does not keep it.
  let headRef = null;
  try { headRef = exec(["symbolic-ref", "-q", "HEAD"], cwd); } catch { headRef = null; }
  return { left: headRef === `refs/heads/${branch}` ? null : takeBack() };
}

// Whether the path on disk is exactly tree entry `entry` (`mode oid`), or is
// missing where the tree has none. Throws when Git cannot hash the file.
function diskHolds(exec, root, file, entry) {
  const full = path.join(root, file);
  const stat = lstatOrNull(full);
  if (!stat || !entry) return !stat && !entry;
  const [mode, oid] = entry.split(" ");
  if (mode === "120000") {
    return stat.isSymbolicLink() && exec(["hash-object", "--no-filters", "--stdin"], root, { input: fs.readlinkSync(full) }) === oid;
  }
  return stat.isFile() && mode !== GITLINK.trim() && exec(["hash-object", `--path=${file}`, "--", full], root) === oid;
}

/**
 * The paths at which a checkout is behind the commit it has checked out:
 * that commit changed them since tree `trees[0]`, which the checkout held,
 * and its index, or its file where the index is right, still has what one of
 * `trees` has there. A branch moved under a checkout (`update-ref`, a push
 * into it) leaves this. It reads as a change undoing that commit, and
 * committing it would (19a0a31 expanded review C9).
 */
export function pathsBehindHead(exec, cwd, trees) {
  const root = gitWorktreeRoot(exec, cwd);
  const head = exec(["rev-parse", "HEAD^{tree}"], root);
  const changes = treeChanges(exec, cwd, trees[0], head);
  if (changes.size === 0) return [];
  const notHead = new Set(indexDifferences(exec, root, changes, head));
  const staged = new Set();
  for (const tree of notHead.size > 0 ? new Set(trees) : []) {
    const notTree = new Set(indexDifferences(exec, root, changes, tree));
    for (const file of changes.keys()) if (notHead.has(file) && !notTree.has(file)) staged.add(file);
  }
  const edited = worktreeDifferences(exec, root, changes).filter((file) => changes.has(file) && !notHead.has(file));
  if (edited.length === 0) return [...staged];
  // What each of the trees has at those paths, from its difference to HEAD.
  const toHead = [...new Set(trees)].map((tree) => treeChanges(exec, cwd, tree, head));
  const held = (file) => toHead.some((tree) => tree.has(file) && diskHolds(exec, root, file, tree.get(file).from));
  return [...staged, ...edited.filter(held)];
}

export function behindHeadGuidance(files) {
  return `the branch checked out here moved while the merge ran, and the checkout still has the older version of: ${named(files)}. `
    + "Committing that would undo the newer commit. Put those paths at the checked-out commit "
    + "(`git restore --source=HEAD --staged --worktree -- <path>`), or commit them yourself if undoing it is what you want, then try again";
}

// What the file on disk at a changed path is, where the index still holds
// the move's origin: "ours" holds the destination's content exactly (or is
// gone, as Git removes a file before rewriting it); "unknown" may be a
// destination file cut short; "other" is somebody else's.
function leftoverKind(exec, root, file, change) {
  const full = path.join(root, file);
  const stat = lstatOrNull(full);
  if (!stat) return change.from ? "ours" : "other";
  if (!change.to) return "other";
  const [mode, oid] = change.to.split(" ");
  if (mode !== "120000" && !stat.isFile()) return "other";
  try {
    if (diskHolds(exec, root, file, change.to)) return "ours";
  } catch (error) {
    if (mode === "120000") throw error;
    return "unknown";
  }
  if (mode === "120000") return "other";
  const whole = exec(["cat-file", "blob", oid], root, { trim: false });
  const content = fs.readFileSync(full);
  return hasLossyDecodedContent(whole) || Buffer.from(String(whole)).subarray(0, content.length).equals(content) ? "unknown" : "other";
}

// The index entry at `file`, `mode oid`, or null; a conflicted path has none
// of its own.
function indexEntry(exec, root, file) {
  const records = String(exec(["ls-files", "--stage", "-z", "--", topLiteralPathspec(file)], root, { trim: false }) || "").split("\0").filter(Boolean);
  if (records.length !== 1) return records.length === 0 ? null : "conflicted";
  const [mode, oid, stage] = records[0].slice(0, records[0].indexOf("\t")).split(" ");
  return stage === "0" ? `${mode} ${oid}` : "conflicted";
}

/**
 * Take back what an unfinished move from tree `from` to tree `to` left in a
 * checkout, whatever branch it is on now: the paths decide, not the branch.
 * - `clean`: nothing of the move is there: the index holds none of its
 *   entries, or HEAD has those same entries (it landed, or somebody
 *   committed it). Another version at HEAD does not make them anyone else's.
 * - `restored`: the index held the move whole and nothing had changed since,
 *   or files were written before Git stopped; they are taken back.
 * - `blocked`: some of it is there with later changes on top, or a file may
 *   be its own cut short. Nothing is changed; `reason` says what to settle.
 * - `held`: `inspectOnly`, and there is something to take back.
 *
 * `snapshot` keeps a copy of the checkout and returns its reference. A
 * written file is removed only after one: that its bytes are the move's does
 * not prove nobody else put them there.
 * @returns {{ state: "clean"|"restored"|"blocked"|"held", paths: string[], reason?: string, snapshotRef?: any }}
 */
export function takeBackUnfinishedMove(exec, cwd, { from, to }, { snapshot = null, inspectOnly = false } = {}) {
  const changes = treeChanges(exec, cwd, from, to);
  if (changes.size === 0) return { state: "clean", paths: [] };
  const root = gitWorktreeRoot(exec, cwd);
  const all = [...changes.keys()];
  const blocked = (paths, why) => ({ state: "blocked", paths,
    reason: `${why}: ${named(paths)}. Keep what is yours there, put the rest back to the checked-out commit (\`git status\` lists them), then try again` });

  const notOrigin = new Set(indexDifferences(exec, root, changes, from));
  if (notOrigin.size > 0) {
    const notDestination = new Set(indexDifferences(exec, root, changes, to));
    const notInHead = treeChanges(exec, cwd, exec(["rev-parse", "HEAD^{tree}"], root), to);
    const ours = all.filter((file) => notOrigin.has(file) && !notDestination.has(file) && notInHead.has(file));
    if (ours.length === 0) return { state: "clean", paths: [] };
    if (ours.length < all.length || notDestination.size > 0) {
      return blocked(ours, "the checkout still has part of the unfinished merge staged, with other changes made since");
    }
    const collisions = collidingPaths(checkoutCollisions(exec, cwd, { from: to,
      changes: new Map([...changes].map(([file, change]) => [file, { from: change.to, to: change.from }])) }));
    if (collisions.length > 0) return blocked(collisions, "the checkout still has the unfinished merge staged, and files changed since are in the way of taking it back");
    if (inspectOnly) return { state: "held", paths: ours };
    moveCheckout(exec, cwd, to, from);
    return { state: "restored", paths: ours };
  }

  // Git writes the index last: one still at the origin may have files of the
  // move beside it.
  const { ignored, untracked } = filesInTheWay(exec, root, changes);
  const changed = [...new Set([...worktreeDifferences(exec, root, changes), ...ignored, ...untracked])].filter((file) => changes.has(file));
  const kinds = new Map(changed.map((file) => [file, leftoverKind(exec, root, file, changes.get(file))]));
  const ours = changed.filter((file) => kinds.get(file) === "ours");
  // No snapshot holds an ignored file.
  const unsure = changed.filter((file) => kinds.get(file) === "unknown" || (kinds.get(file) === "ours" && (ignored.includes(file) || !snapshot)));
  if (unsure.length > 0) return blocked(unsure, "the unfinished merge may have written files in the checkout before it stopped");
  if (ours.length === 0) return { state: "clean", paths: [] };
  if (inspectOnly) return { state: "held", paths: ours };
  const missing = new Set(ours.filter((file) => !lstatOrNull(path.join(root, file))));
  const snapshotRef = snapshot();
  if (!snapshotRef) throw new Error("a snapshot of the checkout was not written");
  // The snapshot holds what was there when it was taken. A path staged,
  // edited, deleted or written since is in no copy: look at every one before
  // the first is touched, and at each again just before it is (19a0a31
  // expanded review C12).
  const changedSince = (file) => indexEntry(exec, root, file) !== changes.get(file).from
    || missing.has(file) !== !lstatOrNull(path.join(root, file))
    || leftoverKind(exec, root, file, changes.get(file)) !== "ours";
  const since = (files) => ({ ...blocked(files, "files changed while the unfinished merge was being taken back"), snapshotRef });
  const later = ours.filter(changedSince);
  if (later.length > 0) return since(later);
  for (const file of ours) {
    if (changedSince(file)) return since([file]);
    if (changes.get(file).from) {
      exec(["checkout", "--", topLiteralPathspec(file)], root);
      continue;
    }
    fs.rmSync(path.join(root, file), { force: true });
    for (const directory of ancestorsOf(file).reverse()) {
      try { fs.rmdirSync(path.join(root, directory)); } catch { break; }
    }
  }
  return { state: "restored", paths: ours, snapshotRef };
}
