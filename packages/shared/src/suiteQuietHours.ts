/**
 * A Suite's quiet hours and its attention setting. The server's sweep starts no background turn
 * inside them, and every surface keeps a Suite's failures silent inside them or when the Suite does
 * not notify about failures. Shared and pure: both sides judge the same window and setting, so a
 * failure that would wake nobody is also the failure that never rings.
 */

import type { SuiteAttention, SuiteNeedsYouKind } from "@kcode/contracts";

export interface SuiteQuietHours {
  readonly start: string;
  readonly end: string;
  readonly timeZone: string;
}

const parseWallClock = (value: string): number | null => {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (match === null) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null;
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
};

const wallClockMinutes = (nowMs: number, timeZone: string): number | null => {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(nowMs);
    const hour = parts.find((part) => part.type === "hour")?.value;
    const minute = parts.find((part) => part.type === "minute")?.value;
    if (hour === undefined || minute === undefined) return null;
    const hours = Number(hour);
    const minutes = Number(minute);
    if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return null;
    return hours * 60 + minutes;
  } catch {
    return null;
  }
};

export const isInQuietHours = (quietHours: SuiteQuietHours | null, nowMs: number): boolean => {
  if (quietHours === null) return false;
  const start = parseWallClock(quietHours.start);
  const end = parseWallClock(quietHours.end);
  if (start === null || end === null) return false;
  if (start === end) return false;
  const now = wallClockMinutes(nowMs, quietHours.timeZone);
  if (now === null) return false;
  return start < end ? now >= start && now < end : now >= start || now < end;
};

/**
 * What reaches a person at once: approvals and failures, and a failure never inside quiet hours.
 * Every other decision waits in "Needs you".
 */
export const shouldNotify = (
  kind: SuiteNeedsYouKind,
  attention: SuiteAttention,
  quiet: boolean,
): boolean => {
  if (kind === "approval") return attention.notifyApprovals;
  if (kind === "failed") return attention.notifyFailures && !quiet;
  return false;
};
