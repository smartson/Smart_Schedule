/**
 * Time model.
 *
 * Every time in the app is a "wall clock" instant: milliseconds since 1970 where the
 * UTC fields are read as local site time (America/Toronto by default). This keeps
 * calendar templates such as "07:00 to 23:00 weekdays" simple and free of daylight
 * saving arithmetic. Convert real instants with `fromRealDate` at the edges only.
 */
export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;

export function dayStart(t: number): number {
  return Math.floor(t / DAY) * DAY;
}

/** 0 = Sunday ... 6 = Saturday */
export function weekday(t: number): number {
  return new Date(t).getUTCDay();
}

/** Minutes after midnight. */
export function minuteOfDay(t: number): number {
  return Math.round((t - dayStart(t)) / MIN);
}

export function hhmmToMinutes(s: string): number {
  const [h, m] = s.split(':').map(Number);
  return h * 60 + (m || 0);
}

export function weekStart(t: number): number {
  const d = dayStart(t);
  const wd = weekday(d);
  return d - ((wd + 6) % 7) * DAY; // Monday
}

export function iso(t: number): string {
  return new Date(t).toISOString().slice(0, 16);
}

export function parseWall(s: string): number {
  const t = Date.parse(s.length <= 16 ? s + ':00Z' : s.endsWith('Z') ? s : s + 'Z');
  if (Number.isNaN(t)) throw new Error(`Bad date: ${s}`);
  return t;
}

const TZ = process.env.APP_TIMEZONE || 'America/Toronto';

/** Convert a real instant to wall-clock milliseconds in the site time zone. */
export function fromRealDate(d: Date): number {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(d);
  const g = (k: string) => Number(parts.find(p => p.type === k)?.value);
  return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second'));
}

export function daysBetween(a: number, b: number): number {
  return (b - a) / DAY;
}
