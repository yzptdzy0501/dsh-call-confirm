/**
 * 本地题库：点「允许」之前先答对一道题。
 *
 * 为什么要这个：确认弹窗最大的漏洞是「手比脑子快」——连着按几下 Y 就放行了，
 * 根本没看这行命令在干什么。加一道要动手算的题，至少逼人停两秒。
 *
 * 为什么分年级：难易是让人自己挑的。答题界面上有个下拉框，想省事就挑一年级，
 * 想给自己上难度就挑大学；点错了随时换。**难度只影响题有多难做，
 * 不影响别的任何东西** —— 早先那套「答对越难、推理等级越高」的设定已经删了，
 * 因为档位本来就能随手切，再挂一层升级纯属绕远路。
 *
 * ⚠️ 每档的题都偏难：连最低那档（初中二年级）也要真算一下，不能一眼看出答案。
 *    宁可多花三秒，也别让人闭着眼睛按过。
 *
 * 题库落在 `$DSH_HOME/call-confirm/quiz.json`（文件名可在设置里改），
 * 每个年级预先铺满 500 道**互不重复**的题（共 6500 道）：
 *   {
 *     "version": 4,
 *     "questions": [
 *       { "id": "q-…", "text": "37 + 58 = ?", "answer": "95",
 *         "level": "g2", "asked": 3, "wrong": 1, "lastAsked": "…" }
 *     ]
 *   }
 *
 * ⚠️ 答案只留在宿主这一侧：`/poll` 只把 `{id, text, level}` 发给前端，
 *    校验在 `queue.answer()` 里做。否则浏览器里 F12 一开就能看见答案，
 *    这道题就白加了。同理，**前端直接 POST /answer 也绕不过去**。
 */

import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { stateDirOf } from './paths.mjs'

/**
 * 题库版本。
 *
 * 每题的 `v` 记着自己是哪一版生成器出的。**改出题器就要 +1**：
 * 老题留着会被当成新题照样抽出来，bisect 时根本分不清是哪个生成器算错了。
 */
const VERSION = 8

/** 每个年级预存多少道题。改这个数只影响补题，不影响已有题。 */
export const PER_GRADE = 500

const rand = (min, max) => min + Math.floor(Math.random() * (max - min + 1))

