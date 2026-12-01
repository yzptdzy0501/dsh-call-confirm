/**
 * dsh-call-confirm —— 在你（或模型）真正开跑之前，弹个窗口问一句。
 *
 * 两个拦截点，由 `settings.scope` 决定用哪个：
 *   · `agent/pre-step` —— **用户发出消息之后、模型开跑之前**问一次（scope: prompt / both）
 *   · `tools/pre-execute` —— 每个工具调用之前问一次（scope: tools / both）
 *
 * 为什么还要有个「发消息」的闸门：
 *   工具闸门是「事后诸葛亮」—— 用户把消息发出去、模型想好了、token 烧了才问。
 *   用户要的是「我按下发送，你先问我要不要开跑」。
 *
 * 为什么不用 `ctx.approval`：
 *   审批（approval）只在**沙箱升级**时才会触发。用户「跑什么都要先问我一声」这个需求，
 *   在 approval 链路上永远等不到事件 —— 所以自己拦。
 *
 * 安全取向：**默认拒绝**。超时、窗口被关、插件自己出错、宿主崩了，一律不放行。
 */

import { appendFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { registerHttp } from './lib/http.mjs'
import { createEffortLedger, installEffortGate } from './lib/effort.mjs'
import { openNative, nativeAvailable } from './lib/native.mjs'
import { gateStatus, isPeak } from './lib/peak.mjs'
import { createPromptGate } from './lib/prompt.mjs'
import { createQueue } from './lib/queue.mjs'
import {
  loadSettings,
  NAMESPACE,
  asksOnPrompt,
  asksOnTools,
  saveSettings,
  settingsPath,
  shouldAsk,
  stateDirOf,
} from './lib/settings.mjs'
import { svc } from './lib/svc.mjs'

export const name = NAMESPACE

/**
 * 不硬性 inject 任何服务：桌面版没有 webServer、无头版没有 connection，
 * 强行 inject 会让插件在缺服务的 profile 里直接不激活（连弹窗都没了）。
 * 需要的东西一律走 svc() 软取。
 */
export const inject = []

/** 拒绝时告诉模型的话 —— 它要能据此决定「别再试」还是「换个说法问」。 */
function denyReason(outcome, toolName, settings) {
  if (outcome === 'timeout') {
    return `用户没有在 ${settings.timeoutSeconds} 秒内确认这次 ${toolName} 调用，按拒绝处理（未执行）。不要重试同一件事；如果确实需要，先用一句话说明你要做什么，等用户明确同意后再试。`
  }
  if (outcome === 'cancelled') {
    return `这次 ${toolName} 调用在用户确认前被中止了（未执行）。`
  }
  return `用户拒绝了这次 ${toolName} 调用（未执行）。不要原样重试；如果确实有必要，先解释清楚目的，等用户自己同意。`
}

export function apply(ctx, config = {}) {
  /**
   * 日志必须落盘。
   *
   * 以前只往 `ctx.logger.info` 写 —— 那是宿主自己的日志流，出问题时用户在界面上
   * 看不到、`call.log` 里也没有，等于**完全没有诊断信息**。排查「窗口没弹出来」
   * 时只能靠猜。现在两条路都走：宿主日志 + 自己的 debug.log。
   */
  const log = (message) => {
    const line = `${new Date().toISOString()} ${message}`
    try {
      ctx?.logger?.info?.(`[call-confirm] ${message}`)
    } catch {
      /* 宿主没有 logger 也照样落盘 */
    }
    try {
      appendFileSync(join(stateDirOf(ctx), 'debug.log'), `${line}\n`, 'utf8')
    } catch {
      /* 落盘失败只能放弃 */
    }
  }

  // ── 设置：带 mtime 的懒加载，面板改完下一轮轮询就能生效 ──────────────
  let cached = loadSettings(ctx)
  let cachedMtime = 0
  const stamp = () => {
    try {
      return statSync(settingsPath(ctx)).mtimeMs
    } catch {
      return 0
    }
  }
  cachedMtime = stamp()

  const getSettings = () => cached
  const refreshSettings = () => {
    const now = stamp()
    if (now !== cachedMtime) {
      cachedMtime = now
      cached = loadSettings(ctx)
    }
  }
  const setSettings = (next) => {
    cached = next
    cachedMtime = stamp()
    return cached
  }

  // ── 推理等级账本：答对哪一档，这一轮就按哪一档想 ───────────────────
  //
  // 注意这跟早先拆掉的「答对升级」不是一回事：那套是「答对过最难的题就永久解锁」，
  // 用户嫌多余。这套是「这次你选了多难的题，我就出多大力」—— 想让我少想就
  // 选一年级的题，想让我使劲想就选大学，切档即时生效，没有累积。
  const ledger = createEffortLedger({ ctx, log })

  // ── 队列 ────────────────────────────────────────────────────────────
  const queue = createQueue({
    ctx,
    getSettings,
    log,
    ledger,
    notifyNative: (entry) => {
      if (!nativeAvailable() || getSettings().native === 'never') return
      const handle = openNative(entry, { log })
      queue.attachNative(entry, () => handle.cancel())
      handle.done.then((result) => {
        if (result?.outcome === 'allow') {
          // 原生窗口里也答了题，答案带回来由宿主校验（答案从不进 payload）
          const answered = queue.answerByEntry(entry, 'allow', result.proof)
          if (answered?.ok !== true) {
            // 答错了：窗口已经关掉，但这次并没有放行。把 arrived 放回去，
            // 让下一轮 /poll 重新弹一个原生窗口，别把人卡在干等超时上。
            entry.arrived = false
            log(`原生窗口的答案没通过校验：${answered?.error ?? '未知原因'}`)
          }
        } else if (result?.outcome === 'deny') {
          queue.answerByEntry(entry, 'deny')
        } else if (result?.outcome === 'requiz') {
          // 用户在下拉框里换了难度：换题，然后把 arrived 放回去让宿主重开窗口。
          // 原生窗口没法「就地刷新」（它已经是另一个进程里的模态对话框了）。
          const swapped = queue.requiz(entry.key, result.level)
          entry.arrived = false
          if (swapped?.ok !== true) {
            log(`原生窗口换难度失败：${swapped?.error ?? '未知原因'}`)
          }
          // 立刻重开：等 /poll 也行，但用户正盯着看，别让他干等 600ms 一轮
          queue.armNative?.(entry)
        }
        // unavailable：原生窗口没给出结论，页面内的浮层还在，让它继续等
      })
    },
  })

  // ── 拦截①：用户发消息之后、模型开跑之前 ────────────────────────────
  //
  // 拒绝时必须把消息放回 inbox（循环在调 waterfall 之前就已经 claim 走了），
  // 否则用户那条消息会直接消失。细节见 lib/prompt.mjs。
  const promptGate = createPromptGate({
    log,
    ask: async (subject, reason) => {
      refreshSettings()
      const settings = getSettings()
      if (!asksOnPrompt(settings)) return 'allow'
      if (!isPeak(settings.peak)) return 'allow'
      return queue.ask(subject, reason)
    },
  })

  try {
    ctx.on('agent/pre-step', promptGate.handler, { prepend: true })
    log('已挂 agent/pre-step（发消息闸门）')
  } catch (error) {
    log(`挂 agent/pre-step 失败：${error?.message ?? error}`)
  }

  // ── 拦截②：工具派发之前，先问一句 ──────────────────────────────────
  const gate = async (exec, next) => {
    try {
      // ⚠️ 每次拦截都先 stat 一次设置文件。以前只在「前端轮询」时重读，
      //    结果前端半端没加载时（热重载后浮层没重新注册），用户手改
      //    settings.json 也救不回来 —— 调用会一直拦到超时。
      refreshSettings()
      const settings = getSettings()
      if (!settings.enabled) return next()
      if (!asksOnTools(settings)) return next()
      if (!shouldAsk(settings, exec?.name)) return next()
      // 只在高峰时段问；其余时间安静放行，不打扰正常对话
      if (!isPeak(settings.peak)) return next()
      // 没有会话的调用（后台任务、系统自检）没人可问，放行
      if (!exec?.agent) return next()
      // run_code 里的子派发：外层 run_code 已经被问过了，不再逐个骚扰
      if (exec.parent !== undefined) return next()

      const outcome = await queue.ask(exec, `调用 ${exec.name} 前需要你确认`)
      if (outcome === 'allow') return next()
      return { kind: 'deny', reason: denyReason(outcome, exec.name, settings), info: { plugin: NAMESPACE, outcome } }
    } catch (error) {
      // 插件自己坏了也不能悄悄放行
      return {
        kind: 'deny',
        reason: `确认插件出错，按拒绝处理：${error?.message ?? error}`,
        info: { plugin: NAMESPACE, outcome: 'error' },
      }
    }
  }

  try {
    ctx.on('tools/pre-execute', gate, { prepend: true })
  } catch (error) {
    log(`挂 tools/pre-execute 失败：${error?.message ?? error}`)
  }

  // ── 拦截③：每步发请求前，把推理等级换成账本里的值 ──────────────────
  //
  // 这是唯一能改 reasoningEffort 的地方：`dsh-agent-loop` 在 prepareRequest() 里
  // 组好 seedConfig 后跑 `agent/request` waterfall，监听器返回的配置就是这次
  // 请求真正要用的。改不动也绝不抛错 —— 不能让插件把会话搞崩。
  let disposeEffort = null
  try {
    disposeEffort = installEffortGate(ctx, { getSettings, ledger, log })
    log('已挂 agent/request（推理等级随答题难度）')
  } catch (error) {
    log(`挂 agent/request 失败：${error?.message ?? error}`)
  }

  // ── 桥 ──────────────────────────────────────────────────────────────
  let http = null
  try {
    http = registerHttp(ctx, {
      queue,
      getSettings,
      setSettings,
      log,
      ledger,
      // 前端每轮轮询都会经过这里：顺手把面板改过的设置读回来
      onSettingsChanged: refreshSettings,
    })
  } catch (error) {
    log(`注册接口失败：${error?.message ?? error}`)
  }

  // ── 收尾：插件卸载 / 进程退出时，所有挂着的调用按取消处理 ─────────────
  try {
    ctx.effect(
      () => () => {
        queue.clear()
        http?.dispose?.()
        try {
          disposeEffort?.()
        } catch {
          /* 卸载失败不影响别的 */
        }
      },
      'call-confirm lifecycle',
    )
  } catch {
    /* 老版本 cordis 没有 effect 也没关系 */
  }

  // 数据目录准备好（设置面板打开时本来也会建）
  try {
    stateDirOf(ctx)
  } catch {
    /* 建不出来不影响运行 */
  }

  log(
    `已启用（${nativeAvailable() ? '页面浮层 + 原生窗口' : '仅页面浮层'}，拦在：${
      { both: '发消息 + 工具', prompt: '仅发消息', tools: '仅工具' }[cached.scope] ?? cached.scope
    }）`,
  )
  return undefined
}

export { loadSettings, saveSettings, shouldAsk, asksOnPrompt, asksOnTools }
