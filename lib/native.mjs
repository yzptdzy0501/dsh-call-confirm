/**
 * 桌面原生确认窗口。
 *
 * 什么时候用：用户把 DSH 窗口切走了 / 最小化了，页面内的浮层他根本看不见。
 * 这种「弹不出来就没人管」的场合，必须有一个盖在所有窗口上面的原生对话框。
 *
 * 实现：拉一个 PowerShell + WinForms 进程，把待确认内容写成 JSON 交给它，
 * 用**退出码**回传结论（6 允许 / 7 拒绝 / 其它按拒绝）。用退出码而不是管道，
 * 是因为子进程崩溃、被杀、报错时退出码依然是确定的 —— 不会把「没结论」误读成「允许」。
 *
 * ⚠️ 放行前要先答一道数学题，而**答案绝不能进这个 payload**（powershell 进程能读到的
 *    东西，用户开个记事本也能读到）。所以这里只传题目，用户敲的答案由脚本写进
 *    `result.json`，回到宿主再校验 —— 校验点始终在宿主那一边。
 */

import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(HERE, 'confirm.ps1')

/** 允许 / 拒绝 / 换一题 的退出码。 */
export const EXIT = { allow: 6, deny: 7, requiz: 8 }

const POWERSHELL = process.platform === 'win32' ? 'powershell.exe' : 'pwsh'

/** 这个平台有没有原生窗口。 */
export function nativeAvailable() {
  return process.platform === 'win32'
}

/**
 * 弹一个原生窗口。
 * @param {object} entry  待确认条目
 * @param {{log?: (message: string) => void}} [options] 出问题时把原因抛出去（以前是静默吞掉）
 * @returns {{cancel: () => void, done: Promise<{outcome: 'allow'|'deny'|'unavailable', proof: {quizId: string, quizAnswer: string}, detail: string}>}}
 */
export function openNative(entry, options = {}) {
  const log = options.log ?? (() => {})
  const fallback = { outcome: 'unavailable', proof: { quizId: '', quizAnswer: '' }, detail: '未启用' }
  if (!nativeAvailable()) {
    return { cancel: () => {}, done: Promise.resolve(fallback) }
  }

  let dir
  try {
    dir = mkdtempSync(join(tmpdir(), 'dsh-confirm-'))
  } catch (error) {
    log(`建临时目录失败：${error?.message ?? error}`)
    return { cancel: () => {}, done: Promise.resolve(fallback) }
  }

  const payloadPath = join(dir, 'payload.json')
  const resultPath = join(dir, 'result.json')

  try {
    writeFileSync(
      payloadPath,
      JSON.stringify(
        {
          key: entry.key,
          toolName: entry.toolName,
          groupLabel: entry.groupLabel,
          title: entry.title,
          headline: entry.headline || entry.title,
          hint: entry.hint,
          sessionTitle: entry.sessionTitle,
          workspace: entry.workspace,
          timeoutSeconds: entry.timeoutSeconds,
          // 只给题目。答案是宿主的事，见文件头注释。
          quiz: entry.quiz
            ? {
                id: entry.quiz.id,
                text: entry.quiz.text,
                level: entry.quiz.level,
                effort: entry.quiz.effort ?? '',
              }
            : null,
          quizNote: entry.quizNote ?? '',
          // 年级阶梯：窗口里的「换一档难度」照着渲染，`effort` 标在每档后面
          grades: (entry.grades ?? []).map((grade) => ({
            id: grade.id,
            label: grade.label,
            detail: grade.detail,
            effort: grade.effort ?? '',
          })),
        },
        null,
        2,
      ),
      'utf8',
    )
  } catch (error) {
    log(`写 payload 失败：${error?.message ?? error}`)
    safeRemove(dir)
    return { cancel: () => {}, done: Promise.resolve(fallback) }
  }

  let child
  try {
    // ⚠️ 两个参数都是踩坑换来的：
    //    ① **不要用 `windowsHide: true`** —— 它给子进程的 STARTUPINFO 设了
    //       SW_HIDE，而 WinForms 窗体会继承这个「隐藏」状态：窗口被创建出来，
    //       却画不出任何内容。用户看到的就是一个空白窗。
    //    ② 用 `-WindowStyle Hidden` 只藏控制台；**不要加 `-NonInteractive`**
    //       （同样会让窗体静默失败），也不要加 `-STA`（-File 模式本来就是 STA）。
    child = spawn(POWERSHELL, ['-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT], {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, DSH_CONFIRM_PAYLOAD: payloadPath, DSH_CONFIRM_RESULT: resultPath },
    })
  } catch (error) {
    log(`启动 ${POWERSHELL} 失败：${error?.message ?? error}`)
    safeRemove(dir)
    return { cancel: () => {}, done: Promise.resolve(fallback) }
  }

  let stderr = ''
  child.stderr?.on('data', (chunk) => {
    if (stderr.length < 8192) stderr += String(chunk)
  })
  child.on('error', (error) => {
    log(`原生窗口进程出错：${error?.message ?? error}`)
  })

  /** 读脚本写回来的作答（读不到就当没填）。 */
  const proofOf = () => {
    try {
      const text = readFileSync(resultPath, 'utf8').replace(/^\uFEFF/, '')
      const parsed = JSON.parse(text)
      return {
        quizId: typeof parsed?.quizId === 'string' ? parsed.quizId : '',
        quizAnswer: typeof parsed?.quizAnswer === 'string' ? parsed.quizAnswer : String(parsed?.quizAnswer ?? ''),
      }
    } catch {
      return { quizId: '', quizAnswer: '' }
    }
  }

  /** 读脚本写回来的换档请求（用户在下拉框里挑了别的年级）。 */
  const requizOf = () => {
    try {
      const text = readFileSync(resultPath, 'utf8').replace(/^\uFEFF/, '')
      const parsed = JSON.parse(text)
      return typeof parsed?.requiz === 'string' ? parsed.requiz : ''
    } catch {
      return ''
    }
  }

  const done = new Promise((resolve) => {
    let settled = false
    const finish = (outcome, detail, extra) => {
      if (settled) return
      settled = true
      const proof = outcome === 'allow' ? proofOf() : { quizId: '', quizAnswer: '' }
      safeRemove(dir)
      resolve({ outcome, proof, detail: detail ?? '', ...(extra ?? {}) })
    }
    child.on('close', (code) => {
      if (code === EXIT.allow) return finish('allow')
      if (code === EXIT.deny) return finish('deny')
      // 用户要求换一档难度：窗口已经关掉，把选择的年级交回去，宿主换题后重新弹
      if (code === EXIT.requiz) {
        const level = requizOf()
        if (level) return finish('requiz', '', { level })
        log('原生窗口要求换难度，但没读到年级')
        return finish('unavailable', 'requiz 缺年级')
      }
      // 退出码不对 ⇒ 窗口没给出结论。把 stderr 打出来，别再静默失败 ——
      // 以前这里什么也不记，用户只看到「什么都没有」，根本没法查。
      const detail = stderr.trim().split('\n').slice(-3).join(' / ').slice(0, 400)
      log(`原生窗口异常退出（code=${code}）${detail ? `：${detail}` : ''}`)
      finish('unavailable', detail)
    })
    child.on('error', (error) => {
      log(`原生窗口起不来：${error?.message ?? error}`)
      finish('unavailable', String(error?.message ?? error))
    })
  })

  return {
    cancel: () => {
      try {
        child.kill()
      } catch {
        /* 已经退了 */
      }
      safeRemove(dir)
    },
    done,
  }
}

function safeRemove(dir) {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* 临时目录清不掉不影响结论 */
  }
}
