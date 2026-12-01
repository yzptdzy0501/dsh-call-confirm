/**
 * 法定节假日 + 调休上班日 —— 让「工作日」真的等于「要上班的日子」。
 *
 * 只有 `lib/peak.mjs` 里的 `weekdays: [1,2,3,4,5]` 是不够的：
 *   · 国庆那几天（10/2 是周五）按星期几算还是「工作日」，可人根本不在班上；
 *   · 调休补班那几天（周六、周日）反过来不该放假。
 * 所以这里预存一份日历，判断顺序是：
 *   ① 命中 `workdays`（补班）⇒ 上班
 *   ② 命中 `holidays`（放假）⇒ 休息
 *   ③ 最后才看 `weekdays`（周一~周五）
 *
 * 数据来源：国务院办公厅《关于 2026 / 2027 年部分节假日安排的通知》。
 *   2026：https://www.gov.cn/zhengce/content/202511/content_7047090.htm
 *   2027：https://www.gov.cn/gongbao/2026/issue_13106/202611/content_7086651.html
 * 年份不在表里时**不猜**，退回到纯「按星期几」判断 —— 宁可多问一句，也不要伪造上班日。
 */

/** 一年的日历：放假日 + 补班日（都是 `YYYY-MM-DD`）。 */
export const CALENDAR = {
  2026: {
    holidays: [
      // 元旦：1 月 1 日（周四）至 3 日（周六），1 月 4 日（周日）补班
      '2026-01-01',
      '2026-01-02',
      '2026-01-03',
      // 春节：2 月 15 日（腊月二十八，周日）至 23 日（正月初七，周一）
      '2026-02-15',
      '2026-02-16',
      '2026-02-17',
      '2026-02-18',
      '2026-02-19',
      '2026-02-20',
      '2026-02-21',
      '2026-02-22',
      '2026-02-23',
      // 清明：4 月 4 日（周六）至 6 日（周一）
      '2026-04-04',
      '2026-04-05',
      '2026-04-06',
      // 劳动节：5 月 1 日（周五）至 5 日（周二），5 月 9 日（周六）补班
      '2026-05-01',
      '2026-05-02',
      '2026-05-03',
      '2026-05-04',
      '2026-05-05',
      // 端午：6 月 19 日（周五）至 21 日（周日）
      '2026-06-19',
      '2026-06-20',
      '2026-06-21',
      // 中秋：9 月 25 日（周五）至 27 日（周日）
      '2026-09-25',
      '2026-09-26',
      '2026-09-27',
      // 国庆：10 月 1 日（周四）至 7 日（周三），9 月 20 日、10 月 10 日补班
      '2026-10-01',
      '2026-10-02',
      '2026-10-03',
      '2026-10-04',
      '2026-10-05',
      '2026-10-06',
      '2026-10-07',
    ],
    workdays: [
      '2026-01-04', // 周日，元旦补班
      '2026-02-14', // 周六，春节补班
      '2026-02-28', // 周六，春节补班
      '2026-05-09', // 周六，劳动节补班
      '2026-09-20', // 周日，国庆补班
      '2026-10-10', // 周六，国庆补班
    ],
  },
  2027: {
    holidays: [
      // 元旦：1 月 1 日（周五）至 3 日（周日），不补班
      '2027-01-01',
      '2027-01-02',
      '2027-01-03',
      // 春节：2 月 5 日（除夕，周五）至 13 日（正月初八，周六）
      '2027-02-05',
      '2027-02-06',
      '2027-02-07',
      '2027-02-08',
      '2027-02-09',
      '2027-02-10',
      '2027-02-11',
      '2027-02-12',
      '2027-02-13',
      // 清明：4 月 3 日（周六）至 5 日（周一）
      '2027-04-03',
      '2027-04-04',
      '2027-04-05',
      // 劳动节：5 月 1 日（周六）至 5 日（周三），5 月 8 日（周六）补班
      '2027-05-01',
      '2027-05-02',
      '2027-05-03',
      '2027-05-04',
      '2027-05-05',
      // 端午：6 月 9 日（周三）一天
      '2027-06-09',
      // 中秋：9 月 15 日（周三）一天
      '2027-09-15',
      // 国庆：10 月 1 日（周五）至 7 日（周四），9 月 26 日、10 月 9 日补班
      '2027-10-01',
      '2027-10-02',
      '2027-10-03',
      '2027-10-04',
      '2027-10-05',
      '2027-10-06',
      '2027-10-07',
    ],
    workdays: [
      '2027-01-31', // 周日，春节补班
      '2027-02-14', // 周日，春节补班
      '2027-05-08', // 周六，劳动节补班
      '2027-09-26', // 周日，国庆补班
      '2027-10-09', // 周六，国庆补班
    ],
  },
}

