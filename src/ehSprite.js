// ============================================================================
// EH 页预览「雪碧图」加载状态机(详细界面 + 侧边详情共用)
//
// 为什么需要它
//   1. 预览格用的是 background-image,而 <div> 没有 load / error 事件 ——
//      一次 403 / 509 / 断流就是「这一页 20 格永久空白」,没有提示、无法自愈。
//   2. 失败原因必须是真的,不能靠计时器猜(见下面「2026-12 重写」)。
//
// 2026-12 重写(用户反馈:「预览图经常加载失败,但点一下重新加载又瞬间出图」)
//   · ★根因:上一版有个 10 秒看门狗。实测这张雪碧图直连 H@H 节点要 **30.7 秒**才传完
//     (210KB),走代理只要 5.7 秒 —— 看门狗在中途把还在正常传输的那张掐断、标成 failed、
//     清空背景;用户点 ↻ 时磁盘缓存已经写好,于是「瞬间出图」。
//   · 现在:**没有任何计时器**。图像要么 load、要么 error,中间多慢都等着。
//     「慢」不是「失败」,这是两件事。
//   · 失败判定只用两样真实证据:
//       ① <img> 的 error 事件(浏览器自己知道 403/证书/断流);
//       ② 出错后向主进程 eh-image-probe 要一份详情 —— 那里走的是和 emm-eh://
//          完全一样的取图链路(缓存 / 熔断 / 并发槽 / 换 H&H 节点 / 魔数嗅探),
//          回 { ok, status, error }。状态码与原因就来自这里,显示在 ↻ 的悬浮提示上。
//       probe 只在**已经失败**时调用,正常路径一次都不用,不会多打上游。
//   · 取图地址改为统一走应用内代理(emm-eh:// / 网页版 /api/ex-image):
//     实测比渲染进程直连快快 5 倍,而且主进程侧有内存+磁盘缓存、有正确 Referer、
//     有 H&H 换节点,二次访问零成本。以前对 *.hath.network 走直连是个坑。
//   · 失败后自动重试 2 次(间隔 8 秒,避免立刻撞同一个错),仍失败才显示 ↻。
//   · spriteSettledTick 每得出一个确定结论就 +1:详细界面用它做
//     「首图没着落就先别拉下一页」的闸门(A2)。
//
// 所有状态按「预载地址」缓存在模块级 Map 里:两个组件、同一本书的 20 个格子共用一份
// (EH 的整本页预览共用同一张雪碧图,20 格其实是同一个 key,只会加载一次)。
// ============================================================================
import { reactive, ref } from 'vue'
import { ehProxyImageSrc } from './ehOnline.js'

// key -> { status, src, raw, referer, at, attempts, error, httpStatus }
const states = reactive(new Map())

// 每得出一个确定结论(可用 / 确认不可用)就 +1,供分页闸门判断「首图有没有着落」
export const spriteSettledTick = ref(0)

// 同一张图「连续失败」达到这个次数才停手(别因为一次抖动就把图钉死)
const MAX_ATTEMPTS = 3
// 两次自动重试之间的最小间隔:失败后立刻重试只会再撞一次同样的错
const RETRY_BACKOFF_MS = 8000
// 「现在不行」(限流/熔断/排队超时)最多自动退避这么多次,之后交给用户手动 ↻
const MAX_TRANSIENT = 3

// 预载地址:统一走应用内代理(见文件头「取图地址」一段的实测理由)。
// 这个地址既是 <img> 要用的地址,也是状态缓存的 key —— 两处同源,保证命中同一份缓存。
export const spriteKeyOf = (raw, referer) => {
  if (!raw) return ''
  return ehProxyImageSrc(raw, '', referer) || ''
}

// ★ 串行队列:同一时刻全局只放 1 张雪碧图在飞(详细界面与侧边详情共用这一条队列)。
//   快速滚动时第 2/3/4 页同时抢同一条代理会把带宽摊薄 → 谁都慢、首图反而最后到。
//   (整本共用一张雪碧图,所以正常情况下队列里只有一项。)
const queue = []
let inFlight = null

const settle = (st) => {
  if (inFlight === st) inFlight = null
  spriteSettledTick.value += 1
  pump()
}

const pump = () => {
  if (inFlight) return
  while (queue.length) {
    const st = queue.shift()
    if (st.status !== 'loading') continue
    inFlight = st
    preload(st)
    return
  }
}