const clampInt = (value, min, max, fallback) => {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

const pick = (list) => list[rand(0, list.length - 1)]

/** 分子的最小公因子，用来把答案写成分数 a/b。 */
function gcd(a, b) {
  let x = Math.abs(a)
  let y = Math.abs(b)
  while (y > 0) {
    const t = x % y
    x = y
    y = t
  }
  return x === 0 ? 1 : x
}

function simplify(top, bottom) {
  const g = gcd(top, bottom)
  return `${top / g}/${bottom / g}`
}

/** 印小数要有形，别出现 `12.300000000000001`，也别印成 `20.00`。 */
function decimal(value, places = 2) {
  let text = value.toFixed(places)
  if (text.includes('.')) text = text.replace(/0+$/, '').replace(/\.$/, '')
  return text === '-0' ? '0' : text
}

/**
 * 难度阶梯：初中二年级 → 大学，六档。
 *
 * 用户 m05301「难度从初一开始」把小学那六档整个去掉了 —— 这道题是道门槛，
 * 不是给小学生的算术练习，从初一开始才拦得住手滑。
 * 每档只管「题目长什么样」，`detail` 是给人看的一句话说明，`effort` 是这一档
 * 在答题界面上**标出来的**推理等级 —— 纯展示，答题不会真的去改模型的
 * `reasoningEffort`（早先那套「答对就升档」已经拆掉了）。等级名用模型厂商的
 * 通用叫法，`max` 当顶。
 *
 * 改 `detail` / `effort` 时记得同步 `client.js` 里那份（前端不 import 宿主模块）。
 */
export const GRADES = [
  { id: 'j2', label: '初中二年级', detail: '平方根、勾股数、幂的乘积', effort: 'off' },
  { id: 'j3', label: '初中三年级', detail: '一元一次方程、韦达定理、因式展开', effort: 'low' },
  { id: 's1', label: '高中一年级', detail: '换底对数、立方根、指数方程', effort: 'medium' },
  { id: 's2', label: '高中二年级', detail: '等比数列求和、递推数列、排列组合', effort: 'high' },
  { id: 's3', label: '高中三年级', detail: '定积分、级数求和、复合函数求导', effort: 'xhigh' },
  { id: 'u', label: '大学', detail: '三阶行列式、二重积分、偏导数', effort: 'max' },
]

export const GRADE_IDS = GRADES.map((grade) => grade.id)
const GRADE_BY_ID = new Map(GRADES.map((grade) => [grade.id, grade]))

/** 这一档标出来的推理等级（只用于展示，不影响模型实际参数）。 */
export function effortOfGrade(gradeId) {
  return GRADE_BY_ID.get(String(gradeId ?? ''))?.effort ?? 'low'
}

/** 推理等级的中文说明，供设置页与浮层显示。 */
export const EFFORT_LABELS = {
  off: 'off（不想，最快）',
  minimal: 'minimal（几乎不想）',
  low: 'low（想一点）',
  medium: 'medium（中等）',
  high: 'high（认真想）',
  xhigh: 'xhigh（想很久）',
  max: 'max（尽最大努力）',
}

/** 年级 → 「初中二年级 · 平方根、勾股数、幂的乘积 → 推理等级 off」 */
export function gradeSummary(grade) {
  if (!grade) return ''
  return `${grade.label} · ${grade.detail} → ${grade.effort}`
}

/**
 * 老版本只有三档，读旧题库 / 旧设置时认一下，别把题全丢掉。
 *
 * 用户 m05301「难度从初一开始」把小学那六档整个去掉了，随后 m05526
 * 「删去初一」又把初一摘掉 —— 所以旧的 `g1`~`g6` 与 `j1` 现在统一落到
 * 当前的最低档 `j2`（宁可问得比原来难一点，也不要因为一个过时的字符串
 * 就把插件整个退化成默认值）。
 */
const LEGACY_ALIASES = {
  easy: 'j2',
  normal: 'j3',
  hard: 's1',
  j1: 'j2',
  g1: 'j2',
  g2: 'j2',
  g3: 'j2',
  g4: 'j2',
  g5: 'j2',
  g6: 'j2',
}

export const LEVEL_LABELS = Object.fromEntries(
  GRADES.map((grade) => [grade.id, `${grade.label}（${grade.detail}）`]),
)

/** 设置里写的东西 → 合法年级 id。 */
export function normalizeGrade(value) {
  if (typeof value !== 'string') return 'j2'
  const id = value.trim()
  if (GRADE_BY_ID.has(id)) return id
  const alias = LEGACY_ALIASES[id]
  return alias ?? 'j2'
}

export function gradeLabel(level) {
  return GRADE_BY_ID.get(normalizeGrade(level))?.label ?? '初中二年级'
}

// ── 出题 ───────────────────────────────────────────────────────────────
//
// 每档的题面空间都留得比 500 大好几倍，这样「抽 500 道互不重复」才不会在
// 最后几十道上反复撞车（coupon collector：空间只比需求大一点时，末位极难凑齐）。
//
// 返回值三种写法：
//   { expr, value }        → 题干 `${expr} = ?`
//   { expr, value, text: true } → 题干就是 expr（自己带问句）
//   { expr, value } 且 expr 以 `=` / `是` 结尾 → 只补 ` ?`
//
// `value` 是标准答案（整数 / 小数 / 像 `3/4` 这样的字符串）。
// **每档都比同年级的课本题难一截**：多给一两个运算、多绕一步，让它没法一眼看出。

const BUILDERS = {
  // 初中二年级：平方根、勾股数、幂的乘积
  j2() {
    const roll = Math.random()
    if (roll < 0.32) {
      // (a + b)² − c²
      const a = rand(11, 39)
      const b = rand(5, 29)
      const c = rand(3, Math.min(19, a + b - 1))
      return { expr: `(${a} + ${b})² − ${c}²`, value: (a + b) ** 2 - c * c }
    }
    if (roll < 0.56) {
      // 二次根式：√a + √b（都开得尽）
      const m = rand(3, 19)
      const n = rand(3, 19)
      return { expr: `√${m * m} + √${n * n} × 2`, value: m + n * 2 }
    }
    if (roll < 0.78) {
      // 勾股数：斜边要开得尽，所以直接从勾股三元组里取（别让答案变成无理数）
      const triples = [[3, 4, 5], [6, 8, 10], [5, 12, 13], [9, 12, 15], [8, 15, 17], [7, 24, 25], [12, 16, 20], [20, 21, 29], [9, 40, 41], [12, 35, 37]]
      const [a, b, c] = pick(triples)
      return { expr: `√(${a}² + ${b}²)`, value: c }
    }
    // a^b × c^d
    const a = rand(2, 6)
    const b = rand(2, 3)
    const c = rand(2, 6)
    const d = rand(2, 3)
    return { expr: `${a}^${b} × ${c}^${d}`, value: a ** b * c ** d }
  },

  // 初中三年级：一元一次方程、韦达定理、因式展开
  j3() {
    const roll = Math.random()
    if (roll < 0.42) {
      // ax + b = cx + d，求 x
      const x = rand(2, 30)
      const a = rand(6, 15)
      const c = rand(2, a - 1)
      const b = rand(3, 60)
      const d = b + (a - c) * x
      return { expr: `${a}x + ${b} = ${c}x + ${d}，x =`, value: x }
    }
    if (roll < 0.7) {
      // x² + bx + c = 0 的两根之和
      const p = rand(2, 15)
      const q = rand(2, 15)
      return { expr: `x² − ${p + q}x + ${p * q} = 0 的两根之和`, value: p + q }
    }
    if (roll < 0.88) {
      // (x + a)(x + b) 展开后的一次项系数与常数项之和
      const a = rand(2, 15)
      const b = rand(2, 15)
      return {
        expr: `(x + ${a})(x + ${b}) 展开后的一次项系数 + 常数项`,
        value: a + b + a * b,
      }
    }
    // 分式方程：k/(k·m) = c/x，交叉相乘求 x（约掉后 x = m·c，答案必为整数）
    // ⚠️ 别写成 a/b = c/x 再随手给 x 一个值：等式两边对不上，
    //    学生会算出「无解」，题目本身是错的（踩过一次）。
    const k = rand(2, 9)
    const m = rand(2, 12)
    const c = rand(2, 12)
    return { expr: `${k}/${k * m} = ${c}/x，x =`, value: m * c }
  },

  // 高中一年级：换底对数、立方根、指数方程
  s1() {
    const roll = Math.random()
    if (roll < 0.34) {
      // m·log_b(b^k)
      const b = rand(2, 40)
      const k = rand(2, 6)
      const m = rand(2, 12)
      return { expr: `${m} · log_${b}(${b ** k})`, value: m * k }
    }
    if (roll < 0.58) {
      // log_b(N) + log_b(M)，N·M = b^k
      const b = rand(2, 12)
      const k = rand(3, 8)
      const m = rand(1, k - 1)
      return { expr: `log_${b}(${b ** m}) + log_${b}(${b ** (k - m)})`, value: k }
    }
    if (roll < 0.8) {
      // 立方根：∛(n³)
      const n = rand(3, 40)
      return { expr: `∛${n ** 3}`, value: n }
    }
    // 指数方程：a^x = a^k
    const a = rand(2, 9)
    const x = rand(2, 7)
    return { expr: `${a}^x = ${a ** x}，x =`, value: x }
  },

  // 高中二年级：等比数列求和、递推数列、排列组合
  s2() {
    const roll = Math.random()
    if (roll < 0.34) {
      // 等比数列前 n 项和：a1、q=2 或 3
      const a1 = rand(1, 5)
      const q = pick([2, 3])
      const n = rand(6, 14)
      let sum = 0
      for (let i = 0; i < n; i += 1) sum += a1 * q ** i
      return { expr: `等比数列 a₁ = ${a1}、公比 ${q}，前 ${n} 项和`, value: sum }
    }
    if (roll < 0.62) {
      // 递推数列：a(n+1) = a(n) + d，求 a_n
      const a1 = rand(2, 60)
      const d = rand(3, 19)
      const n = rand(8, 40)
      return { expr: `a₁ = ${a1}、aₙ₊₁ = aₙ + ${d}，求 a_${n}`, value: a1 + (n - 1) * d }
    }
    if (roll < 0.85) {
      // 排列数 A(n, k)
      const n = rand(6, 14)
      const k = rand(3, 4)
      let value = 1
      for (let i = 0; i < k; i += 1) value *= n - i
      return { expr: `A(${n}, ${k})`, value }
    }
    // 错位相减：n/2^n 的前 n 项和 = 2 − (n+2)/2^n，这里问整数部分写法的分子分母之和
    const n = rand(3, 9)
    const numerator = 2 ** (n + 1) - (n + 2)
    return { expr: `Σ k/2^k（k=1 到 ${n}）= 分子/${2 ** n}，分子 =`, value: numerator }
  },

  // 高中三年级：定积分、级数求和、复合函数求导
  s3() {
    const roll = Math.random()
    if (roll < 0.36) {
      // ∫₀^a n·x^(n−1) dx = a^n
      const a = rand(2, 9)
      const n = rand(2, 8)
      return { expr: `∫₀^${a} ${n}x^${n - 1} dx`, value: a ** n }
    }
    if (roll < 0.62) {
      // 级数 Σ_{n=1}^∞ k/(n(n+1)) = k
      const k = rand(2, 40)
      return { expr: `Σ (n=1→∞) ${k}/(n(n+1))`, value: k }
    }
    if (roll < 0.85) {
      // 复合函数：f(x) = (ax + b)^n，f'(x) = n·a·(ax+b)^(n−1)，在某点求值
      const a = rand(2, 7)
      const b = rand(1, 9)
      const n = pick([2, 3])
      const x = rand(1, 6)
      const inner = a * x + b
      return {
        expr: `f(x) = (${a}x + ${b})^${n}，f′(${x})`,
        value: n * a * inner ** (n - 1),
      }
    }
    // 裂项相消：Σ k/(n(n+1)) 从 1 到 N = k·N/(N+1)，问约分后分子分母之和
    const k = rand(2, 40)
    const n = rand(4, 12)
    const top = k * n
    const bottom = n + 1
    const g = gcd(top, bottom)
    return {
      expr: `Σ (n=1→${n}) ${k}/(n(n+1)) 约成最简分数后，分子与分母之和`,
      value: top / g + bottom / g,
    }
  },

  // 大学：三阶行列式、二重积分、偏导数
  u() {
    const roll = Math.random()
    if (roll < 0.4) {
      // 一般三阶行列式（按 Sarrus 展开，硬算得动但一步都不能错）
      // 三角阵那种「对角线一乘就完事」的太水，只留一小部分
      const a = rand(2, 7)
      const b = rand(2, 7)
      const c = rand(2, 7)
      const d = rand(2, 7)
      const e = rand(2, 7)
      const f = rand(2, 7)
      const g = rand(2, 7)
      const h = rand(2, 7)
      const i = rand(2, 7)
      const value = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g)
      return {
        expr: `det [[${a}, ${b}, ${c}], [${d}, ${e}, ${f}], [${g}, ${h}, ${i}]]`,
        value,
      }
    }
    if (roll < 0.55) {
      // 上三角阵：等于对角线之积（送分，但不能一次都不给）
      const a = rand(2, 9)
      const b = rand(2, 9)
      const c = rand(2, 9)
      const d = rand(2, 9)
      const e = rand(2, 9)
      const f = rand(2, 9)
      return { expr: `det [[${a}, ${b}, ${c}], [0, ${d}, ${e}], [0, 0, ${f}]]`, value: a * d * f }
    }
    if (roll < 0.78) {
      // 二重积分：∫₀^a ∫₀^b (c·x + d·y) dx dy = (c·b + d·a)·a·b/2
      const a = rand(2, 9)
      const b = rand(2, 9)
      const c = rand(2, 6)
      const d = rand(2, 6)
      return {
        expr: `∫₀^${a} ∫₀^${b} (${c}x + ${d}y) dx dy`,
        value: (c * b + d * a) * a * b / 2,
      }
    }
    if (roll < 0.9) {
      // 偏导数：f = a·x²·y³，∂f/∂x 在 (x0, y0) 的值
      const a = rand(2, 6)
      const x = rand(2, 6)
      const y = rand(2, 6)
      return { expr: `f = ${a}x²y³，∂f/∂x 在 (${x}, ${y})`, value: 2 * a * x * y ** 3 }
    }
    // 混合偏导：f = a·x^m·y^n，先对 x 再对 y 的二阶混合偏导在 (x0, y0)
    const a = rand(2, 4)
    const m = rand(2, 4)
    const n = rand(2, 4)
    const x = rand(2, 5)
    const y = rand(2, 5)
    return {
      expr: `f = ${a}x^${m}y^${n}，∂²f/∂x∂y 在 (${x}, ${y})`,
      value: a * m * n * x ** (m - 1) * y ** (n - 1),
    }
  },
}

