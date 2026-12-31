// Optional, interactive first publication. No existing remote or GitHub
// repository is ever adopted, even if the proposed name already exists.
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

import { GITHUB_SSH_CHECKED, GITHUB_SYNC_DECLINED } from "../../../catalog/github-ssh.js";
import { adminGitExecAsync } from "./admin-git-exec.js";

const run = promisify(execFile);

async function localBranch(git) {
  const branch = await git(["branch", "--show-current"]);
  if (!branch || /[\p{Cc}\p{Cf}]/u.test(branch)) return null;
  // Preserve local tracking relationships, even with no remote configured.
  if (await git(["for-each-ref", "--format=%(upstream)", `refs/heads/${branch}`])) return null;
  const head = await git(["rev-parse", "--verify", "HEAD^{commit}"]);
  return { branch, head };
}

async function checkRewrites(git, url) {
  // --get-url expands insteadOf without networking. A push-only rewrite
  // would not show up there, so also check its configured prefixes.
  if (await git(["ls-remote", "--get-url", url]) !== url) throw new Error("Fetch URL rewritten");
  let rules;
  try {
    rules = await git(["config", "--null", "--get-regexp", "^url\\..*\\.pushinsteadof$"]);
  } catch (error) {
    if (error.status === 1 && !error.stderr && !error.killed) return;
    throw error;
  }
  if (rules.split("\0").some((rule) => rule && url.startsWith(rule.slice(rule.indexOf("\n") + 1)))) {
    throw new Error("Push URL rewritten");
  }
}

// Returns true only when the caller should consider existing-remote SSH setup.
export async function offerGitHubSync(projectDir, {
  ask, log = console.log, env = process.env, execFn = run, gitFn = adminGitExecAsync,
} = {}) {
  const git = (args, timeoutMs = 5000) => gitFn(args, projectDir, {
    env: { ...env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" }, timeoutMs,
  });
  const api = async (...args) => {
    const { stdout } = await execFn("gh", ["api", "--hostname", "github.com", ...args], {
      cwd: projectDir, env: { ...env, GH_PROMPT_DISABLED: "1" }, windowsHide: true, timeout: 15000,
    });
    return JSON.parse(stdout);
  };

  let failure = null;
  try {
    if (await git(["remote"])) return true;
    if (!ask || await git(["config", "--local", "--default", "false", "--bool", "--get", GITHUB_SYNC_DECLINED]) === "true") return false;
    const source = await localBranch(git);
    if (!source) return false;
    const root = await git(["rev-parse", "--show-toplevel"]);
    if (/[\p{Cc}\p{Cf}]/u.test(root)) return false;
    const name = path.basename(root).replace(/[^a-z0-9_.-]+/giu, "-").replace(/\.git$/iu, "").slice(0, 100);
    if (!/[a-z0-9]/iu.test(name)) return false;
    const { login } = await api("user");
    if (typeof login !== "string" || !/^[a-z0-9][a-z0-9-]*$/iu.test(login)) return false;
    const repository = `${login}/${name}`;
    const url = `https://github.com/${repository}.git`;
    await checkRewrites(git, url);
    const { branch, head } = source;
    log(`  No Git remote for ${root}.`);
    log(`  Create private GitHub repository ${repository} using gh, add origin and track ${branch}.`);
    log(`  Upload the committed history of ${branch} through ${head.slice(0, 12)}, including any committed secrets. Uncommitted files stay local.`);
    if (!/^y(?:es)?$/iu.test(String(await ask("  Create and push to GitHub? [y/N] ")).trim())) {
      await git(["config", "--local", GITHUB_SYNC_DECLINED, "true"]);
      return false;
    }

    const confirmSource = async () => {
      const current = await localBranch(git);
      if (current?.head !== head || current.branch !== branch || await git(["remote"])
        || (await api("user")).login !== login) throw new Error("GitHub setup changed");
      await checkRewrites(git, url);
    };
    failure = "GitHub account, branch or destination changed. Skipped sync.";
    await confirmSource();
    failure = `Could not confirm private creation of ${repository}. Check the name and gh permissions. Nothing was pushed.`;
    const created = await api("user/repos", "--method", "POST", "--raw-field", `name=${name}`, "--field", "private=true");
    if (created.full_name !== repository || created.private !== true || !Number.isSafeInteger(created.id)) {
      throw new Error("Unexpected repository");
    }
    failure = `Created private ${repository}, but could not safely connect origin. Check the repo on GitHub. Nothing was pushed.`;
    const live = await api(`repos/${repository}`);
    if (live.id !== created.id || live.private !== true || live.full_name !== repository) throw new Error("Repository changed");
    await confirmSource();
    await git(["remote", "add", "origin", url]);
    failure = `Created ${repository} and added origin. Push unconfirmed. Check the destination and gh login before retrying.`;
    if (await git(["remote", "get-url", "--all", "origin"]) !== url
      || await git(["remote", "get-url", "--push", "--all", "origin"]) !== url) throw new Error("Destination changed");
    const ref = `refs/heads/${branch}`;
    // Publish the exact approved commit only if the branch is still absent.
    // Use the signed-in account for this push without changing Git credentials.
    await git(["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential",
      "-c", "http.followRedirects=false", "push", "--no-follow-tags", "--recurse-submodules=no",
      `--force-with-lease=${ref}:`, "origin", `${head}:${ref}`], 120000);
    failure = `Pushed ${repository}, but could not finish upstream setup. Check git branch -vv.`;
    await git(["branch", "--set-upstream-to", `origin/${branch}`, "--", branch]);
    await git(["config", "--local", GITHUB_SSH_CHECKED, "true"]);
    log(`  Synced ${branch} to https://github.com/${repository} (private).`);
  } catch {
    // Missing gh, no login or an unborn branch must not block local work.
    // Command diagnostics can contain credentials. Never print them here.
    if (failure) log(`  ${failure}`);
  }
  return false;
}
