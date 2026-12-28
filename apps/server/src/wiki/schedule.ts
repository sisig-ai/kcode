/** Stored wiki schedule values and the auto-apply setting, which is independent of the schedule. */
import type { WikiSchedule } from "@kcode/contracts";

/** Legacy value written by older builds: daily compilation with auto-apply. Read-only now. */
export const AUTO_APPLY_SCHEDULE = "daily-apply";

export const parseStoredSchedule = (
  value: string | null | undefined,
): { readonly schedule: WikiSchedule; readonly autoApply: boolean } =>
  value === "daily"
    ? { schedule: "daily", autoApply: false }
    : value === AUTO_APPLY_SCHEDULE
      ? { schedule: "daily", autoApply: true }
      : { schedule: "off", autoApply: false };

export const toStoredSchedule = (schedule: WikiSchedule): "off" | "daily" =>
  schedule === "daily" ? "daily" : "off";

/** Reads the schedule and auto-apply pair, treating a legacy daily-apply value as auto-apply on. */
export const parseStoredSettings = (
  schedule: string | null | undefined,
  autoApply: number | boolean | null | undefined,
): { readonly schedule: WikiSchedule; readonly autoApply: boolean } => {
  const parsed = parseStoredSchedule(schedule);
  return {
    schedule: parsed.schedule,
    autoApply: autoApply === 1 || autoApply === true || parsed.autoApply,
  };
};
