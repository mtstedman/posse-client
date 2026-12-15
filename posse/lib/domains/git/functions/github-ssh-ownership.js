// Ownership lives with the key, outside the checkout. Neither the boot check
// flag, an SSH alias nor a GitHub title authorizes deletion by itself.
import fs from "node:fs/promises";
import path from "node:path";

import { GITHUB_KNOWN_HOSTS, GITHUB_SSH_KEY_FILE } from "../../../catalog/github-ssh.js";
import {
  getGitHubDeployKey, githubSshFiles, revokeGitHubDeployKey,
} from "../../../shared/ssh/functions/github-deploy-keys.js";

export function aliasBlock(alias) {
  return Buffer.from([
    "", `Host ${alias}`, "  HostName github.com", "  User git",
    `  IdentityFile ~/.ssh/${alias}/${GITHUB_SSH_KEY_FILE}`, "  IdentitiesOnly yes",
    `  UserKnownHostsFile ~/.ssh/${alias}/known_hosts`, "  StrictHostKeyChecking yes", "",
  ].join("\n"));
}

const commonDir = (git) => git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);

export async function recordGitHubKey(git, dir, { remote, url, repository }, id, publicKey) {
  const record = { gitDir: await commonDir(git), remote, url, repository, id, publicKey };
  await fs.writeFile(path.join(dir, "posse.json"), JSON.stringify(record), { flag: "wx", mode: 0o600 });
}

async function regularFile(file) {
  if (!(await fs.lstat(file)).isFile()) throw new Error("Expected a regular file");
  return fs.readFile(file);
}

function keyMaterial(value) {
  return String(value || "").trim().split(/\s+/u).slice(0, 2).join(" ");
}

async function ownedKey({ git, sshDir, exec }, remote) {
  const pushUrl = await git(["config", "--local", "--get-all", `remote.${remote}.pushurl`]);
  const match = /^git@(posse-github-[a-z0-9-]{1,40}-[A-Za-z0-9]{6}):([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+)\.git$/u.exec(pushUrl);
  if (!match || /\/\.{1,2}$/u.test(match[2])) return null;
  const [, alias, repository] = match;
  const dir = path.join(sshDir, alias);
  if (!(await fs.lstat(dir)).isDirectory()) return null;
  const record = JSON.parse((await regularFile(path.join(dir, "posse.json"))).toString());
  if (record.remote !== remote || record.repository !== repository || record.gitDir !== await commonDir(git)
    || !Number.isSafeInteger(record.id) || record.id <= 0
    || await git(["remote", "get-url", "--all", remote]) !== record.url
    || await git(["remote", "get-url", "--push", "--all", remote]) !== pushUrl) return null;

  const { privateKey: key, publicKey, knownHostsFile } = githubSshFiles(dir);
  if (!(await fs.lstat(key)).isFile()
    || (await regularFile(publicKey)).toString().trim() !== record.publicKey
    || (await regularFile(knownHostsFile)).toString() !== GITHUB_KNOWN_HOSTS) return null;
  const { stdout } = await exec("ssh-keygen", ["-y", "-P", "", "-f", key]);
  const material = keyMaterial(record.publicKey);
  if (!material.startsWith("ssh-ed25519 ") || keyMaterial(stdout) !== material) return null;

  const config = path.join(sshDir, "config");
  const bytes = await regularFile(config);
  const block = aliasBlock(alias);
  const start = bytes.indexOf(block);
  const rest = bytes.subarray(start + block.length);
  if (start < 0 || bytes.lastIndexOf(block) !== start || !/^(?:\s|#[^\n]*\n)*(?:(?:Host|Match)\s|$)/iu.test(rest.toString())) return null;
  const separate = start > 0 && bytes[start - 1] !== 10 && rest.length && rest[0] !== 10;
  const withoutAlias = Buffer.concat([bytes.subarray(0, start + (separate ? 1 : 0)), rest]);
  return { alias, repository, id: record.id, material, pushUrl, dir, config, bytes, withoutAlias };
}

async function verifyOwnership(ctx, remote) {
  const owned = await ownedKey(ctx, remote).catch((error) => {
    if (error.code === "ENOENT" || error.status === 1) return null;
    throw error;
  });
  if (!owned) return null;
  const live = await getGitHubDeployKey(ctx.api, owned.repository, owned.id);
  if (live?.title !== owned.alias || live.id !== owned.id
    || keyMaterial(live.key) !== owned.material) return null;
  return owned;
}

export async function prepareGitHubKeyRemoval(ctx, remote) {
  const key = await verifyOwnership(ctx, remote);
  if (!key) return null;
  const { alias, repository } = key;
  return {
    value: "Unregister key",
    description: `Posse manages the write key ${alias} for ${repository}. Press Enter to review removal.`,
    confirmation: [
      `Revoke ${alias} on ${repository}?`,
      `Remove the local key pair and alias, and restore the original push URL for ${remote}.`,
    ],
    apply: async () => {
      // Repeat all checks after confirmation, including the live public key.
      const current = await verifyOwnership(ctx, remote);
      if (!current || current.id !== key.id || current.pushUrl !== key.pushUrl
        || current.material !== key.material) throw new Error("SSH key ownership changed");
      await revokeGitHubDeployKey(ctx.api, current.repository, current.id);
      try {
        const local = await ownedKey(ctx, remote);
        if (local?.id !== current.id || local.material !== current.material
          || local.pushUrl !== current.pushUrl) throw new Error("SSH setup changed");
        await ctx.git(["config", "--local", "--fixed-value", "--unset", `remote.${remote}.pushurl`, current.pushUrl]);
        if (!(await regularFile(current.config)).equals(current.bytes)) throw new Error("SSH config changed");
        await fs.writeFile(current.config, current.withoutAlias);
        const files = githubSshFiles(current.dir);
        for (const file of [files.privateKey, files.publicKey, files.knownHostsFile, path.join(current.dir, "posse.json")]) {
          await fs.unlink(file);
        }
        await fs.rmdir(current.dir);
        return `Unregistered the Posse key for ${repository}.`;
      } catch {
        return `GitHub key revoked. Check ${remote}'s push URL and ~/.ssh/${alias} for remaining local settings.`;
      }
    },
  };
}
