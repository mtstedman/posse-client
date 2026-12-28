// @ts-check

import { ConductorWriteQueue } from "../../../classes/v2/ConductorWriteQueue.js";
import { ParseSemaphore } from "../../../classes/v2/ParseSemaphore.js";

export function createDbWriteSemaphore() {
  return new ConductorWriteQueue();
}

export function createScipStageSemaphore(max) {
  return new ParseSemaphore(max);
}
