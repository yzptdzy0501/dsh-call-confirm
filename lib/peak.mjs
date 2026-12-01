/**
 * 高峰时段：只在这几个时间段里才拦人，其余时间一律放行。
 *
 * 口径：**工作日**的北京时间 09:00–12:00 与 14:00–18:00。
 * 边界左闭右开 —— 09:00:00 算高峰，12:00:00 已经不算了。
 *
 * 「工作日」不等于「周一~周五」：国庆那几天按星期几还是工作日，可人不上班；
 * 调休补班的周六周日反过来要上班。所以默认走 `lib/holidays.mjs` 里预存的日历
 * （2026 / 2027 已存好），年份没预存时退化回按星期几判断 —— 不猜，也不伪造。
 *
 * 为什么不直接用 `Date#getHours()`：机器本地时区未必是北京时间。
 * 这里统一用 Intl 换算，并且允许把 timezone 改成 `'local'`（按机器本地时区）。
 * Intl 不可用 / 时区名不认识时退回本地时区，绝不因为时间算不出来就拦住人。
 */

import { CALENDAR_YEARS, dayKind, hasCalendar, normalizeCalendar } from './holidays.mjs'

/** 默认口径 —— 与用户说的一致，写死在这里也方便一眼改。 */
export const DEFAULT_PEAK = {
  enabled: true,
  timezone: 'Asia/Shanghai',
  // 日历模式下不看这个字段；关掉「只按工作日」时才按它筛选（周一 1 … 周日 7）
  workdaysOnly: true,
  weekdays: [1, 2, 3, 4, 5],
  windows: [
    { start: '09:00', end: '12:00' },
    { start: '14:00', end: '18:00' },
  ],
  // 用户自己补的节假日 / 补班日，会覆盖内置日历
  holidays: [],
  workdays: [],
}

const WEEKDAY_INDEX = { Sun: 7, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
const MAX_WINDOWS = 6
const DAY_MINUTES = 24 * 60
const DAY_MS = 86_400_000

/** `'09:00'` → 540（分钟）；认不出来返回 null。 */
export function minutesOf(text) {
  if (typeof text !== 'string') return null
  const match = /^\s*(\d{1,2})\s*:\s*(\d{2})\s*$/.exec(text)
  if (!match) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null
  return hour * 60 + minute
}

/** 540 → `'09:00'`。 */
export function clockOf(minutes) {
  const value = Math.max(0, Math.min(DAY_MINUTES, Math.trunc(Number(minutes) || 0)))
  const hour = Math.floor(value / 60)
  const minute = value % 60
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

/** 这个时区名认不认得。 */
export function knownTimezone(timezone) {
  if (timezone === 'local' || timezone === 'UTC') return true
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date())
    return true
  } catch {
    return false
  }
}

const cleanWindows = (source) => {
  const windows = []
  for (const item of source.slice(0, MAX_WINDOWS)) {
    const from = minutesOf(item?.start)
    const to = minutesOf(item?.end)
    // 起止颠倒 / 相等的时间段没有意义，直接丢掉
    if (from === null || to === null || to <= from) continue
    windows.push({ start: clockOf(from), end: clockOf(to) })
  }
  return windows
}

/** 把 `{start,end}` 折成内部用的分钟数（每次算一次，不值得到处缓存）。 */
const spansOf = (config) => config.windows.map((window) => ({ from: minutesOf(window.start), to: minutesOf(window.end) }))

