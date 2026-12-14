import fs from "node:fs";
import path from "node:path";
import { pnpmWorkspace } from "./pnpm-workspace.js";
import { readManifest } from "./environment-paths.js";

function executable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch { return false; }
}

// Inspect only the declared workspace. Script text can name a required shim,
// but is never executed and cannot select a path outside the package roots.
export function inspectWorkspaceInstall(root) {
  const workspace = pnpmWorkspace(root);
  if (!workspace) return { inputs: [], missing: [] };
  const missing = [];
  for (const member of [".", ...workspace.packages]) {
    const dir = path.resolve(root, member);
    const file = path.join(dir, "package.json");
    if (!fs.existsSync(file)) continue;
    const manifest = readManifest(file);
    const modules = [];
    for (let current = dir; ; current = path.dirname(current)) {
      modules.push(path.join(current, "node_modules"));
      if (current === path.resolve(root)) break;
      if (path.dirname(current) === current) throw new Error("Workspace package outside the install root");
    }
    const commands = new Set(Object.values(manifest.scripts || {}).flatMap(script =>
      String(script).split(/&&|\|\||[;|]/).map(part => part.trim().split(/\s+/)[0])));
    for (const name of Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })) {
      if (Object.hasOwn(manifest.optionalDependencies || {}, name)) continue;
      if (!/^(?:@[\w~-][\w.~-]*\/)?[\w~-][\w.~-]*$/u.test(name)) {
        missing.push(`${member}:${name}`);
        continue;
      }
      const installed = modules.map(base => path.join(base, name, "package.json")).find(candidate => fs.existsSync(candidate));
      if (!installed) {
        missing.push(`${member}:${name}`);
        continue;
      }
      const { bin } = readManifest(installed);
      const bins = typeof bin === "string" ? [name.split("/").at(-1)] : Object.keys(bin || {});
      for (const command of bins) {
        if (!commands.has(command) || !/^[\w~-][\w.~-]*$/u.test(command)) continue;
        const suffix = process.platform === "win32" ? ".cmd" : "";
        if (!modules.some(base => executable(path.join(base, ".bin", command + suffix)))) {
          missing.push(`${member}:.bin/${command}`);
        }
      }
    }
  }
  return { inputs: workspace.manifests.map(file => path.join(root, file)), missing };
}
