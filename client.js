/**
 * dsh-call-confirm —— 浏览器半端
 * ============================================================================
 * 两件东西：
 *   ① `shell.overlay` 里的一块全屏浮层：有待确认的调用就盖住整个界面问一句，
 *      没有就渲染 null（不占地方）。
 *   ② `settings.section` 里的一页设置：拦哪些工具、多久超时、要不要原生窗口。
 *
 * ⚠️ client bundle 不是 ESM，是自注册脚本：
 *     window.__ModuleLoader__.load({ id: '<包名>', factory: (require) => ({ inject, apply }) })
 * 这里只 require('react')，别的都靠 ctx。
 * ============================================================================
 */
window.__ModuleLoader__.load({
  id: 'dsh-call-confirm',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement

    /**
     * 双通道：桌面版走 /api/call-confirm/*（connection.fetch），
     * Web / 源码模式走 /call-confirm/api/*（webServer 前缀）。第一次用之前探一下。
     */
    const CANDIDATES = ['/api/call-confirm', '/call-confirm/api']
    let BASE = null
    const resolveBase = async () => {
      if (BASE) return BASE
      for (const base of CANDIDATES) {
        try {
          const res = await fetch(`${base}/ping`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: '{}',
            signal: AbortSignal.timeout(3000),
          })
          if (res.ok) {
            BASE = base
            return base
          }
        } catch {
          /* 试下一条 */
        }
      }
      BASE = CANDIDATES[0]
      return BASE
    }

    const jpost = async (path, body, timeout = 8000) => {
      const base = await resolveBase()
      const ctl = new AbortController()
      const timer = setTimeout(() => ctl.abort(), timeout)
      try {
        const res = await fetch(base + path, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body ?? {}),
          signal: ctl.signal,
        })
        const text = await res.text().catch(() => '')
        let data = null
        try {
          data = text ? JSON.parse(text) : null
        } catch {
          /* 不是 JSON */
        }
        if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`)
        return data
      } finally {
        clearTimeout(timer)
      }
    }

    const ZH = typeof navigator !== 'undefined' && /^zh/i.test(navigator.language || '')
    const L = (zh, en) => (ZH ? zh : en)

    /**
     * 年级阶梯 —— 必须和 lib/quiz.mjs 的 GRADES 一字不差。
     *
     * 难度纯粹是「题有多难做」，不换任何别的东西 —— 想省事挑一年级，
     * 想给自己上难度挑大学，随时能换。客户端拿它渲染下拉框。
     */
    const GRADES = [
      { id: 'j2', label: L('初中二年级', 'Grade 8'), detail: L('平方根、勾股数、幂的乘积', 'roots, Pythagorean, powers'), effort: 'off', },
      { id: 'j3', label: L('初中三年级', 'Grade 9'), detail: L('一元一次方程、韦达定理、因式展开', 'equations, Vieta, expansion'), effort: 'low', },
      { id: 's1', label: L('高中一年级', 'Grade 10'), detail: L('换底对数、立方根、指数方程', 'logs, cube roots, exponents'), effort: 'medium', },
      { id: 's2', label: L('高中二年级', 'Grade 11'), detail: L('等比数列求和、递推数列、排列组合', 'series, recursion, counting'), effort: 'high', },
      { id: 's3', label: L('高中三年级', 'Grade 12'), detail: L('定积分、级数求和、复合函数求导', 'integrals, series, chain rule'), effort: 'xhigh', },
      { id: 'u', label: L('大学', 'University'), detail: L('三阶行列式、二重积分、偏导数', 'determinants, double integrals'), effort: 'max', },
    ]
    // 只印等级名本身，后面不跟括号备注（用户要求：「把推理等级后的备注删掉」）
    const EFFORT_LABEL = {
      off: 'off',
      minimal: 'minimal',
      low: 'low',
      medium: 'medium',
      high: 'high',
      xhigh: 'xhigh',
      max: 'max',
    }
    /** 年级 id → 这一档标的推理等级（没标的档回落 low，跟宿主一致）。 */
    const effortOfGrade = (id) => GRADES.find((grade) => grade.id === id)?.effort ?? 'low'
    /**
     * 难度统一用白色标出来。早先每档一个颜色，用户反馈说太花，改回纯白 ——
     * 只靠加粗和字号区分「这是难度」，不靠彩虹。
     */
    const GRADE_COLOR = '#ffffff'
    /** 一律白色；留这个函数是为了以后想再染色时不用改所有调用点。 */
    const gradeColor = () => GRADE_COLOR
    /** 年级 id → 「初中二年级」（找不到就把 id 原样吐回去）。 */
    const gradeTitle = (id) => GRADES.find((grade) => grade.id === id)?.label ?? String(id ?? '')
    /** 「初中二年级 · 平方根、勾股数、幂的乘积 → off」，下拉选项统一用这个。 */
    const gradeText = (item) => `${item.label} · ${item.detail} → ${item.effort ?? effortOfGrade(item.id)}`
    const CSS = `
[data-cr-mask]{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;
  padding:24px;background:rgba(0,0,0,.55);animation:cr-fade .12s ease-out;}
@keyframes cr-fade{from{opacity:0}to{opacity:1}}
[data-cr-card]{width:min(720px,100%);max-height:calc(100vh - 48px);display:flex;flex-direction:column;
  border-radius:14px;overflow:hidden;background:var(--dsw-alias-bg-primary,#1f2023);color:inherit;
  box-shadow:0 24px 64px rgba(0,0,0,.45);border:1px solid var(--dsw-alias-border-secondary,rgba(128,128,128,.28));}
[data-cr-head]{display:flex;align-items:center;gap:10px;padding:14px 18px 10px;}
[data-cr-tool]{font:600 13px/1.2 ui-monospace,SFMono-Regular,Consolas,monospace;color:#ffb020;
  background:rgba(255,176,32,.12);padding:3px 9px;border-radius:7px;}
[data-cr-group]{font-size:11px;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-cr-spacer]{flex:1;}
[data-cr-queue]{font-size:11px;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-cr-ask]{padding:2px 18px 2px;font-size:16px;line-height:1.5;font-weight:500;color:#ffffff;}
[data-cr-ask] strong{font-weight:700;color:#ffb020;}
[data-cr-body]{margin:10px 18px 0;padding:12px 14px;border-radius:9px;overflow:auto;max-height:min(320px,44vh);
  background:rgba(128,128,128,.10);border:1px solid var(--dsw-alias-border-secondary,rgba(128,128,128,.22));
  font:12.5px/1.55 ui-monospace,SFMono-Regular,Consolas,monospace;white-space:pre-wrap;word-break:break-word;
  color:#ffffff;}
[data-cr-body][data-cr-mono="no"]{font-family:inherit;font-size:15px;line-height:1.7;}
[data-cr-meta]{display:flex;flex-wrap:wrap;gap:6px 14px;padding:10px 18px 0;
  font-size:11px;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-cr-meta] span{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
[data-cr-foot]{display:flex;align-items:center;gap:8px;padding:14px 18px 16px;flex-wrap:wrap;}
[data-cr-clock]{font-size:11px;color:#ff8a80;margin-right:auto;}
[data-cr-btn]{padding:7px 14px;border-radius:9px;font-size:12.5px;cursor:pointer;font-family:inherit;
  border:1px solid var(--dsw-alias-border-secondary,rgba(128,128,128,.35));
  background:transparent;color:inherit;transition:filter .12s;}
[data-cr-btn]:hover{filter:brightness(1.15);}
[data-cr-btn]:disabled{opacity:.5;cursor:default;}
[data-cr-btn][data-primary]{background:#22c55e;border-color:#22c55e;color:#08210f;font-weight:600;}
[data-cr-btn][data-deny]{background:#ef4444;border-color:#ef4444;color:#fff;font-weight:600;}
[data-cr-btn][data-grant]{color:#ffb020;border-color:rgba(255,176,32,.5);}
[data-cr-err]{padding:0 18px 8px;font-size:11.5px;color:#ff8a80;}
[data-cr-quiz]{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:10px 18px 0;padding:11px 14px;
  border-radius:9px;background:rgba(255,176,32,.09);
  border:1px solid rgba(255,176,32,.38);}
[data-cr-quiz][data-bad]{background:rgba(239,68,68,.10);border-color:rgba(239,68,68,.45);}
[data-cr-quiz-q]{font:600 15px/1.3 ui-monospace,SFMono-Regular,Consolas,monospace;color:#ffb020;
  letter-spacing:.02em;white-space:nowrap;}
[data-cr-quiz-input]{width:132px;padding:6px 9px;border-radius:7px;font:600 15px/1.2 ui-monospace,SFMono-Regular,Consolas,monospace;
  text-align:center;border:1px solid rgba(255,176,32,.55);background:rgba(0,0,0,.28);color:#fff;outline:none;}
[data-cr-quiz-input]:focus{border-color:#ffb020;box-shadow:0 0 0 2px rgba(255,176,32,.22);}
[data-cr-quiz-note]{font-size:11px;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-cr-picker]{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:8px 18px 0;padding:0 2px;}
[data-cr-picker-label]{font-size:11px;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
/* 难度统一白色，只靠字重和描边区分，不再每档一个颜色。
   颜色写在行内 style 里（gradeColor() 恒返回 #ffffff），这里只定形状。 */
[data-cr-grade]{font-size:13px;font-weight:800;letter-spacing:.02em;white-space:nowrap;
  text-shadow:0 1px 3px rgba(0,0,0,.55);}
/* 设置页那行「当前难度：初中二年级」里的年级名（用户 m05765）：黑色 + 常规字重，
   不要浮层里那种加粗带阴影的标签样式 —— 这里是浅色设置页，白字看不见。
   用主文字色变量兜底 #000000：浅色主题下就是黑色，深色主题下自动跟着变浅，
   不会反过来变成一团看不见的黑。 */
[data-cr-grade-inline]{font-weight:400;font-size:inherit;letter-spacing:normal;
  color:var(--dsw-alias-label-primary,#000000);text-shadow:none;white-space:nowrap;}
[data-cr-grade-badge]{margin-left:auto;padding:2px 10px;border-radius:999px;font-size:12px;font-weight:800;
  white-space:nowrap;border:1.5px solid currentColor;background:rgba(255,255,255,.09);}
[data-cr-picker-effort]{font-size:11px;font-weight:600;color:#ffb020;white-space:nowrap;}
[data-cr-picker-sel]{flex:1;min-width:0;padding:6px 9px;border-radius:8px;font-size:12px;font-family:inherit;
  border:1px solid var(--dsw-alias-border-secondary,rgba(128,128,128,.35));
  background:var(--dsw-alias-bg-secondary,transparent);color:inherit;outline:none;cursor:pointer;}
[data-cr-picker-sel]:disabled{opacity:.55;cursor:default;}
/* 下拉弹出列表的底色是浏览器画的，不是我们画的 —— 只给 option 设 color 会变成
   白字落在白底上，整列只剩鼠标划过那一行能看见（用户截图里就是这样）。
   选中框自己设成 transparent 也不行：Chromium 展开时用系统默认白底。
   所以这两处都把底色钉死成黑，字钉死成白，别跟着主题走。
   （注释里不要写反引号 —— 这段 CSS 在模板字符串里，反引号会把字符串截断。） */
[data-cr-picker-sel],[data-cr-sel]{background:#121316;color:#ffffff;}
[data-cr-picker-sel] option,[data-cr-sel] option{background:#121316;color:#ffffff;}
/* 折叠状态显示的那个 value 在某些平台上会用「选中项的高亮色」画，一并压回白色 */
[data-cr-picker-sel]:focus,[data-cr-sel]:focus{color:#ffffff;}
[data-cr-settings]{display:flex;flex-direction:column;gap:16px;padding:2px 2px 12px;max-width:680px;}
[data-cr-sec]{display:flex;flex-direction:column;gap:8px;}
[data-cr-h]{font-size:11px;font-weight:600;letter-spacing:.04em;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-cr-row]{display:flex;align-items:center;gap:10px;}
[data-cr-label]{font-size:13px;}
[data-cr-note]{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-cr-sw]{flex:none;width:38px;height:22px;border-radius:11px;border:0;cursor:pointer;position:relative;
  background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.35));transition:background .15s;padding:0;}
[data-cr-sw][data-on]{background:#22c55e;}
[data-cr-sw]::after{content:'';position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;
  background:#fff;transition:left .15s;}
[data-cr-sw][data-on]::after{left:19px;}
[data-cr-num]{width:88px;text-align:right;padding:6px 9px;border-radius:8px;font-size:13px;font-family:inherit;
  border:1px solid var(--dsw-alias-border-secondary,rgba(128,128,128,.35));
  background:var(--dsw-alias-bg-secondary,transparent);color:inherit;outline:none;}
[data-cr-sel]{padding:6px 9px;border-radius:8px;font-size:13px;font-family:inherit;
  border:1px solid var(--dsw-alias-border-secondary,rgba(128,128,128,.35));
  background:var(--dsw-alias-bg-secondary,transparent);color:inherit;outline:none;}
[data-cr-chips]{display:flex;flex-wrap:wrap;gap:6px;}
[data-cr-chip]{padding:5px 11px;border-radius:999px;font-size:12px;cursor:pointer;font-family:inherit;
  border:1px solid var(--dsw-alias-border-secondary,rgba(128,128,128,.35));
  background:transparent;color:inherit;}
[data-cr-chip][data-on]{background:rgba(255,176,32,.16);border-color:rgba(255,176,32,.55);color:#ffb020;font-weight:600;}
[data-cr-win]{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
[data-cr-time]{padding:5px 8px;border-radius:8px;font-size:13px;font-family:inherit;
  border:1px solid var(--dsw-alias-border-secondary,rgba(128,128,128,.35));
  background:var(--dsw-alias-bg-secondary,transparent);color:inherit;outline:none;}
[data-cr-dash]{font-size:12px;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-cr-badge]{display:inline-flex;align-items:center;gap:6px;padding:2px 9px;border-radius:999px;
  font-size:11px;background:rgba(34,197,94,.15);color:#22c55e;}
[data-cr-badge][data-off]{background:rgba(128,128,128,.18);color:var(--dsw-alias-label-tertiary,#9aa0a6);}
`

    /** 秒数 → 「1 分 20 秒」 */
    const human = (seconds) => {
      const s = Math.max(0, Math.round(seconds))
      if (s < 60) return L(`${s} 秒`, `${s}s`)
      const m = Math.floor(s / 60)
      const rest = s % 60
      return rest === 0 ? L(`${m} 分钟`, `${m}m`) : L(`${m} 分 ${rest} 秒`, `${m}m ${rest}s`)
    }

    // ──────────────────────────────────────────────────────────────────
    // 全屏确认浮层
    // ──────────────────────────────────────────────────────────────────
    function ConfirmLayer() {
      const [pending, setPending] = React.useState(null)
      const [queued, setQueued] = React.useState(0)
      const [peak, setPeak] = React.useState(null)
      const [tweaks, setTweaks] = React.useState({ timeoutSeconds: 120, sessionGrantSeconds: 900 })
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const [now, setNow] = React.useState(() => Date.now())
      /** 用户敲的答案。答案对不对由宿主判定 —— 这里只负责把原话送过去。 */
      const [answerText, setAnswerText] = React.useState('')
      const [quizBad, setQuizBad] = React.useState(false)
      const quizRef = React.useRef(null)
      /** 宿主下发的年级阶梯；拿不到就用本地那份 */
      const [grades, setGrades] = React.useState([])
      const [requizing, setRequizing] = React.useState(false)
      const alive = React.useRef(true)
      /** 已经把哪一条画在屏幕上了 —— 宿主据此判断「有没有人真的看着」 */
      const shown = React.useRef('')

      // 轮询：600 ms 一次。顺便告诉宿主两件事：界面可不可见、我到底把哪一条画出来了。
      // 后者是关键：前端活着但浮层没注册时，宿主靠它识别「根本没人看到」，改弹原生窗口。
      React.useEffect(() => {
        alive.current = true
        let timer = null
        const tick = async () => {
          try {
            const data = await jpost('/poll', {
              visible: typeof document === 'undefined' ? true : document.visibilityState === 'visible',
              shown: shown.current,
            })
            if (!alive.current) return
            if (data?.enabled === false) {
              setPending(null)
            } else {
              setPending(data?.pending ?? null)
              setQueued(data?.queued ?? 0)
              if (data?.tweaks) setTweaks(data.tweaks)
              if (data?.peak) setPeak(data.peak)
              // 年级阶梯由宿主给：两边各存一份容易漂，直接用它下发的那份
              if (Array.isArray(data?.grades) && data.grades.length > 0) setGrades(data.grades)
            }
          } catch {
            /* 宿主还没起来 / 正在重启：下一轮再试，别刷屏报错 */
          } finally {
            if (alive.current) timer = setTimeout(tick, 600)
          }
        }
        tick()
        return () => {
          alive.current = false
          if (timer) clearTimeout(timer)
        }
      }, [])

      // 真的渲染出来之后才回报「我画了这一条」（要等 DOM 提交过，所以放在 effect 里）
      React.useEffect(() => {
        shown.current = pending?.key ?? ''
      }, [pending?.key])

      // 倒计时读数
      React.useEffect(() => {
        if (!pending) return undefined
        const timer = setInterval(() => setNow(Date.now()), 500)
        return () => clearInterval(timer)
      }, [pending?.key])

      const answer = React.useCallback(
        async (outcome) => {
          if (!pending || busy) return
          // 「允许」类动作必须先有答案：空着点下去只是浪费一次往返
          const needsQuiz = (outcome === 'allow' || outcome === 'grant') && pending.quiz
          if (needsQuiz && String(answerText).trim() === '') {
            setQuizBad(true)
            setError(L('先把这道题算出来才能放行', 'Solve the question before allowing'))
            quizRef.current?.focus?.()
            return
          }
          setBusy(true)
          setError('')
          try {
            // ⚠️ 校验在宿主那侧：这里把 quizId + quizAnswer 一起送过去。
            //    光靠前端「算对了才清掉 disabled」是拦不住人的（F12 能改、curl 能直发）。
            const res = await jpost('/answer', {
              key: pending.key,
              outcome,
              quizId: pending.quiz?.id ?? '',
              quizAnswer: needsQuiz ? String(answerText).trim() : '',
            })
            if (res?.ok) {
              setPending(null)
              setQueued(0)
              setAnswerText('')
              setQuizBad(false)
            } else if (res?.quiz) {
              // 答错了：换了一道新题，人还在原地，接着答就行 —— 这次没有放行
              setPending((current) => (current ? { ...current, quiz: res.quiz } : current))
              setAnswerText('')
              setQuizBad(true)
              setError(res?.error || L('答案不对', 'Wrong answer'))
              quizRef.current?.focus?.()
            } else {
              setError(res?.error || L('这一条已经处理过了', 'Already handled'))
              setPending(null)
            }
          } catch (e) {
            setError(e?.message || L('提交失败', 'Failed to submit'))
          } finally {
            if (alive.current) setBusy(false)
          }
        },
        [pending?.key, pending?.quiz?.id, answerText, busy],
      )

      /**
       * 换一档难度：请宿主重新抽一道那个年级的题。
       *
       * 注意这只换题、不换「有没有放行」—— 换完之后还是得把新题算对。
       * 挑更难的档就是「我愿意给自己上强度」，所以要让它一步可达。
       */
      const requizWith = React.useCallback(
        async (level) => {
          if (!pending || busy || requizing || !level) return
          if ((pending.quiz?.level ?? '') === level) return
          setRequizing(true)
          setError('')
          try {
            const res = await jpost('/requiz', { key: pending.key, level })
            if (res?.ok && res.quiz) {
              setPending((current) => (current ? { ...current, quiz: res.quiz } : current))
              setAnswerText('')
              setQuizBad(false)
              quizRef.current?.focus?.()
            } else {
              setError(res?.error || L('换难度失败', 'Failed to switch grade'))
            }
          } catch (e) {
            setError(e?.message || L('换难度失败', 'Failed to switch grade'))
          } finally {
            if (alive.current) setRequizing(false)
          }
        },
        [pending?.key, pending?.quiz?.level, busy, requizing],
      )

      // 键盘：Y 允许 / N·Esc 拒绝（默认停在拒绝上，手快连按回车不会误批）
      // ⚠️ 有题的时候 Y 不直接放行 —— 焦点跳到输入框，先把题算完。
      React.useEffect(() => {
        if (!pending) return undefined
        const onKey = (event) => {
          if (event.altKey || event.ctrlKey || event.metaKey) return
          const key = String(event.key || '').toLowerCase()
          if (key === 'y') {
            event.preventDefault()
            event.stopPropagation()
            if (pending.quiz && String(answerText).trim() === '') {
              setQuizBad(true)
              quizRef.current?.focus?.()
              return
            }
            answer('allow')
          } else if (key === 'n' || key === 'escape') {
            event.preventDefault()
            event.stopPropagation()
            answer('deny')
          }
        }
        document.addEventListener('keydown', onKey, true)
        return () => document.removeEventListener('keydown', onKey, true)
      }, [pending?.key, pending?.quiz?.id, answerText, answer])

      // 换一条（或换一道题）就清空输入与红字，别把上一条的错留到下一条
      // 换了题（答错换题、或者自己换了难度）就把输入框清空重来
      React.useEffect(() => {
        setAnswerText('')
        setQuizBad(false)
      }, [pending?.key, pending?.quiz?.id])

      // 打开时锁住背景滚动
      React.useEffect(() => {
        if (!pending) return undefined
        const previous = document.body.style.overflow
        document.body.style.overflow = 'hidden'
        return () => {
          document.body.style.overflow = previous
        }
      }, [pending?.key, pending !== null])

      if (!pending) return null

      const left = pending.expiresAt ? Math.max(0, Math.round((pending.expiresAt - now) / 1000)) : 0

      return h(
        'div',
        { 'data-cr-mask': '', role: 'dialog', 'aria-modal': 'true' },
        h(
          'div',
          { 'data-cr-card': '' },
          h(
            'div',
            { 'data-cr-head': '' },
            h('span', { 'data-cr-tool': '' }, pending.toolName),
            pending.groupLabel ? h('span', { 'data-cr-group': '' }, pending.groupLabel) : null,
            h('span', { 'data-cr-spacer': '' }),
            queued > 1 ? h('span', { 'data-cr-queue': '' }, L(`还有 ${queued - 1} 件等着`, `${queued - 1} more queued`)) : null,
          ),
          h(
            'div',
            { 'data-cr-ask': '' },
            L('助手要开跑 ', 'The assistant is about to run '),
            h('strong', {}, pending.toolName),
            L('，确认吗？', '. Confirm?'),
          ),
          // 正文：优先给完整内容（title），headline 只是「标题行太长」时的兜底。
          // 以前这里只渲染 headline，于是一个 write 调用在界面上只剩一个文件名。
          pending.title || pending.headline
            ? h('div', { 'data-cr-body': '', 'data-cr-mono': pending.mono === false ? 'no' : 'yes' }, pending.title || pending.headline)
            : null,
          // 算对了才放行：题面来自本地题库，判定在宿主那侧（前端只负责把答案原话送过去）。
          pending.quiz
            ? h(
                'div',
                { 'data-cr-quiz': '', ...(quizBad ? { 'data-bad': '' } : {}) },
                h('span', { 'data-cr-quiz-q': '' }, `${pending.quiz.text} =`),
                h('input', {
                  'data-cr-quiz-input': '',
                  ref: quizRef,
                  type: 'text',
                  inputMode: 'numeric',
                  autoComplete: 'off',
                  value: answerText,
                  placeholder: '?',
                  onChange: (event) => {
                    setAnswerText(event.target.value)
                    setQuizBad(false)
                    setError('')
                  },
                  onKeyDown: (event) => {
                    if (event.key !== 'Enter') return
                    event.preventDefault()
                    event.stopPropagation()
                    answer('allow')
                  },
                }),
                // 只有答错才出提示；平时不挂说明文字（用户要求删掉那句常驻提示）。
                quizBad
                  ? h(
                      'span',
                      { 'data-cr-quiz-note': '' },
                      L('不对，换了一道再算一次', 'Wrong — here is another one'),
                    )
                  : null,
                // 这一档难度本身：用学段专属的鲜艳颜色打出来
                h(
                  'span',
                  {
                    'data-cr-grade-badge': '',
                    style: { color: gradeColor(pending.quiz.level) },
                  },
                  gradeTitle(pending.quiz.level),
                ),
                // 用户 m05083：题面这行的「答对按 X 想」胶囊删掉了 ——
                // 等级已经在下面的换难度行右端标着（「推理等级 X」），这里不再重复。
              )
            : null,
          // 换难度：当场挑一档年级。想省事就一年级，想给自己上难度就大学。
          pending.quiz
            ? h(
                'div',
                { 'data-cr-picker': '' },
                h(
                  'span',
                  { 'data-cr-picker-label': '' },
                  L('换一档难度', 'Pick a grade'),
                ),
                h(
                  'select',
                  {
                    'data-cr-picker-sel': '',
                    value: pending.quiz.level ?? '',
                    disabled: busy || requizing,
                    // 下拉框本身也染成当前这档的颜色，换档时跟着变
                    style: {
                      color: gradeColor(pending.quiz.level),
                      borderColor: gradeColor(pending.quiz.level),
                    },
                    onChange: (event) => requizWith(event.target.value),
                  },
                  (grades.length > 0 ? grades : GRADES).map((item) =>
                    h(
                      'option',
                      { value: item.id, style: { color: gradeColor(item.id) } },
                      gradeText(item),
                    ),
                  ),
                ),
                // 选中的这一档对应什么推理等级（跟着下拉框实时变）
                h(
                  'span',
                  { 'data-cr-picker-effort': '' },
                  requizing
                    ? L('换题中…', 'Switching…')
                    : L(
                        `推理等级 ${EFFORT_LABEL[pending.quiz.effort ?? effortOfGrade(pending.quiz.level)] ?? (pending.quiz.effort ?? effortOfGrade(pending.quiz.level))}`,
                        `reasoning ${pending.quiz.effort ?? effortOfGrade(pending.quiz.level)}`,
                      ),
                ),
              )
            : null,
          h(
            'div',
            { 'data-cr-meta': '' },
            pending.workspace ? h('span', {}, L('目录 ', 'cwd ') + pending.workspace) : null,
            pending.sessionTitle ? h('span', {}, L('会话 ', 'session ') + pending.sessionTitle) : null,
            pending.hint ? h('span', {}, pending.hint) : null,
            peak?.label ? h('span', {}, L('高峰时段 ', 'Peak hours ') + peak.label) : null,
          ),
          error ? h('div', { 'data-cr-err': '' }, error) : null,
          h(
            'div',
            { 'data-cr-foot': '' },
            h(
              'span',
              { 'data-cr-clock': '' },
              left > 0 ? L(`还有 ${human(left)}自动拒绝`, `${human(left)} until auto-deny`) : L('等你决定', 'Waiting on you'),
            ),
            h(
              'button',
              { 'data-cr-btn': '', 'data-grant': '', disabled: busy, onClick: () => answer('grant'), title: L('这个会话里这一类工具不再问', 'Stop asking for this tool group in this session') },
              L(`本会话都允许（${human(tweaks.sessionGrantSeconds)}）`, `Allow all in session (${human(tweaks.sessionGrantSeconds)})`),
            ),
            h(
              'button',
              { 'data-cr-btn': '', 'data-deny': '', disabled: busy, onClick: () => answer('deny'), autoFocus: true },
              L('拒绝 (N)', 'Deny (N)'),
            ),
            h(
              'button',
              {
                'data-cr-btn': '',
                'data-primary': '',
                disabled: busy || (pending.quiz && String(answerText).trim() === ''),
                onClick: () => answer('allow'),
              },
              L('允许运行 (Y)', 'Allow (Y)'),
            ),
          ),
        ),
      )
    }

    // ──────────────────────────────────────────────────────────────────
    // 设置页
    // ──────────────────────────────────────────────────────────────────
    const GROUPS = [
      { id: 'shell', label: L('命令行（pwsh / bash / terminal）', 'Shell (pwsh / bash / terminal)') },
      { id: 'write', label: L('写文件（write / edit / multi_edit）', 'Writes (write / edit / multi_edit)') },
      { id: 'code', label: L('run_code（脚本里调工具）', 'run_code (tools inside scripts)') },
      { id: 'read', label: L('读文件 / 搜索（read / glob / grep）', 'Reads (read / glob / grep)') },
      { id: 'net', label: L('联网（web_fetch / web_search）', 'Network (web_fetch / web_search)') },
      { id: 'agent', label: L('派子代理 / 工作流（subagent / workflow）', 'Subagents / workflows') },
      { id: 'other', label: L('其它一切工具（含 MCP）', 'Everything else (incl. MCP)') },
    ]

    function Toggle({ on, onChange }) {
      return h('button', {
        'data-cr-sw': '',
        ...(on ? { 'data-on': '' } : {}),
        onClick: () => onChange(!on),
        'aria-pressed': on ? 'true' : 'false',
      })
    }

    function ToggleRow({ label, note, on, onChange }) {
      return h(
        'div',
        { 'data-cr-row': '' },
        h(Toggle, { on, onChange }),
        h(
          'div',
          { style: { flex: 1, minWidth: 0 } },
          h('div', { 'data-cr-label': '' }, label),
          note ? h('div', { 'data-cr-note': '' }, note) : null,
        ),
      )
    }

    function NumberRow({ label, note, value, min, max, onChange }) {
      return h(
        'div',
        { 'data-cr-row': '' },
        h(
          'div',
          { style: { flex: 1, minWidth: 0 } },
          h('div', { 'data-cr-label': '' }, label),
          note ? h('div', { 'data-cr-note': '' }, note) : null,
        ),
        h('input', {
          'data-cr-num': '',
          type: 'number',
          min,
          max,
          value: String(value),
          onChange: (event) => {
            const next = Number(event.target.value)
            if (Number.isFinite(next)) onChange(next)
          },
        }),
      )
    }

    /** 分钟数 → 「1 小时 20 分」 */
    const humanMinutes = (minutes) => {
      const m = Math.max(0, Math.round(minutes))
      if (m < 60) return L(`${m} 分钟`, `${m} min`)
      const hours = Math.floor(m / 60)
      const rest = m % 60
      return rest === 0 ? L(`${hours} 小时`, `${hours} h`) : L(`${hours} 小时 ${rest} 分`, `${hours} h ${rest} min`)
    }

    const WEEKDAYS = [
      { id: 1, label: L('一', 'Mon') },
      { id: 2, label: L('二', 'Tue') },
      { id: 3, label: L('三', 'Wed') },
      { id: 4, label: L('四', 'Thu') },
      { id: 5, label: L('五', 'Fri') },
      { id: 6, label: L('六', 'Sat') },
      { id: 7, label: L('日', 'Sun') },
    ]

    /** 星期几（1=周一）→ 「周二」；拿不到就给空串。 */
    const weekdayName = (id) => {
      const hit = WEEKDAYS.find((day) => day.id === Number(id))
      return hit ? L(`周${hit.label}`, hit.label) : ''
    }

    /** 把宿主算好的 today 翻成一句人话：「今天要上班，10:23」。 */
    const describeToday = (today) => {
      if (!today) return L('今天的状态还没拿到', 'no status yet')
      const reason = {
        workday: L('今天要上班', 'a working day'),
        holiday: L('今天法定假日，不拦', 'a public holiday — not gated'),
        weekend: L('今天周末，不拦', 'the weekend — not gated'),
        weekday: L('今天是平日', 'a weekday'),
        unknown: L('今年还没放假表，只按星期几算', 'no calendar for this year — weekday only'),
      }[today.reason] ?? L('状态未知', 'unknown')
      return reason
    }

    function WeekdayChips({ value, onChange }) {      const set = new Set(Array.isArray(value) ? value : [])
      return h(
        'div',
        { 'data-cr-chips': '' },
        ...WEEKDAYS.map((day) =>
          h(
            'button',
            {
              key: day.id,
              'data-cr-chip': '',
              ...(set.has(day.id) ? { 'data-on': '' } : {}),
              onClick: () => {
                const next = new Set(set)
                if (next.has(day.id)) next.delete(day.id)
                else next.add(day.id)
                onChange([...next].sort((a, b) => a - b))
              },
            },
            day.label,
          ),
        ),
      )
    }

    function WindowEditor({ value, onChange }) {
      const windows = Array.isArray(value) ? value : []
      const update = (index, patch) => {
        const next = windows.map((window, i) => (i === index ? { ...window, ...patch } : window))
        onChange(next)
      }
      return h(
        'div',
        { 'data-cr-sec': '' },
        ...windows.map((window, index) =>
          h(
            'div',
            { 'data-cr-win': '', key: `w${index}` },
            h('input', {
              'data-cr-time': '',
              type: 'time',
              value: window.start,
              onChange: (event) => update(index, { start: event.target.value }),
            }),
            h('span', { 'data-cr-dash': '' }, '–'),
            h('input', {
              'data-cr-time': '',
              type: 'time',
              value: window.end,
              onChange: (event) => update(index, { end: event.target.value }),
            }),
            h(
              'button',
              {
                'data-cr-btn': '',
                onClick: () => onChange(windows.filter((_, i) => i !== index)),
                title: L('删掉这个时段', 'Remove this window'),
              },
              L('删除', 'Remove'),
            ),
          ),
        ),
        h(
          'button',
          {
            'data-cr-btn': '',
            onClick: () => onChange([...windows, { start: '19:00', end: '21:00' }]),
          },
          L('加一个时段', 'Add a window'),
        ),
      )
    }

    function SettingsPanel() {
      const [settings, setSettings] = React.useState(null)
      const [error, setError] = React.useState('')
      const [saved, setSaved] = React.useState(false)
      const [quizStats, setQuizStats] = React.useState(null)
      // 高峰状态（今天上不上班、日历覆盖哪几年）由宿主算好下发，和设置本身分开放
      const [peakInfo, setPeakInfo] = React.useState(null)
      const timer = React.useRef(null)

      React.useEffect(() => {
        let alive = true
        jpost('/settings/get')
          .then((data) => {
            if (!alive) return
            if (data?.settings) setSettings(data.settings)
            if (data?.peak) setPeakInfo(data.peak)
          })
          .catch((e) => alive && setError(e?.message || L('读取失败', 'Failed to load')))
        jpost('/quiz/stats')
          .then((data) => {
            if (alive) setQuizStats(data)
          })
          .catch(() => {})
        return () => {
          alive = false
        }
      }, [])

      const patch = (next) => {
        const merged = { ...settings, ...next }
        setSettings(merged)
        setError('')
        if (timer.current) clearTimeout(timer.current)
        timer.current = setTimeout(() => {
          jpost('/settings/set', { settings: merged })
            .then((data) => {
              if (data?.settings) setSettings(data.settings)
              if (data?.peak) setPeakInfo(data.peak)
              setSaved(true)
              setTimeout(() => setSaved(false), 1400)
            })
            .catch((e) => setError(e?.message || L('保存失败', 'Failed to save')))
        }, 260)
      }

      // 首帧 settings 还是 null（要等 /settings/get 回来），
      // 下面那些 `settings.xxx ?? ...` 会当场炸，所以先把读取中的样子还回去。
      if (!settings) {
        return h('div', { 'data-cr-settings': '' }, h('div', { 'data-cr-note': '' }, error || L('读取配置中…', 'Loading…')))
      }

      const patchGroup = (id, value) => patch({ groups: { ...settings.groups, [id]: value } })

      const peak = settings.peak ?? {
        enabled: true,
        timezone: 'Asia/Shanghai',
        workdaysOnly: true,
        weekdays: [1, 2, 3, 4, 5],
        windows: [],
      }
      const patchPeak = (next) => patch({ peak: { ...peak, ...next } })

      const quiz = settings.quiz ?? {
        enabled: true,
        difficulty: 'j2',
        file: 'quiz.json',
      }
      const patchQuiz = (next) => patch({ quiz: { ...quiz, ...next } })

      return h(
        'div',
        { 'data-cr-settings': '' },
        h(
          'div',
          { 'data-cr-sec': '' },
          h('div', { 'data-cr-h': '' }, L('总开关', 'Master switch')),
          h(ToggleRow, {
            label: L('运行前先问一声', 'Ask me before running'),
            note: L('关掉之后什么都不拦，等同于卸载', 'Off means nothing is gated'),
            on: settings.enabled,
            onChange: (value) => patch({ enabled: value }),
          }),
        ),
        h(
          'div',
          { 'data-cr-sec': '' },
          h('div', { 'data-cr-h': '' }, L('拦在哪一步', 'Where to ask')),
          h(
            'div',
            { 'data-cr-row': '' },
            h(
              'div',
              { style: { flex: 1, minWidth: 0 } },
              h('div', { 'data-cr-label': '' }, L('拦截范围', 'Scope')),
              h(
                'div',
                { 'data-cr-note': '' },
                (settings.scope ?? 'both') === 'prompt'
                  ? L('你按下发送时问一次；模型开跑之后干什么都不再打扰。', 'Ask once when you hit send; never again while the model works.')
                  : (settings.scope ?? 'both') === 'tools'
                    ? L('发消息立刻开跑；每次工具调用前问一次。', 'Messages start immediately; every tool call is gated.')
                    : L('发消息问一次，之后每个工具调用再问一次（最啰嗦）。', 'Ask on send and again on every tool call.'),
              ),
            ),
            h(
              'select',
              {
                'data-cr-sel': '',
                value: settings.scope ?? 'both',
                onChange: (event) => patch({ scope: event.target.value }),
              },
              h('option', { value: 'prompt' }, L('只在发消息时', 'On send only')),
              h('option', { value: 'both' }, L('发消息 + 工具', 'Send + tools')),
              h('option', { value: 'tools' }, L('只在工具调用时', 'Tool calls only')),
            ),
          ),
        ),
        h(
          'div',
          { 'data-cr-sec': '' },
          h('div', { 'data-cr-h': '' }, L('什么时候问', 'When to ask')),
          h(ToggleRow, {
            label: L('只在高峰时段问', 'Only during peak hours'),
            note: L(
              '打开后，只在下面这些时段弹窗；其余时间直接放行，完全不打扰正常对话。',
              'When on, the popup only appears inside the windows below — otherwise calls just run.',
            ),
            on: peak.enabled,
            onChange: (value) => patchPeak({ enabled: value }),
          }),
          peak.enabled
            ? h(
                'div',
                { 'data-cr-sec': '' },
                // 用户 m05150：只在工作日有峰时。默认按内置的节假日日历走，
                // 所以先给开关，关掉才退回到「自己挑星期几」。
                h(ToggleRow, {
                  label: L('只算真正要上班的日子', 'Working days only'),
                  note: L(
                    '按国务院的放假安排算：国庆 / 春节那几天不拦，调休补班的周六周日照拦。已预存 2026、2027 两年。',
                    'Uses the official holiday calendar, including weekend make-up workdays.',
                  ),
                  on: peak.workdaysOnly,
                  onChange: (value) => patchPeak({ workdaysOnly: value }),
                }),
                peak.workdaysOnly
                  ? h(
                      'div',
                      { 'data-cr-note': '' },
                      L(
                        `内置日历：${(peakInfo?.calendarYears ?? [2026, 2027]).join('、')} 年。今天是 ${peakInfo?.today?.date ?? '—'}（${weekdayName(peakInfo?.today?.weekday)}），${describeToday(peakInfo?.today)}${
                          (peak.holidays ?? []).length + (peak.workdays ?? []).length > 0
                            ? `；另有 ${(peak.holidays ?? []).length} 天放假日、${(peak.workdays ?? []).length} 天补班日是你自己补的`
                            : ''
                        }`,
                        `Calendar years: ${(peakInfo?.calendarYears ?? [2026, 2027]).join(', ')}`,
                      ),
                    )
                  : h(
                      'div',
                      { 'data-cr-sec': '' },
                      h('div', { 'data-cr-note': '' }, L('哪几天', 'Days')),
                      h(WeekdayChips, { value: peak.weekdays, onChange: (value) => patchPeak({ weekdays: value }) }),
                    ),
                h('div', { 'data-cr-note': '' }, L('哪些时段（左闭右开，跨零点请拆成两段）', 'Windows (start inclusive, end exclusive)')),
                h(WindowEditor, { value: peak.windows, onChange: (value) => patchPeak({ windows: value }) }),
                h(
                  'div',
                  { 'data-cr-row': '' },
                  h(
                    'div',
                    { style: { flex: 1, minWidth: 0 } },
                    h('div', { 'data-cr-label': '' }, L('按哪个时区算', 'Timezone')),
                    h('div', { 'data-cr-note': '' }, L('默认北京时间；改成本机时区就用机器本地时间', 'Default Beijing time')),
                  ),
                  h(
                    'select',
                    {
                      'data-cr-sel': '',
                      value: peak.timezone,
                      onChange: (event) => patchPeak({ timezone: event.target.value }),
                    },
                    h('option', { value: 'Asia/Shanghai' }, L('北京时间', 'Asia/Shanghai')),
                    h('option', { value: 'local' }, L('本机时区', 'Local')),
                    h('option', { value: 'UTC' }, 'UTC'),
                  ),
                ),
              )
            : null,
        ),
        h(
          'div',
          { 'data-cr-sec': '' },
          h('div', { 'data-cr-h': '' }, L('拦哪些工具', 'What to gate')),
          ...GROUPS.map((group) =>
            h(ToggleRow, {
              key: group.id,
              label: group.label,
              on: settings.groups[group.id] === true,
              onChange: (value) => patchGroup(group.id, value),
            }),
          ),
          h(
            'div',
            { 'data-cr-note': '' },
            L(
              '默认只拦命令行、写文件、run_code 这三类 —— 读文件和联网太频繁，每件都问会把人烦死。',
              'By default only shell, writes and run_code are gated — reads and network fire far too often.',
            ),
          ),
        ),
        h(
          'div',
          { 'data-cr-sec': '' },
          h('div', { 'data-cr-h': '' }, L('窗口', 'Window')),
          h(
            'div',
            { 'data-cr-row': '' },
            h(
              'div',
              { style: { flex: 1, minWidth: 0 } },
              h('div', { 'data-cr-label': '' }, L('桌面原生窗口', 'Native dialog')),
              h(
                'div',
                { 'data-cr-note': '' },
                L(
                  '界面看不见的时候（切走了 / 最小化了），弹一个盖在所有窗口上面的 Win32 对话框。',
                  'When the app is hidden, pop a Win32 dialog above every other window.',
                ),
              ),
            ),
            h(
              'select',
              {
                'data-cr-sel': '',
                value: settings.native,
                onChange: (event) => patch({ native: event.target.value }),
              },
              h('option', { value: 'auto' }, L('自动（看不见才弹）', 'Auto')),
              h('option', { value: 'always' }, L('每件都弹', 'Always')),
              h('option', { value: 'never' }, L('只用页面浮层', 'Never')),
            ),
          ),
          h(NumberRow, {
            label: L('多久没点就自动拒绝', 'Auto-deny after'),
            note: L('秒；0 表示一直等下去', 'seconds; 0 waits forever'),
            value: settings.timeoutSeconds,
            min: 0,
            max: 3600,
            onChange: (value) => patch({ timeoutSeconds: value }),
          }),
          h(NumberRow, {
            label: L('「本会话都允许」管多久', 'Session grant lasts'),
            note: L('秒；0 表示不提供这个按钮', 'seconds; 0 disables the button'),
            value: settings.sessionGrantSeconds,
            min: 0,
            max: 86400,
            onChange: (value) => patch({ sessionGrantSeconds: value }),
          }),
        ),
        h(
          'div',
          { 'data-cr-sec': '' },
          h('div', { 'data-cr-h': '' }, L('允许前先算一道题', 'Solve a question before allowing')),
          h(ToggleRow, {
            label: L('点「允许」前必须算对一道数学题', 'Require a correct answer before allowing'),
            note: L(
              '防手滑、防连点。算错了不放行，会换一道再让你算。',
              'Guards against slip-ups. A wrong answer does not allow; you get a new question.',
            ),
            on: quiz.enabled,
            onChange: (value) => patchQuiz({ enabled: value }),
          }),
          quiz.enabled
            ? h(
                'div',
                { 'data-cr-sec': '' },
                h(
                  'div',
                  { 'data-cr-row': '' },
                  h(
                    'div',
                    { style: { flex: 1, minWidth: 0 } },
                    h('div', { 'data-cr-label': '' }, L('难度', 'Difficulty')),
                    h(
                      'div',
                      { 'data-cr-note': '' },
                      L('新抽出来的题按这个年级出；随时可以在弹窗上换一档', 'New questions come from this grade; switch any time'),
                    ),
                  ),
                  h(
                    'select',
                    {
                      'data-cr-sel': '',
                      value: quiz.difficulty,
                      style: {
                        color: gradeColor(quiz.difficulty),
                        borderColor: gradeColor(quiz.difficulty),
                      },
                      onChange: (event) => patchQuiz({ difficulty: event.target.value }),
                    },
                    GRADES.map((item) =>
                      h(
                        'option',
                        { value: item.id, style: { color: gradeColor(item.id) } },
                        gradeText(item),
                      ),
                    ),
                  ),
                ),
                h(
                  'div',
                  { 'data-cr-note': '' },
                  L('当前难度：', 'Current: '),
                  h(
                    'span',
                    { 'data-cr-grade': '', 'data-cr-grade-inline': '' },
                    gradeTitle(quiz.difficulty),
                  ),
                  L(
                    `，对应的推理等级：${EFFORT_LABEL[effortOfGrade(quiz.difficulty)] ?? effortOfGrade(quiz.difficulty)}`,
                    ` — reasoning ${effortOfGrade(quiz.difficulty)}`,
                  ),
                ),
                h(ToggleRow, {
                  label: L('答题难度决定我的思考量', "Difficulty sets the model's reasoning effort"),
                  note: L(
                    '答对哪一档，这一轮就按那一档对应的推理等级来想（切档即时生效，没有累积）。关掉就只是道门槛，不动模型参数。',
                    'The grade you solve sets the reasoning effort for this round. Turn off to leave the model alone.',
                  ),
                  on: quiz.affectsEffort !== false,
                  onChange: (value) => patchQuiz({ affectsEffort: value }),
                }),
                h(
                  'div',
                  { 'data-cr-note': '' },
                  quizStats
                    ? L(
                        `每档预存 ${quizStats.perGrade ?? 500} 道互不重复的题，共 ${quizStats.total} 道；已问过 ${quizStats.asked} 次，答错 ${quizStats.wrong} 次。存在 $DSH_HOME/call-confirm/quiz.json，不上传。`,
                        `${quizStats.perGrade ?? 500} distinct questions per grade, ${quizStats.total} in total; asked ${quizStats.asked}, wrong ${quizStats.wrong}. Stored at $DSH_HOME/call-confirm/quiz.json.`,
                      )
                    : L('题库存在本地，不上传', 'Stored locally, never uploaded'),
                ),
              )
            : null,
        ),
        h(
          'div',
          { 'data-cr-sec': '' },
          h('div', { 'data-cr-h': '' }, L('记录', 'Records')),
          h(ToggleRow, {
            label: L('每次确认写一行审计日志', 'Write an audit line per decision'),
            note: L('在 $DSH_HOME/call-confirm/call.log', 'At $DSH_HOME/call-confirm/call.log'),
            on: settings.audit,
            onChange: (value) => patch({ audit: value }),
          }),
        ),
        error ? h('div', { 'data-cr-note': '', style: { color: '#ff8a80' } }, error) : null,
        saved ? h('div', { 'data-cr-note': '', style: { color: '#22c55e' } }, L('已保存', 'Saved')) : null,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const style = document.createElement('style')
        style.textContent = CSS
        document.head.appendChild(style)
        ctx.effect(() => () => style.remove(), 'call-confirm: 样式')

        const slots = (typeof ctx.get === 'function' ? ctx.get('slots') : undefined) || ctx.slots
        if (!slots?.inject || !slots?.register) return

        // 全屏浮层：order 给大一点，盖在别的浮层上面
        ctx.effect(
          () =>
            slots.inject('shell.overlay', () =>
              slots.register({ name: 'shell.overlay', id: 'call-confirm', order: 1000 }, ConfirmLayer),
            ),
          'call-confirm: 确认浮层',
        )

        // 设置页
        ctx.effect(
          () =>
            slots.inject('settings.section', () =>
              slots.register(
                {
                  name: 'settings.section',
                  id: 'call-confirm',
                  order: 31,
                  label: L('调用确认', 'Call Confirm'),
                },
                () => h(SettingsPanel),
              ),
            ),
          'call-confirm: 设置页',
        )
      },
    }
  },
})
