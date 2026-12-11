// @ts-check
import { readonlySet } from "./readonly-collections.js";
import { JS_TS_SOURCE_EXTENSIONS } from "./files.js";



export const JS_SOURCE_EXTENSIONS = JS_TS_SOURCE_EXTENSIONS;

export const PHP_SOURCE_EXTENSIONS = readonlySet([".php"]);

export const PYTHON_SOURCE_EXTENSIONS = readonlySet([".py", ".pyi"]);

export const GO_SOURCE_EXTENSIONS = readonlySet([".go"]);

export const RUST_SOURCE_EXTENSIONS = readonlySet([".rs"]);

export const C_SOURCE_EXTENSIONS = readonlySet([".c", ".h"]);

export const CPP_SOURCE_EXTENSIONS = readonlySet([".cc", ".cpp", ".cxx", ".hh", ".hpp", ".hxx"]);

export const RUBY_SOURCE_EXTENSIONS = readonlySet([".rb"]);

export const SHELL_SOURCE_EXTENSIONS = readonlySet([".sh", ".bash"]);

export const CLANG_SOURCE_EXTENSIONS = readonlySet([...C_SOURCE_EXTENSIONS, ...CPP_SOURCE_EXTENSIONS]);

export const SOURCE_EXTENSIONS = readonlySet([
  ...JS_SOURCE_EXTENSIONS,
  ...PHP_SOURCE_EXTENSIONS,
  ...PYTHON_SOURCE_EXTENSIONS,
  ...GO_SOURCE_EXTENSIONS,
  ...RUST_SOURCE_EXTENSIONS,
  ...CLANG_SOURCE_EXTENSIONS,
  ...RUBY_SOURCE_EXTENSIONS,
  ...SHELL_SOURCE_EXTENSIONS,
]);

export const MAX_SCOPE_ROOT_FILES = 250;

export const MAX_FAILURES = 60;

export const MAX_OUTPUT_CHARS = 6000;

export const BABEL_CONFIG_NAMES = readonlySet([
  "babel.config.js", "babel.config.cjs", "babel.config.mjs", "babel.config.json",
  ".babelrc", ".babelrc.json", ".babelrc.js", ".babelrc.cjs", ".babelrc.mjs",
]);
export const BABEL_CONFIG_CHECK = "babel-config";
export const BABEL_CONFIG_TIMEOUT_MS = 10000;

// A verifier whose runner binary is missing (no node_modules in a fresh
// worktree, a package script whose tool is not installed) is a dependency
// problem, not a product failure. Mirror the other runners' "unavailable"
// contract so assessment can repair the worktree or defer, instead of
// failing the change and spawning fix jobs for code that is correct.
export const MISSING_TOOLING_RE = /(?:^|\n)\s*(?:\/bin\/)?sh: (?:\d+: )?[\w@./-]+: (?:command )?not found|(?:^|\n)\s*[\w@./-]+: (?:command )?not found|\bENOENT\b|node_modules missing|Cannot find module ['"]?(?:eslint|typescript|tsc)\b/i;

// Top-level static import/export, or import.meta, outside comments.
export const ESM_SYNTAX_RE = /^[ \t]*(?:import[ \t]*[\w{*'"]|export[ \t]*[\w{*])|\bimport\.meta\b/m;

// Changed-file typecheck for compiled languages: `go vet ./...` at the Go
// module root and `cargo check --offline` at the Cargo package root. Neither
// may download a module, crate, or toolchain: output naming an uncached
// dependency or a toolchain the host lacks is unavailable, not a failure.
export const COMPILED_TYPECHECK_TIMEOUT_MS = 10 * 60 * 1000;
export const GO_TYPECHECK_UNAVAILABLE_RE = /no required module provides package|missing go\.sum entry|cannot find module providing package|module lookup disabled by GOPROXY=off|GOTOOLCHAIN=local|requires go >= ?\d|go: downloading|updates to go\.mod needed|inconsistent vendoring|toolchain not available/i;
export const CARGO_TYPECHECK_UNAVAILABLE_RE = /offline mode|--offline was specified|failed to download|no matching package named|failed to load source for dependency|failed to get `[^`]+` as a dependency|failed to select a version for|is not supported by the following package|requires rustc \d|toolchain '[^']+' is not installed|lock file needs to be updated|linker `[^`]+` not found/i;