/** 把任意输入整理成合法的高峰设置。 */
export function normalizePeak(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}

  let windows = cleanWindows(Array.isArray(input.windows) ? input.windows : DEFAULT_PEAK.windows)
  // 用户把时间段全删光 = 明确表示「任何时候都不问」，不要偷偷回落到默认值
  if (windows.length === 0 && !Array.isArray(input.windows)) {
    windows = cleanWindows(DEFAULT_PEAK.windows)
  }

  const weekdays = []
  const days = Array.isArray(input.weekdays) ? input.weekdays : DEFAULT_PEAK.weekdays
  for (const day of days) {
    const n = Math.trunc(Number(day))
    if (Number.isFinite(n) && n >= 1 && n <= 7 && !weekdays.includes(n)) weekdays.push(n)
  }
  weekdays.sort((a, b) => a - b)

  const timezone =
    typeof input.timezone === 'string' && knownTimezone(input.timezone) ? input.timezone : DEFAULT_PEAK.timezone

  const calendar = normalizeCalendar({ holidays: input.holidays, workdays: input.workdays })

  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : DEFAULT_PEAK.enabled,
    timezone,
    workdaysOnly: typeof input.workdaysOnly === 'boolean' ? input.workdaysOnly : DEFAULT_PEAK.workdaysOnly,
    weekdays,
    windows,
    holidays: calendar.holidays,
    workdays: calendar.workdays,
  }
}

/**
 * 某个时刻在指定时区里是「哪一天 + 星期几 + 第几分钟」。
 * @returns {{weekday: number, minutes: number, year: number, month: number, day: number}}
 *   weekday 用 ISO：周一 1 … 周日 7
 */
export function partsIn(timezone, now = new Date()) {
  const local = () => {
    const day = now.getDay()
    return {
      weekday: day === 0 ? 7 : day,
      minutes: now.getHours() * 60 + now.getMinutes(),
      year: now.getFullYear(),
      month: now.getMonth() + 1,
      day: now.getDate(),
    }
  }
  if (!timezone || timezone === 'local') return local()
  try {
    const format = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
    const parts = format.formatToParts(now)
    const pick = (type) => parts.find((part) => part.type === type)?.value ?? ''
    const weekday = WEEKDAY_INDEX[pick('weekday')]
    // 某些 ICU 版本午夜会给出 '24'
    const hour = Number(pick('hour')) % 24
    const minute = Number(pick('minute'))
    const year = Number(pick('year'))
    const month = Number(pick('month'))
    const day = Number(pick('day'))
    if (!weekday || !Number.isFinite(hour) || !Number.isFinite(minute)) return local()
    if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return local()
    return { weekday, minutes: hour * 60 + minute, year, month, day }
  } catch {
    return local()
  }
}

/**
 * 这一天算不算上班日 —— 日历优先，没日历才看星期几。
 * 独立导出，方便界面和自检直接问「今天上不上班」。
 */
export function workdayOf(config, parts) {
  const peak = normalizePeak(config)
  if (!peak.workdaysOnly) return peak.weekdays.includes(parts.weekday)
  const kind = dayKind(parts.year, parts.month, parts.day, parts.weekday, {
    holidays: peak.holidays,
    workdays: peak.workdays,
  })
  return kind.workday
}

/** 今天是星期几 / 上不上班 / 一年日历有没有预存 —— 界面显示用。 */
export function todayOf(config, now = new Date()) {
  const peak = normalizePeak(config)
  const parts = partsIn(peak.timezone, now)
  const kind = dayKind(parts.year, parts.month, parts.day, parts.weekday, {
    holidays: peak.holidays,
    workdays: peak.workdays,
  })
  return {
    date: kind.date,
    weekday: parts.weekday,
    minutes: parts.minutes,
    workday: peak.workdaysOnly ? kind.workday : peak.weekdays.includes(parts.weekday),
    reason: peak.workdaysOnly ? kind.reason : kind.workday ? 'weekday' : 'weekend',
    calendarReady: hasCalendar(parts.year),
    year: parts.year,
  }
}

/**
 * 现在该不该拦人。
 * @returns {boolean} `peak.enabled === false` 时永远 true（= 不分时段，一律问）
 */