let counter = 0

/** 出一个题（还没查重）。同一档反复调用会给出不同题面。 */
function makeQuestion(level) {
  const tier = GRADE_BY_ID.has(level) ? level : 'j2'
  const builder = BUILDERS[tier]
  for (let guard = 0; guard < 16; guard += 1) {
    let built
    try {
      built = builder()
    } catch {
      built = null
    }
    if (!built) continue
    if (typeof built.value === 'number' && !Number.isFinite(built.value)) continue
    if (built.value === undefined || built.value === null || built.value === '') continue
    counter += 1
    return {
      id: `q-${tier}-${counter.toString(36)}`,
      text: questionTextOf(built),
      answer: String(built.value),
      level: tier,
      v: VERSION,
      asked: 0,
      wrong: 0,
      lastAsked: '',
    }
  }
  return null
}

/**
 * 拼题干。
 *
 * 大多数题就是一句表达式，后面补 ` = ?`；但 `4x + 25 = 69，x =`
 * 这种句子自己已经把问号前的部分写完了，再补一次就变成 `x = = ?`。
 * 所以「已经以 =、是、? 收尾」的，只补一个 ` ?`（或什么都不补）。
 *
 * `built.text === true` 是「expr 本身就是完整问句」的标记 —— 注意它**不是**题干文本，
 * 别把 `true` 拼进题里（踩过一次，题库里出现了一堆题干叫 `true` 的题）。
 */