const enqueue = (st, front) => {
  if (front) queue.unshift(st)
  else queue.push(st)
  pump()
}

// 真正拿图:一次 <img> 预载,**不设超时**。
// 成功 → 图已在浏览器缓存里,background-image 赋同一个地址,不会重复下载。
// 失败 → 再去问主进程要原因(状态码/错误),然后决定重试还是标记失败。
const preload = (st) => {
  st.at = Date.now()
  const url = st.src
  let img
  try { img = new Image() } catch (e) {
    st.status = 'failed'
    st.error = 'no-image-api'
    settle(st)
    return
  }
  img.decoding = 'async'
  st.img = img
  img.onload = () => {
    st.img = null
    st.status = 'ok'
    st.error = ''
    st.httpStatus = 200
    st.attempts = 0
    settle(st)
  }
  img.onerror = () => {
    st.img = null
    // 浏览器说「这张取不到」→ 现在去问主进程到底为什么(只有这条路会调 probe)
    diagnose(st)
  }
  img.src = url
}

// 失败后取真实原因。probe 也会顺带把图收进主进程缓存:
// 下一轮重试(或用户点 ↻)时就是直接命中缓存,立刻出图。
const diagnose = async (st) => {
  let r = null
  try {
    if (typeof window !== 'undefined' && window.__WEB_MODE__) {
      // 网页版没有 IPC:但 /api/ex-image 是同源地址,可以直接 fetch 拿真实状态码
      try {
        const res = await fetch(st.src, { method: 'GET', cache: 'no-store' })
        r = res.ok
          ? { ok: true, status: res.status }
          : { ok: false, status: res.status, error: 'http ' + res.status }
      } catch (e) {
        r = { ok: false, status: 0, error: String((e && e.message) || 'fetch-failed'), transient: true }
      }
    } else {
      r = await window.ipcRenderer.invoke('eh-image-probe', { url: st.raw, referer: st.referer })
    }
  } catch (e) {
    r = { ok: false, status: 0, error: String((e && e.message) || 'ipc-error'), transient: true }
  }
  if (!r || typeof r !== 'object') r = { ok: false, status: 0, error: 'no-result', transient: true }

  st.httpStatus = Number(r.status) || 0
  st.error = String(r.error || (st.httpStatus ? 'http ' + st.httpStatus : 'unknown'))

  if (r.ok) {
    // 主进程能取到,说明刚才是渲染进程这一侧的问题(典型:Chromium 把上一次的
    // 502/503 错误响应连同缓存头一起记下了)。
    // 第一次:原地址再试一遍;第二次:地址加个一次性参数绕开浏览器缓存。
    // 再不行就是渲染进程这边真出不来,按失败处理,绝不死循环。
    st.probeOkCount = (Number(st.probeOkCount) || 0) + 1
    if (st.probeOkCount <= 2) {
      if (st.probeOkCount >= 2) {
        const base = String(st.src || '').split('&_n=')[0]
        st.src = base + (base.indexOf('?') >= 0 ? '&' : '?') + '_n=' + Date.now()
      }
      st.status = 'loading'
      enqueue(st, true)
      return
    }
    st.status = 'failed'
    st.error = 'render-error'
    settle(st)
    return
  }
  st.probeOkCount = 0

  st.attempts = (Number(st.attempts) || 0) + 1
  // rate-limited / banned / busy 这类是「现在不行」,不是「这张图坏了」:
  // 不计入上限、按冷却时间再试,失败态不显示(格子保持占位),避免用户误以为图废了。
  if (r.transient) {
    st.transientCount = (Number(st.transientCount) || 0) + 1
    // 限流/排队这类「现在不行」:退避重试,但**也要有上限** ——
    // 否则 EH 封禁期间会每隔几秒重排一次,永远停不下来。
    if (st.transientCount <= MAX_TRANSIENT) {
      const wait = Math.max(RETRY_BACKOFF_MS, Number(r.cooldownMs) || 0)
      if (inFlight === st) inFlight = null
      socketTick()
      setTimeout(() => {
        if (st.status !== 'loading') return
        enqueue(st)
      }, wait)
      return
    }
    // 退避到头:如实标失败,把「限流/排队」的原因显示在 ↻ 的悬浮提示上,
    // 用户手动点 ↻ 会清零重来(那时可能早就解封了)
    st.status = 'failed'
    settle(st)
    return
  }
  st.transientCount = 0
  if (st.attempts >= MAX_ATTEMPTS) {
    st.status = 'failed'
    settle(st)
    return
  }
  // 还没到上限:延迟自动重试,期间保持「加载中」(格子是干净占位,不闪失败态)
  if (inFlight === st) inFlight = null
  socketTick()
  setTimeout(() => {
    if (st.status !== 'loading') return
    enqueue(st)
  }, RETRY_BACKOFF_MS)
}

