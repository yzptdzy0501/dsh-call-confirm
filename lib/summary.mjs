/**
 * 工具调用摘要：把 `exec.arguments` 变成「人一眼能看懂的一两行」。
 *
 * 弹窗里最关键的信息不是工具名（`pwsh` 人人认识），
 * 而是**它到底要执行什么**：命令原文、要写的文件路径、run_code 的第一行……
 * 所以这里按工具族各自挑最重要的字段，并把长内容压到 N 行 N 列，
 * 保证弹窗永远不会被一坨 8000 字的 JSON 撑爆。
 */

const MAX_LINE = 220
const MAX_LINES = 6

/** 单行裁剪：去掉换行、压掉连续空白、超长打点。 */
export function oneLine(text, max = MAX_LINE) {
  const flat = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line !== '')
    .join(' ⏎ ')
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** 多行裁剪：保留前 MAX_LINES 行，后面报「还有 N 行」。 */
export function block(text, maxLines = MAX_LINES, maxLine = MAX_LINE) {
  const lines = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
  const kept = lines.slice(0, maxLines).map((line) => (line.length > maxLine ? `${line.slice(0, maxLine - 1)}…` : line))
  const rest = lines.length - kept.length
  return {
    lines: kept,
    rest,
    text: kept.join('\n') + (rest > 0 ? `\n…… 还有 ${rest} 行` : ''),
  }
}

const str = (value) => (typeof value === 'string' ? value : '')

/** 从参数里按候选键名取第一个非空字符串。 */
function pick(args, keys) {
  for (const key of keys) {
    const value = args?.[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return ''
}

/** 富文本摘要：既能给「全文预览」，也能给一行胶囊。 */
export function summarize(name, args) {
  const a = args && typeof args === 'object' ? args : {}
  switch (name) {
    case 'pwsh':
    case 'bash':
    case 'terminal':
    case 'pwsh_persistent':
    case 'bash_persistent': {
      const command = pick(a, ['command', 'cmd', 'script'])
      const workdir = pick(a, ['workdir', 'cwd', 'working_directory'])
      return {
        title: command ? block(command, 5, 400).text : '（没有命令内容）',
        mono: true,
        hint: workdir ? `工作目录：${oneLine(workdir, 120)}` : '',
        headline: command ? oneLine(command, 120) : '',
      }
    }
    case 'write':
    case 'edit':
    case 'multi_edit': {
      const file = pick(a, ['file_path', 'path', 'filePath'])
      const looks = file ? oneLine(file, 160) : '（没有文件路径）'
      // ⚠️ 这里必须把**正文**放进 title。以前 title 里只有路径，
      //    结果用户看到的弹窗只有一个文件名，根本不知道要写进去什么。
      const pieces = []
      let chars = 0
      const push = (label, text) => {
        if (!text) return
        chars += text.length
        // write 只有一块内容，给足行数；edit 有「原文/改成」两块，各让一点
        const view = block(text, label ? 16 : 26, 400)
        pieces.push(label ? `${label}：\n${view.text}` : view.text)
      }
      if (name === 'multi_edit') {
        const edits = Array.isArray(a?.edits) ? a.edits : []
        edits.slice(0, 3).forEach((edit, index) => {
          push(edits.length > 1 ? `第 ${index + 1} 处 · 改成` : '改成', str(edit?.new_string ?? edit?.content ?? edit?.text))
        })
        if (edits.length > 3) pieces.push(`…… 还有 ${edits.length - 3} 处`)
      } else if (name === 'edit') {
        push('原文', str(a?.old_string))
        push('改成', str(a?.new_string ?? a?.content ?? a?.text))
      } else {
        push('', str(a?.content ?? a?.text ?? a?.new_string))
      }
      const preview = pieces.join('\n\n')
      return {
        title: preview ? `${looks}\n\n${preview}` : looks,
        mono: true,
        hint: chars > 0 ? `内容 ${chars} 字` : '',
        headline: chars > 0 ? oneLine(`${looks}（${chars} 字）`, 150) : looks,
      }
    }
    case 'read':
    case 'glob':
    case 'grep': {
      const file = pick(a, ['file_path', 'path', 'pattern'])
      return {
        title: file ? oneLine(file, 160) : `${name}（未指定目标）`,
        mono: true,
        hint: name === 'grep' && pick(a, ['pattern']) ? `关键词：${oneLine(pick(a, ['pattern']), 100)}` : '',
        headline: file ? oneLine(file, 120) : '',
      }
    }
    case 'run_code': {
      const code = pick(a, ['code', 'script', 'source'])
      return {
        title: code ? block(code, 8, 400).text : '（没有代码内容）',
        mono: true,
        hint: '',
        headline: code ? oneLine(code, 120) : '',
      }
    }
    case 'web_fetch': {
      const url = pick(a, ['url'])
      return { title: oneLine(url || '（没有网址）', 180), mono: true, hint: '', headline: oneLine(url, 120) }
    }
    case 'web_search': {
      const queries = a?.queries
      const list = Array.isArray(queries) ? queries.join(' ／ ') : pick(a, ['query', 'queries'])
      return { title: oneLine(list || '（没有搜索词）', 180), mono: false, hint: '', headline: oneLine(list, 120) }
    }
    case 'subagent':
    case 'subagent_fork': {
      const prompt = pick(a, ['prompt'])
      return {
        title: prompt ? block(prompt, 4, 400).text : '（没有任务描述）',
        mono: false,
        hint: '',
        headline: prompt ? oneLine(prompt, 120) : '',
      }
    }
    case 'workflow': {
      const script = pick(a, ['script'])
      return {
        title: script ? block(script, 6, 400).text : '（没有脚本内容）',
        mono: true,
        hint: '',
        headline: script ? oneLine(script, 120) : '',
      }
    }
    case 'present': {
      const files = Array.isArray(a?.files) ? a.files.map((f) => str(f?.path)).filter(Boolean) : []
      return {
        title: files.length > 0 ? files.map((f) => oneLine(f, 140)).join('\n') : '（没有文件）',
        mono: true,
        hint: files.length > 1 ? `${files.length} 个文件` : '',
        headline: files.length > 0 ? oneLine(files[0], 120) : '',
      }
    }
    case 'ask_user_question': {
      const questions = Array.isArray(a?.questions) ? a.questions : []
      const first = questions[0]
      const text = str(first?.question) || str(first?.header)
      return {
        title: oneLine(text || '（没有提问内容）', 200),
        mono: false,
        hint: questions.length > 1 ? `共 ${questions.length} 个问题` : '',
        headline: oneLine(text, 120),
      }
    }
    default: {
      // 未知工具：给一个「键: 值」的平铺，最多 5 个键
      const entries = Object.entries(a).slice(0, 5)
      const text = entries
        .map(([key, value]) => {
          const flat = typeof value === 'string' ? oneLine(value, 140) : oneLine(JSON.stringify(value), 140)
          return `${key}: ${flat}`
        })
        .join('\n')
      return {
        title: text || '（没有参数）',
        mono: true,
        hint: entries.length === 0 ? '无参数' : '',
        headline: entries[0] ? oneLine(`${entries[0][0]}: ${entries[0][1]}`, 120) : '',
      }
    }
  }
}
