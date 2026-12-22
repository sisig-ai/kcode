/** Stored wiki schedule values: daily review and daily build-and-apply share the wire schedule. */
import type { WikiSchedule } from "@kcode/contracts";

export const AUTO_APPLY_SCHEDULE = "daily-apply";

export const parseStoredSchedule = (
  value: string | null | undefined,
): { readonly schedule: WikiSchedule; readonly autoApply: boolean } =>
  value === "daily"
    ? { schedule: "daily", autoApply: false }
    : value === AUTO_APPLY_SCHEDULE
      ? { schedule: "daily", autoApply: true }
      : { schedule: "off", autoApply: false };

export const toStoredSchedule = (
  schedule: WikiSchedule,
  autoApply: boolean,
): "off" | "daily" | "daily-apply" =>
  schedule === "daily" ? (autoApply ? AUTO_APPLY_SCHEDULE : "daily") : "off";
