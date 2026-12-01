/**
 * 自检：不起 GUI，直接把插件逻辑跑一遍。
 *
 *   node selfcheck.mjs        （或者 ELECTRON_RUN_AS_NODE=1 "…Harness.exe" selfcheck.mjs）
 *
 * 覆盖：
 *   · summary 摘要不会把弹窗撑爆
 *   · settings 的钳制 / 默认值 / 原子写盘
 *   · queue 的排队、超时拒绝、会话授权、中止、幂等
 *   · http 两条通道都能注册、能回答
 *   · client.js 在没有 DOM 的假环境里能加载并注册两个 slot
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname } from 'node:path'
import vm from 'node:vm'

const HERE = dirname(fileURLToPath(import.meta.url))

let pass = 0
let fail = 0
const failures = []

function ok(label, condition, detail) {
  if (condition) {
    pass += 1
    return true
  }
  fail += 1
  failures.push(`${label}${detail ? ` —— ${detail}` : ''}`)
  return false
}

function eq(label, actual, expected) {
  return ok(label, JSON.stringify(actual) === JSON.stringify(expected), `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`)
}

async function throws(label, fn, match) {
  try {
    await fn()
    return ok(label, false, '没有抛错')
  } catch (error) {
    const message = String(error?.message ?? error)
    return ok(label, match ? message.includes(match) : true, message)
  }
}

const sandboxHome = mkdtempSync(join(tmpdir(), 'call-confirm-selfcheck-'))
process.env.DSH_HOME = sandboxHome

const settingsMod = await import(pathToFileURL(join(HERE, 'lib/settings.mjs')).href)
const summaryMod = await import(pathToFileURL(join(HERE, 'lib/summary.mjs')).href)
const queueMod = await import(pathToFileURL(join(HERE, 'lib/queue.mjs')).href)
const httpMod = await import(pathToFileURL(join(HERE, 'lib/http.mjs')).href)
const peakMod = await import(pathToFileURL(join(HERE, 'lib/peak.mjs')).href)
const holidaysMod = await import(pathToFileURL(join(HERE, 'lib/holidays.mjs')).href)
const promptMod = await import(pathToFileURL(join(HERE, 'lib/prompt.mjs')).href)
const effortMod = await import(pathToFileURL(join(HERE, 'lib/effort.mjs')).href)

const fakeCtx = { get: () => undefined }

// ── summary ───────────────────────────────────────────────────────────
{
  const { summarize, oneLine, block } = summaryMod

  const long = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n')
  const cut = block(long, 6, 40)
  ok('block 只保留 6 行', cut.lines.length === 6)
  ok('block 报告剩余行数', cut.rest === 34, String(cut.rest))
  ok('block 长行被截断', cut.lines.every((line) => line.length <= 40))

  ok('oneLine 压掉换行', oneLine('a\n\nb\tc') === 'a ⏎ b c', oneLine('a\n\nb\tc'))
  ok('oneLine 超长打点', oneLine('x'.repeat(400), 20).length === 20)

  const shell = summarize('pwsh', { command: 'Get-ChildItem C:\\', workdir: 'C:\\tmp' })
  ok('pwsh 摘要拿到命令', shell.headline.includes('Get-ChildItem'), shell.headline)
  ok('pwsh 摘要带上工作目录', shell.hint.includes('C:\\tmp'), shell.hint)

  const write = summarize('write', { file_path: 'C:\\a\\b.txt', content: 'x'.repeat(500) })
  ok('write 摘要拿到路径', write.headline.includes('b.txt'), write.headline)
  ok('write 摘要报告字数', write.hint.includes('500'), write.hint)

  // 正文必须进 title —— 以前 title 里只有路径，弹窗上只能看到一个文件名
  ok('write 正文进 title', write.title.includes('xxxx'), write.title.slice(0, 60))
  ok('write title 仍带路径', write.title.includes('b.txt'), write.title.slice(0, 60))

  const multi = summarize('write', { file_path: 'C:\\a\\c.txt', content: 'line1\nline2\nline3' })
  ok('write 多行正文保留换行', multi.title.includes('line1\nline2'), JSON.stringify(multi.title))

  const ed = summarize('edit', { file_path: 'C:\\a\\d.txt', old_string: 'old-one', new_string: 'new-one' })
  ok('edit 摘要显示原文', ed.title.includes('old-one'), ed.title.slice(0, 80))
  ok('edit 摘要显示新文', ed.title.includes('new-one'), ed.title.slice(0, 80))

  const me = summarize('multi_edit', { file_path: 'C:\\a\\e.txt', edits: [{ new_string: 'alpha' }, { new_string: 'beta' }] })
  ok('multi_edit 列出每处', me.title.includes('alpha') && me.title.includes('beta'), me.title.slice(0, 80))

  const longBody = summarize('write', { file_path: 'C:\\a\\f.txt', content: 'y\n'.repeat(80) })
  ok('超长正文被截断并说明', longBody.title.includes('还有'), longBody.title.slice(-40))

  const code = summarize('run_code', { code: 'const a = 1\nconsole.log(a)' })
  ok('run_code 摘要拿到首行', code.headline.includes('const a = 1'), code.headline)

  const unknown = summarize('mcp__something', { alpha: 'one', beta: { deep: 2 } })
  ok('未知工具给出键值摘要', unknown.title.includes('alpha'), unknown.title)
  ok('未知工具不炸', typeof unknown.headline === 'string')

  const empty = summarize('pwsh', undefined)
  ok('空参数不炸', empty.title === '（没有命令内容）', empty.title)
}

// ── settings ──────────────────────────────────────────────────────────
{
  const { DEFAULTS, normalize, shouldAsk, loadSettings, saveSettings, settingsPath, stateDirOf, NAMESPACE } = settingsMod

  eq('NAMESPACE 固定', NAMESPACE, 'call-confirm')
  eq('默认值原样通过', normalize(DEFAULTS), DEFAULTS)
  eq('默认只拦三类', normalize(null).groups, { shell: true, write: true, code: true, read: false, net: false, agent: false, other: false })
  eq('默认让答题难度决定思考量', normalize(null).quiz.affectsEffort, true)
  eq('可以关掉难度影响', normalize({ quiz: { affectsEffort: false } }).quiz.affectsEffort, false)
  eq('乱写的值回落成开', normalize({ quiz: { affectsEffort: 'yes' } }).quiz.affectsEffort, true)
  eq('默认原生窗口 auto', normalize(null).native, 'auto')
  eq('非法 native 被纠正', normalize({ native: 'sure' }).native, 'auto')
  eq('超时被钳到上限', normalize({ timeoutSeconds: 99_999 }).timeoutSeconds, 3600)
  eq('负数被钳到 0', normalize({ timeoutSeconds: -5 }).timeoutSeconds, 0)
  eq('乱填回落默认', normalize({ sessionGrantSeconds: 'abc' }).sessionGrantSeconds, 900)
  eq('未知组被忽略', Object.keys(normalize({ groups: { nope: true } }).groups).length, 7)

  // 带 BOM 的设置文件必须能读 —— 记事本 / PowerShell 5.1 的 Set-Content 都会写 BOM。
  // 以前 JSON.parse 会炸、异常被 catch 吞掉、静默回落成默认值：
  // 用户改了高峰时段却发现「没按我改的来」，而且一声不响。
  {
    const bomHome = { get: () => (ns) => join(sandboxHome, 'bom', ns) }
    const target = settingsPath(bomHome)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, `\uFEFF${JSON.stringify({ ...DEFAULTS, timeoutSeconds: 33 }, null, 2)}`, 'utf8')
    eq('带 BOM 的设置能读出来', loadSettings(bomHome).timeoutSeconds, 33)
    writeFileSync(target, JSON.stringify({ ...DEFAULTS, timeoutSeconds: 44 }, null, 2), 'utf8')
    eq('不带 BOM 也照旧', loadSettings(bomHome).timeoutSeconds, 44)
  }

  ok('pwsh 默认要问', shouldAsk(normalize(null), 'pwsh') === true)
  ok('read 默认不问', shouldAsk(normalize(null), 'read') === false)
  ok('net 默认不问', shouldAsk(normalize(null), 'web_fetch') === false)
  ok('other 默认不问', shouldAsk(normalize(null), 'some_mcp_tool') === false)
  ok('other 打开就问', shouldAsk(normalize({ groups: { other: true } }), 'some_mcp_tool') === true)
  ok('总开关关掉则都不问', shouldAsk(normalize({ enabled: false }), 'pwsh') === false)
  ok('自己的工具永不拦', shouldAsk(normalize({ groups: { other: true } }), 'confirm_run_answer') === false)
  ok('空工具名不问', shouldAsk(normalize({ groups: { other: true } }), '') === false)

  eq('数据目录在 $DSH_HOME 下', stateDirOf(fakeCtx), join(sandboxHome, 'call-confirm'))

  const saved = saveSettings(fakeCtx, { enabled: false, groups: { shell: false }, timeoutSeconds: 30 })
  eq('保存后 enabled 落盘', saved.enabled, false)
  eq('保存后 shell 落盘', saved.groups.shell, false)
  eq('保存后其它组回落默认', saved.groups.write, true)
  const raw = JSON.parse(readFileSync(settingsPath(fakeCtx), 'utf8'))
  eq('文件内容与返回值一致', raw.timeoutSeconds, 30)
  eq('读回来一致', loadSettings(fakeCtx), saved)

  // 坏文件不能让插件起不来
  writeFileSync(settingsPath(fakeCtx), '{ this is not json', 'utf8')
  eq('坏文件回落默认', loadSettings(fakeCtx), normalize(null))

  saveSettings(fakeCtx, DEFAULTS)
}

// ── peak（高峰时段） ──────────────────────────────────────────────────
{
  const { DEFAULT_PEAK, normalizePeak, isPeak, describePeak, gateStatus, minutesOf, clockOf, minutesUntilPeak } = peakMod

  eq('分钟解析', [minutesOf('09:00'), minutesOf('12:30'), minutesOf('23:59')], [540, 750, 1439])
  eq('分钟还原', clockOf(540), '09:00')
  eq('坏时间解析为 null', [minutesOf('x'), minutesOf('25:00'), minutesOf(undefined)], [null, null, null])
  eq('默认配置原样通过', normalizePeak(DEFAULT_PEAK), DEFAULT_PEAK)

  // 2026-11-24 是周二（ISO 2）
  const at = (iso) => new Date(iso)
  const TUE_10 = at('2026-11-24T10:00:00+08:00')
  const TUE_13 = at('2026-11-24T13:00:00+08:00')
  const TUE_15 = at('2026-11-24T15:00:00+08:00')
  const TUE_19 = at('2026-11-24T19:00:00+08:00')
  const TUE_09 = at('2026-11-24T09:00:00+08:00')
  const TUE_12 = at('2026-11-24T12:00:00+08:00')
  const TUE_18 = at('2026-11-24T18:00:00+08:00')
  const SAT_10 = at('2026-11-28T10:00:00+08:00')

  ok('工作日上午 10 点在高峰', isPeak(DEFAULT_PEAK, TUE_10) === true)
  ok('工作日下午 15 点在高峰', isPeak(DEFAULT_PEAK, TUE_15) === true)
  ok('午休 13 点不在高峰', isPeak(DEFAULT_PEAK, TUE_13) === false)
  ok('傍晚 19 点不在高峰', isPeak(DEFAULT_PEAK, TUE_19) === false)
  ok('周六 10 点不在高峰', isPeak(DEFAULT_PEAK, SAT_10) === false)
  ok('09:00 含在内（左闭）', isPeak(DEFAULT_PEAK, TUE_09) === true)
  ok('12:00 不含（右开）', isPeak(DEFAULT_PEAK, TUE_12) === false)
  ok('18:00 不含（右开）', isPeak(DEFAULT_PEAK, TUE_18) === false)

  ok('关掉时段闸门 = 永远都问', isPeak(normalizePeak({ ...DEFAULT_PEAK, enabled: false }), SAT_10) === true)
  // 关了「只算真正要上班的日子」才看 weekdays；日历模式下 weekdays 不参与判断
  ok(
    '星期清空 = 永远不问（仅在看星期几的模式下）',
    isPeak(normalizePeak({ ...DEFAULT_PEAK, workdaysOnly: false, weekdays: [] }), TUE_10) === false,
  )
  ok('时段清空 = 永远不问', isPeak(normalizePeak({ ...DEFAULT_PEAK, windows: [] }), TUE_10) === false)

  eq('垃圾时段被丢弃', normalizePeak({ windows: [{ start: '12:00', end: '09:00' }, { start: '10:00', end: '10:00' }] }).windows, [])
  eq('时区不认识回落上海', normalizePeak({ timezone: 'Mars/Base' }).timezone, 'Asia/Shanghai')
  eq('星期去重排序', normalizePeak({ weekdays: [5, 1, 5, 3] }).weekdays, [1, 3, 5])
  eq('越界星期被丢', normalizePeak({ weekdays: [0, 9, 2] }).weekdays, [2])
  eq('时段上限 6 个', normalizePeak({ windows: Array.from({ length: 9 }, () => ({ start: '09:00', end: '10:00' })) }).windows.length, 6)

  ok('描述里有具体的钟点', describePeak(DEFAULT_PEAK).includes('09:00') && describePeak(DEFAULT_PEAK).includes('14:00'), describePeak(DEFAULT_PEAK))
  ok('描述区分工作日', describePeak(DEFAULT_PEAK).includes('工作日'), describePeak(DEFAULT_PEAK))

  const g1 = gateStatus(DEFAULT_PEAK, TUE_10)
  ok('高峰状态为 active', g1.active === true && typeof g1.label === 'string', JSON.stringify(g1))
  const g2 = gateStatus(DEFAULT_PEAK, TUE_13)
  ok('非高峰状态给出倒计时', g2.active === false && g2.untilMinutes > 0, JSON.stringify(g2))
  ok('高峰中距下次问还剩 0 分钟', minutesUntilPeak(DEFAULT_PEAK, at('2026-11-24T11:00:00+08:00')) === 0, String(minutesUntilPeak(DEFAULT_PEAK, at('2026-11-24T11:00:00+08:00'))))
  ok('午休 13:00 距 14:00 还有 60 分钟', minutesUntilPeak(DEFAULT_PEAK, TUE_13) === 60, String(minutesUntilPeak(DEFAULT_PEAK, TUE_13)))
  ok('19:00 距次日 09:00 还有 840 分钟', minutesUntilPeak(DEFAULT_PEAK, TUE_19) === 840, String(minutesUntilPeak(DEFAULT_PEAK, TUE_19)))

  // ── 法定节假日 / 调休补班（用户 m05150）──────────────────────────
  const { CALENDAR, CALENDAR_YEARS, normalizeCalendar, mergedCalendar, dayKind, hasCalendar } = holidaysMod

  eq('预存了 2026 与 2027 两年', CALENDAR_YEARS, [2026, 2027])
  ok('2026 有节假日表', hasCalendar(2026) === true)
  ok('2027 有节假日表', hasCalendar(2027) === true)
  ok('2025 没有预存', hasCalendar(2025) === false)

  // 国庆：10/2 是周五，按星期几算本该拦，可人不上班
  const national = at('2026-10-02T10:00:00+08:00')
  ok('国庆 10/2 不拦（周五但放假）', isPeak(DEFAULT_PEAK, national) === false)
  ok('国庆 10/2 认成 holiday', gateStatus(DEFAULT_PEAK, national).today.reason === 'holiday')
  ok('国庆 10/1 也不拦', isPeak(DEFAULT_PEAK, at('2026-10-01T10:00:00+08:00')) === false)
  ok('国庆 10/8 恢复拦（周四，已上班）', isPeak(DEFAULT_PEAK, at('2026-10-08T10:00:00+08:00')) === true)

  // 调休补班：10/10 是周六，按星期几算本该放行，可人要上班
  const makeup = at('2026-10-10T10:00:00+08:00')
  ok('调休补班的周六照拦', isPeak(DEFAULT_PEAK, makeup) === true)
  ok('补班日认成 workday', gateStatus(DEFAULT_PEAK, makeup).today.reason === 'workday')
  ok('春节调休 2/14 周六照拦', isPeak(DEFAULT_PEAK, at('2026-02-14T10:00:00+08:00')) === true)
  ok('春节 2/17 不拦', isPeak(DEFAULT_PEAK, at('2026-02-17T10:00:00+08:00')) === false)
  ok('元旦 1/1 不拦（周四但放假）', isPeak(DEFAULT_PEAK, at('2026-01-01T10:00:00+08:00')) === false)
  ok('元旦补班 1/4 周日照拦', isPeak(DEFAULT_PEAK, at('2026-01-04T10:00:00+08:00')) === true)
  ok('劳动节 5/4 不拦', isPeak(DEFAULT_PEAK, at('2026-05-04T10:00:00+08:00')) === false)
  ok('劳动节补班 5/9 周六照拦', isPeak(DEFAULT_PEAK, at('2026-05-09T10:00:00+08:00')) === true)
  ok('2027 春节 2/8 不拦', isPeak(DEFAULT_PEAK, at('2027-02-08T10:00:00+08:00')) === false)
  ok('2027 春节补班 1/31 周日照拦', isPeak(DEFAULT_PEAK, at('2027-01-31T10:00:00+08:00')) === true)
  ok('2027 端午 6/9 不拦', isPeak(DEFAULT_PEAK, at('2027-06-09T10:00:00+08:00')) === false)

  // 关掉日历 ⇒ 回到纯按星期几
  const plain = normalizePeak({ ...DEFAULT_PEAK, workdaysOnly: false })
  ok('关掉日历后国庆照常拦', isPeak(plain, national) === true)
  ok('关掉日历后补班周六放行', isPeak(plain, makeup) === false)

  // 没预存的年份：不猜，只按星期几
  const future = at('2029-10-02T10:00:00+08:00')
  ok('没预存的年份照星期几判（2029-10-02 周二 = 拦）', isPeak(DEFAULT_PEAK, future) === true)
  ok('没预存的年份标 calendarReady=false', gateStatus(DEFAULT_PEAK, future).calendarReady === false)

  // 用户自定义补丁
  const patched = normalizePeak({ ...DEFAULT_PEAK, holidays: ['2026-11-24'], workdays: ['2026-11-21'] })
  ok('自己写的放假日生效', isPeak(patched, TUE_10) === false)
  ok('自己写的补班日生效（周六上班）', isPeak(patched, at('2026-11-21T10:00:00+08:00')) === true)
  eq('脏日期被丢掉', normalizeCalendar({ holidays: ['2026-13-01', 'x', '2026-11-24'] }).holidays, ['2026-11-24'])
  eq('自写补班压过内置放假', dayKind(2026, 2, 17, 2, { workdays: ['2026-02-17'] }).workday, true)

  // 描述与状态
  ok('描述里说明了跳过节假日', describePeak(DEFAULT_PEAK).includes('法定节假日'), describePeak(DEFAULT_PEAK))
  const st = gateStatus(DEFAULT_PEAK, TUE_10)
  ok('状态里带今天的信息', st.today && st.today.date === '2026-11-24' && st.today.workday === true, JSON.stringify(st.today))
  ok('状态里带日历年份', Array.isArray(st.calendarYears) && st.calendarYears.includes(2027), JSON.stringify(st.calendarYears))
}

// ── prompt（发消息闸门） ──────────────────────────────────────────────
{
  const { messageText, isUserPrompt, createPromptGate } = promptMod

  eq('字符串正文直接给', messageText({ content: '你好' }), '你好')
  eq('数组正文拼起来', messageText({ content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }), 'a\nb')
  ok('图片有占位', messageText({ content: [{ type: 'image' }] }).includes('图片'))
  ok('文件有名字', messageText({ content: [{ type: 'file', name: 'x.png' }] }).includes('x.png'))
  eq('没有正文返回空串', messageText({}), '')

  ok('用户消息算', isUserPrompt({ source: { kind: 'user' } }) === true)
  ok('rpc 用户消息算', isUserPrompt({ source: { kind: 'user-rpc' } }) === true)
  ok('系统注入不算', isUserPrompt({ source: { kind: 'system' } }) === false)
  ok('goal 轮询不算', isUserPrompt({ source: { kind: 'goal' } }) === false)
  ok('没有 source 不算', isUserPrompt({}) === false)

  /** 造一个假的 payload + 记录 inbox 回填。 */
  const makePayload = (messages, agentOverride = {}) => {
    const putBack = []
    const agent = {
      id: 'agent-1',
      inbox: { prepend: (target, message) => putBack.push({ target, message }) },
      ...agentOverride,
    }
    return { payload: { agent, messages, turn: 1, step: 1, signal: new AbortController().signal }, putBack }
  }
  const userMsg = (text, id = 'm1') => ({ id, source: { kind: 'user' }, content: text })

  // 允许 ⇒ 原样放行下游 decision，**不回填**
  {
    const { payload, putBack } = makePayload([userMsg('跑一下')])
    const gate = createPromptGate({ ask: async () => 'allow', log: () => {} })
    const decision = await gate.handler(payload, async () => ({ kind: 'enter', messages: payload.messages }))
    eq('允许时保持 enter', decision.kind, 'enter')
    eq('允许时不回填', putBack.length, 0)
  }

  // 拒绝 ⇒ reject + 把消息放回 next-step
  {
    const { payload, putBack } = makePayload([userMsg('跑一下')])
    const gate = createPromptGate({ ask: async () => 'deny', log: () => {} })
    const decision = await gate.handler(payload, async () => ({ kind: 'enter', messages: payload.messages }))
    eq('拒绝时 reject', decision.kind, 'reject')
    eq('拒绝时回填一条', putBack.length, 1)
    eq('回填到 next-step', putBack[0].target, 'next-step')
    eq('回填的是原消息', putBack[0].message.id, 'm1')
  }

  // 超时同样按拒绝 + 回填
  {
    const { payload, putBack } = makePayload([userMsg('跑一下')])
    const gate = createPromptGate({ ask: async () => 'timeout', log: () => {} })
    const decision = await gate.handler(payload, async () => ({ kind: 'enter', messages: payload.messages }))
    eq('超时也 reject', decision.kind, 'reject')
    eq('超时也回填', putBack.length, 1)
  }

  // 允许后下游自己 reject（比如会话被归档）⇒ 原样透传，不回填
  {
    let asked = 0
    const { payload, putBack } = makePayload([userMsg('跑一下')])
    const gate = createPromptGate({ ask: async () => (asked += 1, 'allow'), log: () => {} })
    const decision = await gate.handler(payload, async () => ({ kind: 'reject' }))
    eq('允许后下游 reject 就透传', decision.kind, 'reject')
    eq('下游 reject 时我们没多问一次', asked, 1)
    eq('下游 reject 时我们不回填（它自己处置）', putBack.length, 0)
  }

  // 顺序：一定要先问完，才调 next()（下游会改 inbox，不能让它先动手）
  {
    const order = []
    const { payload, putBack } = makePayload([userMsg('跑一下')])
    const gate = createPromptGate({
      ask: async () => {
        order.push('ask')
        return 'deny'
      },
      log: () => {},
    })
    const decision = await gate.handler(payload, async () => {
      order.push('next')
      return { kind: 'enter', messages: payload.messages }
    })
    eq('拒绝时下游根本没被调用', order.join(','), 'ask')
    eq('拒绝时 reject', decision.kind, 'reject')
    eq('拒绝时回填一条', putBack.length, 1)
  }

  // 没有用户消息（纯系统注入）不拦
  {
    let asked = 0
    const { payload } = makePayload([{ id: 's1', source: { kind: 'system' }, content: 'ctx' }])
    const gate = createPromptGate({ ask: async () => (asked += 1, 'deny'), log: () => {} })
    const decision = await gate.handler(payload, async () => ({ kind: 'enter', messages: payload.messages }))
    eq('系统消息不问', asked, 0)
    eq('系统消息照常 enter', decision.kind, 'enter')
  }

  // 没有 agent ⇒ 放行（后台任务没人可问）
  {
    let asked = 0
    const gate = createPromptGate({ ask: async () => (asked += 1, 'deny'), log: () => {} })
    const decision = await gate.handler(
      { messages: [userMsg('x')], signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [] }),
    )
    eq('没有 agent 不问', asked, 0)
    eq('没有 agent 照常 enter', decision.kind, 'enter')
  }

  // 已经中止 ⇒ 不问
  {
    let asked = 0
    const controller = new AbortController()
    controller.abort()
    const { payload } = makePayload([userMsg('x')])
    payload.signal = controller.signal
    const gate = createPromptGate({ ask: async () => (asked += 1, 'deny'), log: () => {} })
    await gate.handler(payload, async () => ({ kind: 'enter', messages: payload.messages }))
    eq('已中止不问', asked, 0)
  }

  // ask 自己抛错 ⇒ 拒绝 + 回填（绝不悄悄放行）
  {
    const { payload, putBack } = makePayload([userMsg('跑一下')])
    const gate = createPromptGate({
      ask: async () => {
        throw new Error('boom')
      },
      log: () => {},
    })
    const decision = await gate.handler(payload, async () => ({ kind: 'enter', messages: payload.messages }))
    eq('ask 抛错也 reject', decision.kind, 'reject')
    eq('ask 抛错也回填', putBack.length, 1)
  }

  // 同一批多条用户消息：只显示最后一条（刚发的），但如实提示还有几条
  {
    let seen = null
    const { payload, putBack } = makePayload([userMsg('第一条', 'm1'), userMsg('第二条', 'm2')])
    const gate = createPromptGate({ ask: async (subject) => ((seen = subject), 'deny'), log: () => {} })
    await gate.handler(payload, async () => ({ kind: 'enter', messages: payload.messages }))
    eq('正文只显示最后一条', seen.title, '第二条')
    ok('不显示更早的消息', !seen.title.includes('第一条'), seen.title)
    ok('标题行也是最后一条', seen.headline.includes('第二条'), seen.headline)
    ok('如实提示同批还有几条', String(seen.hint).includes('1'), String(seen.hint))
    eq('回填两条（放行是全批放行）', putBack.length, 2)
    eq('回填顺序保持原序（倒着 prepend 后 m1 在前）', putBack.map((p) => p.message.id).join(','), 'm2,m1')
  }

  // 单条消息：正文就是全文，不带「第 N 条」这种框
  {
    let seen = null
    const { payload } = makePayload([userMsg('发送消息', 'm1')])
    const gate = createPromptGate({ ask: async (subject) => ((seen = subject), 'allow'), log: () => {} })
    await gate.handler(payload, async () => ({ kind: 'enter', messages: payload.messages }))
    eq('单条正文是全文', seen.title, '发送消息')
    eq('单条不提示批次', seen.hint, '')
  }

  // inbox 放回失败也不能炸
  {
    const { payload } = makePayload([userMsg('x')], {
      inbox: {
        prepend: () => {
          throw new Error('inbox gone')
        },
      },
    })
    const logs = []
    const gate = createPromptGate({ ask: async () => 'deny', log: (m) => logs.push(m) })
    const decision = await gate.handler(payload, async () => ({ kind: 'enter', messages: payload.messages }))
    eq('回填失败仍 reject', decision.kind, 'reject')
    ok('回填失败有日志', logs.some((l) => l.includes('放回消息失败')), logs.join('|'))
  }
}

