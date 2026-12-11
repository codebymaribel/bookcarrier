/**
 * Public API of the `daily-check` context. The daily update check of followed fics: UTC schedule,
 * persisted state, the run loop and the owner's texts.
 * Code outside `src/daily-check/` imports only from here.
 */
export {
  createDailyCheck,
  type DailyCheck,
  type DailyCheckDeps,
  type DailyCheckSnapshot,
  WAKE_CAP_MS,
} from "./daily-check.js";
export { messages as dailyCheckMessages } from "./messages.js";
export { parseTimeOfDay, type TimeOfDay } from "./schedule.js";
export {
  type DailyCheckState,
  type DailyCheckStore,
  emptyDailyCheckState,
  parseDailyCheckState,
} from "./state.js";
