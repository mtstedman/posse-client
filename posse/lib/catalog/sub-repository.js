// Sub-repository catalogue: git repositories whose working tree lies inside
// the project's working tree. Planners and researchers read them in the
// primary checkout; each dev job works in exactly one repository.

// How a sub-repository is attached to the main repository.
// - submodule: a tracked gitlink listed in .gitmodules
// - gitlink: a tracked gitlink not listed in .gitmodules (an embedded clone)
// - untracked: an untracked folder holding its own .git, not ignored
// - ignored: an ignored folder holding its own .git
export const SUB_REPOSITORY_KINDS = Object.freeze({
  SUBMODULE: "submodule",
  GITLINK: "gitlink",
  UNTRACKED: "untracked",
  IGNORED: "ignored",
});

// Kinds the main repository records as a commit pointer, so merging the
// sub-repository also moves the main repository's pointer.
export const POINTER_SUB_REPOSITORY_KINDS = Object.freeze(new Set([
  SUB_REPOSITORY_KINDS.SUBMODULE,
  SUB_REPOSITORY_KINDS.GITLINK,
]));

// The repository of a task whose scope lies in no sub-repository.
export const MAIN_REPOSITORY = "";

// Every `git status` Posse runs leaves out a sub-repository's own uncommitted
// content: a dev job's edits in a work item's sub-repository worktree are that
// repository's changes, checked there, not the main worktree's. A moved
// pointer still shows, since the main repository records it. A caller that
// passes its own --ignore-submodules keeps it.
export const SUB_REPOSITORY_STATUS_ARGS = Object.freeze(["--ignore-submodules=dirty"]);
