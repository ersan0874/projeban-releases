/// Calendar helpers in the user's time zone (env TIMEZONE, default
/// Asia/Tehran). Dates are 'YYYY-MM-DD' strings in that zone.

export const DEFAULT_TZ = 'Asia/Tehran';

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    fmtCache.set(tz, f);
  }
  return f;
}

export function validTimeZone(tz: string | undefined): string {
  if (!tz) return DEFAULT_TZ;
  try {
    fmt(tz);
    return tz;
  } catch {
    return DEFAULT_TZ;
  }
}

function parts(ms: number, tz: string) {
  const p: Record<string, number> = {};
  for (const x of fmt(tz).formatToParts(new Date(ms))) {
    if (x.type !== 'literal') p[x.type] = Number(x.value);
  }
  return p as { year: number; month: number; day: number; hour: number; minute: number; second: number };
}

/** Offset of [tz] from UTC at instant [ms], in ms. */
function offset(ms: number, tz: string): number {
  const p = parts(ms, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

const pad = (n: number) => String(n).padStart(2, '0');

export function localDate(ms: number, tz: string): string {
  const p = parts(ms, tz);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

export function localTime(ms: number, tz: string): string {
  const p = parts(ms, tz);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

export const today = (tz: string) => localDate(Date.now(), tz);

/** Epoch ms of a wall-clock time in [tz]. */
export function zonedToEpoch(y: number, mo: number, d: number, h: number, mi: number, s: number, tz: string): number {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  let t = guess - offset(guess, tz);
  t = guess - offset(t, tz); // second pass for DST edges
  return t;
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isValidDate(s: unknown): boolean {
  if (typeof s !== 'string') return false;
  const m = DATE_RE.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** Date-only due dates mean "by the end of that day": 23:59 local time. */
export const DUE_HOUR = 23;
export const DUE_MINUTE = 59;

/**
 * 'YYYY-MM-DD' → 23:59 that day in [tz]; ISO datetime with Z/offset → that
 * instant; ISO datetime without offset → that wall-clock time in [tz].
 * Returns null when it cannot be parsed.
 */
export function parseDue(input: string, tz: string): number | null {
  const s = input.trim();
  if (isValidDate(s)) {
    const [y, mo, d] = s.split('-').map(Number);
    return zonedToEpoch(y, mo, d, DUE_HOUR, DUE_MINUTE, 0, tz);
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(s);
  if (!m) return null;
  if (!isValidDate(`${m[1]}-${m[2]}-${m[3]}`)) return null;
  if (m[7]) {
    const t = Date.parse(s.replace(' ', 'T'));
    return Number.isFinite(t) ? t : null;
  }
  const [h, mi, sec] = [Number(m[4]), Number(m[5]), Number(m[6] ?? 0)];
  if (h > 23 || mi > 59 || sec > 59) return null;
  return zonedToEpoch(Number(m[1]), Number(m[2]), Number(m[3]), h, mi, sec, tz);
}

/** 'HH:MM' → minutes after midnight, or null. */
export function parseHhMm(s: unknown): number | null {
  if (typeof s !== 'string') return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return h * 60 + mi;
}

export const hhmm = (minutes: number) => `${pad(Math.floor(minutes / 60) % 24)}:${pad(minutes % 60)}`;

/** 'YYYY-MM-DD' plus [n] days. */
export function addDays(date: string, n: number): string {
  const [y, mo, d] = date.split('-').map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d + n));
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

const WEEKDAYS_FA = ['یکشنبه', 'دوشنبه', 'سه‌شنبه', 'چهارشنبه', 'پنجشنبه', 'جمعه', 'شنبه'];

/** Persian weekday name of a 'YYYY-MM-DD'. */
export function weekdayFa(date: string): string {
  const [y, mo, d] = date.split('-').map(Number);
  return WEEKDAYS_FA[new Date(Date.UTC(y, mo - 1, d)).getUTCDay()];
}

/** Gregorian 'YYYY-MM-DD' → Jalali (Shamsi) 'YYYY/MM/DD'. */
export function jalali(date: string): string {
  const [gy, gm, gd] = date.split('-').map(Number);
  const gdm = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
  const gy2 = gm > 2 ? gy + 1 : gy;
  let days =
    355666 + 365 * gy + Math.floor((gy2 + 3) / 4) - Math.floor((gy2 + 99) / 100) + Math.floor((gy2 + 399) / 400) + gd + gdm[gm - 1];
  let jy = -1595 + 33 * Math.floor(days / 12053);
  days %= 12053;
  jy += 4 * Math.floor(days / 1461);
  days %= 1461;
  if (days > 365) {
    jy += Math.floor((days - 1) / 365);
    days = (days - 1) % 365;
  }
  const jm = days < 186 ? 1 + Math.floor(days / 31) : 7 + Math.floor((days - 186) / 30);
  const jd = 1 + (days < 186 ? days % 31 : (days - 186) % 30);
  return `${jy}/${pad(jm)}/${pad(jd)}`;
}
