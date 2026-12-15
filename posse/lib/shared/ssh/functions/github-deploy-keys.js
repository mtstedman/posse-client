// Pairing runs its commands synchronously. Boot and interactive Admin await
// theirs. Return the runner's result so each keeps its timeout/error handling.
// The caller owns the key's directory, lifetime and authority to revoke it.
import path from "node:path";

import { GITHUB_SSH_KEY_FILE } from "../../../catalog/github-ssh.js";

export function githubSshFiles(directory) {
  const privateKey = path.join(directory, GITHUB_SSH_KEY_FILE);
  return {
    privateKey,
    publicKey: `${privateKey}.pub`,
    knownHostsFile: path.join(directory, "known_hosts"),
  };
}

export function generateGitHubSshKey(exec, privateKey, comment) {
  return exec("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", comment, "-f", privateKey]);
}

// Only a single OpenSSH public key may cross the registration boundary.
// A joining member may supply a different algorithm from Posse's own keys.
export function sshPublicKeyText(value, { generated = false } = {}) {
  const key = String(value || "").trim();
  if (/[\u0000-\u001f\u007f]/u.test(key) || !/^(?:ssh|ecdsa)-[\w-]+ +[A-Za-z0-9+/=]+(?: |$)/u.test(key)
    || (generated && !key.startsWith("ssh-ed25519 "))) {
    throw new Error("Expected an OpenSSH public key");
  }
  return key;
}

export function deployKeysEndpoint(repository) {
  if (!/^[a-z0-9-]+\/[a-z0-9_.-]+$/iu.test(repository) || /\/\.{1,2}$/u.test(repository)) {
    throw new Error("Invalid GitHub repository for deploy keys");
  }
  return `repos/${repository}/keys`;
}

function keyEndpoint(repository, id) {
  if (!/^[1-9][0-9]*$/u.test(String(id))) throw new Error("Invalid GitHub deploy key ID");
  return `${deployKeysEndpoint(repository)}/${id}`;
}

export function registerGitHubDeployKey(api, repository, { title, publicKey }) {
  return api(deployKeysEndpoint(repository), "--method", "POST",
    "-f", `title=${title}`, "-f", `key=${sshPublicKeyText(publicKey)}`, "-F", "read_only=false");
}

export function getGitHubDeployKey(api, repository, id) {
  return api(keyEndpoint(repository, id));
}

export function revokeGitHubDeployKey(api, repository, id) {
  return api(keyEndpoint(repository, id), "--method", "DELETE");
}
