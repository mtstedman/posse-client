// Interactive bootstrap and repository admin only. Never provision credentials from a push,
// worker, or a saved approval policy.
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

import { GITHUB_KNOWN_HOSTS, GITHUB_SSH_CHECKED } from "../../../catalog/github-ssh.js";
import {
  generateGitHubSshKey, githubSshFiles, registerGitHubDeployKey, revokeGitHubDeployKey, sshPublicKeyText,
} from "../../../shared/ssh/functions/github-deploy-keys.js";
import { adminGitExecAsync } from "./admin-git-exec.js";
import { aliasBlock, prepareGitHubKeyRemoval, recordGitHubKey } from "./github-ssh-ownership.js";

const run = promisify(execFile);

async function config(git, key, local = false) {
  try {
    return await git(["config", ...(local ? ["--local"] : []), "--get", key]);
  } catch (error) {
    if (error.status === 1 && !error.stderr && !error.killed) return null;
    throw error;
  }
}

async function currentRemote(git) {
  const branch = await git(["branch", "--show-current"]);
  const remote = (branch && await config(git, `branch.${branch}.remote`)) || "origin";
  return /^[a-z0-9_][a-z0-9_.-]*$/iu.test(remote) ? remote : null;
}

async function assertPushTarget(git, { remote, url, repository }) {
  if (await currentRemote(git) !== remote || await config(git, "core.sshCommand") !== null
    || await config(git, `remote.${remote}.pushurl`) !== null) throw new Error("Push configuration changed");
  const current = await githubDestination(git, remote);
  if (current.url !== url || current.repository !== repository) throw new Error("Push destination changed");
}

async function githubDestination(git, remote) {
  const url = await git(["remote", "get-url", "--push", "--all", remote]);
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+?)(?:\.git)?\/?$/iu.exec(url);
  // A pushInsteadOf rule can route pushes separately without a pushurl.
  if (!match || /\/\.{1,2}$/u.test(match[1])
    || await git(["remote", "get-url", "--all", remote]) !== url) return { url, remote };
  return { remote, url, repository: match[1] };
}

