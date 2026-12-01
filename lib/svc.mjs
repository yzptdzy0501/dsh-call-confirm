/**
 * 取宿主服务的唯一正确姿势。
 *
 * cordis 里对**未 inject** 的服务做属性访问会**抛错**，
 * 所以 `ctx.foo || ctx.get('foo')` 这种写法等于把 fallback 写在永远走不到的分支里
 * （踩过一次，插件静默不工作）。这里把两种取法各自 try 一遍。
 *
 * @param {any} ctx
 * @param {string} name
 * @returns {any}
 */
export function svc(ctx, name) {
  try {
    const value = ctx?.[name]
    if (value !== undefined && value !== null) return value
  } catch {
    /* 未 inject ⇒ 属性访问抛错，退到 ctx.get */
  }
  try {
    return typeof ctx?.get === 'function' ? ctx.get(name) : undefined
  } catch {
    return undefined
  }
}
