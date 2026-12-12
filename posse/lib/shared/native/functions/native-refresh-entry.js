#!/usr/bin/env node
// Detached background refresh started by startNativeRefreshIfDue: the same
// reconciliation `posse run` boot performs, in a process of its own.
import { runNativeRefresh } from "./background-refresh.js";
import { reconcileNativeBinaries } from "./binary-reconciliation.js";
import { nativeBinaries } from "../../tools/classes/BinaryManager.js";

await runNativeRefresh({
  statePath: process.argv[2],
  reconcile: () => reconcileNativeBinaries({ refresh: true }),
  hasLaunchKey: () => nativeBinaries.nativeAuthManager.hasLaunchKey() === true,
});
try { await nativeBinaries.disposeAll(); } catch { /* exiting anyway */ }
process.exit(0);
