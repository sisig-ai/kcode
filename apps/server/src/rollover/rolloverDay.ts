// oxlint-disable effecttsgo/global-date -- pure calendar math on caller-supplied instants; no Effect clock is needed.
const MS_PER_DAY = 86_400_000;
const TIME_PATTERN = /^(\d{2}):(\d{2})$/;

const pad = (value: number): string => String(value).padStart(2, "0");

const partOf = (parts: ReadonlyArray<Intl.DateTimeFormatPart>, type: string): number => {
  const value = parts.find((part) => part.type === type)?.value;
  return value === undefined ? Number.NaN : Number(value);
};

const boundaryMinutesOf = (time: string): number => {
  const match = TIME_PATTERN.exec(time);
  const hour = match === null ? Number.NaN : Number(match[1]);
  const minute = match === null ? Number.NaN : Number(match[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour > 23 || minute > 59) {
    throw new RangeError(`time must be HH:MM: ${time}`);
  }
  return hour * 60 + minute;
};

/**
 * The day a `time` boundary assigns to an instant: the wall-clock date in the zone, moved back one
 * calendar day while the wall time is before the boundary. Wall-clock comparison keeps the
 * boundary correct on DST days, where absolute-time subtraction lands on the previous evening.
 */
export const localDateOf = (
  instant: Date | number,
  time: string,
  timeZone: string | null,
): string => {
  const boundary = boundaryMinutesOf(time);
  const parts = new Intl.DateTimeFormat("en-US", {
    ...(timeZone === null ? {} : { timeZone }),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(instant);
  const year = partOf(parts, "year");
  const month = partOf(parts, "month");
  const day = partOf(parts, "day");
  const wallMinutes = partOf(parts, "hour") * 60 + partOf(parts, "minute");
  if (wallMinutes >= boundary) return `${year}-${pad(month)}-${pad(day)}`;
  const previous = new Date(Date.UTC(year, month - 1, day) - MS_PER_DAY);
  return `${previous.getUTCFullYear()}-${pad(previous.getUTCMonth() + 1)}-${pad(previous.getUTCDate())}`;
};

export const isRolloverDue = (
  nowLocalDate: string,
  lastFinishedLocalDate: string | undefined,
): boolean => lastFinishedLocalDate === undefined || nowLocalDate > lastFinishedLocalDate;