// ── scope（拦在哪一步） ───────────────────────────────────────────────
{
  const { normalize, asksOnPrompt, asksOnTools } = settingsMod

  eq('默认 scope 是 both', normalize(null).scope, 'both')
  eq('非法 scope 回落默认', normalize({ scope: 'nowhere' }).scope, 'both')
  eq('prompt 被接受', normalize({ scope: 'prompt' }).scope, 'prompt')

  const onlyPrompt = normalize({ scope: 'prompt' })
  ok('scope=prompt 时问发消息', asksOnPrompt(onlyPrompt) === true)
  ok('scope=prompt 时工具不问', asksOnTools(onlyPrompt) === false)

  const onlyTools = normalize({ scope: 'tools' })
  ok('scope=tools 时发消息不问', asksOnPrompt(onlyTools) === false)
  ok('scope=tools 时工具要问', asksOnTools(onlyTools) === true)

  const both = normalize({ scope: 'both' })
  ok('scope=both 两边都问', asksOnPrompt(both) === true && asksOnTools(both) === true)

  const off = normalize({ enabled: false, scope: 'both' })
  ok('总开关关掉，两边都不问', asksOnPrompt(off) === false && asksOnTools(off) === false)
}

// ── queue ─────────────────────────────────────────────────────────────
{
  const { createQueue, groupOf, groupLabel } = queueMod
  const { normalize } = settingsMod

  eq('pwsh 属于 shell', groupOf('pwsh'), 'shell')
  eq('write 属于 write', groupOf('write'), 'write')
  eq('未知工具属于 other', groupOf('whatever'), 'other')
  ok('组标签是中文', groupLabel('shell').includes('命令行'), groupLabel('shell'))

  // 默认设置里「允许前先算一道题」是开着的。这一节测排队 / 授权 / 超时 / 幂等，
  // 跟答题无关，统一关掉；答题另开一节专测 —— 否则每次 allow 都得带答案。
  const noQuiz = (value) => normalize({ ...(value ?? {}), quiz: { enabled: false } })
  let settings = noQuiz(null)
  const queue = createQueue({
    ctx: fakeCtx,
    getSettings: () => settings,
    log: () => {},
    notifyNative: () => {},
  })

  // 每个用例用独立会话，避免上一例的「本会话都允许」串味；
  // 需要复用同一会话的用例显式传 sessionId。
  let sessionSeq = 0
  const fakeExec = (name = 'pwsh', args = { command: 'echo hi' }, sessionId = null) => {
    const controller = new AbortController()
    if (sessionId === null) sessionSeq += 1
    return {
      name,
      arguments: args,
      signal: controller.signal,
      controller,
      agent: {
        id: 'agent-1',
        session: { id: sessionId ?? `session-${sessionSeq}`, title: '测试会话', workspace: 'C:\\ws' },
      },
    }
  }

  // ① 挂起 → 队首可见 → 点允许
  {
    const exec = fakeExec()
    const promise = queue.ask(exec, '测试')
    eq('挂起后队列长度为 1', queue.size(), 1)
    const head = queue.poll({ visible: true })
    ok('队首有内容', head.pending !== null)
    eq('队首工具名正确', head.pending.toolName, 'pwsh')
    eq('队首摘要正确', head.pending.headline, 'echo hi')
    eq('队首会话标题正确', head.pending.sessionTitle, '测试会话')
    eq('队首工作目录正确', head.pending.workspace, 'C:\\ws')
    eq('队首组标签正确', head.pending.groupLabel.includes('命令行'), true)

    const res = queue.answer(head.pending.key, 'allow')
    ok('点击被接受', res.ok === true)
    eq('解析为 allow', await promise, 'allow')
    eq('队列清空', queue.size(), 0)
    eq('再点一次失败', queue.answer(head.pending.key, 'allow').ok, false)
  }

  // ② 拒绝
  {
    const exec = fakeExec('write', { file_path: 'C:\\x.txt', content: 'hi' })
    const promise = queue.ask(exec, '测试')
    const head = queue.poll({ visible: true })
    queue.answer(head.pending.key, 'deny')
    eq('解析为 deny', await promise, 'deny')
  }

  // ③ 超时 ⇒ 拒绝（默认安全）
  {
    settings = noQuiz({ ...settings, timeoutSeconds: 1 })
    const exec = fakeExec()
    const started = Date.now()
    const outcome = await queue.ask(exec, '测试')
    eq('超时解析为 timeout', outcome, 'timeout')
    ok('确实等到了超时', Date.now() - started >= 900, `${Date.now() - started}ms`)
    eq('超时后队列清空', queue.size(), 0)
    settings = noQuiz(null)
  }

  // ④ 中止 ⇒ cancelled
  {
    const exec = fakeExec()
    const promise = queue.ask(exec, '测试')
    queue.poll({ visible: true })
    exec.controller.abort()
    eq('中止解析为 cancelled', await promise, 'cancelled')
    eq('中止后队列清空', queue.size(), 0)
  }

  // ⑤ 会话授权：grant 之后同组不再问
  {
    settings = noQuiz({ ...settings, sessionGrantSeconds: 60 })
    const exec = fakeExec()
    const sessionId = exec.agent.session.id
    const promise = queue.ask(exec, '测试')
    const head = queue.poll({ visible: true })
    queue.answer(head.pending.key, 'grant')
    eq('授权当次放行', await promise, 'allow')

    const again = await queue.ask(fakeExec('pwsh', { command: 'echo 2' }, sessionId), '测试')
    eq('同会话同组第二次直接放行', again, 'allow')

    const other = fakeExec('write', { file_path: 'C:\\y.txt', content: 'z' }, sessionId)
    const otherPromise = queue.ask(other, '测试')
    const otherHead = queue.poll({ visible: true })
    ok('不同组仍然要问', otherHead.pending !== null)
    queue.answer(otherHead.pending.key, 'deny')
    eq('不同组解析为 deny', await otherPromise, 'deny')

    const elsewhere = fakeExec('pwsh', { command: 'echo 3' })
    const elsewherePromise = queue.ask(elsewhere, '测试')
    const elsewhereHead = queue.poll({ visible: true })
    ok('别的会话仍然要问', elsewhereHead.pending !== null)
    queue.answer(elsewhereHead.pending.key, 'deny')
    eq('别的会话解析为 deny', await elsewherePromise, 'deny')
  }

  // ⑥ 授权到期后重新开始问
  {
    settings = noQuiz({ ...settings, sessionGrantSeconds: 1 })
    const exec = fakeExec()
    const promise = queue.ask(exec, '测试')
    const head = queue.poll({ visible: true })
    queue.answer(head.pending.key, 'grant')
    await promise
    await new Promise((r) => setTimeout(r, 1100))
    const later = queue.ask(fakeExec(), '测试')
    const laterHead = queue.poll({ visible: true })
    ok('授权过期之后又要问', laterHead.pending !== null)
    queue.answer(laterHead.pending.key, 'deny')
    eq('过期后解析为 deny', await later, 'deny')
    settings = noQuiz(null)
  }

  // ⑦ 授权关闭（0 秒）
  {
    settings = noQuiz({ ...settings, sessionGrantSeconds: 0 })
    const exec = fakeExec()
    const promise = queue.ask(exec, '测试')
    const head = queue.poll({ visible: true })
    queue.answer(head.pending.key, 'grant')
    eq('关闭授权时 grant 依然放行这一次', await promise, 'allow')
    const again = queue.ask(fakeExec(), '测试')
    const againHead = queue.poll({ visible: true })
    ok('关闭授权后下次仍要问', againHead.pending !== null)
    queue.answer(againHead.pending.key, 'deny')
    eq('第二次 deny', await again, 'deny')
    settings = noQuiz(null)
  }

  // ⑧ 一次只问一件：后来的排队
  {
    const a = queue.ask(fakeExec('pwsh', { command: 'first' }), '测试')
    const b = queue.ask(fakeExec('pwsh', { command: 'second' }), '测试')
    const head = queue.poll({ visible: true })
    eq('队首是第一个', head.pending.headline, 'first')
    eq('排队数报告 2', head.queued, 2)
    queue.answer(head.pending.key, 'allow')
    await a
    const head2 = queue.poll({ visible: true })
    eq('第二个浮上来', head2.pending.headline, 'second')
    queue.answer(head2.pending.key, 'deny')
    await b
  }

  // ⑨ 不认识的动作
  {
    const promise = queue.ask(fakeExec(), '测试')
    const head = queue.poll({ visible: true })
    eq('拒绝不认识的动作', queue.answer(head.pending.key, 'sudo').ok, false)
    queue.answer(head.pending.key, 'deny')
    await promise
  }

  // ⑩ clear() 把挂着的都取消
  {
    const promise = queue.ask(fakeExec(), '测试')
    queue.clear()
    eq('clear 之后解析为 cancelled', await promise, 'cancelled')
    eq('clear 之后队列为空', queue.size(), 0)
  }

  // ⑪ 没人在看界面 ⇒ 请求原生窗口
  {
    const opened = []
    const q2 = createQueue({
      ctx: fakeCtx,
      getSettings: () => normalize({ native: 'auto' }),
      log: () => {},
      notifyNative: (entry) => opened.push(entry.toolName),
    })
    const promise = q2.ask(fakeExec(), '测试')
    q2.poll({ visible: false })
    ok('看不见界面时弹原生窗口', opened.length === 1, `opened=${opened.length}`)
    q2.answer(q2.poll({ visible: false }).pending.key, 'deny')
    await promise

    const opened2 = []
    const q3 = createQueue({
      ctx: fakeCtx,
      getSettings: () => normalize({ native: 'never' }),
      log: () => {},
      notifyNative: (entry) => opened2.push(entry.toolName),
    })
    const p3 = q3.ask(fakeExec(), '测试')
    q3.poll({ visible: false })
    ok('never 模式不弹原生窗口', opened2.length === 0, `opened=${opened2.length}`)
    q3.answer(q3.poll({ visible: false }).pending.key, 'deny')
    await p3
  }

  // ⑫ 审计日志
  {
    const logText = (() => {
      try {
        return readFileSync(join(sandboxHome, 'call-confirm', 'call.log'), 'utf8')
      } catch {
        return ''
      }
    })()
    ok('审计日志写下来了', logText.includes('ASK tool=pwsh'), logText.slice(0, 120))
    ok('审计日志记了 ALLOW', logText.includes('ALLOW tool='))
    ok('审计日志记了 DENY', logText.includes('DENY tool='))
    ok('审计日志记了超时', logText.includes('TIMEOUT tool='))
    ok('审计日志记了中止', logText.includes('ABORTED tool='))
    ok('审计日志记了会话授权', logText.includes('ALLOW-SESSION tool='))
  }
}

