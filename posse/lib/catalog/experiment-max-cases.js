// The most cases one corpus holds and one sandbox run scores. 4,000 holds several fully reviewed sites.
// POSSE_EXPERIMENT_MAX_CASES overrides it; the owner process and its clients must be started with the same value.
export const EXPERIMENT_MAX_CASES = (() => {
  const value = Number(process.env.POSSE_EXPERIMENT_MAX_CASES);
  return Number.isInteger(value) && value >= 1 && value <= 100000 ? value : 4000;
})();
