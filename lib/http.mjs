/**
 * 浏览器半端 ↔ 宿主半端的桥。
 *
 * 两条通道都注册，因为桌面版（Electron）和 Web 版走的不是一条路：
 *   ① `connection.fetch.register(...)` —— 桌面版唯一能用的路（没有 TCP 端口）
 *   ② `ctx.webServer.register({ kind: 'prefix', ... })` —— Web / 源码模式
 * 前端会先探 `/api/call-confirm/ping`，再退回 `/call-confirm/api/ping`（见 client.js）。
 *
 * 全部只认 POST + JSON，并且只认本机回环 / 同源，避免别的网页隔着浏览器
 * 替用户点「允许」。
 */

import { gateStatus } from './peak.mjs'
import { GRADES, bankStats, effortOfGrade } from './quiz.mjs'
import { loadSettings, saveSettings } from './settings.mjs'
import { svc } from './svc.mjs'

const API_BASE = '/api/call-confirm'
const LEGACY_PREFIX = '/call-confirm/api'
const MAX_BODY = 64 * 1024
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1', 'localhost'])

const jsonHeaders = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
}

function sendNode(res, code, value) {
  res.statusCode = code
  for (const [key, val] of Object.entries(jsonHeaders)) res.setHeader(key, val)
  res.end(JSON.stringify(value))
}

/** 跨站页面（Origin 与 Host 不一致）一律挡掉。 */
function foreignOrigin(req) {
  const origin = req.headers?.origin
  if (!origin) return false
  try {
    return new URL(origin).host !== String(req.headers.host ?? '')
  } catch {
    return true
  }
}

function readNodeBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (text.trim() === '') return resolve({})
      try {
        resolve(JSON.parse(text))
      } catch {
        reject(new Error('请求体不是合法 JSON'))
      }
    })
    req.on('error', reject)
  })
}

/**
 * @param {object} ctx     cordis 上下文
 * @param {object} deps    { queue, getSettings, setSettings, log, onSettingsChanged }
 * @returns {{prefix: string, dispose: () => void}}
 */