// ── quiz（允许前先算一道题） ─────────────────────────────────────────
{
  const quizMod = await import(pathToFileURL(join(HERE, 'lib/quiz.mjs')).href)
  const { normalize, DEFAULTS } = settingsMod
  const { createQueue } = queueMod
  const { normalizeAnswer, checkAnswer, loadBank, bankStats, drawQuestion, verify, PER_GRADE, GRADES, GRADE_IDS } = quizMod

  // 答案格式
  eq('全角数字折成半角', normalizeAnswer('１２３'), '123')
  eq('逗号去掉', normalizeAnswer('1,234'), '1234')
  eq('前导零去掉', normalizeAnswer('007'), '7')
  eq('前导加号去掉', normalizeAnswer('+42'), '42')
  eq('负数保留符号', normalizeAnswer('-42'), '-42')
  eq('小数保留', normalizeAnswer('3.5'), '3.5')
  eq('空答案是空串', normalizeAnswer('   '), '')
  ok('算对了返回 true', checkAnswer('12', ' 12 '))
  eq('算错了返回 false', checkAnswer('12', '13'), false)
  ok('空答案算错', checkAnswer('12', '') === false)

  // 题库：每个年级都预存 500 道，互不重复
  const quizHome = { get: () => (ns) => join(sandboxHome, 'quiz', ns) }
  const quizSettings = normalize({ ...DEFAULTS, quiz: { enabled: true, difficulty: 'j2' } })
  const bank = loadBank(quizHome, quizSettings)
  eq('每档预存 500 道', PER_GRADE, 500)
  eq('六个年级', GRADES.length, 6)
  eq('最低一档是初中二年级', GRADE_IDS[0], 'j2')
  eq('总数就是 6 × 500', bank.questions.length, 3000)
  for (const grade of GRADE_IDS) {
    const mine = bank.questions.filter((q) => q.level === grade)
    eq(`${grade} 有 500 道`, mine.length, 500)
    eq(`${grade} 内部不重复`, new Set(mine.map((q) => q.text)).size, 500)
  }
  ok('每题都有题干和答案', bank.questions.every((q) => typeof q.text === 'string' && q.text && typeof q.answer === 'string' && q.answer))
  // 跨档也不能撞题 —— 否则「换个年级」会看到同一道题
  const allTexts = bank.questions.map((q) => q.text)
  eq('全局 3000 道互不重复', new Set(allTexts).size, allTexts.length)
  ok('题干不会写出「= = ?」', bank.questions.every((q) => !q.text.includes('= =')), '有过一次 x = = ? 的 bug')
  // 题干里不该出现第二个问号（`…浓度是 ? %（保留一位小数） = ?` 这种）
  const doubled = bank.questions.filter((q) => (q.text.match(/\?/g) ?? []).length > 1)
  eq('题干里只有一个问号', doubled.length, 0)
  if (doubled.length > 0) console.log('    ' + doubled.slice(0, 3).map((q) => q.text).join(' | '))
  // text: true 是「expr 本身就是完整问句」的标记，不是题干文本 —— 曾经把 `true` 印成了题干
  const weird = bank.questions.filter((q) => ['true', 'undefined', 'NaN'].includes(q.text))
  eq('没有把标记当成题干', weird.length, 0)
  // 初中二年级已经学过平方根，答案允许是整数；但不该出现小数答案
  const noDecimal = bank.questions.filter((q) => q.level === 'j2' && String(q.answer).includes('.'))
  eq('初中二年级不出小数答案', noDecimal.length, 0)
  if (noDecimal.length > 0) console.log('    ' + noDecimal.slice(0, 3).map((q) => q.text).join(' | '))
  // 每道题的标准答案必须自己就能通过校验（出题器的 value 写错会在这里露馅）
  const unverifiable = bank.questions.filter((q) => !checkAnswer(q.answer, q.answer))
  eq('每道题的标准答案都能通过校验', unverifiable.length, 0)

  // ── 题目自洽性：拿题面重新算一遍，必须等于标准答案 ──────────────────
  // 只靠 `checkAnswer(answer, answer)` 只能证明「答案自洽」，证明不了「题目算得对」。
  // 曾经有一批 j3 分式方程，等式两边对不上（`22/8 = 16/x` 答案写成 704），
  // 用户按题面算会得到完全不同的解 —— 属于「拦住人却拦不出道理」的坏题。
  {
    const norm = (text) =>
      String(text)
        .replace(/×/g, '*')
        .replace(/÷/g, '/')
        .replace(/−/g, '-')
        .replace(/\^/g, '**')
        .replace(/＝/g, '=')
    const wrong = []
    // ① 纯算式：`a × b − c = ?`
    for (const question of bank.questions) {
      const text = norm(question.text)
      if (!/^[0-9+\-*/(). \^]+=\s*\?$/.test(text)) continue
      const expr = text.replace(/=\s*\?$/, '').replace(/\s+/g, '')
      if (!expr) continue
      let value
      try {
        value = Function(`return (${expr})`)()
      } catch {
        continue
      }
      const expected = Number(question.answer)
      if (!Number.isFinite(value) || !Number.isFinite(expected)) continue
      if (Math.abs(value - expected) > 1e-9) wrong.push(`${question.level} ${question.text} → 题面算得 ${value}`)
    }
    // ② 一元一次方程：`… ，x = ?` —— 把答案代回去，两边必须相等
    for (const question of bank.questions) {
      const match = question.text.match(/^(.*?)，\s*x\s*=\s*\?$/)
      if (!match) continue
      const parts = norm(match[1]).split('=')
      if (parts.length !== 2) continue
      const x = Number(question.answer)
      if (!Number.isFinite(x)) continue
      let left
      let right
      try {
        left = Function('x', `return (${parts[0]})`)(x)
        right = Function('x', `return (${parts[1]})`)(x)
      } catch {
        continue
      }
      if (!Number.isFinite(left) || !Number.isFinite(right)) continue
      if (Math.abs(left - right) > 1e-9) wrong.push(`${question.level} ${question.text} → 代入得 ${left} ≠ ${right}`)
    }
    eq('题面重算一遍都对得上答案', wrong.length, 0)
    if (wrong.length > 0) console.log('    ' + wrong.slice(0, 3).join(' | '))
  }
  if (unverifiable.length > 0) console.log('    ' + unverifiable.slice(0, 3).map((q) => `${q.text} => ${q.answer}`).join(' | '))

  const stats = bankStats(quizHome, quizSettings)
  eq('统计报告总数为 3000', stats.total, 3000)
  eq('统计报告带每档数量', stats.perGrade, 500)
  ok('统计报告已问过次数', typeof stats.asked === 'number')

  // 抽题：只给题面和 id，绝不给答案
  const drawn = drawQuestion(quizHome, quizSettings)
  ok('抽题有 id', typeof drawn.id === 'string' && drawn.id.length > 0)
  ok('抽题有题面', typeof drawn.text === 'string' && drawn.text.length > 0)
  ok('抽题不带答案', drawn.answer === undefined, JSON.stringify(drawn))
  const answerOf = loadBank(quizHome, quizSettings).questions.find((q) => q.id === drawn.id)?.answer
  ok('题库里查得到正确答案', typeof answerOf === 'string' && answerOf.length > 0, String(answerOf))
  ok('正确答案能校验通过', verify(quizHome, quizSettings, drawn.id, answerOf) === true)
  ok('错误答案校验失败', verify(quizHome, quizSettings, drawn.id, 'definitely-wrong') === false)
  ok('不存在的题号校验失败', verify(quizHome, quizSettings, 'no-such-id', answerOf) === false)

  // 换题时能指定「别再出这道」—— 否则题库大、大家都只被问过一次时容易撞回原题
  const avoid = drawQuestion(quizHome, quizSettings)
  const other = drawQuestion(quizHome, quizSettings, { excludeId: avoid.id })
  ok('换题时会排掉刚问过的那道', other.id !== avoid.id, `${avoid.id} / ${other.id}`)
  // 排掉的题号根本不在题库里时，要当没事发生，别返回 null 把流程卡死
  // （题库永远会被补到 MIN_BANK 道以上，所以「排空了」这条路径实际到不了；
  //   这里测的是排不排得掉都不影响出题）
  const ghost = drawQuestion(quizHome, quizSettings, { excludeId: 'no-such-id' })
  ok('排一个不存在的题号照常出题', typeof ghost?.id === 'string' && ghost.id.length > 0, JSON.stringify(ghost))

  // 队列：答错不放行、还换新题；答对才放行
  let settings = normalize({ ...DEFAULTS, quiz: { enabled: true, difficulty: 'j2' } })
  const queue = createQueue({ ctx: quizHome, getSettings: () => settings, log: () => {}, notifyNative: () => {} })
  const fakeExec = (sessionId) => ({
    name: 'pwsh',
    arguments: { command: 'echo quiz' },
    signal: new AbortController().signal,
    agent: { id: 'a', session: { id: sessionId, title: 't', workspace: 'C:\\w' } },
  })

  {
    const promise = queue.ask(fakeExec('s-quiz-1'), '测试')
    const head = queue.poll({ visible: true })
    const quiz = head.pending.quiz
    ok('待确认项带题面', quiz !== null && typeof quiz?.text === 'string', JSON.stringify(quiz))
    ok('待确认项不带答案', quiz?.answer === undefined, JSON.stringify(quiz))

    const wrong = queue.answer(head.pending.key, 'allow', { quizId: quiz.id, quizAnswer: 'definitely-wrong' })
    eq('答错不放行', wrong.ok, false)
    ok('答错换了新题', wrong.quiz && wrong.quiz.id !== quiz.id, JSON.stringify(wrong.quiz))
    eq('答错之后队列还挂着', queue.size(), 1)
    eq('答错换题但难度不变', wrong.quiz?.level, quiz.level)
    ok('答错换来的题也标着推理等级', typeof wrong.quiz?.effort === 'string', JSON.stringify(wrong.quiz))

    const missing = queue.answer(head.pending.key, 'allow', {})
    eq('不带题号也算错', missing.ok, false)

    // ⚠️ 每次答错都会换一道新题，所以要按「当前」那道题作答，
    //    不能拿上一次返回的题号 —— 它已经作废了（这里踩过一次：测试自己挂死）。
    const current = queue.poll({ visible: true }).pending.quiz
    const rightAnswer = loadBank(quizHome, settings).questions.find((q) => q.id === current.id)?.answer
    const right = queue.answer(head.pending.key, 'allow', { quizId: current.id, quizAnswer: rightAnswer })
    eq('答对了就放行', right.ok, true)
    eq('答对后解析为 allow', await promise, 'allow')
  }

  {
    // 拒绝不用答题
    const promise = queue.ask(fakeExec('s-quiz-2'), '测试')
    const head = queue.poll({ visible: true })
    ok('这一条也带着题', head.pending.quiz !== null)
    const denied = queue.answer(head.pending.key, 'deny')
    eq('拒绝无需答题', denied.ok, true)
    eq('拒绝解析为 deny', await promise, 'deny')
  }

  {
    // 题号对不上（比如拿着旧题号重放）一律不放行
    const promise = queue.ask(fakeExec('s-quiz-3'), '测试')
    const head = queue.poll({ visible: true })
    const stolen = queue.answer(head.pending.key, 'allow', { quizId: 'someone-elses-id', quizAnswer: '1' })
    eq('题号对不上不放行', stolen.ok, false)
    queue.answer(head.pending.key, 'deny')
    await promise
  }

  {
    // 关掉答题之后，点允许不需要答案
    settings = normalize({ ...settings, quiz: { ...settings.quiz, enabled: false } })
    const promise = queue.ask(fakeExec('s-quiz-4'), '测试')
    const head = queue.poll({ visible: true })
    eq('关掉之后不带题', head.pending.quiz, null)
    const allowed = queue.answer(head.pending.key, 'allow')
    eq('关掉之后直接放行', allowed.ok, true)
    eq('解析为 allow', await promise, 'allow')
    settings = normalize({ ...settings, quiz: { ...settings.quiz, enabled: true } })
  }

  {
    // 「本会话都允许」也要先答题
    settings = normalize({ ...settings, sessionGrantSeconds: 60 })
    const promise = queue.ask(fakeExec('s-quiz-5'), '测试')
    const head = queue.poll({ visible: true })
    const wrong = queue.answer(head.pending.key, 'grant', { quizId: head.pending.quiz.id, quizAnswer: 'nope' })
    eq('grant 答错也不放行', wrong.ok, false)
    const current = queue.poll({ visible: true }).pending.quiz
    const answer = loadBank(quizHome, settings).questions.find((q) => q.id === current.id)?.answer
    const right = queue.answer(head.pending.key, 'grant', { quizId: current.id, quizAnswer: answer })
    eq('grant 答对才放行', right.ok, true)
    eq('grant 解析为 allow', await promise, 'allow')
    settings = normalize({ ...settings, sessionGrantSeconds: 900 })
  }

  // 设置项钳制
  const clamped = normalize({ quiz: { enabled: 'yes', difficulty: 'insane', bankSize: 9999, file: '../../etc/passwd' } })
  eq('不认识的难度回落 j2', clamped.quiz.difficulty, 'j2')
  eq('老配置 easy 翻成 j2', normalize({ quiz: { difficulty: 'easy' } }).quiz.difficulty, 'j2')
  eq('老配置 normal 翻成 j3', normalize({ quiz: { difficulty: 'normal' } }).quiz.difficulty, 'j3')
  eq('老配置 hard 翻成 s1', normalize({ quiz: { difficulty: 'hard' } }).quiz.difficulty, 's1')
  eq('老配置里的小学四年级落到 j2', normalize({ quiz: { difficulty: 'g4' } }).quiz.difficulty, 'j2')
  ok('题库文件名去掉目录', !clamped.quiz.file.includes('/') && !clamped.quiz.file.includes('\\'), clamped.quiz.file)
  eq('默认就开着答题', normalize(DEFAULTS).quiz.enabled, true)
  eq('设置里不再留 bankSize', normalize(DEFAULTS).quiz.bankSize, undefined)
  eq('设置里不再留 effortCeiling', normalize(DEFAULTS).quiz.effortCeiling, undefined)
  eq('设置里不再留 effortGrades', normalize(DEFAULTS).quiz.effortGrades, undefined)

  // ── 答题界面上换难度 ────────────────────────────────────────────────
  {
    // drawQuestion 能按指定年级出题
    settings = normalize({ ...settings, quiz: { ...settings.quiz, enabled: true } })
    const uni = drawQuestion(quizHome, settings, { level: 'u' })
    eq('按指定年级出题：大学', uni.level, 'u')
    eq('出题不带答案', uni.answer, undefined)
    const low = drawQuestion(quizHome, settings, { level: 'j2' })
    eq('按指定年级出题：初二', low.level, 'j2')
    eq('出题带这一档标的推理等级', low.effort, 'off')
    eq('不认识的年级回落 j2', drawQuestion(quizHome, settings, { level: 'zzz' }).level, 'j2')

    // 排队中的条目可以换档：题换了，队列还挂着，答案按新题判
    const promise = queue.ask(fakeExec('s-quiz-6'), '测试')
    const head = queue.poll({ visible: true })
    const before = head.pending.quiz
    const swapped = queue.requiz(head.pending.key, 's1')
    eq('换难度成功', swapped.ok, true)
    eq('换成了 s1', swapped.quiz.level, 's1')
    eq('换题后题号变了', swapped.quiz.id !== before.id, true, '新旧题号相同')
    const seen = queue.poll({ visible: true }).pending.quiz
    eq('浮层拿到的是新题', seen.id, swapped.quiz.id)
    eq('换题不影响队首条目', queue.poll({ visible: true }).queued, 1)

    // 拿旧题的答案去答新题：必须不放行
    const stale = loadBank(quizHome, settings).questions.find((q) => q.id === before.id)?.answer
    const rejected = queue.answer(head.pending.key, 'allow', { quizId: before.id, quizAnswer: stale })
    eq('旧题的答案不管用', rejected.ok, false)
    ok('旧题答案被拒时给了新题', Boolean(rejected.quiz), JSON.stringify(rejected.quiz))

    // 用新题的正确答案才放行
    const current = queue.poll({ visible: true }).pending.quiz
    const answer = loadBank(quizHome, settings).questions.find((q) => q.id === current.id)?.answer
    const allowed = queue.answer(head.pending.key, 'allow', { quizId: current.id, quizAnswer: answer })
    eq('换档后答对才放行', allowed.ok, true)
    eq('换档后解析为 allow', await promise, 'allow')

    // 换难度只对还挂着的条目有效
    const gone = queue.requiz('不存在的 key', 'u')
    eq('换不存在的条目会失败', gone.ok, false)
    ok('失败时说明原因', typeof gone.error === 'string' && gone.error.length > 0, gone.error)

    // 关掉答题时不允许换档（没有题可换）
    settings = normalize({ ...settings, quiz: { ...settings.quiz, enabled: false } })
    const promise2 = queue.ask(fakeExec('s-quiz-7'), '测试')
    const head2 = queue.poll({ visible: true })
    const off = queue.requiz(head2.pending.key, 'u')
    eq('关掉答题后不能换档', off.ok, false)
    queue.answer(head2.pending.key, 'allow')
    await promise2
    settings = normalize({ ...settings, quiz: { ...settings.quiz, enabled: true } })
  }
}