// 排队等重试时也算「有了一次结论」,让分页闸门能往下走
const socketTick = () => { spriteSettledTick.value += 1; pump() }

// 切书 / 关面板:丢掉还没开始加载的旧书队列。正在飞的那张不打断(打断 = 重下,更慢)。
export const resetSpriteQueue = () => {
  for (const st of queue.splice(0)) st.status = 'idle'
}

// 登记一张雪碧图并排进串行队列(幂等:同一个地址只登记一次)。返回它的 key。
export const prepareSprite = (s) => {
  if (!s || !s.raw) return ''
  const key = spriteKeyOf(s.raw, s.referer)
  if (!key) return ''
  if (states.has(key)) {
    const old = states.get(key)
    // 被切书清出队列(idle)的那张:重新入队前要先把状态改回 loading,否则 pump 会跳过它
    if (old.status === 'idle') { old.status = 'loading'; old.at = Date.now(); enqueue(old) }
    return key
  }
  // ★ 必须用 reactive() 包一层再存进 Map:reactive(Map) 的 get 返回的是代理,
  //   而回调里改的是「原始对象」—— 直接改原始对象不会触发任何响应式更新,
  //   格子的背景永远停在 none。这里让状态本身就是一个响应式对象。
  const st = reactive({
    status: 'loading', src: key, raw: s.raw, referer: s.referer,
    at: Date.now(), attempts: 0, error: '', httpStatus: 0, img: null, probeOkCount: 0, transientCount: 0
  })
  states.set(key, st)
  enqueue(st)
  return key
}

const stateOf = (s) => {
  if (!s) return null
  const key = s.key || spriteKeyOf(s.raw, s.referer)
  return key ? states.get(key) : null
}

// 格子里那个切片元素的 style:加载成功才给 background-image。
// 读的是 reactive Map,状态一变 Vue 会自己重渲染 → 图到位瞬间自动出现。
export const paintSprite = (s) => {
  if (!s) return null
  const st = stateOf(s)
  const bg = st && st.status === 'ok' ? 'url("' + st.src + '")' : 'none'
  return {
    '--ox': s['--ox'], '--tw': s['--tw'], '--th': s['--th'], '--sw': s['--sw'],
    backgroundImage: bg
  }
}

export const spriteStatusOf = (s) => {
  const st = stateOf(s)
  return st ? st.status : 'idle'
}

// 失败原因短文案(给 ↻ 的悬浮提示):有状态码就带上,让用户知道是 403 还是断流
export const spriteErrorOf = (s) => {
  const st = stateOf(s)
  if (!st || st.status !== 'failed') return ''
  const code = Number(st.httpStatus) || 0
  const why = String(st.error || '')
  if (code && why && why.indexOf(String(code)) < 0) return 'HTTP ' + code + ' · ' + why
  if (code) return 'HTTP ' + code
  return why || 'unknown'
}

// 「还在加载,而且没超过兜底时间」——给分页闸门用:
// 首图迟迟没着落时最多等 ms 毫秒,超时也放行,不能把整本卡死。
// ⚠ 只影响「要不要先拉下一页」,与「判失败」无关 —— 失败判定一律看真实结果。
export const spritePending = (s, ms = 1500) => {
  const st = stateOf(s)
  if (!st || st.status !== 'loading') return false
  return Date.now() - st.at < ms
}

// 手动重试(点格子上的 ↻):清掉失败计数,立刻再探一次
export const retrySprite = (s) => {
  const st = stateOf(s)
  if (!st) { prepareSprite(s); return }
  // 地址复位到规范地址:上一轮可能为了绕开浏览器缓存加过 _n= 参数,
  // 留着会让每次重试都变成「新地址」,主进程缓存永远命中不了。
  const key = spriteKeyOf(s.raw, s.referer)
  if (key) st.src = key
  st.status = 'loading'
  st.attempts = 0
  st.probeOkCount = 0
  st.transientCount = 0
  st.error = ''
  st.httpStatus = 0
  st.at = Date.now()
  // 用户点了 ↻:插到队首,但仍走串行(不与正在飞的那张并发)
  enqueue(st, true)
}
