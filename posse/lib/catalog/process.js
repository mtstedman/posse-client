// Canonical process-launch policy shared by dependency installers.

export const UNBOUNDED_COMMAND_TIMEOUT_VALUES = Object.freeze([
  "", "0", "false", "none", "off", "unbounded", "unlimited", "infinite",
]);

// Ephemeral, non-secret-by-itself locator for the verifier's local native
// capability broker. The JSON value contains an expiring command-lifetime
// bearer and is injected only after the ordinary test env allowlist runs.
export const VERIFICATION_PULSE_CAPABILITY_ENV = "POSSE_VERIFICATION_PULSE_CAPABILITY";

export const COMMON_DEPENDENCY_INSTALL_ENV_KEYS = Object.freeze([
  "all_proxy",
  "appdata",
  "comspec",
  "curl_ca_bundle",
  "home",
  "homedrive",
  "homepath",
  "http_proxy",
  "https_proxy",
  "lang",
  "lc_all",
  "lc_ctype",
  "localappdata",
  "no_proxy",
  "npm_config_cafile",
  "npm_config_https_proxy",
  "npm_config_noproxy",
  "npm_config_proxy",
  "path",
  "pathext",
  "programdata",
  "programfiles",
  "programfiles(x86)",
  "requests_ca_bundle",
  "shell",
  "ssl_cert_dir",
  "ssl_cert_file",
  "systemroot",
  "temp",
  "term",
  "tmp",
  "tmpdir",
  "userprofile",
  "windir",
  "cargo_home",
  "goprivate",
  "gonoproxy",
  "gonosumdb",
  "goproxy",
  "gosumdb",
  "rustup_home",
]);

export const DEPENDENCY_SYNC_INSTALL_ENV_KEYS = Object.freeze([
  ...COMMON_DEPENDENCY_INSTALL_ENV_KEYS,
  "node_extra_ca_certs",
  "npm_config_registry",
  "npm_config_strict_ssl",
]);

export const SCIP_DEPENDENCY_INSTALL_ENV_KEYS = COMMON_DEPENDENCY_INSTALL_ENV_KEYS;
export const DEPENDENCY_INSTALL_ENV_PREFIXES = Object.freeze(["pip_"]);

// The operator's Go and Rust toolchain and network settings. A registry,
// planner, or merge command (`go test`, `go vet`, `cargo check`) honors them
// as set: an operator who runs offline (GOPROXY=off, GOFLAGS=-mod=vendor,
// GOTOOLCHAIN=local, CARGO_NET_OFFLINE=true) stays offline, and one who does
// not is not forced offline. Dropping them sent these commands to the default
// module proxy and toolchain downloads. Registry tokens
// (CARGO_REGISTRIES_*_TOKEN) are credentials and stay out.
export const TOOLCHAIN_CONFIG_ENV_KEYS = Object.freeze([
  "goflags", "goproxy", "gotoolchain", "gonoproxy", "gonosumdb", "gonosumcheck",
  "goprivate", "gosumdb", "goinsecure", "govcs", "gowork", "gomodcache",
  "gocache", "goenv", "gotmpdir", "cgo_enabled",
  "cargo_net_offline", "cargo_target_dir", "cargo_build_jobs", "cargo_incremental",
  "cargo_term_color", "rustflags", "rustdocflags", "rustc_wrapper",
  "rustup_toolchain", "rustup_auto_install", "rustup_dist_server", "rustup_dist_root",
  "rustup_update_root", "rustup_max_retries",
]);

// Repository-authored tests execute below the provider credential boundary.
// Keep only process/runtime location and presentation state, plus the
// operator's toolchain settings above; application and Posse configuration
// must be supplied by fixtures, never inherited secrets.
export const TEST_SUBPROCESS_ENV_KEYS = Object.freeze([
  ...TOOLCHAIN_CONFIG_ENV_KEYS,
  "allusersprofile", "appdata", "ci", "comspec", "home", "homedrive",
  "homepath", "lang", "lc_all", "lc_ctype", "localappdata", "logname",
  "no_color", "node_env", "os", "path", "pathext", "programdata",
  "programfiles", "programfiles(x86)", "programw6432", "systemdrive",
  "systemroot", "temp", "term", "tmp", "tmpdir", "tz", "user",
  "userdomain", "username", "userprofile", "windir",
  "cargo_home", "rustup_home", "goroot", "gopath", "java_home",
  "dotnet_root", "virtual_env", "pythonpath",
]);

export const REPOSITORY_TEST_SCRIPT_RUNTIMES = Object.freeze({
  node: ".(?:c|m)?js", php: ".php", python: ".py",
});

// Private reporter output path; contains execution counts, never credentials.
export const NODE_TEST_EVIDENCE_FILE_ENV = "POSSE_NODE_TEST_EVIDENCE_FILE";