function questionTextOf(built) {
  if (typeof built.text === 'string') return built.text
  const expr = String(built.expr)
  if (built.text === true) return expr
  // 以 `=`、`是`、`?` 结尾：问句已经有了，只补问号
  if (/[=是?]\s*$/.test(expr)) return /\?\s*$/.test(expr) ? expr : `${expr} ?`
  return `${expr} = ?`
}

/** 全角数字、逗号、空格都当人话处理掉，再比较。 */
export function normalizeAnswer(value) {
  if (value === undefined || value === null) return ''
  let text = String(value).trim()
  if (text === '') return ''
  text = text.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
  // 中文输入法里的减号 U+2212，别让人因为一个符号被判错
  text = text.replace(/[−–—]/g, '-')
  text = text.replace(/[，,\s]/g, '')
  text = text.replace(/^\+/, '')
  text = text.replace(/^0+(?=\d)/, '')
  return text
}

/**
 * 判对错。
 *
 * 数字答案按数值比（3.70 和 3.7 算同一个，小数题必须这样）；
 * 分数这类字符串答案才逐字比。
 */
export function checkAnswer(expected, input) {
  const mine = normalizeAnswer(input)
  if (mine === '') return false
  const want = normalizeAnswer(expected)
  if (want === '') return false
  if (mine === want) return true
  const a = Number(mine)
  const b = Number(want)
  if (Number.isFinite(a) && Number.isFinite(b)) {
    const tolerance = Math.max(1e-9, Math.abs(b) * 1e-9)
    return Math.abs(a - b) <= tolerance
  }
  return false
}