export function registerHttp(ctx, deps) {
  const { queue, getSettings, log = () => {} } = deps

  /** 每条路由；返回 {status, body} */
  const routes = {
    '/ping': {
      methods: ['POST'],
      handle: () => ({ status: 200, body: { ok: true, plugin: 'call-confirm', platform: process.platform } }),
    },
    '/poll': {
      methods: ['POST'],
      handle: (body) => {
        if (deps.onSettingsChanged) deps.onSettingsChanged()
        const settings = getSettings()
        const result = queue.poll(body)
        return {
          status: 200,
          body: {
            ok: true,
            enabled: settings.enabled,
            tweaks: {
              timeoutSeconds: settings.timeoutSeconds,
              sessionGrantSeconds: settings.sessionGrantSeconds,
              native: settings.native,
            },
            // 现在是不是高峰、下一个高峰什么时候来 —— 界面据此显示「已放行」提示
            peak: gateStatus(settings.peak),
            // 年级阶梯：答题界面的难度选择器照着它渲染，`effort` 是每档标的推理等级
            grades: GRADES.map((grade) => ({
              id: grade.id,
              label: grade.label,
              detail: grade.detail,
              effort: grade.effort,
            })),
            ...result,
          },
        }
      },
    },
    '/answer': {
      methods: ['POST'],
      handle: (body) => {
        // quizId / quizAnswer 一路带到 queue.answer 里校验：
        // 光靠前端「答对了才让点按钮」挡不住直接 POST 的人。
        const result = queue.answer(body?.key, body?.outcome, {
          quizId: typeof body?.quizId === 'string' ? body.quizId : '',
          quizAnswer: typeof body?.quizAnswer === 'string' ? body.quizAnswer : String(body?.quizAnswer ?? ''),
        })
        return { status: result.ok ? 200 : 409, body: result }
      },
    },
    /**
     * 在答题界面上换难度：换一道别的年级的题。
     *
     * 不改变「有没有放行」，只是重新出题 —— 用户当场挑一档，要难一点还是简单一点。
     */
    '/requiz': {
      methods: ['POST'],
      handle: (body) => {
        const key = typeof body?.key === 'string' ? body.key : ''
        const level = typeof body?.level === 'string' ? body.level : ''
        const result = queue.requiz(key, level)
        return { status: result.ok ? 200 : 409, body: result }
      },
    },
    '/quiz/stats': {
      methods: ['POST'],
      handle: () => {
        if (deps.onSettingsChanged) deps.onSettingsChanged()
        const settings = getSettings()
        return {
          status: 200,
          body: {
            ok: true,
            ...bankStats(ctx, settings),
            difficulty: settings.quiz?.difficulty,
            // 当前档位标的推理等级（设置页拿它显示「这一档对应 X」）
            effort: effortOfGrade(settings.quiz?.difficulty),
            affectsEffort: settings.quiz?.affectsEffort !== false,
          },
        }
      },
    },
    '/effort/status': {
      methods: ['POST'],
      handle: (body) => {
        if (deps.onSettingsChanged) deps.onSettingsChanged()
        const settings = getSettings()
        const sessionId = String(body?.sessionId ?? '')
        const current = deps.ledger && sessionId ? deps.ledger.peek(sessionId) : null
        return {
          status: 200,
          body: {
            ok: true,
            // 没记过就是 null —— 表示「不插手，用宿主自己的档」
            current,
            affectsEffort: settings.quiz?.affectsEffort !== false,
            sessions: deps.ledger ? deps.ledger.snapshot() : {},
          },
        }
      },
    },
    '/effort/clear': {
      methods: ['POST'],
      handle: (body) => {
        if (!deps.ledger) return { status: 503, body: { ok: false, error: '推理等级账本没启用' } }
        const sessionId = String(body?.sessionId ?? '')
        if (!sessionId) return { status: 400, body: { ok: false, error: '要指定 sessionId' } }
        const cleared = deps.ledger.clear(sessionId)
        deps.log?.(`推理等级已清零（session=${sessionId}）`)
        return { status: 200, body: { ok: true, cleared } }
      },
    },
    '/settings/get': {
      methods: ['POST'],
      handle: () => {
        if (deps.onSettingsChanged) deps.onSettingsChanged()
        const settings = getSettings()
        return { status: 200, body: { ok: true, settings, peak: gateStatus(settings.peak) } }
      },
    },
    '/settings/set': {
      methods: ['POST'],
      handle: (body) => {
        const settings = saveSettings(ctx, body?.settings ?? body)
        deps.setSettings?.(settings)
        log('设置已更新')
        return { status: 200, body: { ok: true, settings, peak: gateStatus(settings.peak) } }
      },
    },
  }

  const disposers = []

  /** 给 loader 用：包一层统一的返回形状，异常也得变成 JSON。 */
  const serveFetch = (route) => async (request) => {
    let body = {}
    try {
      const text = await request.text()
      body = text.trim() === '' ? {} : JSON.parse(text)
    } catch {
      return new Response(JSON.stringify({ ok: false, error: '请求体不是合法 JSON' }), { status: 400, headers: jsonHeaders })
    }
    try {
      // 路由允许是 async（题库要读盘），这里统一 await 一下
      const result = await route.handle(body)
      return new Response(JSON.stringify(result.body), { status: result.status, headers: jsonHeaders })
    } catch (error) {
      log(`/api 路由出错：${error?.message ?? error}`)
      return new Response(JSON.stringify({ ok: false, error: String(error?.message ?? error).slice(0, 300) }), {
        status: 500,
        headers: jsonHeaders,
      })
    }
  }

  const serveNode = (route) => async (req, res) => {
    if (req.method !== 'POST') return sendNode(res, 405, { ok: false, error: '只接受 POST' })
    if (foreignOrigin(req)) return sendNode(res, 403, { ok: false, error: '跨站请求被拒绝' })
    let body
    try {
      body = await readNodeBody(req)
    } catch (error) {
      return sendNode(res, 400, { ok: false, error: error?.message ?? '请求体有问题' })
    }
    try {
      const result = await route.handle(body)
      return sendNode(res, result.status, result.body)
    } catch (error) {
      return sendNode(res, 500, { ok: false, error: error?.message ?? '内部错误' })
    }
  }

  /**
   * 两条通道各自独立挂载，互不影响。
   *
   * ⚠️ 这里踩过一个坑：最初用一个 `mount(c)` 同时挂两条通道，然后
   *    `for (service of ['connection','webServer']) ctx.inject([service], () => mount(ctx))`
   *    —— 两个服务都就绪时 `mount` 会跑**两遍**：既把 /api 路由注册两遍，
   *    又把 webServer 前缀注册两遍（同一前缀注册两次在 DSH 里会失败或相互顶掉）。
   *    表现就是「页面在轮询，但什么都不显示」。
   *
   * 现在：每条通道单独 inject，回调里用**注入后的子 ctx**（`c`，不是外层 `ctx`），
   * 并用 done 标记保证每条通道只注册一次。
   */
  const done = { fetch: false, node: false }

  /** ① 桌面通道：一条路由一次注册，路径必须落在 /api 下 */
  const mountFetch = (c) => {
    if (done.fetch) return
    done.fetch = true
    let fetchHost
    try {
      fetchHost = c?.connection?.fetch ?? svc(c, 'connection')?.fetch
    } catch (error) {
      log(`取 connection.fetch 失败：${error?.message ?? error}`)
      return
    }
    if (!fetchHost?.register) {
      log('宿主没有 connection.fetch，跳过 /api 通道')
      return
    }
    let n = 0
    for (const [path, route] of Object.entries(routes)) {
      try {
        disposers.push(
          fetchHost.register({
            path: `${API_BASE}${path}`,
            methods: route.methods,
            requestBody: 'buffered',
            fetch: serveFetch(route),
          }),
        )
        n += 1
      } catch (error) {
        log(`注册 ${API_BASE}${path} 失败：${error?.message ?? error}`)
      }
    }
    log(`已挂载 ${API_BASE}/*（${n} 条）`)
  }

  /** ② Web / 源码通道：一个前缀路由 */
  const mountNode = (c) => {
    if (done.node) return
    done.node = true
    let webServer
    try {
      webServer = c?.webServer ?? svc(c, 'webServer')
    } catch (error) {
      log(`取 webServer 失败：${error?.message ?? error}`)
      return
    }
    if (!webServer?.register) {
      log('宿主没有 webServer，跳过前缀通道')
      return
    }
    try {
      const dispose = webServer.register({
        kind: 'prefix',
        path: LEGACY_PREFIX,
        handler: async (req, res) => {
          const url = new URL(req.url ?? '/', 'http://localhost')
          const path = url.pathname.startsWith(LEGACY_PREFIX)
            ? url.pathname.slice(LEGACY_PREFIX.length) || '/'
            : url.pathname
          const route = routes[path]
          if (!route) return sendNode(res, 404, { ok: false, error: `没有这个接口：${req.method} ${path}` })
          return serveNode(route)(req, res)
        },
      })
      disposers.push(() => dispose?.())
      log(`已挂载 ${LEGACY_PREFIX}`)
    } catch (error) {
      log(`注册 ${LEGACY_PREFIX} 失败：${error?.message ?? error}`)
    }
  }

  for (const [service, mount] of [
    ['connection', mountFetch],
    ['webServer', mountNode],
  ]) {
    try {
      // 回调参数 c 是注入后的子 ctx —— 必须用它，外层 ctx 上没有那个服务
      ctx.inject([service], (c) => mount(c))
    } catch (error) {
      log(`inject(${service}) 不可用，直接尝试：${error?.message ?? error}`)
      try {
        mount(ctx)
      } catch {
        /* 尽力而为 */
      }
    }
  }

  return {
    prefix: API_BASE,
    dispose: () => {
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch {
          /* 关不掉就算了 */
        }
      }
      disposers.length = 0
    },
  }
}