// ── effort（答题难度 → 模型的推理等级） ────────────────────────────────
{
  const { effortRankOf, settleEffortIn, createEffortLedger, installEffortGate } = effortMod
  const { normalize: normSettings } = settingsMod

  // 等级排序：认得的名字按表，认不得的按 low 估（不能把它当成 0，否则会被当成 off）
  eq('off 最低', effortRankOf('off'), 0)
  eq('max 最高', effortRankOf('max'), 5)
  eq('xhigh 在 high 之上', effortRankOf('xhigh') > effortRankOf('high'), true)
  eq('不认识的名字按 low 估', effortRankOf('weird'), 1)
  eq('空值也按 low 估', effortRankOf(undefined), 1)

  // 收敛到模型真正支持的档位
  eq('支持就原样', settleEffortIn('high', ['off', 'low', 'high', 'max']), 'high')
  eq('没有 high 就退到 medium', settleEffortIn('high', ['low', 'medium', 'max']), 'medium')
  eq('没有 off 就退到最低档', settleEffortIn('off', ['low', 'medium']), 'low')
  eq('清单空着就保持原样（不拦）', settleEffortIn('high', []), 'high')
  eq('只有一档就只有它', settleEffortIn('max', ['medium']), 'medium')
  eq('想要 high，清单里只有更高的 max 时取 max', settleEffortIn('high', ['max']), 'max')

  // 账本：答对哪一档就记哪一档
  const ledgerHome = { get: () => (ns) => join(sandboxHome, 'effort', ns) }
  const ledger = createEffortLedger({ ctx: ledgerHome })
  eq('一开始没记录', ledger.peek('s1'), null)
  const noted = ledger.note('j2', 's1')
  eq('记下初二', noted?.grade, 'j2')
  eq('初二对应 off', noted?.effort, 'off')
  eq('查得到', ledger.peek('s1')?.effort, 'off')
  eq('已废弃的小学档记不进去', ledger.note('g1', 's1'), null)
  eq('已废弃的初一档也记不进去', ledger.note('j1', 's1'), null)
  ledger.note('u', 's1')
  eq('换一档就换一格', ledger.peek('s1')?.effort, 'max')
  eq('别的会话不受影响', ledger.peek('s2'), null)
  eq('不认识的年级不记', ledger.note('zzz', 's1'), null)
  eq('清零之后就没记录了', ledger.clear('s1'), true)
  eq('清零后查不到', ledger.peek('s1'), null)

  // 落盘后重建实例还能读回来（重启不丢）
  const again = createEffortLedger({ ctx: ledgerHome })
  again.note('j2', 's9')
  const reloaded = createEffortLedger({ ctx: ledgerHome })
  eq('新建实例也读得到', reloaded.peek('s9')?.effort, 'off')

  // 闸门：只改 reasoningEffort，别的原样
  const gateHandlers = new Map()
  const gateCtx = {
    on: (event, fn) => {
      if (!gateHandlers.has(event)) gateHandlers.set(event, [])
      gateHandlers.get(event).push(fn)
      return () => {}
    },
    off: () => {},
    get: (name) =>
      name === 'llm'
        ? {
            resolveModelInfo: async (provider, model) => ({
              provider,
              id: model,
              reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'max' }] },
            }),
          }
        : undefined,
  }
  const ledger2 = createEffortLedger({ ctx: ledgerHome })
  ledger2.note('s3', 'sess')
  const settings = normSettings(null)
  const dispose = installEffortGate(gateCtx, { getSettings: () => settings, ledger: ledger2 })
  const requestGate = gateHandlers.get('agent/request')[0]

  const seed = { provider: 'p', model: 'm', reasoningEffort: 'low' }
  const out = await requestGate({ agent: { session: { id: 'sess' } } }, async () => ({ ...seed }))
  eq('想要 xhigh，模型没有 xhigh 就落 medium', out.reasoningEffort, 'medium')
  eq('provider 没被动', out.provider, 'p')
  eq('model 没被动', out.model, 'm')

  const unknown = await requestGate({ agent: { session: { id: 'nobody' } } }, async () => ({ ...seed }))
  eq('没答过题的会话原样返回', unknown.reasoningEffort, 'low')

  const disabled = await requestGate({ agent: { session: { id: 'sess' } } }, async () => ({ ...seed, thinking: 'disabled' }))
  eq('thinking 关掉时退到最低档', disabled.reasoningEffort, 'low')

  const offSettings = normSettings({ quiz: { ...settings.quiz, affectsEffort: false } })
  const dispose2 = installEffortGate(gateCtx, { getSettings: () => offSettings, ledger: ledger2 })
  const requestGate2 = gateHandlers.get('agent/request')[1]
  const untouched = await requestGate2({ agent: { session: { id: 'sess' } } }, async () => ({ ...seed }))
  eq('关掉之后原样返回', untouched.reasoningEffort, 'low')
  dispose2()
  dispose()
}