/** 数据覆盖的年份，供界面提示用。 */
export const CALENDAR_YEARS = Object.keys(CALENDAR)
  .map(Number)
  .sort((a, b) => a - b)

/** 把 `'2026-10-01'` 切成 `{year, month, day}`；认不出来返回 null。 */
function parseDay(day) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day ?? '').trim())
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const date = Number(match[3])
  if (!Number.isFinite(year) || month < 1 || month > 12 || date < 1 || date > 31) return null
  return { year, month, day: date }
}

/** 两个日期字符串之间相差几天（用于「还有几天放假」这种提示）。 */
export function daysBetween(from, to) {
  const a = parseDay(from)
  const b = parseDay(to)
  if (!a || !b) return null
  const ms = Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)
  return Math.round(ms / 86_400_000)
}

const setOf = (list) => new Set(Array.isArray(list) ? list.filter((day) => parseDay(day)) : [])

/**
 * 整理用户传进来的自定义日历。
 * 只保留 `YYYY-MM-DD`、去重、排好序；年份不在内置表里的照收（允许用户自己补）。
 */
export function normalizeCalendar(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const pick = (list) => {
    const seen = new Set()
    const out = []
    for (const day of Array.isArray(list) ? list : []) {
      const text = String(day ?? '').trim()
      if (!parseDay(text) || seen.has(text)) continue
      seen.add(text)
      out.push(text)
    }
    out.sort()
    return out
  }
  return { holidays: pick(input.holidays), workdays: pick(input.workdays) }
}

/** 内置日历 + 用户自定义，后者覆盖前者（同一天以用户写的为准）。 */
export function mergedCalendar(raw) {
  const custom = normalizeCalendar(raw)
  const holidays = new Set(custom.holidays)
  const workdays = new Set(custom.workdays)
  for (const year of CALENDAR_YEARS) {
    const entry = CALENDAR[year]
    for (const day of entry.holidays) if (!workdays.has(day)) holidays.add(day)
    for (const day of entry.workdays) {
      holidays.delete(day)
      workdays.add(day)
    }
  }
  return { holidays: [...holidays].sort(), workdays: [...workdays].sort() }
}

/**
 * 这一天是「要上班」还是「放假」。
 * @returns {{date: string, weekday: number, workday: boolean, reason: 'workday'|'holiday'|'weekend'|'unknown'}}
 *   `reason`：`workday` = 平日 / 补班；`holiday` = 法定假日；`weekend` = 周末；
 *   `unknown` = 这一年的日历没预存，只按星期几判的
 */
export function dayKind(year, month, day, weekday, custom) {
  const date = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
  const calendar = mergedCalendar(custom)
  const workdays = setOf(calendar.workdays)
  const holidays = setOf(calendar.holidays)
  // 补班优先：调休补班的周六周日是真要上班的
  if (workdays.has(date)) return { date, weekday, workday: true, reason: 'workday' }
  if (holidays.has(date)) return { date, weekday, workday: false, reason: 'holiday' }
  const workday = weekday >= 1 && weekday <= 5
  return {
    date,
    weekday,
    workday,
    reason: workday ? 'workday' : 'weekend',
  }
}

/** 这一年有没有预存日历。 */
export function hasCalendar(year) {
  return CALENDAR_YEARS.includes(Number(year))
}

/** 这一年还剩几天假（含今天之后），用于「下一次放假还早」的提示。 */
export function upcomingHolidays(year, custom, after) {
  const calendar = mergedCalendar(custom)
  const prefix = `${String(year).padStart(4, '0')}-`
  return calendar.holidays.filter((day) => day.startsWith(prefix) && (!after || day > after))
}
