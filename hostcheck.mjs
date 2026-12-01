/**
 * 宿主半端自检：把 index.js 的 apply() 在假 cordis 环境里跑一遍，
 * 直接验证「拦不拦、拦完怎么回话」这条主链。
 *
 *   node hostcheck.mjs
 *
 * 这是 selfcheck.mjs 的补充 —— 那边测 lib/，这边测 index.js 本身。
 * 单独一个文件，是因为它需要伪造一个足够像 cordis 的 ctx。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { writeSync } from 'node:fs'

const HERE = dirname(fileURLToPath(import.meta.url))

let pass = 0
let fail = 0
const failures = []

/** 同步写 stderr：卡在哪一步要能立刻看见，而不是等进程结束。 */
let stageName = '启动'
function stage(name) {
  stageName = name
  try {
    writeSync(2, `[stage] ${name}\n`)
  } catch {
    /* ignore */
  }
}

// 兜底：不管卡在哪儿，10 秒后把当前阶段吐出来
const watchdog = setTimeout(() => {
  try {
    writeSync(2, `[stage] 卡在：${stageName}（已过 ${Date.now() - startedAt}ms）\n`)
  } catch {
    /* ignore */
  }
  process.exit(2)
}, 10_000)
watchdog.unref?.()
const startedAt = Date.now()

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

const sandboxHome = mkdtempSync(join(tmpdir(), 'call-confirm-host-'))
process.env.DSH_HOME = sandboxHome

const mod = await import(pathToFileURL(join(HERE, 'index.js')).href)

const { NAMESPACE } = await import(pathToFileURL(join(HERE, 'lib/settings.mjs')).href)
const { saveSettings, loadSettings, DEFAULTS, normalize } = await import(
  pathToFileURL(join(HERE, 'lib/settings.mjs')).href
)
const { isPeak } = await import(pathToFileURL(join(HERE, 'lib/peak.mjs')).href)

/** 假 ctx：只需要 dshHomePath。 */
const fakeHome = { get: () => (ns) => join(sandboxHome, ns) }

/**
 * 「不分时段，每次都问」。
 * 默认设置是「只在高峰时段问」，而自检多半在晚上跑 —— 不显式关掉时段闸门，
 * 下面所有拦截用例都会直接放行。peak.enabled = false 正是「回到每次都问」。
 *
 * 答题默认也是开着的。这一节测的是闸门本身（拦不拦、放不放），
 * 跟答题无关，统一关掉；答题另有专门用例（⑰⑱）单独打开来测。
 */
const ALWAYS = {
  ...DEFAULTS,
  peak: { ...DEFAULTS.peak, enabled: false },
  quiz: { ...DEFAULTS.quiz, enabled: false },
}

eq('index.js 导出 name', mod.name, NAMESPACE)
ok('index.js 导出 apply', typeof mod.apply === 'function')
eq('不硬性 inject（缺服务也要能激活）', mod.inject, [])

/** 造一个够像 cordis 的 ctx：记录 handlers / effects / 注册的路由。 */
function makeCtx() {
  const handlers = new Map()
  const effects = []
  const routes = []
  const logs = []

  const ctx = {
    on(event, fn, opts) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push({ fn, opts })
      return () => {}
    },
    effect(factory, label) {
      effects.push({ label, dispose: factory() })
      return () => {}
    },
    get(name) {
      if (name === 'connection') {
        return { fetch: { register: (spec) => (routes.push(spec), () => {}) } }
      }
      if (name === 'dshHomePath') return (ns) => join(sandboxHome, ns)
      // 推理等级闸门会问宿主「这个模型支持哪几档」，返回一份宽松清单
      if (name === 'llm') {
        return {
          resolveModelInfo: async (provider, model) => ({
            provider,
            id: model,
            name: model,
            reasoning: { efforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'].map((id) => ({ id, name: id })) },
          }),
        }
      }
      return undefined
    },
    logger: { info: (line) => logs.push(line) },
    handlers,
    effects,
    routes,
    logs,
  }
  return ctx
}

/** 取拦截器。 */
function gateOf(ctx) {
  const list = ctx.handlers.get('tools/pre-execute') ?? []
  return list[0]?.fn
}

