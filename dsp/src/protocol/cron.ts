/**
 * cron 表达式：解析，以及在给定时区里算下一次触发的时刻。
 *
 * 五段是「分 时 日 月 周」，六段在最前面多一段秒。每一段支持 星号、a、a-b、星号与 a、a-b 后面加「斜杠 n」表示每 n 取一次，
 * 以及它们的逗号列表；
 * 月与周可以写三个字母的英文缩写（jan、mon），周日写 0 或 7。
 * 日与周都有限定时（都不是 *）任意一个匹配就触发，其余情况按写出来的那个限定（与 Vixie cron 一致）。
 *
 * 时刻一律按协议声明的时区算：用 Intl 取某个时刻在那个时区里的墙上时间，再找下一个符合的墙上时间；
 * 不依赖数据库，也不依赖第三方库。被夏令时拨快跳过去的时刻不触发；拨慢重复的那一小时只按第一次算。
 */

export class CronError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CronError";
  }
}

export interface CronSpec {
  /** 规范化之后的表达式：段之间一个空格，各段按从小到大排好。 */
  readonly expr: string;
  /** 六段表达式才有秒；五段的秒位恒为 0。 */
  readonly hasSeconds: boolean;
  readonly seconds: readonly number[];
  readonly minutes: readonly number[];
  readonly hours: readonly number[];
  readonly days: readonly number[];
  readonly months: readonly number[];
  /** 0 是周日，取值 0–6。 */
  readonly weekdays: readonly number[];
  /** 几号这一段不是 *。 */
  readonly dayRestricted: boolean;
  /** 周几这一段不是 *。 */
  readonly weekdayRestricted: boolean;
}

interface FieldInfo {
  name: string;
  min: number;
  max: number;
  /** 可以写缩写的那一段：小写缩写 → 数值。 */
  names?: Readonly<Record<string, number>>;
  /** 取值归一：周日的 7 归到 0。 */
  normalize?: (value: number) => number;
}

const MONTH_NAMES: Readonly<Record<string, number>> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const WEEKDAY_NAMES: Readonly<Record<string, number>> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const WEEKDAY_SHORT: readonly string[] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const FIELDS: readonly FieldInfo[] = [
  { name: "秒", min: 0, max: 59 },
  { name: "分", min: 0, max: 59 },
  { name: "时", min: 0, max: 23 },
  { name: "日", min: 1, max: 31 },
  { name: "月", min: 1, max: 12, names: MONTH_NAMES },
  { name: "周", min: 0, max: 7, names: WEEKDAY_NAMES, normalize: (value) => value % 7 },
];

interface ParsedField {
  values: number[];
  restricted: boolean;
}

function numberOrName(text: string, info: FieldInfo, position: string): number {
  const name = info.names?.[text.toLowerCase()];
  if (name !== undefined) return name;
  if (!/^\d+$/.test(text)) throw new CronError(`定时表达式第 ${position} 段的「${text}」不是数字${info.names === undefined ? "" : `，也不是 ${Object.keys(info.names).join("、")} 这样的缩写`}`);
  return Number(text);
}

/** 解析一段：返回这段能取的全部数值，以及它是不是有限定（不是 *）。 */
function parseField(text: string, info: FieldInfo, position: string): ParsedField {
  const values = new Set<number>();
  let restricted = false;
  for (const part of text.split(",")) {
    const match = /^(\*|[A-Za-z0-9]+)(?:-([A-Za-z0-9]+))?(?:\/(\d+))?$/.exec(part);
    if (match === null) throw new CronError(`定时表达式第 ${position} 段（${info.name}）的「${part}」看不懂`);
    const [, fromText, toText, stepText] = match;
    const step = stepText === undefined ? 1 : Number(stepText);
    if (step < 1) throw new CronError(`定时表达式第 ${position} 段（${info.name}）的步长要大于 0`);
    let from = info.min;
    let to = info.max;
    if (fromText !== "*") {
      restricted = true;
      from = numberOrName(fromText ?? "", info, position);
      // a/n：从 a 起一直到这一段的上界
      to = toText === undefined ? from : numberOrName(toText, info, position);
      if (toText === undefined && stepText !== undefined) to = info.max;
    } else if (toText !== undefined) {
      throw new CronError(`定时表达式第 ${position} 段（${info.name}）的「${part}」看不懂：* 后面不能再写范围`);
    }
    if (from < info.min || to > info.max || from > to) {
      throw new CronError(`定时表达式第 ${position} 段（${info.name}）的「${part}」超出范围：这一段取 ${info.min}–${info.max}`);
    }
    for (let value = from; value <= to; value += step) values.add(info.normalize === undefined ? value : info.normalize(value));
  }
  return { values: [...values].sort((a, b) => a - b), restricted };
}

