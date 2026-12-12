import fs from "node:fs";
import path from "node:path";
import { automationOwnerLaunch } from "./owner-identity.js";
import { AUTOMATION_OWNER_LAUNCH } from "../../../catalog/custom-tools.js";

// A dedicated owner, such as one serving an experiment workspace or a
// harness's private data directory, has no reason to outlive its work. When
// POSSE_AUTOMATION_IDLE_EXIT_SECONDS is set, the owner stops itself and its
// supervisor after that long with nothing in flight and no standing work
// (enabled schedules or registered clients). The next client command starts
// a fresh owner, which recovers state from the store. A client sets the
// variable for every private data directory; the user's default owner and
// service owners do not, and never idle out.
// Independently, an owner a client started (launch ad_hoc) stops once its
// data directory is gone or replaced, as soon as no run is in flight: nothing
// can reach its state any more. A service owner's directory is the
// service's to manage.
export function startIdleExit(owner, close, { env = process.env, now = Date.now, kill = process.kill.bind(process), pollMs = 30_000, setTimer = setInterval } = {}) {
  const seconds = Number(env.POSSE_AUTOMATION_IDLE_EXIT_SECONDS);
  const idleMs = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
  const configured = String(env.POSSE_AUTOMATION_DATA_DIR || "").trim();
  const dataDir = configured && automationOwnerLaunch(env) === AUTOMATION_OWNER_LAUNCH.AD_HOC ? path.resolve(configured) : null;
  if (idleMs == null && !dataDir) return null;
  let directory = dataDir ? directoryIdentity(dataDir) : null;
  let idleSince = now();
  const check = () => {
    let active = true;
    try { active = owner.health().active_runs > 0; } catch { /* Not ready yet: treat as busy. */ }
    if (active) { idleSince = now(); return false; }
    let gone = false;
    if (dataDir) {
      const current = directoryIdentity(dataDir);
      directory ||= current;
      gone = !current || current.dev !== directory.dev || current.ino !== directory.ino;
    }
    if (!gone) {
      if (idleMs == null) return false;
      let standing = true;
      try { standing = owner.hasStandingWork?.() === true; } catch { /* Store unreadable: treat as busy. */ }
      if (standing) { idleSince = now(); return false; }
      if (now() - idleSince < idleMs) return false;
    }
    // The supervisor would otherwise start a replacement owner immediately.
    const supervisor = Number(env.POSSE_AUTOMATION_SUPERVISOR_PID);
    if (Number.isInteger(supervisor) && supervisor > 1) { try { kill(supervisor, "SIGTERM"); } catch { /* Already gone. */ } }
    void close();
    return true;
  };
  const timer = setTimer(check, pollMs);
  timer?.unref?.();
  return { check, timer };
}

// Device and inode: a directory deleted and recreated at the same path is
// another directory, whose store this owner does not hold.
function directoryIdentity(directory) {
  try {
    const info = fs.statSync(directory, { bigint: true });
    return info.isDirectory() ? { dev: info.dev, ino: info.ino } : null;
  } catch { return null; }
}