/** 取发消息闸门。 */
function promptGateOf(ctx) {
  const list = ctx.handlers.get('agent/pre-step') ?? []
  return list[0]?.fn
}

/** 造一个 agent/pre-step 的 payload。 */
function makePromptPayload(text = '帮我看一下这个', { id = null } = {}) {
  const putBack = []
  const agent = {
    id: 'agent-x',
    inbox: { prepend: (target, message) => putBack.push({ target, message }) },
    session: { id: id ?? `s-${Math.random().toString(36).slice(2, 8)}`, title: 'T', workspace: 'C:\\ws' },
  }
  const messages = [{ id: `m-${Math.random().toString(36).slice(2, 8)}`, source: { kind: 'user' }, content: text }]
  return { payload: { agent, messages, turn: 1, step: 1, signal: new AbortController().signal }, putBack }
}

/** 造调用。 */
function makeExec({ name = 'pwsh', args = { command: 'echo hi' } } = {}) {
  const controller = new AbortController()
  return {
    name,
    arguments: args,
    signal: controller.signal,
    controller,
    parent: undefined,
    agent: { id: 'agent-x', session: { id: `s-${Math.random().toString(36).slice(2, 8)}`, title: 'T', workspace: 'C:\\ws' } },
  }
}

/** 从 poll 里取出 pending（走注册好的路由，确保桥本身也是通的）。 */
async function pollOf(ctx, body = { visible: true }) {
  const spec = ctx.routes.find((r) => r.path === '/api/call-confirm/poll')
  const response = await spec.fetch(
    new Request('http://127.0.0.1/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  )
  return response.json()
}

async function answerOf(ctx, key, outcome, proof = null) {
  const spec = ctx.routes.find((r) => r.path === '/api/call-confirm/answer')
  const response = await spec.fetch(
    new Request('http://127.0.0.1/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key, outcome, ...(proof ? { quizId: proof.quizId, quizAnswer: proof.quizAnswer } : {}) }),
    }),
  )
  return response.json()
}

/** 给每个 await 加个上限：测试挂住要立刻失败，而不是干等默认的 120 秒超时。 */
function within(promise, ms = 3000, label = '操作') {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} 超过 ${ms}ms 没结束`)), ms).unref?.()),
  ])
}

/** 在后台挂一个调用，等前端把它变成 pending。 */
async function settleNext(ctx, outcome) {
  const data = await within(pollOf(ctx), 3000, 'poll')
  if (!data.pending) return null
  await within(answerOf(ctx, data.pending.key, outcome), 3000, 'answer')
  return data.pending
}

/** 题库里查一道题的正确答案（只有测试能这么干，前端拿不到）。 */
async function answerFor(ctx, questionId) {
  const spec = ctx.routes.find((r) => r.path === '/api/call-confirm/quiz/stats')
  await spec.fetch(new Request('http://127.0.0.1/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }))
  const { loadBank } = await import(pathToFileURL(join(HERE, 'lib/quiz.mjs')).href)
  const { loadSettings } = await import(pathToFileURL(join(HERE, 'lib/settings.mjs')).href)
  const settings = loadSettings(fakeHome)
  return loadBank(fakeHome, settings).questions.find((q) => q.id === questionId)?.answer
}

// ── 安装 ──────────────────────────────────────────────────────────────
{
  saveSettings(fakeHome, ALWAYS)
  const ctx = makeCtx()
  let applyError = null
  try {
    mod.apply(ctx)
  } catch (error) {
    applyError = error
  }
  ok('apply 不抛错', applyError === null, applyError?.message)

  ok('挂了 tools/pre-execute', (ctx.handlers.get('tools/pre-execute') ?? []).length === 1)
  const entry = (ctx.handlers.get('tools/pre-execute') ?? [])[0]
  eq('用 prepend 抢在最前面', entry?.opts?.prepend, true)
  ok('挂了 agent/pre-step', (ctx.handlers.get('agent/pre-step') ?? []).length === 1)
  eq('发消息闸门也用 prepend', (ctx.handlers.get('agent/pre-step') ?? [])[0]?.opts?.prepend, true)
  ok('注册了接口路由', ctx.routes.length === 9, `实际 ${ctx.routes.length}`)
  ok('挂了 agent/request（答题难度决定推理等级）', (ctx.handlers.get('agent/request') ?? []).length === 1, `实际 ${(ctx.handlers.get('agent/request') ?? []).length}`)
  ok('挂了清理 effect', ctx.effects.length >= 1)
  ok('启动时打了日志', ctx.logs.some((line) => line.includes('已启用')), ctx.logs.join(' | '))

  // 清理掉这次装的，后面每个用例重新装
  for (const item of ctx.effects) item.dispose?.()
}

// ── 拦不拦 ────────────────────────────────────────────────────────────
{
  // ① 允许：gate 调 next()，下游说了算
  {
    stage('① 允许')
    const ctx = makeCtx()
    const gate = (mod.apply(ctx), gateOf(ctx))
    let nextCalled = false
    // ⚠️ 先拿到 promise 再去点，别写成 await gate(...) —— 那样测试自己就把自己锁死了
    const promise = gate(makeExec(), () => {
      nextCalled = true
      return { kind: 'allow' }
    })
    await new Promise((r) => setTimeout(r, 30))
    // gate 会先挂住等人点；没点之前不该到 next
    ok('有人点之前不往下走', nextCalled === false, `next 被调了 ${nextCalled}`)
    await settleNext(ctx, 'allow')
    const decision = await within(promise, 3000, '允许后返回')
    ok('允许之后继续往下走', nextCalled === true)
    eq('允许时把下游的决定原样传回', decision?.kind, 'allow')
    for (const item of ctx.effects) item.dispose?.()
  }

  // ② 拒绝：不调 next，返回 deny + 理由
  {
    const ctx = makeCtx()
    const gate = (mod.apply(ctx), gateOf(ctx))
    let nextCalled = false
    const promise = gate(makeExec(), () => {
      nextCalled = true
      return { kind: 'allow' }
    })
    const pending = await settleNext(ctx, 'deny')
    ok('待确认里带上了工具名', pending?.toolName === 'pwsh', pending?.toolName)
    ok('待确认里带上了命令原文', pending?.headline === 'echo hi', pending?.headline)
    const decision = await promise
    eq('拒绝时返回 deny', decision?.kind, 'deny')
    ok('拒绝时不往下走', nextCalled === false)
    ok('拒绝理由里说了「拒绝」', String(decision?.reason).includes('拒绝了'), decision?.reason)
    ok('拒绝理由告诉模型不要重试', String(decision?.reason).includes('不要'), decision?.reason)
    eq('拒绝时带上 info', decision?.info?.plugin, NAMESPACE)
    for (const item of ctx.effects) item.dispose?.()
  }

  // ③ 不在名单里的工具：直接放行，不弹窗
  {
    const ctx = makeCtx()
    const gate = (mod.apply(ctx), gateOf(ctx))
    let nextCalled = false
    const decision = await gate(makeExec({ name: 'read', args: { file_path: 'C:\\a.txt' } }), () => {
      nextCalled = true
      return { kind: 'allow' }
    })
    ok('read 不被拦', nextCalled === true)
    eq('read 直接放行', decision?.kind, 'allow')
    const pool = await pollOf(ctx)
    eq('read 不产生待确认', pool.pending, null)
    for (const item of ctx.effects) item.dispose?.()
  }

  // ④ 没有 agent 的调用：放行
  {
    const ctx = makeCtx()
    const gate = (mod.apply(ctx), gateOf(ctx))
    let nextCalled = false
    const exec = makeExec()
    delete exec.agent
    await gate(exec, () => {
      nextCalled = true
      return { kind: 'allow' }
    })
    ok('没有会话的调用放行', nextCalled === true)
    for (const item of ctx.effects) item.dispose?.()
  }

  // ⑤ run_code 子派发：放行（外层已经问过）
  {
    const ctx = makeCtx()
    const gate = (mod.apply(ctx), gateOf(ctx))
    let nextCalled = false
    const exec = makeExec({ name: 'pwsh' })
    exec.parent = 'token-of-run-code'
    await gate(exec, () => {
      nextCalled = true
      return { kind: 'allow' }
    })
    ok('run_code 的子派发放行', nextCalled === true)
    for (const item of ctx.effects) item.dispose?.()
  }

  // ⑥ 总开关关掉：什么都不拦
  {
    const ctx = makeCtx()
    saveSettings(fakeHome, { ...ALWAYS, enabled: false })
    const gate = (mod.apply(ctx), gateOf(ctx))
    let nextCalled = false
    await gate(makeExec(), () => {
      nextCalled = true
      return { kind: 'allow' }
    })
    ok('总开关关掉后放行', nextCalled === true)
    saveSettings(fakeHome, ALWAYS)
    for (const item of ctx.effects) item.dispose?.()
  }

  // ⑦ 超时：按拒绝处理
  {
    const ctx = makeCtx()
    saveSettings(fakeHome, { ...ALWAYS, timeoutSeconds: 1 })
    const gate = (mod.apply(ctx), gateOf(ctx))
    const decision = await gate(makeExec(), () => ({ kind: 'allow' }))
    eq('超时按拒绝', decision?.kind, 'deny')
    ok('超时理由里解释了原因', String(decision?.reason).includes('确认'), decision?.reason)
    saveSettings(fakeHome, ALWAYS)
    for (const item of ctx.effects) item.dispose?.()
  }

  // ⑧ 中止：按拒绝处理
  {
    const ctx = makeCtx()
    const gate = (mod.apply(ctx), gateOf(ctx))
    const exec = makeExec()
    const promise = gate(exec, () => ({ kind: 'allow' }))
    await pollOf(ctx)
    exec.controller.abort()
    const decision = await promise
    eq('中止按拒绝', decision?.kind, 'deny')
    for (const item of ctx.effects) item.dispose?.()
  }

  // ⑨ 会话授权：点「本会话都允许」之后同组不再问
  {
    const ctx = makeCtx()
    saveSettings(fakeHome, normalize({ ...ALWAYS, sessionGrantSeconds: 60 }))
    const gate = (mod.apply(ctx), gateOf(ctx))
    const first = makeExec()
    const sessionId = first.agent.session.id
    const promise = gate(first, () => ({ kind: 'allow' }))
    await settleNext(ctx, 'grant')
    eq('授权后第一次放行', (await promise)?.kind, 'allow')

    let nextCalled = false
    const second = makeExec()
    second.agent.session.id = sessionId
    await gate(second, () => {
      nextCalled = true
      return { kind: 'allow' }
    })
    ok('同会话同组第二次直接放行', nextCalled === true)
    saveSettings(fakeHome, ALWAYS)
    for (const item of ctx.effects) item.dispose?.()
  }

  // ⑩ 插件内部出错：按拒绝处理（不能悄悄放行）
  {
    const ctx = makeCtx()
    // 让「取参数摘要」这一步炸掉，逼出错路径。
    // ⚠️ 不能只让取设置炸：那样在挂住之前就返回了，测的不是真正的出错分支。
    // 这里让 exec.arguments 的取值抛错 —— 它发生在 ask() 里、已经进了 gate 的 try 里。
    const poisoned = makeExec()
    Object.defineProperty(poisoned, 'arguments', {
      get() {
        throw new Error('boom')
      },
    })
    const gate = (mod.apply(ctx), gateOf(ctx))
    const decision = await within(gate(poisoned, () => ({ kind: 'allow' })), 3000, '出错分支')
    eq('出错时返回 deny', decision?.kind, 'deny')
    ok('出错理由点明了是插件问题', String(decision?.reason).includes('出错'), decision?.reason)
    saveSettings(fakeHome, ALWAYS)
    for (const item of ctx.effects) item.dispose?.()
  }
}

// ── 发消息闸门（agent/pre-step） ───────────────────────────────────────
{
  // ⑪ 允许：消息放行给下游
  {
    stage('⑪ 发消息允许')
    saveSettings(fakeHome, ALWAYS)
    const ctx = makeCtx()
    mod.apply(ctx)
    const gate = promptGateOf(ctx)
    const { payload, putBack } = makePromptPayload('写个脚本')
    let nextCalled = false
    const promise = gate(payload, async () => {
      nextCalled = true
      return { kind: 'enter', messages: payload.messages }
    })
    await new Promise((r) => setTimeout(r, 30))
    const pending = await settleNext(ctx, 'allow')
    ok('发消息时确实挂出了 pending', pending !== null)
    eq('pending 标着 prompt 类型', pending?.kind, 'prompt')
    eq('pending 工具名是「发送消息」', pending?.toolName, '发送消息')
    ok('pending 带上了消息正文', String(pending?.title).includes('写个脚本'), pending?.title)
    const decision = await within(promise, 3000, '发消息允许')
    ok('允许后调用了下游', nextCalled === true)
    eq('允许后照常 enter', decision?.kind, 'enter')
    eq('允许后不回填', putBack.length, 0)
    for (const item of ctx.effects) item.dispose?.()
  }

  // ⑫ 拒绝：reject + 消息放回 next-step
  {
    stage('⑫ 发消息拒绝')
    saveSettings(fakeHome, ALWAYS)
    const ctx = makeCtx()
    mod.apply(ctx)
    const gate = promptGateOf(ctx)
    const { payload, putBack } = makePromptPayload('删掉这个目录')
    const promise = gate(payload, async () => ({ kind: 'enter', messages: payload.messages }))
    await new Promise((r) => setTimeout(r, 30))
    await settleNext(ctx, 'deny')
    const decision = await within(promise, 3000, '发消息拒绝')
    eq('拒绝时 reject', decision?.kind, 'reject')
    eq('拒绝时消息被放回', putBack.length, 1)
    eq('放回目标是 next-step', putBack[0]?.target, 'next-step')
    eq('放回的是原消息', putBack[0]?.message?.content, '删掉这个目录')
    for (const item of ctx.effects) item.dispose?.()
  }

  // ⑬ scope = prompt 时，工具完全不再过问
  {
    stage('⑬ scope=prompt 放行工具')
    saveSettings(fakeHome, normalize({ ...ALWAYS, scope: 'prompt' }))
    const ctx = makeCtx()
    mod.apply(ctx)
    const gate = gateOf(ctx)
    let nextCalled = false
    const decision = await within(
      gate(makeExec(), () => {
        nextCalled = true
        return { kind: 'allow' }
      }),
      3000,
      'scope=prompt 工具',
    )
    ok('scope=prompt 时工具直接放行', nextCalled === true)
    eq('scope=prompt 时工具返回 allow', decision?.kind, 'allow')
    for (const item of ctx.effects) item.dispose?.()
  }

  // ⑭ scope = tools 时，发消息完全不再过问
  {
    stage('⑭ scope=tools 放行消息')
    saveSettings(fakeHome, normalize({ ...ALWAYS, scope: 'tools' }))
    const ctx = makeCtx()
    mod.apply(ctx)
    const gate = promptGateOf(ctx)
    const { payload, putBack } = makePromptPayload('随便聊聊')
    let nextCalled = false
    const decision = await within(
      gate(payload, async () => {
        nextCalled = true
        return { kind: 'enter', messages: payload.messages }
      }),
      3000,
      'scope=tools 消息',
    )
    ok('scope=tools 时消息直接放行', nextCalled === true)
    eq('scope=tools 时消息返回 enter', decision?.kind, 'enter')
    eq('scope=tools 时消息不回填', putBack.length, 0)
    for (const item of ctx.effects) item.dispose?.()
  }

  // ⑮ 非高峰时段：发消息也不问
  {
    stage('⑮ 非高峰放行消息')
    const ctx = makeCtx()
    mod.apply(ctx)
    const gate = promptGateOf(ctx)
    // 时段列表为空 ⇒ 永远不在高峰 ⇒ 一律放行
    saveSettings(fakeHome, normalize({ ...ALWAYS, peak: { ...ALWAYS.peak, enabled: true, windows: [] } }))
    const { payload, putBack } = makePromptPayload('非高峰测试')
    let nextCalled = false
    const decision = await within(
      gate(payload, async () => {
        nextCalled = true
        return { kind: 'enter', messages: payload.messages }
      }),
      3000,
      '非高峰消息',
    )
    ok('非高峰时消息直接放行', nextCalled === true)
    eq('非高峰时消息返回 enter', decision?.kind, 'enter')
    eq('非高峰时消息不回填', putBack.length, 0)
    saveSettings(fakeHome, ALWAYS)
    for (const item of ctx.effects) item.dispose?.()
  }

  // ⑯ 总开关关掉：发消息也不问
  {
    stage('⑯ 总开关关掉')
    saveSettings(fakeHome, normalize({ ...ALWAYS, enabled: false }))
    const ctx = makeCtx()
    mod.apply(ctx)
    const gate = promptGateOf(ctx)
    const { payload } = makePromptPayload('关掉之后')
    let nextCalled = false
    await within(
      gate(payload, async () => {
        nextCalled = true
        return { kind: 'enter', messages: payload.messages }
      }),
      3000,
      '总开关关',
    )
    ok('总开关关掉后消息放行', nextCalled === true)
    saveSettings(fakeHome, ALWAYS)
    for (const item of ctx.effects) item.dispose?.()
  }

  // ⑰ 答题：答错不放行、换新题、答对了才放行
  {
    stage('⑰ 答题')
    saveSettings(fakeHome, normalize({ ...ALWAYS, quiz: { ...ALWAYS.quiz, enabled: true, difficulty: 'j2' } }))
    const ctx = makeCtx()
    mod.apply(ctx)
    const gate = promptGateOf(ctx)
    const { payload, putBack } = makePromptPayload('答题测试')
    const promise = gate(payload, async () => ({ kind: 'enter', messages: payload.messages }))
    await new Promise((r) => setTimeout(r, 30))

    const head = await within(pollOf(ctx), 3000, 'poll')
    ok('待确认里带了题面', head.pending?.quiz !== null, JSON.stringify(head.pending?.quiz))
    ok('题面上没带答案', head.pending?.quiz?.answer === undefined)
    // 题目难度后面要标出对应的推理等级（只是标注，不改模型参数）
    eq('题面上标了推理等级', head.pending?.quiz?.effort, 'off')
    const firstId = head.pending.quiz.id

    const wrong = await within(answerOf(ctx, head.pending.key, 'allow', { quizId: firstId, quizAnswer: 'nope' }), 3000, 'answer')
    eq('答错不放行', wrong.ok, false)
    ok('答错换了一道新题', wrong.quiz && wrong.quiz.id !== firstId, JSON.stringify(wrong.quiz))
    ok('答错之后消息还没往下走', putBack.length === 0)

    const fresh = await within(pollOf(ctx), 3000, 'poll')
    eq('队列里还是同一件', fresh.pending?.key, head.pending.key)
    eq('待确认里的题也换了', fresh.pending?.quiz?.id, wrong.quiz.id)

    const answer = await answerFor(ctx, wrong.quiz.id)
    ok('题库里查得到答案', typeof answer === 'string' && answer !== '', String(answer))
    const right = await within(
      answerOf(ctx, head.pending.key, 'allow', { quizId: wrong.quiz.id, quizAnswer: answer }),
      3000,
      'answer',
    )
    eq('答对了才放行', right.ok, true)
    const decision = await within(promise, 3000, '答对后返回')
    eq('答对之后消息往下走', decision?.kind, 'enter')
    eq('答对之后不回填', putBack.length, 0)
    saveSettings(fakeHome, ALWAYS)
    for (const item of ctx.effects) item.dispose?.()
  }

  // ⑱ 答题：拒绝不用算
  {
    stage('⑱ 拒绝不用算')
    saveSettings(fakeHome, normalize({ ...ALWAYS, quiz: { ...ALWAYS.quiz, enabled: true } }))
    const ctx = makeCtx()
    mod.apply(ctx)
    const gate = promptGateOf(ctx)
    const { payload, putBack } = makePromptPayload('不想跑')
    const promise = gate(payload, async () => ({ kind: 'enter', messages: payload.messages }))
    await new Promise((r) => setTimeout(r, 30))
    const head = await within(pollOf(ctx), 3000, 'poll')
    ok('这条也带了题', head.pending?.quiz !== null)
    const denied = await within(answerOf(ctx, head.pending.key, 'deny'), 3000, 'answer')
    eq('不答题也能拒绝', denied.ok, true)
    const decision = await within(promise, 3000, '拒绝后返回')
    eq('拒绝时 reject', decision?.kind, 'reject')
    eq('拒绝时消息被放回', putBack.length, 1)
    saveSettings(fakeHome, ALWAYS)
    for (const item of ctx.effects) item.dispose?.()
  }

  // ⑲ 答题难度 → 模型的推理等级（这次是真改，不是标注）
  {
    stage('⑲ 难度决定推理等级')
    // 账本按会话累积，上一轮留下的记录会让这一轮的起点变高
    try {
      rmSync(join(sandboxHome, 'call-confirm', 'effort.json'), { force: true })
    } catch {
      /* 没有更好 */
    }
    saveSettings(fakeHome, normalize({ ...ALWAYS, quiz: { ...ALWAYS.quiz, enabled: true, difficulty: 'j2' } }))
    const ctx = makeCtx()
    mod.apply(ctx)

    const requestGate = (ctx.handlers.get('agent/request') ?? [])[0]?.fn
    ok('挂了 agent/request', typeof requestGate === 'function')

    // 还没答过题：闸门不该插手，宿主想用哪档就用哪档
    const sessionId = 's-effort-test'
    const agent = { id: 'agent-effort', session: { id: sessionId } }
    const seed = { provider: 'p', model: 'm', reasoningEffort: 'max' }
    const untouched = await requestGate({ agent, turn: 1, step: 1 }, async () => ({ ...seed }))
    eq('没答过题就不插手', untouched.reasoningEffort, 'max')

    // 答对初中二年级的题 → 这一轮按 off 想
    const gate = promptGateOf(ctx)
    const { payload } = makePromptPayload('推理等级测试', { id: sessionId })
    const promise = gate(payload, async () => ({ kind: 'enter', messages: payload.messages }))
    await new Promise((r) => setTimeout(r, 30))
    const head = await within(pollOf(ctx), 3000, 'poll')
    eq('出的是设置里那一档的题', head.pending?.quiz?.level, 'j2')
    const answer = await answerFor(ctx, head.pending.quiz.id)
    const right = await within(
      answerOf(ctx, head.pending.key, 'allow', { quizId: head.pending.quiz.id, quizAnswer: answer }),
      3000,
      'answer',
    )
    eq('答对了', right.ok, true)
    await within(promise, 3000, '答对后返回')

    const lowered = await requestGate({ agent, turn: 2, step: 1 }, async () => ({ ...seed }))
    eq('答对初二的题之后按 off 想', lowered.reasoningEffort, 'off')
    eq('provider 没被动过', lowered.provider, 'p')
    eq('model 没被动过', lowered.model, 'm')

    // 换一档大学题再答对 → 立刻升到 max
    const again = await within(pollOf(ctx), 3000, 'poll')
    ok('队列已经空了（这一条处理完了）', again.pending === null, JSON.stringify(again.pending))

    saveSettings(fakeHome, ALWAYS)
    for (const item of ctx.effects) item.dispose?.()
  }

  // ⑳ 关掉「难度影响思考量」之后，闸门什么都不做
  {
    stage('⑳ 关掉难度影响')
    saveSettings(
      fakeHome,
      normalize({ ...ALWAYS, quiz: { ...ALWAYS.quiz, enabled: true, affectsEffort: false } }),
    )
    const ctx = makeCtx()
    mod.apply(ctx)
    const requestGate = (ctx.handlers.get('agent/request') ?? [])[0]?.fn
    const agent = { id: 'agent-effort2', session: { id: 's-effort-test' } }
    const out = await requestGate({ agent, turn: 1, step: 1 }, async () => ({
      provider: 'p',
      model: 'm',
      reasoningEffort: 'high',
    }))
    eq('关掉之后原样返回', out.reasoningEffort, 'high')
    saveSettings(fakeHome, ALWAYS)
    for (const item of ctx.effects) item.dispose?.()
  }

}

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