// ── http ──────────────────────────────────────────────────────────────
{
  const { registerHttp } = httpMod
  const { normalize, DEFAULTS } = settingsMod
  const { createQueue } = queueMod

  let settings = normalize({ ...DEFAULTS, quiz: { enabled: false } })
  const queue = createQueue({ ctx: fakeCtx, getSettings: () => settings, log: () => {}, notifyNative: () => {} })

  const registered = []
  const fetchCtx = {
    get: (name) => (name === 'connection' ? { fetch: { register: (spec) => (registered.push(spec), () => {}) } } : undefined),
    webServer: undefined,
  }
  const http = registerHttp(fetchCtx, {
    queue,
    getSettings: () => settings,
    setSettings: (next) => {
      settings = next
    },
    log: () => {},
  })
  ok('connection.fetch 通道注册了 9 条', registered.length === 9, `实际 ${registered.length}`)
  ok('路由都在 /api 下', registered.every((spec) => spec.path.startsWith('/api/')), registered.map((s) => s.path).join(','))
  ok('ping 路由存在', registered.some((spec) => spec.path === '/api/call-confirm/ping'))
  ok('全部要求 POST', registered.every((spec) => spec.methods.includes('POST')))
  ok('全部是 buffered', registered.every((spec) => spec.requestBody === 'buffered'))

  const call = async (path, body) => {
    const spec = registered.find((s) => s.path === `/api/call-confirm${path}`)
    const request = new Request('http://127.0.0.1/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    })
    const response = await spec.fetch(request)
    return { status: response.status, body: await response.json() }
  }

  const ping = await call('/ping')
  eq('ping 返回 200', ping.status, 200)
  eq('ping 报告插件名', ping.body.plugin, 'call-confirm')

  const poll = await call('/poll', { visible: true })
  eq('poll 返回 200', poll.status, 200)
  eq('poll 没有待确认', poll.body.pending, null)
  eq('poll 带出 timeout 提示', poll.body.tweaks.timeoutSeconds, 120)

  const bad = await call('/answer', { key: 'nope', outcome: 'allow' })
  eq('回答不存在的 key 返回 409', bad.status, 409)
  ok('回答不存在的 key 带错误', typeof bad.body.error === 'string')

  const got = await call('/settings/get')
  eq('settings/get 返回设置', got.body.settings.enabled, true)

  const set = await call('/settings/set', { settings: { ...DEFAULTS, enabled: false, timeoutSeconds: 15 } })
  eq('settings/set 返回 200', set.status, 200)
  eq('settings/set 生效', set.body.settings.enabled, false)
  eq('基本设置被内存里读到', settings.timeoutSeconds, 15)

  // 挂一件，通过 http 批准。
  // ⚠️ `call()` 打的是前面那套 route（绑定的是 settings/queue），
  //    所以要复用同一个队列，不能另建一个再拿旧路由去问。
  const exec = {
    name: 'pwsh',
    arguments: { command: 'echo via http' },
    signal: new AbortController().signal,
    agent: { id: 'a', session: { id: 's-http', title: 't', workspace: 'C:\\w' } },
  }
  settings = normalize({ ...DEFAULTS, quiz: { enabled: false } }) // 前面把 enabled 关掉了，这里开回来
  const promise = queue.ask(exec, '测试')
  const head = await call('/poll', { visible: true })
  ok('poll 带出待确认', head.body.pending !== null)
  ok('poll 带出工具名', head.body.pending?.toolName === 'pwsh')
  const answered = await call('/answer', { key: head.body.pending.key, outcome: 'allow' })
  eq('http 回答被接受', answered.status, 200)
  eq('http 回答让调用放行', await promise, 'allow')
  http.dispose()
  ok('dispose 之后路由列表清空', registered.length === 9, 'dispose 不该真的清掉注册表，只该主动 dispose 每一条')
}

// ── client.js（没有真实 DOM，用假的） ─────────────────────────────────
{
  const source = readFileSync(join(HERE, 'client.js'), 'utf8')
  ok('client.js 是自注册脚本（不是 ESM）', !/^\s*export\s/m.test(source))

  const registered = []
  const slots = {
    inject(name, factory) {
      factory()
      return () => {}
    },
    register(spec, component) {
      registered.push({ spec, component })
      return () => {}
    },
  }

  const React = {
    createElement: (type, props, ...children) => ({ $$typeof: 'el', type, props: props ?? {}, children }),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useRef: (value) => ({ current: value }),
    Fragment: 'Fragment',
  }

  const document = {
    head: { appendChild: () => {} },
    createElement: () => ({ set textContent(v) {}, remove() {} }),
    addEventListener: () => {},
    removeEventListener: () => {},
    body: { style: {} },
    visibilityState: 'visible',
  }

  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: (mod) => registered.push({ module: mod }),
      },
    },
    document,
    navigator: { language: 'zh-CN' },
    React,
    require: (name) => {
      if (name === 'react') return React
      throw new Error(`unexpected require: ${name}`)
    },
    fetch: async () => ({ ok: true, status: 200, text: async () => '{"ok":true}' }),
    AbortSignal: globalThis.AbortSignal,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    console,
    JSON,
    Date,
    Math,
    Number,
    String,
    Object,
    Array,
    Error,
    Promise,
  }
  sandbox.globalThis = sandbox

  const context = vm.createContext(sandbox)
  let loadError = null
  try {
    new vm.Script(source, { filename: 'client.js' }).runInContext(context)
  } catch (error) {
    loadError = error
  }
  ok('client.js 能在假环境里跑起来', loadError === null, loadError?.message)

  const mod = registered.find((item) => item.module)?.module
  ok('client.js self-register 时给了 id', mod?.id === 'dsh-call-confirm', mod?.id)
  ok('client.js 提供了 factory', typeof mod?.factory === 'function')

  if (typeof mod?.factory === 'function') {
    const api = mod.factory(sandbox.require)
    ok('factory 返回 inject', Array.isArray(api?.inject) && api.inject.includes('slots'))
    ok('factory 返回 apply', typeof api.apply === 'function')

    const effects = []
    const ctx = {
      get: (name) => (name === 'slots' ? slots : undefined),
      slots,
      effect: (factory, label) => {
        effects.push({ label, dispose: factory() })
      },
    }

    let applyError = null
    try {
      api.apply(ctx)
    } catch (error) {
      applyError = error
    }
    ok('apply 不抛错', applyError === null, applyError?.message)

    const specs = registered.filter((item) => item.spec).map((item) => item.spec)
    ok('注册了 shell.overlay', specs.some((spec) => spec.name === 'shell.overlay'))
    ok('注册了 settings.section', specs.some((spec) => spec.name === 'settings.section'))
    const overlay = specs.find((spec) => spec.name === 'shell.overlay')
    eq('overlay 的 id 是 call-confirm', overlay?.id, 'call-confirm')
    eq('overlay 的 order 是 1000', overlay?.order, 1000)
    const section = specs.find((spec) => spec.name === 'settings.section')
    eq('settings.section 的 id 是 call-confirm', section?.id, 'call-confirm')
    ok('settings.section 有 label', typeof section?.label === 'string' && section.label.length > 0)

    const components = registered.filter((item) => item.component).map((item) => item.component)
    ok('两个 slot 都带了组件', components.length === 2, String(components.length))
    ok('组件是函数', components.every((c) => typeof c === 'function'))

    // 组件在「没有待确认」时应该渲染 null（不占地方）
    for (const component of components) {
      let rendered
      let renderError = null
      try {
        rendered = component({})
      } catch (error) {
        renderError = error
      }
      ok('组件能渲染', renderError === null, renderError?.message)
      if (component === components[0]) {
        ok('确认浮层在没有待确认时渲染 null', rendered === null || rendered === undefined, JSON.stringify(rendered)?.slice(0, 60))
      }
    }

    ok('注册了 3 个 effect 清理器（样式 + 两个 slot）', effects.length === 3, String(effects.length))
    ok('清理器都是函数', effects.every((item) => typeof item.dispose === 'function'))

    // ── 设置页真的渲染一遍 ──────────────────────────────────────────
    // 上面那圈只调到 `() => h(SettingsPanel)` 这层包装就停了，SettingsPanel 内部从没跑过。
    // 曾经因此在首帧（settings 还是 null）解引用 settings.peak 直接崩，用户打开设置页就是白屏。
    const textsOf = (node, out = []) => {
      if (node === null || node === undefined || typeof node === 'boolean') return out
      if (typeof node === 'string' || typeof node === 'number') {
        const text = String(node).trim()
        if (text) out.push(text)
        return out
      }
      if (Array.isArray(node)) {
        for (const child of node) textsOf(child, out)
        return out
      }
      if (typeof node !== 'object') return out
      for (const child of node.children ?? []) textsOf(child, out)
      return out
    }

    // 把树里所有行内 style 的颜色捞出来 —— 难度是用颜色标的，只查文字抓不到。
    // `badge` 单独挑出 `[data-cr-grade-badge]`（题面旁那个「这一档」标签）的颜色，
    // 否则下拉框里每个选项自带自己的颜色，会把断言搅浑。
    // 按属性名找节点（用户 m05765 要求设置页那行「当前难度」用单独的样式，
    // 所以这里要能把那个 span 挑出来看它到底带没带行内颜色）。
    const findByAttr = (node, attr, out = []) => {
      if (!node || typeof node !== 'object') return out
      if (Array.isArray(node)) {
        for (const child of node) findByAttr(child, attr, out)
        return out
      }
      if (node.props?.[attr] !== undefined) out.push(node)
      for (const child of node.children ?? []) findByAttr(child, attr, out)
      return out
    }

    const colorsOf = (node, out = [], badges = []) => {
      if (!node || typeof node !== 'object') return { colors: out, badges }
      if (Array.isArray(node)) {
        for (const child of node) colorsOf(child, out, badges)
        return { colors: out, badges }
      }
      const color = node.props?.style?.color
      if (typeof color === 'string') {
        out.push(color.toLowerCase())
        if (node.props?.['data-cr-grade-badge'] !== undefined) badges.push(color.toLowerCase())
      }
      for (const child of node.children ?? []) colorsOf(child, out, badges)
      return { colors: out, badges }
    }

    // seeds 按 useState 出现顺序喂进去（settings / error / saved / quizStats），
    // 剩下的槽位给 useRef。每个场景都重新 factory 一次，才能换上不同的初值。
    const renderSettings = (seeds) => {
      let index = 0
      const hooks = seeds.slice()
      const React2 = {
        createElement: React.createElement,
        useState: () => {
          const slot = index++
          return [hooks[slot] ?? null, () => {}]
        },
        useEffect: () => {},
        useCallback: (fn) => fn,
        useMemo: (fn) => fn(),
        useRef: (value) => {
          const slot = index++
          if (hooks[slot] === undefined) hooks[slot] = { current: value }
          return hooks[slot]
        },
        Fragment: 'Fragment',
      }
      const api2 = mod.factory((name) => {
        if (name === 'react') return React2
        throw new Error(`unexpected require: ${name}`)
      })
      let panel = null
      const slots2 = {
        inject(name, factory) {
          factory()
          return () => {}
        },
        register(spec, component) {
          if (spec.name === 'settings.section') panel = component
          return () => {}
        },
      }
      api2.apply({
        get: (name) => (name === 'slots' ? slots2 : undefined),
        slots: slots2,
        effect: (factory) => {
          const out = factory()
          return typeof out === 'function' ? out : () => {}
        },
      })
      if (typeof panel !== 'function') return { error: new Error('没注册 settings.section'), texts: [], tree: null }
      // 注册进去的是 `() => h(SettingsPanel)`，宿主编排时先调这层，再调里面那个组件
      const wrapped = panel({})
      const inner = wrapped?.type
      if (typeof inner !== 'function') return { error: new Error('包装层没返回组件'), texts: [], tree: null }
      try {
        // 只渲染一次：hook 序号是跨调用累加的，调第二遍 settings 会变成 undefined，
        // 直接退化成「读取配置中…」，树里自然找不到难度那行。
        const tree = inner({})
        return { error: null, texts: textsOf(tree), tree }
      } catch (error) {
        return { error, texts: [], tree: null }
      }
    }

    const firstFrame = renderSettings([null, '', false, null])
    ok('设置页首帧（还没读到配置）不崩', firstFrame.error === null, firstFrame.error?.message)
    ok('首帧显示「读取配置中…」', firstFrame.texts.some((text) => text.includes('读取配置中')), firstFrame.texts.join('|').slice(0, 120))

    const loaded = renderSettings([
      {
        enabled: true,
        scope: 'prompt',
        groups: { shell: true, write: true, code: true },
        sessionGrantSeconds: 900,
        timeoutSeconds: 120,
        native: 'never',
        audit: true,
        peak: { enabled: true, timezone: 'Asia/Shanghai', weekdays: [1, 2, 3], windows: [{ start: '09:00', end: '12:00' }] },
        quiz: { enabled: true, difficulty: 'j2', file: 'quiz.json' },
      },
      '',
      false,
      { total: 3000, perGrade: 500, asked: 3, wrong: 1 },
    ])
    ok('设置页读到配置后能渲染', loaded.error === null, loaded.error?.message)
    ok('渲染出了「允许前先算一道题」', loaded.texts.some((text) => text.includes('允许前先算一道题')))
    ok('渲染出了题库说明（每档 500 道）', loaded.texts.some((text) => text.includes('500') && text.includes('3000')), loaded.texts.join('|').slice(0, 200))
    // 难度后面要标出对应的推理等级（用户 m04184 要求），但只是标注，不改模型参数
    ok('难度旁标出了推理等级', loaded.texts.some((text) => text.includes('推理等级')), loaded.texts.join('|').slice(0, 300))
    // 用户 m05765：这行的年级名要黑色 + 常规字重。原来是浮层那套白字 800 字重带阴影，
    // 浅色设置页上等于看不见。改成走 CSS class 之后，这里断言「不再带行内白色」。
    const inlineGrades = findByAttr(loaded.tree, 'data-cr-grade-inline')
    eq('设置页那行难度用了单独样式', inlineGrades.length, 1)
    ok('设置页那行难度不再写行内颜色', inlineGrades[0]?.props?.style?.color === undefined, JSON.stringify(inlineGrades[0]?.props))

    // ── 确认浮层也真的渲染一遍（带题） ──────────────────────────────
    // 同样：上面只调到包装层。浮层里「推理等级」标签是后加的，得亲眼看它画出来。
    const renderConfirm = (pendingSeed, gradesSeed) => {
      let index = 0
      // 按 ConfirmLayer 里 hook 的调用顺序摆种子：
      //   0 pending / 1 queued / 2 peak / 3 tweaks / 4 busy / 5 error / 6 now /
      //   7 answerText / 8 quizBad / 9 quizRef(useRef) / 10 grades / 11 requizing /
      //   12 alive(useRef) / 13 shown(useRef)
      const hooks = [pendingSeed, 0, null, { timeoutSeconds: 120, sessionGrantSeconds: 900 }, false, '', Date.now(), '', false]
      hooks[10] = gradesSeed ?? []
      const refs = new Map()
      const React2 = {
        createElement: React.createElement,
        useState: () => {
          const slot = index++
          return [hooks[slot] ?? null, () => {}]
        },
        useEffect: () => {},
        useCallback: (fn) => fn,
        useMemo: (fn) => fn(),
        useRef: (value) => {
          const slot = index++
          if (!refs.has(slot)) refs.set(slot, { current: value })
          return refs.get(slot)
        },
        Fragment: 'Fragment',
      }
      const api2 = mod.factory((name) => {
        if (name === 'react') return React2
        throw new Error(`unexpected require: ${name}`)
      })
      let layer = null
      const slots2 = {
        inject(name, factory) {
          factory()
          return () => {}
        },
        register(spec, component) {
          if (spec.name === 'shell.overlay') layer = component
          return () => {}
        },
      }
      api2.apply({
        get: (name) => (name === 'slots' ? slots2 : undefined),
        slots: slots2,
        effect: (factory) => {
          const out = factory()
          return typeof out === 'function' ? out : () => {}
        },
      })
      if (typeof layer !== 'function') return { error: new Error('没注册 shell.overlay'), texts: [] }
      // 浮层是直接注册的组件（不像设置页外面套了层 `() => h(...)`），
      // 所以 `layer({})` 就已经是渲染结果了；万一是包装层再往里拆一层。
      try {
        const out = layer({})
        const inner = typeof out?.type === 'function' ? out.type({}) : out
        const painted = colorsOf(inner)
        return { error: null, texts: textsOf(inner), colors: painted.colors, badges: painted.badges }
      } catch (error) {
        return { error, texts: [], colors: [], badges: [] }
      }
    }

    const GRADE_LIST = [
      { id: 'j2', label: '初中二年级', detail: '平方根、勾股数', effort: 'off' },
      { id: 'u', label: '大学', detail: '三阶行列式', effort: 'max' },
    ]
    const overlayQuiz = renderConfirm(
      {
        key: 'k1',
        kind: 'prompt',
        toolName: '发送消息',
        groupLabel: '',
        title: '测试',
        mono: false,
        hint: '',
        headline: '测试',
        sessionId: 's1',
        sessionTitle: '会话',
        workspace: 'C:/w',
        createdAt: Date.now(),
        expiresAt: Date.now() + 120000,
        timeoutSeconds: 120,
        queued: 1,
        quiz: { id: 'q1', text: '7 + 5', level: 'j2', effort: 'off' },
      },
      GRADE_LIST,
    )
    ok('浮层带题能渲染', overlayQuiz.error === null, overlayQuiz.error?.message)
    ok('浮层题面显示出来了', overlayQuiz.texts.some((text) => text.includes('7 + 5')), overlayQuiz.texts.join('|').slice(0, 200))
    // 用户 m04184：题目难度后面要标出对应的推理等级
    ok(
      '浮层标出了这一档的推理等级',
      overlayQuiz.texts.some((text) => text.includes('推理等级') && text.includes('off')),
      overlayQuiz.texts.join('|').slice(0, 300),
    )
    // 用户 m05083：题面那行的「答对按 X 想」胶囊删掉了，别再加回去
    ok(
      '题面不再重复挂「答对按」胶囊',
      overlayQuiz.texts.every((text) => !text.includes('答对按')),
      overlayQuiz.texts.join('|').slice(0, 400),
    )
    // 用户 m05012：等级后面不要括号备注，只留等级名本身
    ok(
      '推理等级后面没有括号备注',
      overlayQuiz.texts.every((text) => !/[（(](不想|几乎不想|想一点|中等|认真想|想很久|尽最大努力)/.test(text)),
      overlayQuiz.texts.join('|').slice(0, 400),
    )
    // 用户 m04441 先要鲜艳颜色，m04633 又改口要统一白色 —— 现在只断白色
    ok(
      '难度标签是白色的',
      overlayQuiz.badges.includes('#ffffff'),
      `难度标签的颜色：${overlayQuiz.badges.join(' ') || '(一个都没有)'}`,
    )
    ok('难度标签本身也印出来了', overlayQuiz.texts.includes('初中二年级'), overlayQuiz.texts.join('|').slice(0, 200))
    // 换到大学那一档，颜色仍是白色（不再按档位换色）
    const overlayUni = renderConfirm(
      {
        key: 'k2',
        kind: 'prompt',
        toolName: '发送消息',
        groupLabel: '',
        title: '测试',
        mono: false,
        hint: '',
        headline: '测试',
        sessionId: 's1',
        sessionTitle: '会话',
        workspace: 'C:/w',
        createdAt: Date.now(),
        expiresAt: Date.now() + 120000,
        timeoutSeconds: 120,
        queued: 1,
        quiz: { id: 'q2', text: '1 + 1', level: 'u', effort: 'max' },
      },
      GRADE_LIST,
    )
    ok(
      '换一档颜色不变（都是白）',
      overlayUni.badges.includes('#ffffff') && overlayQuiz.badges.includes('#ffffff'),
      `大学那颗：${overlayUni.badges.join(' ')}；一年级那颗：${overlayQuiz.badges.join(' ')}`,
    )
  }
}

// ── 收尾 ──────────────────────────────────────────────────────────────
try {
  rmSync(sandboxHome, { recursive: true, force: true })
} catch {
  /* 清不掉无所谓 */
}

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
if (fail > 0) {
  console.log('\n失败明细：')
  for (const line of failures) console.log(`  ✗ ${line}`)
  process.exit(1)
}
console.log('全部通过 ✓')