/** 解析五段或六段的 cron 表达式；写错了抛 CronError，信息里说的是第几段、怎么改。 */
export function parseCron(expr: string): CronSpec {
  const parts = expr.trim().split(/\s+/).filter((part) => part !== "");
  if (parts.length !== 5 && parts.length !== 6) {
    throw new CronError(`定时表达式是五段（分 时 日 月 周）或六段（最前面多一段秒），现在是 ${parts.length} 段`);
  }
  const hasSeconds = parts.length === 6;
  // 六段时 minute 在第 2 段，五段时在第 1 段
  const first = hasSeconds ? 1 : 0;
  const position = (index: number): string => String(first + index + 1);
  const seconds: number[] = hasSeconds ? parseField(parts[0] ?? "", FIELDS[0]!, "1").values : [0];
  const minute = parseField(parts[first] ?? "", FIELDS[1]!, position(0));
  const hour = parseField(parts[first + 1] ?? "", FIELDS[2]!, position(1));
  const day = parseField(parts[first + 2] ?? "", FIELDS[3]!, position(2));
  const month = parseField(parts[first + 3] ?? "", FIELDS[4]!, position(3));
  const weekday = parseField(parts[first + 4] ?? "", FIELDS[5]!, position(4));
  const fields = [
    seconds.join(","),
    minute.values.join(","),
    hour.values.join(","),
    day.values.join(","),
    month.values.join(","),
    weekday.values.join(","),
  ];
  return {
    expr: hasSeconds ? fields.join(" ") : fields.slice(1).join(" "),
    hasSeconds,
    seconds,
    minutes: minute.values,
    hours: hour.values,
    days: day.values,
    months: month.values,
    weekdays: weekday.values,
    dayRestricted: day.restricted,
    weekdayRestricted: weekday.restricted,
  };
}

// ───────────── 时区里的墙上时间 ─────────────

interface Wall {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 0 是周日。 */
  weekday: number;
}

interface DateParts {
  year: number;
  month: number;
  day: number;
}

interface TimeParts {
  hour: number;
  minute: number;
  second: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let found = formatters.get(timeZone);
  if (found !== undefined) return found;
  try {
    found = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
      weekday: "short",
    });
  } catch {
    throw new CronError(`时区「${timeZone}」无法识别：要写成 IANA 时区名，例如 Asia/Shanghai、UTC`);
  }
  formatters.set(timeZone, found);
  return found;
}

/** 时区名是否可用。 */
export function isTimeZone(timeZone: string): boolean {
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

function wallOf(ts: number, format: Intl.DateTimeFormat): Wall {
  const wall: Wall = { year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0, weekday: 0 };
  for (const part of format.formatToParts(ts)) {
    switch (part.type) {
      case "year":
        wall.year = Number(part.value);
        break;
      case "month":
        wall.month = Number(part.value);
        break;
      case "day":
        wall.day = Number(part.value);
        break;
      case "hour":
        wall.hour = Number(part.value) % 24;
        break;
      case "minute":
        wall.minute = Number(part.value);
        break;
      case "second":
        wall.second = Number(part.value);
        break;
      case "weekday":
        wall.weekday = Math.max(0, WEEKDAY_SHORT.indexOf(part.value));
        break;
      default:
        break;
    }
  }
  return wall;
}

/** 某一时刻上，时区相对 UTC 的偏移（毫秒，东为正）。 */
function offsetAt(ts: number, format: Intl.DateTimeFormat): number {
  const wall = wallOf(ts, format);
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second) - ts;
}

/**
 * 墙上时间 → 时刻。exists 为假表示这个墙上时间在时区里不存在（夏令时拨快跳过去的那一段），ts 是空档之后的时刻。
 * 拨慢重复的墙上时间对应两个时刻，这里给第一次的。
 */
function wallToEpoch(date: DateParts, time: TimeParts, format: Intl.DateTimeFormat): { ts: number; exists: boolean } {
  const asUtc = Date.UTC(date.year, date.month - 1, date.day, time.hour, time.minute, time.second);
  let ts = asUtc - offsetAt(asUtc, format);
  // 偏移量在转换点附近要迭代两次才稳定，第三次只做核对
  ts = asUtc - offsetAt(ts, format);
  const settled = asUtc - offsetAt(ts, format);
  const back = wallOf(settled, format);
  const exists = back.year === date.year && back.month === date.month && back.day === date.day && back.hour === time.hour && back.minute === time.minute && back.second === time.second;
  return { ts: settled, exists };
}