// GitHub returns exit 1 even for successful ssh -T. A timeout, a host key
// failure, or a blocked port is never evidence that the user needs a key.
async function sshProbe(exec, host, options = []) {
  try {
    await exec("ssh", ["-T", "-S", "none", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5",
      "-o", "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no", ...options, `git@${host}`]);
  } catch (error) {
    const detail = [error.stderr, error.stdout].filter(Boolean).join("\n");
    if (error.code === 255 && /Permission denied \(publickey\)/iu.test(detail)) return { denied: true };
    const login = detail.match(/^Hi (\S+)! You've successfully authenticated,/mu)?.[1];
    if (error.code === 1 && login) return { login };
  }
  return {};
}

async function checkExistingKey(exec) {
  // A first-time SSH user may have no known_hosts yet. Supply GitHub's
  // published keys for the probe without adding anything to their home.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "posse-ssh-check-"));
  try {
    const file = path.join(dir, "known_hosts");
    await fs.writeFile(file, GITHUB_KNOWN_HOSTS, { mode: 0o600 });
    const name = file.replaceAll("\\", "/").replaceAll("%", "%%");
    return await sshProbe(exec, "github.com", ["-o", `GlobalKnownHostsFile="${name}"`]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function appendAlias(sshDir, alias) {
  const file = path.join(sshDir, "config");
  const stat = await fs.lstat(file).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (stat && !stat.isFile()) throw new Error("Cannot safely append SSH alias");
  const before = stat ? await fs.readFile(file) : Buffer.alloc(0);
  const block = aliasBlock(alias);
  await fs.appendFile(file, block, { flag: stat ? "a" : "ax", mode: 0o600 });
  return async () => {
    // Never truncate someone else's concurrent edits during rollback.
    if (!(await fs.readFile(file)).equals(Buffer.concat([before, block]))) throw new Error("SSH config changed");
    if (stat) await fs.truncate(file, before.length);
    else await fs.unlink(file);
  };
}

async function installKey({ git, exec, api, sshDir, target, log }) {
  const { remote, repository } = target;
  await fs.mkdir(sshDir, { recursive: true, mode: 0o700 });
  const prefix = repository.replace(/[^a-z0-9-]/giu, "-").toLowerCase().slice(0, 40);
  const dir = await fs.mkdtemp(path.join(sshDir, `posse-github-${prefix}-`));
  const alias = path.basename(dir);
  const files = githubSshFiles(dir);
  const pushUrl = `git@${alias}:${repository}.git`;
  const undo = [() => fs.rm(dir, { recursive: true, force: true })];
  let registering = false;
  try {
    await generateGitHubSshKey(exec, files.privateKey, alias);
    await fs.chmod(files.privateKey, 0o600);
    await fs.writeFile(files.knownHostsFile, GITHUB_KNOWN_HOSTS, { mode: 0o600 });
    const publicKey = sshPublicKeyText(await fs.readFile(files.publicKey, "utf8"), { generated: true });
    undo.push(await appendAlias(sshDir, alias));
    registering = true;
    const added = await registerGitHubDeployKey(api, repository, { title: alias, publicKey });
    if (!Number.isSafeInteger(added?.id) || added.id <= 0) throw new Error("Missing deploy key ID");
    registering = false;
    undo.push(() => revokeGitHubDeployKey(api, repository, added.id));
    if (added.read_only !== false) throw new Error("Deploy key is read-only");
    let verified = await sshProbe(exec, alias);
    // A newly registered key can take a moment to reach the SSH endpoint.
    if (verified.denied) {
      await delay(1_000);
      verified = await sshProbe(exec, alias);
    }
    if (verified.login?.toLowerCase() !== repository.toLowerCase()) throw new Error("Could not verify SSH alias");
    await assertPushTarget(git, target);
    const pushKey = `remote.${remote}.pushurl`;
    await git(["config", "--local", "--add", pushKey, pushUrl]);
    undo.push(() => git(["config", "--local", "--fixed-value", "--unset", pushKey, pushUrl]));
    if (await git(["remote", "get-url", "--push", "--all", remote]) !== pushUrl) throw new Error("Unexpected push URL");
    await recordGitHubKey(git, dir, target, added.id, publicKey);
    return `SSH verified for ${repository}. ${remote} now pushes via ${alias}. Fetch is unchanged.`;
  } catch {
    for (const rollback of undo.reverse()) {
      try { await rollback(); }
      catch { log(`  Cleanup incomplete. Check ${alias} in GitHub Deploy keys, ~/.ssh and Git push settings.`); }
    }
    if (registering) log(`  Could not confirm key registration. If listed, remove ${alias} from ${repository} under Settings → Deploy keys.`);
    throw new Error("SSH setup failed");
  }
}

function sshContext(projectDir, {
  log = console.log, env = process.env, sshDir = path.join(os.homedir(), ".ssh"), execFn = run,
} = {}) {
  const git = (args) => adminGitExecAsync(args, projectDir, { env, timeoutMs: 5_000 });
  const exec = (command, args) => execFn(command, args, {
    cwd: projectDir, env: { ...env, GH_PROMPT_DISABLED: "1" }, windowsHide: true, timeout: 8_000,
  });
  const api = async (endpoint, ...args) => {
    const { stdout } = await exec("gh", ["api", "--hostname", "github.com", endpoint, ...args]);
    return stdout.trim() ? JSON.parse(stdout) : null;
  };
  return { git, exec, api, sshDir, log, env };
}

const userConfigured = {
  value: "User configured",
  readOnly: true,
  description: "Posse does not manage this SSH configuration. Changes are disabled.",
};

function unavailable(description) {
  return { value: "Unavailable", description: `${description} Press Enter to retry.` };
}

async function prepareKey(ctx, boot) {
  const { git, exec, api, env } = ctx;
  if (boot && await config(git, GITHUB_SSH_CHECKED, true) !== null) return null;
  if (env.GIT_SSH || env.GIT_SSH_COMMAND || await config(git, "core.sshCommand") !== null) return userConfigured;
  const remote = await currentRemote(git);
  if (!remote) return unavailable("No suitable remote.");
  if (await config(git, `remote.${remote}.pushurl`) !== null) {
    if (boot) return null;
    return await prepareGitHubKeyRemoval(ctx, remote) || userConfigured;
  }

  const target = await githubDestination(git, remote);
  if (!target.repository) {
    if (/^(?:git@|ssh:\/\/)/iu.test(target.url)) return userConfigured;
    return unavailable("Use a single github.com remote with a standard SSH or HTTPS URL.");
  }
  const { repository } = target;
  // Admin should recognize existing SSH access even without a gh login.
  const existing = boot ? null : await checkExistingKey(exec);
  if (existing?.login) return userConfigured;
  const { login } = await api("user");
  if (!/^[a-z0-9][a-z0-9-]*$/iu.test(login || "")) return unavailable("Check gh auth status.");
  const repo = await api(`repos/${repository}`);
  if (repo.full_name?.toLowerCase() !== repository.toLowerCase()) return unavailable("Check the GitHub repository.");
  if (boot) await git(["config", "--local", GITHUB_SSH_CHECKED, "true"]);
  if (repo.archived || repo.disabled || !repo.permissions?.admin || !repo.permissions.push) {
    return unavailable("Registration requires admin access to a writable repository.");
  }
  const probe = existing || await checkExistingKey(exec);
  if (probe.login) return userConfigured;
  if (!probe.denied) return unavailable("Check OpenSSH and connectivity to github.com.");
  return {
    value: "Register key",
    description: `Press Enter to set up SSH pushes to ${repository} with gh as ${login}.`,
    confirmation: [
      `Register a write deploy key for ${repository} as ${login}?`,
      "Create a passphrase-free Ed25519 key under ~/.ssh and add an alias to ~/.ssh/config.",
      `Only the public key goes to GitHub. Change this clone's ${remote} push URL and keep fetch unchanged.`,
    ],
    apply: async () => {
      if ((await api("user")).login !== login) throw new Error("GitHub account changed");
      await assertPushTarget(git, target);
      if (!boot && !(await checkExistingKey(exec)).denied) throw new Error("SSH access changed");
      if (!boot) await git(["config", "--local", GITHUB_SSH_CHECKED, "true"]);
      return installKey({ ...ctx, target });
    },
  };
}

// Admin never relies on a saved status for permission to mutate a key.
export async function inspectGitHubSsh(projectDir, options = {}) {
  try {
    return await prepareKey(sshContext(projectDir, options), false);
  } catch {
    return unavailable("Check the Git remote, gh login and SSH configuration.");
  }
}

export async function offerGitHubSshSetup(projectDir, options = {}) {
  const { ask, log = console.log } = options;
  if (!ask) return;
  let accepted = false;
  try {
    const action = await prepareKey(sshContext(projectDir, options), true);
    if (!action?.apply) return;
    for (const line of action.confirmation) log(`  ${line}`);
    if (!/^y(?:es)?$/iu.test(String(await ask("  Set up SSH for pushes? [y/N] ")).trim())) return;
    accepted = true;
    log(`  ${await action.apply()}`);
  } catch {
    // Command errors can contain credentials or private repository URLs.
    if (accepted) log("  SSH setup failed. Check OpenSSH and GitHub permissions, then retry in Admin → Repo → Git.");
  }
}
