/**
 * 答题难度 → 模型的推理等级。
 *
 * 语义（和早先拆掉的那套「答对升级」不是一回事）：
 *   **你答对哪一档的题，这一轮就按那一档对应的推理等级来想。**
 *   不是「答对过最难的一档就一直用它」—— 那是奖励机制，用户嫌多余。
 *   现在是「这次你选了多难的题，我就出多大力」：想让我少想就选一年级的题，
 *   想让我使劲想就选大学。
 *
 * 两个必须处理的现实问题：
 *
 * ① **宿主只在特定时机读 reasoningEffort**。`dsh-agent-loop` 在
 *    `prepareRequest()` 里组好 seedConfig 后跑一遍 `agent/request` waterfall，
 *    监听器可以把它改成别的档；改完这次请求就用改后的值。这是唯一能改的地方。
 *
 * ② **不是所有模型都支持所有档位**。`dsh-llm` 的 `resolveCallWithInfo` 发现
 *    想要的档位不在支持清单里就 throw `UNSUPPORTED_REASONING_EFFORT`，
 *    整次请求当场失败。所以下发的档位必须先按模型能力收敛，
 *    清单从 `llm.resolveModelInfo(provider, model)` 现查。
 */

import { mkdirSync, readFileSync, statSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'

import { effortOfGrade, GRADES } from './quiz.mjs'
import { stateDirOf } from './paths.mjs'

const VERSION = 1
const FILE = 'effort.json'

/** 拆过的等级里，数值越大代表「想得越多」。认不出来的名字按 low 估。 */
const RANK = { off: 0, minimal: 0, low: 1, medium: 2, high: 3, xhigh: 4, max: 5 }
const LADDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

export function effortRankOf(effort) {
  const name = String(effort ?? '').toLowerCase()
  if (Object.hasOwn(RANK, name)) return RANK[name]
  const index = LADDER.indexOf(name)
  return index >= 0 ? Math.round((index / (LADDER.length - 1)) * 5) : 1
}

/**
 * 想要的档位 → 该模型真的支持的档位。
 *
 * 挑「不超过期望值的最高档」：想要 high、模型只有 low/medium，就给 medium，
 * 而不是硬塞一个它不认识的 high 把整个请求打崩。清单是空的就原样返回 ——
 * 拿不到能力信息时不该拦着。
 */
export function settleEffortIn(want, supported) {
  const list = (supported ?? []).map((id) => String(id).toLowerCase())
  if (list.length === 0) return want
  const desired = String(want ?? '').toLowerCase()
  if (list.includes(desired)) return desired
  const wantRank = effortRankOf(desired)
  let best = null
  for (const id of list) {
    const rank = effortRankOf(id)
    if (rank <= wantRank && (best === null || rank > effortRankOf(best))) best = id
  }
  if (best !== null) return best
  // 全比期望值高（模型没有 off 这种）⇒ 取清单里最低的那档
  return list.reduce((low, id) => (effortRankOf(id) < effortRankOf(low) ? id : low), list[0])
}

/** 年级 id → 该档对应的推理等级（找不到回落 low，与 quiz.GRADES 一致）。 */
const gradeRank = new Map(GRADES.map((grade, index) => [grade.id, index]))

/**
 * 每会话记一条「这次按哪档想」。落盘是为了重启后仍有效 ——
 * 用户在界面上选的难度本来就跨轮次，模型出力突然跳回默认会很怪。
 */
export function createEffortLedger({ ctx, log = () => {} }) {
  const file = join(stateDirOf(ctx), FILE)
  let state = null
  let stamp = -1

  const stampOf = () => {
    try {
      return statSync(file).mtimeMs
    } catch {
      return -1
    }
  }

  const read = () => {
    const current = stampOf()
    if (state && current === stamp) return state
    let next = { version: VERSION, sessions: {} }
    if (current >= 0) {
      try {
        // 记事本 / PowerShell 5.1 的 Set-Content 都会写 BOM，剥掉再 parse
        const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
        const parsed = JSON.parse(text)
        if (parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object') {
          next = { version: VERSION, sessions: parsed.sessions }
        }
      } catch (error) {
        log(`推理等级记录读不出来，当作空的：${error?.message ?? error}`)
      }
    }
    state = next
    stamp = current
    return state
  }

  const write = () => {
    try {
      mkdirSync(stateDirOf(ctx), { recursive: true })
      const temp = `${file}.tmp`
      writeFileSync(temp, JSON.stringify(state), 'utf8')
      renameSync(temp, file)
      stamp = stampOf()
    } catch (error) {
      log(`推理等级记录写不进去：${error?.message ?? error}`)
    }
  }

  /** 答对某一档之后调用：把这一会话的推理等级设成该档对应的值。 */
  const note = (gradeId, sessionId) => {
    const id = String(gradeId ?? '')
    if (!gradeRank.has(id)) return null
    const effort = effortOfGrade(id)
    const data = read()
    const key = String(sessionId ?? '')
    const before = data.sessions[key]
    data.sessions[key] = { grade: id, effort, at: new Date().toISOString() }
    write()
    if (before?.grade !== id) log(`推理等级 ${before?.effort ?? '(未设)'} → ${effort}（这一轮答对的是 ${id}）`)
    return { grade: id, effort, previous: before ?? null }
  }

  /** 这一会话现在该用哪档；没记过就返回 null（不去插手宿主的决定）。 */
  const peek = (sessionId) => {
    const entry = read().sessions[String(sessionId ?? '')]
    return entry ? { grade: entry.grade, effort: entry.effort } : null
  }

  const clear = (sessionId) => {
    const data = read()
    const key = String(sessionId ?? '')
    if (!data.sessions[key]) return false
    delete data.sessions[key]
    write()
    return true
  }

  const snapshot = () => ({ ...read().sessions })

  return { file, note, peek, clear, snapshot }
}

/**
 * 挂 `agent/request`：每步发请求前把宿主的 `reasoningEffort` 换成账本里的值。
 *
 * `next()` 先拿到宿主本来要用什么，再决定要不要改 —— 直接返回自己的值会
 * 把 provider/model 等一整套配置丢掉。
 */
export function installEffortGate(ctx, { getSettings, ledger, log = () => {} }) {
  const capabilities = new Map()
  const capabilityOf = async (config) => {
    const provider = String(config?.provider ?? '')
    const model = String(config?.model ?? '')
    const key = `${provider}\u0000${model}`
    if (capabilities.has(key)) return capabilities.get(key)
    let efforts = []
    try {
      const llm = typeof ctx?.get === 'function' ? ctx.get('llm') : ctx?.llm
      if (llm && typeof llm.resolveModelInfo === 'function') {
        const info = await llm.resolveModelInfo(provider, model)
        const list = info?.reasoning?.efforts
        if (Array.isArray(list)) efforts = list.map((item) => String(item?.id ?? '')).filter(Boolean)
      }
    } catch (error) {
      log(`问不到 ${provider}/${model} 支持哪些推理等级：${error?.message ?? error}`)
    }
    capabilities.set(key, efforts)
    return efforts
  }

  const handler = async (payload, next) => {
    const resolved = await next()
    try {
      const settings = getSettings()
      // 关掉插件、关掉答题、或者关掉「难度影响思考量」就一律不插手
      if (!settings?.enabled || !settings?.quiz?.enabled || settings?.quiz?.affectsEffort === false) {
        return resolved
      }
      const sessionId = payload?.agent?.session?.id ?? payload?.agent?.id ?? ''
      const want = ledger.peek(sessionId)
      if (!want) return resolved
      const supported = await capabilityOf(resolved)
      const effort = resolved?.thinking === 'disabled' ? settleEffortIn('off', supported) : settleEffortIn(want.effort, supported)
      if (resolved?.reasoningEffort === effort) return resolved
      log(`推理等级 ${resolved?.reasoningEffort ?? '(未设)'} → ${effort}（要 ${want.effort}，该模型支持 ${supported.join('/') || '未知'}）`)
      return { ...resolved, reasoningEffort: effort }
    } catch (error) {
      // 调不动等级也绝不能把会话搞崩
      log(`调整推理等级失败：${error?.message ?? error}`)
      return resolved
    }
  }

  ctx.on('agent/request', handler, { prepend: true })
  return () => {
    try {
      ctx?.off?.('agent/request', handler)
    } catch {
      /* 卸载时拿不到 off 也无所谓 */
    }
  }
}