function sanitize(raw) {
  const questions = []
  const seen = new Set()
  const list = Array.isArray(raw?.questions) ? raw.questions : []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    // 老生成器出的题一律丢弃：题目难度整体改过一轮，留着旧题会让「难」变成抽盲盒
    if (item.v !== VERSION) continue
    const text = typeof item.text === 'string' ? item.text.trim() : ''
    const answer = normalizeAnswer(item.answer)
    if (text === '' || answer === '' || seen.has(text)) continue
    seen.add(text)
    counter += 1
    questions.push({
      id: typeof item.id === 'string' && item.id !== '' ? item.id : `q-${Date.now().toString(36)}-${counter.toString(36)}`,
      text,
      answer,
      level: normalizeGrade(item.level),
      v: VERSION,
      asked: clampInt(item.asked, 0, 1_000_000, 0),
      wrong: clampInt(item.wrong, 0, 1_000_000, 0),
      lastAsked: typeof item.lastAsked === 'string' ? item.lastAsked : '',
    })
  }
  return { version: VERSION, questions }
}

/** 文件名只留 basename，避免设置里写 `../..` 把题库写飞。 */
function bankFileOf(ctx, settings) {
  const raw = settings?.quiz?.file
  const name = typeof raw === 'string' && raw.trim() !== '' ? raw.trim().replace(/[\\/]/g, '') : 'quiz.json'
  return join(stateDirOf(ctx), name === '' ? 'quiz.json' : name)
}

