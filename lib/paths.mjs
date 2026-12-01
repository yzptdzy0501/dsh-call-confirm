/**
 * 插件的数据目录。
 *
 * 单独一个文件，是为了打断 settings.mjs ↔ quiz.mjs 的循环 import：
 * quiz 要目录来放题库，settings 要 quiz 的年级表来做钳制 —— 两边互相需要，
 * 一旦成环，谁先被加载谁就撞 TDZ（`Cannot access 'GRADE_IDS' before initialization`）。
 * 把「取目录」这件小事拎出来，两边都只依赖它，环就没了。
 */

import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const NAMESPACE = 'call-confirm'

/**
 * `$DSH_HOME/call-confirm/`：优先问宿主要，取不到再自己拼。
 *
 * 宿主的 `dshHomePath` 可能是个函数（`dshHomePath(...segments)`），
 * 也可能是个字符串；两种都得认。
 */
export function stateDirOf(ctx) {
  let base
  const home = (() => {
    try {
      const value = typeof ctx?.get === 'function' ? ctx.get('dshHomePath') : undefined
      if (typeof value === 'function') return value
      if (typeof value === 'string' && value !== '') return value
    } catch {
      /* 未 inject ⇒ 走兜底 */
    }
    return undefined
  })()
  if (typeof home === 'function') {
    try {
      base = home(NAMESPACE)
    } catch {
      base = undefined
    }
  } else if (typeof home === 'string') {
    base = join(home, NAMESPACE)
  }
  if (!base) base = join(process.env.DSH_HOME || join(homedir(), '.dsh'), NAMESPACE)
  try {
    mkdirSync(base, { recursive: true })
  } catch {
    /* 建不出来就让它后面读/写失败，别炸掉整个插件 */
  }
  return base
}
