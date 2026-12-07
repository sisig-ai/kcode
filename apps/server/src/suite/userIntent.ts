/**
 * Finds an explicit follow-up the user asks a Suite agent for ("follow up on Friday", "remind me
 * tomorrow to check the deploy"), so the server records it as a commitment in the same turn instead
 * of trusting the model to remember. Plain patterns only; a miss leaves it to the agent's tool.
 * Times are wall-clock times in the server's own time zone.
 */
import * as DateTime from "effect/DateTime";

const TRIGGER =
  /\b(follow[- ]?up|remind me|check (?:back|in|again)|circle back|ping me|get back to me|revisit)\b/i;

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DUE_HOUR = 9;

export interface FollowUpIntent {
  readonly outcome: string;
  /** ISO 8601; absent when the user named no date. */
  readonly dueAt?: string;
}

const atHour = (day: DateTime.Zoned, hour: number) =>
  DateTime.setParts(day, { hour, minute: 0, second: 0, millisecond: 0 });

const addDays = (day: DateTime.Zoned, days: number) => DateTime.add(day, { days });

const onDay = (now: DateTime.Zoned, year: number, month: number, day: number) =>
  DateTime.setParts(now, {
    year,
    month,
    day,
    hour: DUE_HOUR,
    minute: 0,
    second: 0,
    millisecond: 0,
  });

/** The time a phrase in `text` names, relative to `now` in its own time zone, if it names one. */
export const dueDateOf = (text: string, now: DateTime.Zoned): DateTime.Zoned | undefined => {
  const lower = text.toLowerCase();
  const iso = /\b(\d{4})-(\d{2})-(\d{2})\b/.exec(lower);
  if (iso !== null) return onDay(now, Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const relative = /\bin (\d{1,3}) (hour|day|week)s?\b/.exec(lower);
  if (relative !== null) {
    const count = Number(relative[1]);
    if (relative[2] === "hour") return DateTime.add(now, { hours: count });
    return atHour(addDays(now, relative[2] === "week" ? count * 7 : count), DUE_HOUR);
  }
  if (/\btomorrow\b/.test(lower)) return atHour(addDays(now, 1), DUE_HOUR);
  if (/\b(today|tonight|end of (?:the )?day|eod)\b/.test(lower)) return atHour(now, 17);
  if (/\bnext week\b/.test(lower)) return atHour(addDays(now, 7), DUE_HOUR);
  const today = DateTime.getPart(now, "weekDay");
  if (/\b(end of (?:the )?week|eow)\b/.test(lower)) {
    return atHour(addDays(now, (5 - today + 7) % 7), 17);
  }
  const weekday = WEEKDAYS.findIndex((name) => new RegExp(`\\b${name}\\b`).test(lower));
  if (weekday !== -1) {
    const ahead = (weekday - today + 7) % 7;
    return atHour(addDays(now, ahead === 0 ? 7 : ahead), DUE_HOUR);
  }
  const monthFirst =
    /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? (\d{1,2})(?:st|nd|rd|th)?\b/.exec(
      lower,
    );
  const dayFirst =
    /\b(\d{1,2})(?:st|nd|rd|th)? (jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/.exec(
      lower,
    );
  const monthName = monthFirst?.[1] ?? dayFirst?.[2];
  const dayText = monthFirst?.[2] ?? dayFirst?.[1];
  if (monthName === undefined || dayText === undefined) return undefined;
  const month = MONTHS.indexOf(monthName) + 1;
  const day = Number(dayText);
  if (month === 0 || day < 1 || day > 31) return undefined;
  const year = DateTime.getPart(now, "year");
  const thisYear = onDay(now, year, month, day);
  return DateTime.isLessThan(thisYear, now) ? onDay(now, year + 1, month, day) : thisYear;
};

const OUTCOME_MAX_CHARS = 300;

/** The follow-up the user asked for in `text`, or undefined when it asks for none. */
export const followUpIntentOf = (text: string, now: DateTime.Zoned): FollowUpIntent | undefined => {
  const sentences = text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
  const sentence = sentences.find((candidate) => TRIGGER.test(candidate));
  if (sentence === undefined) return undefined;
  const due = dueDateOf(sentence, now);
  const outcome =
    sentence.length <= OUTCOME_MAX_CHARS
      ? sentence
      : `${sentence.slice(0, OUTCOME_MAX_CHARS - 1)}…`;
  return due === undefined ? { outcome } : { outcome, dueAt: DateTime.formatIso(due) };
};