function stampOf(file) {
  try {
    return statSync(file).mtimeMs
  } catch {
    return -1
  }
}

/** 进程内缓存：题库不小（6500 道），但别每次轮询都读盘 */
let cache = { file: '', stamp: -1, bank: null }

function persist() {
  if (!cache?.bank || !cache.file) return false
  const temp = `${cache.file}.${process.pid}.tmp`
  try {
    // 6500 道题，紧凑写：缩进版会膨胀到 2MB 以上，来回读盘明显变慢
    writeFileSync(temp, JSON.stringify(cache.bank), 'utf8')
    renameSync(temp, cache.file)
    cache.stamp = stampOf(cache.file)
    return true
  } catch {
    // 落不了盘也不能把确认流程拖死：这一次照样能问、能答，只是统计丢了
    return false
  }
}

/**
 * 把每档补到 PER_GRADE 道。
 *
 * 用「每档一个 Set」查重：库大起来之后逐个文本 `some()` 扫全库是 O(n²)，
 * 6500 道能卡住好几百毫秒。
 */
function topUp(bank) {
  const seen = new Map(GRADE_IDS.map((id) => [id, new Set()]))
  for (const question of bank.questions) {
    seen.get(question.level)?.add(question.text)
  }

  let added = 0
  for (const level of GRADE_IDS) {
    const have = seen.get(level)
    let need = PER_GRADE - have.size
    // 题面空间是需求的几十倍，正常几千次就够；上限只是防死循环
    let guard = 0
    const guardMax = PER_GRADE * 200
    while (need > 0 && guard < guardMax) {
      guard += 1
      const question = makeQuestion(level)
      if (!question || have.has(question.text)) continue
      have.add(question.text)
      bank.questions.push(question)
      added += 1
      need -= 1
    }
  }
  return added
}

