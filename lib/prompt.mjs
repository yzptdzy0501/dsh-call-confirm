/**
 * 「发消息」闸门：用户按下发送之后、模型真正开跑之前，先问一句要不要开跑。
 *
 * 为什么挂在 `agent/pre-step`
 * ─────────────────────────────────────────────────────────────
 * · `tools/pre-execute` 太晚 —— 那时已经烧掉一轮 token 了。
 * · 发消息走的 RPC（session-controller 的 `prompt`）不是 cordis 事件，挂不上。
 * · `agent/pre-step` 是每步之前都会经过的水位线；`step === 1` 时
 *   `messages` 里就是用户刚发的那条 —— 正好是「发送消息」这一刻。
 *
 * 为什么「先问再 next()」，而不是「先 next() 再问」
 * ─────────────────────────────────────────────────────────────
 * 下游监听器会**改 inbox**（`dsh-agent-instructions` 会 `inbox.remove()` /
 * `inbox.prepend()`）。要是先让它们跑、再拒绝，我们回填时队列已经被它们动过，
 * 顺序和内容都可能错乱。先问、问完再决定要不要往下走，队列就一直是我们看到的样子。
 *
 * 拒绝之后消息不能丢（这个文件里最容易写错的一处）
 * ─────────────────────────────────────────────────────────────
 * 循环在调 waterfall **之前**就已经 `inbox.claim()` 把消息摘走了
 * （见 dsh-agent-loop 的 `preStep`），而且那次 claim 是**不落盘**的
 * （`mutate(..., false)`）。所以返回 `{kind:'reject'}` 之前必须自己
 * `inbox.prepend('next-step', message)` 把消息放回去（这一步是落盘的），
 * 否则用户那条消息就人间蒸发了。
 *
 * 拒绝之后怎么继续
 * ─────────────────────────────────────────────────────────────
 * 拒绝会让这一轮以 `{kind:'blocked'}` 结束，驱动停下来。消息躺在 next-step 里，
 * 等你下一条消息进来时一起重新问一遍 —— 这正是「没点允许就别跑」的意思。
 */

import { oneLine } from './summary.mjs'

/** 从消息里抠出人能读的正文。 */
export function messageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    if (part.type === 'text' && typeof part.text === 'string') parts.push(part.text)
    else if (part.type === 'image') parts.push('［图片］')
    else if (part.type === 'file') parts.push(`［文件 ${part.name ?? ''}］`)
  }
  return parts.join('\n')
}

/**
 * 这条消息是不是「用户自己发的」。
 *
 * 系统注入的 context、goal 轮询、子代理回话都不算 —— 它们每步都会出现，
 * 要是也拦，正常对话会被彻底卡死。
 */
export function isUserPrompt(message) {
  const kind = message?.source?.kind
  return kind === 'user' || kind === 'user-rpc'
}

export function createPromptGate({ ask, log = () => {} }) {
  /** 把消息放回队列 —— 拒绝、超时、插件自己出错，都必须走这一步。 */
  const putBack = (agent, messages, why) => {
    for (const message of messages.toReversed()) {
      try {
        agent.inbox.prepend('next-step', message)
      } catch (error) {
        log(`放回消息失败（${why}）：${error?.message ?? error}`)
      }
    }
  }

  const handler = async (payload, next) => {
    const agent = payload?.agent
    const messages = Array.isArray(payload?.messages) ? payload.messages : []
    const prompts = agent ? messages.filter((message) => isUserPrompt(message)) : []

    // 没有用户发的消息（纯系统 context、goal 轮询、子代理回话）⇒ 原样往下走
    if (prompts.length === 0) return next()

    // 会话已经中止：不问，但也不吞消息
    if (payload?.signal?.aborted) {
      putBack(agent, prompts, '已中止')
      return { kind: 'reject' }
    }

    try {
      // 这一批里可能不止一条：之前被拒绝的消息被放回了队列，会跟新消息一起被领走。
      // 弹窗只显示**最后一条**（也就是你刚打的那句）—— 把整批都铺开会让人
      // 在弹窗里读到自己早就说过的话，误以为是插件串了消息。
      // 但放行是全批放行，所以还有几条要如实说一句，不能瞒。
      const texts = prompts.map((message) => messageText(message).trim() || '（空消息）')
      const newest = texts[texts.length - 1]

      const subject = {
        kind: 'prompt',
        toolName: '发送消息',
        groupId: 'prompt',
        groupLabel: '你发出的消息',
        title: newest,
        mono: false,
        hint: texts.length > 1 ? `同批还有 ${texts.length - 1} 条更早的消息，会一起放行` : '',
        headline: oneLine(newest, 140),
        agent,
        signal: payload?.signal,
      }

      const outcome = await ask(subject, '这条消息发出去之后模型就会开始处理，要开跑吗？')
      if (outcome === 'allow') return next()

      // 拒绝 / 超时 / 取消：把消息放回队列，别让它们消失
      putBack(agent, prompts, outcome)
      return { kind: 'reject' }
    } catch (error) {
      // 插件自己坏了也绝不能放行 —— 但消息必须还给用户
      log(`pre-step 闸门出错：${error?.message ?? error}`)
      putBack(agent, prompts, '出错')
      return { kind: 'reject' }
    }
  }

  return { handler }
}