// ───────────── 下一次触发 ─────────────

const DAYS_IN_MONTH: readonly number[] = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

const isLeap = (year: number): boolean => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
const daysInMonth = (year: number, month: number): number => (month === 2 && isLeap(year) ? 29 : DAYS_IN_MONTH[month - 1] ?? 30);

/** 从这个月的 day 号起（含），后面第一个落在允许月份里的日子；这一月的号数用完了就跳到下个月一号。 */
function nextAllowedDate(spec: CronSpec, date: DateParts, day: number): DateParts {
  let { year, month } = date;
  for (let count = 0; count < 12; count += 1) {
    if (spec.months.includes(month) && day <= daysInMonth(year, month)) return { year, month, day };
    month += 1;
    day = 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  // 十二个月里一定有允许的月份，走不到这里
  return { year, month, day };
}

/** 某个日子的星期几：取中午算，避开有的时区在午夜换表。 */
function weekdayOf(date: DateParts, format: Intl.DateTimeFormat): number {
  for (let hour = 12; hour < 24; hour += 1) {
    const found = wallToEpoch(date, { hour, minute: 0, second: 0 }, format);
    if (found.exists) return wallOf(found.ts, format).weekday;
  }
  return 0;
}

function dayMatches(spec: CronSpec, date: DateParts, format: Intl.DateTimeFormat): boolean {
  if (spec.dayRestricted && spec.weekdayRestricted) return spec.days.includes(date.day) || spec.weekdays.includes(weekdayOf(date, format));
  if (spec.dayRestricted) return spec.days.includes(date.day);
  if (spec.weekdayRestricted) return spec.weekdays.includes(weekdayOf(date, format));
  return true;
}

/**
 * 这一天里从 lower 起第一个符合的时刻；找不到、或全都早于 base 时返回 undefined。
 * 碰到被夏令时跳过的时刻，就从空档结束的时刻接着找（空档里的时刻都不会触发）。
 */
function firstTimeOfDay(spec: CronSpec, date: DateParts, lower: TimeParts, format: Intl.DateTimeFormat, base: number, depth: number): number | undefined {
  for (const hour of spec.hours) {
    if (hour < lower.hour) continue;
    for (const minute of spec.minutes) {
      if (hour === lower.hour && minute < lower.minute) continue;
      for (const second of spec.seconds) {
        if (hour === lower.hour && minute === lower.minute && second < lower.second) continue;
        const found = wallToEpoch(date, { hour, minute, second }, format);
        if (!found.exists) {
          if (depth >= 2) return undefined;
          const after = wallOf(found.ts, format);
          if (after.year !== date.year || after.month !== date.month || after.day !== date.day) return undefined;
          return firstTimeOfDay(spec, date, after, format, base, depth + 1);
        }
        // 拨慢重复的墙上时间按第一次算：第一次早于 base 就不作数
        if (found.ts >= base) return found.ts;
      }
    }
  }
  return undefined;
}

/**
 * after 之后（不含）的下一次触发时刻，毫秒时间戳。
 * 五段表达式按整分触发，六段按整秒。往后找五年都没有（例如 2 月 31 日）返回 undefined。
 * 时区无法识别时抛 CronError。
 */
export function nextFire(spec: CronSpec, after: number, timeZone: string): number | undefined {
  const format = formatter(timeZone);
  const stepMs = spec.hasSeconds ? 1000 : 60_000;
  const base = Math.floor(after / stepMs) * stepMs + stepMs;
  const start = wallOf(base, format);
  let date = nextAllowedDate(spec, { year: start.year, month: start.month, day: start.day }, start.day);
  let lower: TimeParts = { hour: 0, minute: 0, second: 0 };
  if (date.year === start.year && date.month === start.month && date.day === start.day) lower = { hour: start.hour, minute: start.minute, second: start.second };
  const limitYear = start.year + 5;
  while (date.year <= limitYear) {
    if (dayMatches(spec, date, format)) {
      const found = firstTimeOfDay(spec, date, lower, format, base, 0);
      if (found !== undefined) return found;
    }
    date = nextAllowedDate(spec, date, date.day + 1);
    lower = { hour: 0, minute: 0, second: 0 };
  }
  return undefined;
}
