/**
 * 设置：默认值、钳制、读写。
 *
 * 存在 `$DSH_HOME/call-confirm/settings.json`（与 cordis entry id 同名）。
 * 之所以不用 cordis 的 config：`--patch` 覆盖层与 settings 写入互斥，
 * 用户从面板改动必须落盘到我们能独占的地方。
 */

import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { DEFAULT_PEAK, normalizePeak } from './peak.mjs'
import { NAMESPACE, stateDirOf } from './paths.mjs'
import { GRADES, GRADE_IDS, normalizeGrade } from './quiz.mjs'

export { NAMESPACE }

/** 所有会导致「弹窗」的工具族 —— 面板上就是这个名单。 */
export const TOOL_GROUPS = [
  {
    id: 'shell',
    label: '命令行（pwsh / bash / terminal）',
    tools: ['pwsh', 'bash', 'terminal', 'pwsh_persistent', 'bash_persistent'],
  },
  { id: 'write', label: '写文件（write / edit / multi_edit）', tools: ['write', 'edit', 'multi_edit'] },
  { id: 'code', label: 'run_code（脚本里调工具）', tools: ['run_code'] },
  { id: 'read', label: '读文件 / 搜索（read / glob / grep）', tools: ['read', 'glob', 'grep'] },
  { id: 'net', label: '联网（web_fetch / web_search）', tools: ['web_fetch', 'web_search'] },
  { id: 'agent', label: '派子代理 / 工作流（subagent / workflow）', tools: ['subagent', 'subagent_fork', 'workflow'] },
  { id: 'other', label: '其它一切工具（含 MCP）', tools: [] },
]

export const DEFAULTS = {
  enabled: true,
  /**
   * 拦在哪儿：
   * - `both`：发消息时问一次，之后每个工具调用再问一次（最啰嗦）
   * - `prompt`：**只在发消息时问**，模型开跑之后干什么都不再打扰
   * - `tools`：只在工具调用时问（发消息立刻放行）
   */
  scope: 'both',
  /** 只问这些组；other 表示「不在上面任何组里的工具」 */
  groups: { shell: true, write: true, code: true, read: false, net: false, agent: false, other: false },
  /** 单次放行的时长（秒）：点「本会话都允许」后多久内不再问 */
  sessionGrantSeconds: 900,
  /** 弹窗自动消失（= 拒绝）的秒数；0 表示一直等 */
  timeoutSeconds: 120,
  /**
   * 桌面原生窗口（Win32 对话框）策略：
   * - `auto`（默认）：界面在前台就用页面内的浮层；界面看不见才弹原生窗口
   * - `always`：每件都弹原生窗口，哪怕界面就在眼前
   * - `never`：只用页面内浮层
   */
  native: 'auto',
  /**
   * 哪个时间段才拦人。默认只在**工作日北京时间 09:00–12:00 与 14:00–18:00**
   * 弹窗，其余时间直接放行、完全不打扰。细则见 lib/peak.mjs。
   */
  peak: DEFAULT_PEAK,
  /**
   * 放行前先答一道数学题。题不是临时生成的，而是从本地题库里抽
   * （`$DSH_HOME/call-confirm/quiz.json`，每个年级预存 500 道），
   * 所以断网、重启都还在。
   */
  quiz: {
    enabled: true,
    /** 新抽出来的题默认属于哪一档：初中二年级 → 大学，见 lib/quiz.mjs 的 GRADES */
    difficulty: 'j2',
    file: 'quiz.json',
    /** 答对哪一档，这一轮就按那一档对应的推理等级来想（见 lib/effort.mjs） */
    affectsEffort: true,
  },
  /** 每次确认都写一行审计日志 */
  audit: true,
}

const NATIVE_MODES = new Set(['auto', 'always', 'never'])
const SCOPES = new Set(['both', 'prompt', 'tools'])
const DIFFICULTIES = new Set(GRADE_IDS)

export const SCOPE_LABELS = {
  both: '发消息时 + 每次工具调用',
  prompt: '只在发消息时（模型开跑后不再打扰）',
  tools: '只在工具调用时',
}

/** 发消息那一步要不要问。 */
export function asksOnPrompt(settings) {
  if (!settings?.enabled) return false
  return settings.scope === 'prompt' || settings.scope === 'both'
}

