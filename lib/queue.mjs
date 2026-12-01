/**
 * 待确认队列：一个工具调用在这里「挂住」，等人在屏幕上点一下。
 *
 * 设计要点
 * ─────────────────────────────────────────────────────────────
 * 1. **默认拒绝**。超时、窗口关掉、宿主崩了、用户点错，一律解析成 deny。
 *    只有明确的「允许」才会放行 —— 这是这个插件的全部意义。
 * 2. **一次只问一件**。队列按到达顺序排队，前端永远只看到队首，
 *    避免连点误批（也避免用户以为批了 A 其实批了 B）。
 * 3. **会话授权按「会话 + 工具组」记**，默认 15 分钟，用户可以点
 *    「本会话都允许」换清净；关掉设置或重启即失效。
 * 4. `settle()` 幂等：超时/点击/中止三方竞争时只有第一个生效。
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'

import { stateDirOf } from './paths.mjs'
import { TOOL_GROUPS } from './settings.mjs'
import { GRADES, drawQuestion, effortOfGrade, markWrong, normalizeGrade, verify } from './quiz.mjs'
import { summarize } from './summary.mjs'
import { oneLine } from './summary.mjs'

/** 工具名 → 组 id（不在任何组里 ⇒ 'other'）。 */
export function groupOf(toolName) {
  for (const group of TOOL_GROUPS) {
    if (group.tools.includes(toolName)) return group.id
  }
  return 'other'
}

/** 组 id → 人话标签。 */
export function groupLabel(groupId) {
  return TOOL_GROUPS.find((group) => group.id === groupId)?.label ?? groupId
}

