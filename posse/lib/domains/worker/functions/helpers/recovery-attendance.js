import { isBridgeGateResolverAvailable } from "../../../queue/functions/runtime-status.js";

export function recoveryIsUnattended(worker) {
  if (process.env.POSSE_AB_HARNESS || process.env.POSSE_AB_CELL || process.env.POSSE_AB_ARM) return true;
  // A no-TUI run launched by the bridge is still attended while a remote
  // client can still reach it: an idle phone behind an authenticated relay
  // returns to answer later. Preserve the recovery gate so that the phone/web
  // client can answer it; headless recovery applies the same reachability.
  if (isBridgeGateResolverAvailable()) return false;
  if (worker?.nonInteractive) return true;
  return !(worker?.display && typeof worker.display.askQuestions === "function");
}
