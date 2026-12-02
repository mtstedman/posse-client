// A dedicated owner, such as the one each experiment workspace starts, has no
// reason to outlive its work. When POSSE_AUTOMATION_IDLE_EXIT_SECONDS is set,
// the owner stops itself and its supervisor after that long with nothing in
// flight. The next client command starts a fresh owner, which recovers state
// from the store. Shared owners never set the variable and never idle out.
export function startIdleExit(owner, close, { env = process.env, now = Date.now, kill = process.kill.bind(process), pollMs = 30_000, setTimer = setInterval } = {}) {
  const seconds = Number(env.POSSE_AUTOMATION_IDLE_EXIT_SECONDS);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  let idleSince = now();
  const check = () => {
    let busy = true;
    try { busy = owner.health().active_runs > 0; } catch { /* Not ready yet: treat as busy. */ }
    if (busy) { idleSince = now(); return false; }
    if (now() - idleSince < seconds * 1000) return false;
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