export function createQueue({ ctx, getSettings, log = () => {}, notifyNative, ledger = null }) {
  /** key → entry */
  const pending = new Map()
  /** `${sessionId}|${groupId}` → 到期时间戳 */
  const grants = new Map()
  /** 最近一次前端轮询时间（判断「有没有人在看界面」） */
  let lastPoll = 0
  /** 前端最近一次上报的可见性 */
  let visible = false

  const audit = (line) => {
    if (!getSettings()?.audit) return
    try {
      appendFileSync(join(stateDirOf(ctx), 'call.log'), `${new Date().toISOString()} ${line}\n`, 'utf8')
    } catch {
      /* 审计写不进去不能影响放行/拒绝 */
    }
  }

  const grantActive = (sessionId, groupId, settings) => {
    if (settings.sessionGrantSeconds <= 0) return false
    const at = grants.get(`${sessionId}|${groupId}`)
    if (at === undefined) return false
    if (at <= Date.now()) {
      grants.delete(`${sessionId}|${groupId}`)
      return false
    }
    return true
  }

  const addGrant = (sessionId, groupId, settings) => {
    if (settings.sessionGrantSeconds <= 0) return
    grants.set(`${sessionId}|${groupId}`, Date.now() + settings.sessionGrantSeconds * 1000)
  }

  /** 从 exec 里取「给用户看的元信息」。 */
  const metaFor = (exec) => {    const session = exec?.agent?.session
    const sessionId = session?.id ?? exec?.agent?.id ?? 'unknown'
    let title = ''
    try {
      title = String(session?.title ?? session?.projections?.title ?? '')
    } catch {
      title = ''
    }
    let workspace = ''
    try {
      const raw = session?.workspace ?? session?.cwd
      workspace = typeof raw === 'string' ? raw : String(raw?.path ?? raw?.root ?? '')
    } catch {
      workspace = ''
    }
    if (!workspace) workspace = process.cwd()
    return { sessionId, title: title || '未命名会话', workspace }
  }

  const settle = (entry, outcome) => {
    if (!entry || entry.settled) return false
    entry.settled = true
    entry.outcome = outcome
    try {
      entry.closeNative?.()
    } catch {
      /* 关不掉原生窗口也不能卡住 */
    }
    pending.delete(entry.key)
    entry.resolve(outcome)
    return true
  }
  const armNative = (entry) => {
    if (!entry || entry.settled || entry.arrived) return
    if (getSettings().native === 'never') return
    entry.arrived = true
    try {
      notifyNative?.(entry)
    } catch (error) {
      log(`原生弹窗失败：${error?.message ?? error}`)
      audit(`NATIVE-FAILED key=${entry.key} ${oneLine(String(error?.message ?? error), 120)}`)
    }
  }

  /**
   * 看门狗：兜住「前端在轮询、但根本没把浮层画出来」这种最坑的情况。
   *
   * 之前原生窗口的触发条件是「界面不可见」，判定依据是前端上报的 visibility。
   * 可前端只要还活着就一直在轮询、也一直报 visible=true —— 哪怕它的浮层模块
   * 压根没注册（热重载后就是这样）。结果宿主以为「有人正看着」，页面里却什么
   * 都没有，两条路同时失效，用户只能干等到超时。
   *
   * 现在改成看**前端有没有真的亮出这一条**：前端在 /poll 里回一个 `shown: key`，
   * 只有宿主确认「这一条已经在屏幕上画了」才算有人看。
   * 超过 GRACE_MS 还没画出来，就弹原生窗口。
   */
  const GRACE_MS = 3000
  let watchdog = null
  const stopWatchdog = () => {
    if (watchdog) {
      clearInterval(watchdog)
      watchdog = null
    }
  }
  const ensureWatchdog = () => {
    if (watchdog) return
    audit(`WATCHDOG-START pending=${pending.size}`)
    watchdog = setInterval(() => {
      if (pending.size === 0) {
        audit('WATCHDOG-STOP 队列空了')
        return stopWatchdog()
      }
      const entry = pending.values().next().value
      if (!entry || entry.settled) return
      if (entry.rendered || entry.arrived) {
        // 只在第一次从「没人画出来」变成「有人画了」时记一笔，避免刷屏
        if (!entry.announced) {
          entry.announced = true
          audit(`RENDERED key=${entry.key} polled=${lastPoll > 0 ? 'yes' : 'no'}`)
        }
        return
      }
      if (Date.now() - entry.createdAt < GRACE_MS) return
      audit(`NOT-RENDERED key=${entry.key} polled=${lastPoll > 0 ? 'yes' : 'no'} native=${getSettings().native}`)
      armNative(entry)
    }, 1500)
    watchdog.unref?.()
  }

  /** 切除一个 entry（超时 / 中止 / 用户点了）之后的收尾。 */
  const afterSettle = () => {
    if (pending.size === 0) stopWatchdog()
  }

  /** 把内部 entry 裁剪成可以过线的形状（不要把 arguments 原样送出去）。 */
  const publicEntry = (entry) => ({
    key: entry.key,
    kind: entry.kind,
    toolName: entry.toolName,
    groupId: entry.groupId,
    groupLabel: entry.groupLabel,
    title: entry.title,
    mono: entry.mono,
    hint: entry.hint,
    headline: entry.headline,
    reason: entry.reason,
    sessionId: entry.sessionId,
    sessionTitle: entry.sessionTitle,
    workspace: entry.workspace,
    createdAt: entry.createdAt,
    expiresAt: entry.expiresAt,
    timeoutSeconds: entry.timeoutSeconds,
    queued: pending.size,
    // ⚠️ 只给题目和编号，**绝不给答案**：答案留在宿主这一侧校验，
    //    否则浏览器 F12 一开、或者直接 curl /answer，这道题就白出了。
    quiz: entry.quiz
      ? {
          id: entry.quiz.id,
          text: entry.quiz.text,
          level: entry.quiz.level,
          // 这一档标出来的推理等级（纯展示：答题不会真的改模型的 reasoningEffort）
          effort: entry.quiz.effort ?? effortOfGrade(entry.quiz.level),
        }
      : null,
  })

  /**
   * 主入口：把一次「待确认」挂起，等人点。
   *
   * 两种来路：
   * · 工具调用（`tools/pre-execute` 传进来的 exec）
   * · 发消息（`agent/pre-step` 传进来的 subject，`kind === 'prompt'`）
   *
   * @returns {Promise<'allow'|'deny'|'timeout'|'cancelled'>}
   */
  const ask = (exec, reason) => {
    const settings = getSettings()
    const isPrompt = exec?.kind === 'prompt'
    const toolName = isPrompt ? String(exec?.toolName ?? '发送消息') : String(exec?.name ?? 'unknown')
    const groupId = isPrompt ? String(exec?.groupId ?? 'prompt') : groupOf(toolName)
    const meta = metaFor(exec)

    // ① 会话授权：这次不问
    if (grantActive(meta.sessionId, groupId, settings)) {
      audit(`GRANTED-BY-SESSION ${isPrompt ? 'prompt' : 'tool'} = ${toolName} session=${meta.sessionId} group=${groupId}`)
      return Promise.resolve('allow')
    }

    const summary = isPrompt
      ? {
          title: String(exec?.title ?? ''),
          mono: exec?.mono !== false,
          hint: String(exec?.hint ?? ''),
          headline: String(exec?.headline ?? ''),
        }
      : summarize(toolName, exec?.arguments)
    const key = randomUUID()
    const completion = Promise.withResolvers()

    /** @type {any} */
    const entry = {
      key,
      kind: isPrompt ? 'prompt' : 'tool',
      toolName,
      groupId,
      // 发消息这一档不显示分组标签：上面那个橙色胶囊已经写着「发送消息」了，
      // 再挂一个内部 id（prompt）只会让弹窗里冒出一个看不懂的英文单词。
      groupLabel: isPrompt ? '' : groupLabel(groupId),
      title: summary.title,
      mono: summary.mono,
      hint: summary.hint,
      headline: summary.headline,
      reason: String(reason ?? ''),
      sessionId: meta.sessionId,
      sessionTitle: meta.title,
      workspace: meta.workspace,
      createdAt: Date.now(),
      expiresAt: settings.timeoutSeconds > 0 ? Date.now() + settings.timeoutSeconds * 1000 : 0,
      timeoutSeconds: settings.timeoutSeconds,
      settled: false,
      outcome: null,
      resolve: completion.resolve,
      closeNative: null,
      arrived: false,
      /** 前端是否已经把这一条画在屏幕上（/poll 里回的 shown） */
      rendered: false,
      /**
       * 放行前要答的题。答案只在这里（宿主内存 + 题库文件），
       * 前端只拿得到 `{id, text}`，见 publicEntry。
       */
      quiz: null,
      /**
       * 年级阶梯：宿主下发给两个界面（页面浮层、原生窗口）渲染难度选择器。
       * 难度纯粹是「题有多难做」，`effort` 只是标在每档后面的推理等级（展示用）。
       */
      grades: GRADES.map((grade) => ({
        id: grade.id,
        label: grade.label,
        detail: grade.detail,
        effort: grade.effort,
      })),
    }
    // 出题：只有在「这道题答对了才可能放行」的场合才出。
    // 关掉 quiz 或非高峰放行时不出题 —— 别让用户白算。
    if (settings.quiz?.enabled) {
      try {
        entry.quiz = drawQuestion(ctx, settings)
      } catch (error) {
        log(`抽题失败：${error?.message ?? error}`)
        entry.quiz = null
      }
    }
    pending.set(key, entry)
    const verb = isPrompt ? 'prompt' : 'tool'
    audit(`ASK ${verb}=${toolName} session=${meta.sessionId} group=${groupId} key=${key} cmd=${oneLine(summary.headline || summary.title, 90)}${entry.quiz ? ` quiz=${entry.quiz.id}` : ''}`)
    ensureWatchdog()

    // ② 超时 ⇒ 拒绝（默认安全）
    // ⚠️ 不要 unref：这个定时器就是「等用户」这件事本身。unref 掉之后，
    //    一旦它成了事件循环里唯一还活着的东西，进程会直接退出，超时永不触发。
    let timer = null
    if (settings.timeoutSeconds > 0) {
      timer = setTimeout(() => {
        if (settle(entry, 'timeout')) audit(`TIMEOUT ${verb}=${toolName} key=${key}`)
      }, settings.timeoutSeconds * 1000)
    }

    // ③ 会话被中止（用户点停止 / 连接断了）⇒ 取消
    try {
      exec?.signal?.addEventListener?.(
        'abort',
        () => {
          if (settle(entry, 'cancelled')) audit(`ABORTED ${verb}=${toolName} key=${key}`)
        },
        { once: true },
      )
    } catch {
      /* 没有 signal 就算了 */
    }

    // ④ 没人看界面就弹原生窗口（延迟一点点，给前端一次轮询的机会）
    if (settings.native === 'always') {
      entry.nativeTimer = setTimeout(() => armNative(entry), 0)
    } else if (settings.native === 'auto') {
      entry.nativeTimer = setTimeout(() => {
        // 界面看不见，或者前端连一次都没来问 —— 认定没人看着，弹原生窗口
        if (!entry.rendered && (!visible || Date.now() - lastPoll > 2500)) armNative(entry)
      }, 2600)
      entry.nativeTimer.unref?.()
    }
    return completion.promise.finally(() => {
      if (timer) clearTimeout(timer)
      if (entry.nativeTimer) clearTimeout(entry.nativeTimer)
      entry.closeNative = null
      afterSettle()
    })
  }

  /**
   * 换一道题 —— 用户可以当场选一档年级。
   *
   * 只在还没 settle 的 entry 上生效；换题不影响「有没有放行」，纯粹是重新出题。
   * 选哪一档只决定题有多难做，没有别的后果。
   *
   * @param {string} key   entry 的 key
   * @param {string} level 年级 id（非法值会被 normalizeGrade 兜到默认档）
   * @returns {{ok: boolean, quiz?: object|null, error?: string}}
   */
  const requiz = (key, level) => {
    const entry = pending.get(String(key ?? ''))
    if (!entry) return { ok: false, error: '这一条已经处理过或已过期' }
    if (entry.settled) return { ok: false, error: '这一条已经处理过或已过期' }
    const settings = getSettings()
    if (!settings.quiz?.enabled) return { ok: false, error: '答题功能没开' }
    const grade = normalizeGrade(level)
    let next = null
    try {
      next = drawQuestion(ctx, settings, { level: grade, excludeId: entry.quiz?.id ?? '' })
    } catch (error) {
      log(`换难度失败：${error?.message ?? error}`)
      return { ok: false, error: '抽题失败' }
    }
    if (!next) return { ok: false, error: '题库里这一档没有题' }
    entry.quiz = next
    // 前端「这一条我画了」的记录要清掉：换题后要重新认一次，
    // 否则换了题却还在等原生窗口的旧题，两边对不上。
    entry.rendered = false
    audit(`REQUIZ key=${key.slice(0, 8)} grade=${grade} effort=${next.effort ?? '-'} quiz=${next.id}`)
    return {
      ok: true,
      quiz: { id: next.id, text: next.text, level: next.level, effort: next.effort ?? effortOfGrade(next.level) },
    }
  }

  /**
   * 前端轮询：报告可见性 + 报告「这一条我已经画出来了」，取队首。
   * @param {{visible?: boolean, shown?: string}} body
   */
  const poll = (body) => {
    if (lastPoll === 0) audit(`FIRST-POLL visible=${body?.visible} shown=${body?.shown ?? ''}`)
    lastPoll = Date.now()
    if (typeof body?.visible === 'boolean') {
      if (body.visible !== visible) audit(`VISIBLE-CHANGE ${visible} → ${body.visible}`)
      visible = body.visible
    }

    // 前端说「这一条我画了」——只有真的在队列里才认，避免前端版本不匹配时误判
    const shown = typeof body?.shown === 'string' ? body.shown : ''
    if (shown) {
      const entry = pending.get(shown)
      if (entry && !entry.settled && !entry.rendered) {
        entry.rendered = true
        audit(`SHOWN key=${shown.slice(0, 8)} 前端声称已画出`)
      }
    }

    const entry = pending.values().next().value
    if (!entry) return { pending: null, queued: 0, rendered: false }
    if (!entry.settled && !entry.rendered) {
      // ① 「界面看不见」是最确凿的信号 —— 不用等宽限期，立刻弹原生窗口
      if (body?.visible === false) armNative(entry)
      // ② 前端在轮询却始终没画出浮层（模块没加载、render 抛错）⇒ 过了宽限期也上原生
      else if (Date.now() - entry.createdAt > GRACE_MS) armNative(entry)
    }
    return { pending: publicEntry(entry), queued: pending.size, rendered: entry.rendered === true }
  }

  /**
   * 用户点击。
   *
   * 「允许」必须带对答案：`quizId` 是这一条题目的 id（前端从 /poll 拿到），
   * `quizAnswer` 是用户敲进去的数字。校验放在这儿而不是前端，是因为
   * 前端是可以被绕过的（F12、curl /answer）—— 校验必须落在唯一放行的地方。
   *
   * @param {string} key
   * @param {'allow'|'deny'|'grant'} outcome
   * @param {{quizId?: string, quizAnswer?: string}} [proof]
   */
  const answer = (key, outcome, proof = {}) => {
    const entry = pending.get(String(key ?? ''))
    if (!entry) return { ok: false, error: '这一条已经处理过或已过期' }
    const settings = getSettings()
    const verb = entry.kind === 'prompt' ? 'prompt' : 'tool'

    // 放行（含「本会话都允许」）都要先过题；拒绝永远不需要 —— 拒绝本身就是安全的。
    if (outcome === 'allow' || outcome === 'grant') {
      if (entry.quiz) {
        const quizId = String(proof?.quizId ?? '')
        const passed = quizId === entry.quiz.id && verify(ctx, settings, quizId, proof?.quizAnswer)
        if (!passed) {
          // 答错：不放行、也不作废，换一道新题继续等（错一次不算否决）
          if (quizId === entry.quiz.id) markWrong(quizId)
          let next = null
          try {
            // 答错只换题面、不换难度 —— 必须把当前这道题自己的 level 传回去。
            // 不传的话 drawQuestion 会回落到 settings.quiz.difficulty，
            // 用户刚在答题界面上换的档就白换了，直接掉回默认档（踩过一次）。
            next = drawQuestion(ctx, settings, {
              level: entry.quiz.level,
              excludeId: entry.quiz.id,
            })
          } catch (error) {
            log(`换题失败：${error?.message ?? error}`)
          }
          if (next) entry.quiz = next
          audit(`QUIZ-WRONG ${verb}=${entry.toolName} session=${entry.sessionId} key=${entry.key} level=${entry.quiz?.level ?? ''}`)
          return {
            ok: false,
            error: '答案不对，换一道再试（这次没有放行）',
            quiz: entry.quiz
              ? {
                  id: entry.quiz.id,
                  text: entry.quiz.text,
                  level: entry.quiz.level,
                  effort: entry.quiz.effort ?? effortOfGrade(entry.quiz.level),
                }
              : null,
          }
        }
      }
    }

    if (outcome === 'grant') {
      addGrant(entry.sessionId, entry.groupId, settings)
      audit(`ALLOW-SESSION ${verb}=${entry.toolName} session=${entry.sessionId} group=${entry.groupId}`)
      settle(entry, 'allow')
      return { ok: true, outcome: 'allow' }
    }
    if (outcome !== 'allow' && outcome !== 'deny') return { ok: false, error: `不认识的动作：${outcome}` }
    if (outcome === 'allow' && entry.quiz) {
      // 答对了哪一档，这一轮就按那一档对应的推理等级来想。
      // 只有「真的答对了」才记账 —— 靠 grant（本会话都允许）绕过的没有题，
      // 也就维持上一次的水平，不能凭空升档。
      const noted = ledger?.note(entry.quiz.level, entry.sessionId)
      if (noted) {
        audit(`EFFORT ${noted.previous?.effort ?? '-'} → ${noted.effort} grade=${noted.grade} session=${entry.sessionId}`)
      }
    }
    settle(entry, outcome)
    audit(`${outcome === 'allow' ? 'ALLOW' : 'DENY'} ${verb}=${entry.toolName} session=${entry.sessionId} key=${entry.key}`)
    return { ok: true, outcome }
  }

  /** 原生窗口给出结论（exit code → 动作）。原生窗口里也答题，答案在这里校验。 */
  const answerByEntry = (entry, outcome, proof) => answer(entry?.key, outcome, proof ?? {})

  const clear = () => {
    for (const entry of [...pending.values()]) settle(entry, 'cancelled')
    grants.clear()
  }

  return {
    ask,
    poll,
    requiz,
    /**
     * 立刻（重新）弹一次原生窗口。
     *
     * 正常路径是看门狗 / /poll 去调；但「用户刚在原生窗口里换了难度」这种场合
     * 他正盯着屏幕等下一题，走 600ms 一轮的轮询没必要，直接叫。
     */
    armNative,
    answer,
    answerByEntry,
    clear,
    size: () => pending.size,
    grants: () => grants.size,
    audit,
    attachNative: (entry, close) => {
      if (entry?.settled) {
        try {
          close?.()
        } catch {
          /* 已经处理完了，直接关 */
        }
        return
      }
      entry.closeNative = close
    },
    /** 供 settings 面板展示：稍等，哪些工具会被拦。 */
    snapshot: () => ({ pending: pending.size, grants: grants.size, lastPoll }),
  }
}