/** 工具调用那一步要不要问。 */
export function asksOnTools(settings) {
  if (!settings?.enabled) return false
  return settings.scope === 'tools' || settings.scope === 'both'
}

const clampInt = (value, min, max, fallback) => {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

/** 对外暴露的「所有会被问的工具名」集合（含 other 通配）。 */
export function watchedTools(settings) {
  const names = new Set()
  for (const group of TOOL_GROUPS) {
    if (settings.groups?.[group.id] === true) for (const tool of group.tools) names.add(tool)
  }
  return names
}

/** 这个工具名是否该被拦下来问一句。 */
export function shouldAsk(settings, toolName) {
  if (!settings?.enabled) return false
  if (typeof toolName !== 'string' || toolName === '') return false
  if (toolName.startsWith('confirm_run_')) return false // 自己的工具永不拦
  for (const group of TOOL_GROUPS) {
    if (group.tools.includes(toolName)) return settings.groups?.[group.id] === true
  }
  return settings.groups?.other === true
}

/** 题库文件名只留 basename —— 设置面板里改不出去。 */
const bankName = (value) => {
  if (typeof value !== 'string') return DEFAULTS.quiz.file
  const name = value.trim().replace(/[\\/]/g, '')
  return name === '' ? DEFAULTS.quiz.file : name
}

function normalizeQuiz(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  // 老配置里写的是 easy / normal / hard —— normalizeGrade 会翻译成对应年级
  const difficulty = normalizeGrade(
    typeof input.difficulty === 'string' && DIFFICULTIES.has(input.difficulty)
      ? input.difficulty
      : typeof input.difficulty === 'string'
        ? input.difficulty
        : undefined,
  )
  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : DEFAULTS.quiz.enabled,
    difficulty,
    file: bankName(input.file),
    /**
     * 答对的那一档要不要真的决定这一轮模型的推理等级。
     * 默认开 —— 用户明确要「答题难度真的左右思考量」。
     */
    affectsEffort: typeof input.affectsEffort === 'boolean' ? input.affectsEffort : DEFAULTS.quiz.affectsEffort,
  }
}

/** 把任意输入整理成合法设置。 */
export function normalize(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const groups = {}
  for (const group of TOOL_GROUPS) {
    const value = input.groups?.[group.id]
    groups[group.id] = typeof value === 'boolean' ? value : DEFAULTS.groups[group.id]
  }
  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : DEFAULTS.enabled,
    scope: SCOPES.has(input.scope) ? input.scope : DEFAULTS.scope,
    groups,
    sessionGrantSeconds: clampInt(input.sessionGrantSeconds, 0, 86_400, DEFAULTS.sessionGrantSeconds),
    timeoutSeconds: clampInt(input.timeoutSeconds, 0, 3600, DEFAULTS.timeoutSeconds),
    native: NATIVE_MODES.has(input.native) ? input.native : DEFAULTS.native,
    peak: normalizePeak(input.peak),
    quiz: normalizeQuiz(input.quiz),
    audit: typeof input.audit === 'boolean' ? input.audit : DEFAULTS.audit,
  }
}

/** `$DSH_HOME/call-confirm/`：定义搬到了 paths.mjs（打断与 quiz.mjs 的循环依赖）。 */
export { stateDirOf } from './paths.mjs'

export function settingsPath(ctx) {
  return join(stateDirOf(ctx), 'settings.json')
}

export function loadSettings(ctx) {
  const file = settingsPath(ctx)
  try {
    // ⚠️ 必须先剥 BOM。用户拿记事本 / `Set-Content -Encoding UTF8`（PowerShell 5.1
    //    写的是带 BOM 的 UTF-8）手改这个文件时，开头会多一个 U+FEFF，
    //    `JSON.parse` 直接抛 `Unexpected token ''`。以前这个异常被 catch 吞掉、
    //    静默回落成默认设置 —— 表现就是「我改了时段，它却按默认时段来」，
    //    而且一声不响，极难查。
    const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    return normalize(JSON.parse(text))
  } catch {
    return normalize(null)
  }
}

export function saveSettings(ctx, value) {
  const settings = normalize(value)
  const file = settingsPath(ctx)
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
  renameSync(temp, file)
  return settings
}