export function isPeak(peak, now = new Date()) {
  const config = normalizePeak(peak)
  if (!config.enabled) return true // 关掉「只在高峰时段」⇒ 回到「每次都问」
  if (config.windows.length === 0) return false
  if (!config.workdaysOnly && config.weekdays.length === 0) return false
  const parts = partsIn(config.timezone, now)
  if (!workdayOf(config, parts)) return false
  return spansOf(config).some((span) => parts.minutes >= span.from && parts.minutes < span.to)
}

const WEEKDAY_NAMES = { 1: '周一', 2: '周二', 3: '周三', 4: '周四', 5: '周五', 6: '周六', 7: '周日' }

/** 给界面看的一句话：「工作日 09:00–12:00、14:00–18:00（Asia/Shanghai）」。 */
export function describePeak(peak) {
  const config = normalizePeak(peak)
  if (!config.enabled) return '不分时段，每次发消息都问'
  if (config.windows.length === 0) return '没有可拦的时段（等于全放行）'
  if (!config.workdaysOnly && config.weekdays.length === 0) return '没有可拦的星期（等于全放行）'
  const days = config.workdaysOnly
    ? '工作日'
    : config.weekdays.length === 7
      ? '每天'
      : config.weekdays.length === 5 && config.weekdays.every((day, index) => day === index + 1)
        ? '工作日'
        : config.weekdays.map((day) => WEEKDAY_NAMES[day] ?? String(day)).join('、')
  const spans = config.windows.map((window) => `${window.start}–${window.end}`).join('、')
  const zone = config.timezone === 'local' ? '本机时区' : config.timezone
  const tail = config.workdaysOnly ? '，跳过法定节假日与调休' : ''
  return `${days} ${spans}（${zone}${tail}）`
}

/** 把 `'YYYY-MM-DD'` 往后推 n 天，仍返回 `'YYYY-MM-DD'`。 */
function shiftDay(year, month, day, offset) {
  const base = Date.UTC(year, month - 1, day) + offset * DAY_MS
  const date = new Date(base)
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  }
}

/**
 * 下一次进入高峰还差多少分钟（0 表示现在就在高峰里）。
 * 只在界面里当提示用，算不出来就返回 null。
 */
export function minutesUntilPeak(peak, now = new Date()) {
  const config = normalizePeak(peak)
  if (!config.enabled) return 0
  if (config.windows.length === 0) return null
  if (!config.workdaysOnly && config.weekdays.length === 0) return null
  const spans = spansOf(config)
  const parts = partsIn(config.timezone, now)
  for (let offset = 0; offset <= 9; offset += 1) {
    const date =
      offset === 0
        ? { year: parts.year, month: parts.month, day: parts.day }
        : shiftDay(parts.year, parts.month, parts.day, offset)
    const weekday = ((parts.weekday - 1 + offset) % 7) + 1
    const workday = config.workdaysOnly
      ? dayKind(date.year, date.month, date.day, weekday, { holidays: config.holidays, workdays: config.workdays }).workday
      : config.weekdays.includes(weekday)
    if (!workday) continue
    for (const span of spans) {
      // 今天：还没到点就返回差多少；已经过点就跳到下一个工作日
      if (offset === 0) {
        if (parts.minutes >= span.from && parts.minutes < span.to) return 0
        if (parts.minutes < span.from) return span.from - parts.minutes
        continue
      }
      // 之后的工作日：整天都还没开始，直接按「隔了几天 + 到第一个时段的分钟数」折算
      return offset * DAY_MINUTES - parts.minutes + span.from
    }
  }
  return null
}

/** 现在的状态，直接塞进 /poll 的响应里给界面显示。 */
export function gateStatus(peak, now = new Date()) {
  const config = normalizePeak(peak)
  const today = todayOf(config, now)
  const active = isPeak(config, now)
  return {
    active,
    label: describePeak(config),
    untilMinutes: minutesUntilPeak(config, now),
    today,
    // 今天的日历有没有预存：没预存时界面要提醒「今年还没放假表，只按星期几算」
    calendarReady: today.calendarReady,
    calendarYears: CALENDAR_YEARS,
  }
}