export function loadBank(ctx, settings = {}) {
  const file = bankFileOf(ctx, settings)
  const stamp = stampOf(file)
  if (cache.file === file && cache.stamp === stamp && cache.bank) return cache.bank

  let bank = null
  if (stamp >= 0) {
    try {
      // 和 settings.json 一样：先剥 BOM，否则记事本 / PowerShell 写完就读不动
      const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
      bank = sanitize(JSON.parse(text))
    } catch {
      bank = null
    }
  }
  if (!bank) bank = { version: VERSION, questions: [] }

  const added = topUp(bank)

  cache = { file, stamp: -1, bank }
  if (added > 0 || stamp < 0 || bank.questions.length !== 0) {
    try {
      mkdirSync(stateDirOf(ctx), { recursive: true })
    } catch {
      /* 目录建不出来会在 persist 里自然失败 */
    }
    if (added > 0 || stamp < 0) persist()
    else cache.stamp = stamp
  } else cache.stamp = stamp
  return bank
}

/** 供设置面板显示：题库有多大、在哪儿、每档各几道。 */
export function bankStats(ctx, settings = {}) {
  const bank = loadBank(ctx, settings)
  const byLevel = Object.fromEntries(GRADE_IDS.map((id) => [id, 0]))
  let asked = 0
  let wrong = 0
  for (const question of bank.questions) {
    byLevel[question.level] = (byLevel[question.level] ?? 0) + 1
    asked += question.asked ?? 0
    wrong += question.wrong ?? 0
  }
  return {
    path: bankFileOf(ctx, settings),
    total: bank.questions.length,
    perGrade: PER_GRADE,
    byLevel,
    asked,
    wrong,
    difficulty: normalizeGrade(settings?.quiz?.difficulty),
  }
}

/**
 * 抽一道题。优先给「问得最少」的那批，让整个题库轮起来；
 * 指定年级没题时退回最接近的年级 —— 宁可问一道别的，也别放行。
 *
 * `excludeId`：这道题刚刚问过（通常是答错了要换一道），别再撞回来。
 * 只靠 `asked` 排序不够 —— 题库大、大家都只被问过一次时，随机很容易抽回原题。
 */
export function drawQuestion(ctx, settings = {}, options = {}) {
  const bank = loadBank(ctx, settings)
  if (bank.questions.length === 0) return null
  const excludeId = typeof options?.excludeId === 'string' ? options.excludeId : ''
  // 可以在答题界面上临时换年级：`options.level` 优先于设置里的默认难度
  const level = normalizeGrade(options?.level ?? settings?.quiz?.difficulty)
  const usable = excludeId === '' ? bank.questions : bank.questions.filter((question) => question.id !== excludeId)
  // 题库只有一道题时排不掉，只能原题重问
  const universe = usable.length > 0 ? usable : bank.questions
  const pool = universe.filter((question) => question.level === level)
  let candidates = pool
  if (candidates.length === 0) {
    // 这一档没题：按「离目标年级多近」挑一档有货的，别随便给一道偏差太大的
    const target = GRADE_IDS.indexOf(level)
    let best = -1
    for (const question of universe) {
      const distance = Math.abs(GRADE_IDS.indexOf(question.level) - target)
      if (best < 0 || distance < best) best = distance
    }
    candidates = universe.filter((question) => Math.abs(GRADE_IDS.indexOf(question.level) - target) === best)
  }
  const least = Math.min(...candidates.map((question) => question.asked ?? 0))
  const shortlist = candidates.filter((question) => (question.asked ?? 0) <= least + 1)
  const picked = shortlist[rand(0, shortlist.length - 1)]
  picked.asked = (picked.asked ?? 0) + 1
  picked.lastAsked = new Date().toISOString()
  persist()
  return { id: picked.id, text: picked.text, level: picked.level, effort: effortOfGrade(picked.level) }
}

/** 答错一次，记在题上（纯粹为了看题库质量，不参与判定）。 */
export function markWrong(questionId) {
  const question = cache?.bank?.questions?.find((item) => item.id === questionId)
  if (!question) return
  question.wrong = (question.wrong ?? 0) + 1
  persist()
}

/** 校验一次作答；题目找不到（题库被换掉）也按答错算。 */
export function verify(ctx, settings, questionId, input) {
  const bank = loadBank(ctx, settings)
  const question = bank.questions.find((item) => item.id === questionId)
  if (!question) return false
  return checkAnswer(question.answer, input)
}
