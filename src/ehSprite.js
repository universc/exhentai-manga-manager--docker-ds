// ============================================================================
// EH 页预览「雪碧图」加载状态机(详细界面 + 侧边详情共用)
//
// 为什么需要它
//   1. 预览格用的是 background-image,而 <div> 没有 load / error 事件 ——
//      一次 403 / 509 / 超时就是「这一页 20 格永久空白」,没有提示、无法自愈,
//      只有关掉再开(而且开的时候还得赶上网络好)才能恢复。
//   2. 直连没有退路。EH 的页预览图在 *.hath.network 上,ehImageSrc 把「公开图床」
//      判定为直连;但主进程补 Referer 的 webRequest 白名单只有 *.ehgt.org /
//      *.e-hentai.org(见 index.js 的 onBeforeSendHeaders),渲染页本身是 file://,
//      Chromium 不会给跨域图片自动带 Referer → 节点校验来源那一步就可能直接 403。
//      以前直连失败就永远空白(不会退回 emm-eh://)。
//
// 现在的行为
//   · 先用 Image() 预载;预载成功才给格子赋 background-image(命中同一份缓存,不重复下载);
//   · 直连失败 → 自动改走应用内代理(桌面 emm-eh:// / 网页 /api/ex-image)重试一次,
//     并记住「这个主机直连不行」,后面同主机的雪碧图直接走代理(A6);
//   · 仍失败 → 格子给浅灰占位 + 「↻」按钮,点一下重新加载(会把主机标记清掉,让直连重试一次);
//   · spriteSettledTick 每有一张图「有结果」就 +1:详细界面用它做「首图没着落就先别拉下一页」
//     的闸门(A2),避免尾页那张小图抢先画出来、首图最后才出现。
//
// 所有状态按「预载地址」缓存在模块级 Map 里:两个组件、同一本书的 20 个格子共用一份。
// ============================================================================
import { reactive, ref } from 'vue'
import { ehImageSrc, ehProxyImageSrc } from './ehOnline.js'

// key(直连地址) -> { status: 'loading' | 'ok' | 'failed', src, trySrc, raw, referer, at, tries }
const states = reactive(new Map())
// 直连失败过的主机:后续直接走代理,不再白跑一次注定失败的请求
const directBrokenHosts = reactive(new Set())

// 每有一张图「成功或最终失败」就 +1,供分页闸门判断「首图有没有着落」
export const spriteSettledTick = ref(0)

const isHttp = (u) => /^https?:\/\//i.test(String(u || ''))
const hostOf = (u) => {
  try { return new URL(u).host } catch (e) { return '' }
}

// 预载地址 = 格子上真正要用的那个地址(和 spriteStyleOf 同一套口径,保证命中同一份缓存)
export const spriteKeyOf = (raw, referer) => {
  if (!raw) return ''
  return ehImageSrc(raw, '', referer) || ''
}

const startProbe = (st) => {
  const url = st.trySrc
  if (!url) { st.status = 'failed'; spriteSettledTick.value += 1; return }
  let img
  try { img = new Image() } catch (e) { st.status = 'failed'; spriteSettledTick.value += 1; return }
  img.decoding = 'async'
  st.img = img
  img.onload = () => {
    st.status = 'ok'
    st.src = url
    st.img = null
    spriteSettledTick.value += 1
  }
  img.onerror = () => {
    st.img = null
    // 直连(http/https)失败:换成应用内代理再试一次。
    // 代理地址本身失败就是真失败(不再递归)。
    if (!st.tries && isHttp(url)) {
      const host = hostOf(url)
      if (host) directBrokenHosts.add(host)
      const viaProxy = ehProxyImageSrc(st.raw, '', st.referer)
      if (viaProxy && viaProxy !== url) {
        st.tries = 1
        st.trySrc = viaProxy
        startProbe(st)
        return
      }
    }
    st.status = 'failed'
    spriteSettledTick.value += 1
  }
  img.src = url
}

// 登记一张雪碧图并开始预载(幂等:同一个地址只预载一次)。返回它的 key。
export const prepareSprite = (s) => {
  if (!s || !s.raw) return ''
  const key = spriteKeyOf(s.raw, s.referer)
  if (!key) return ''
  if (states.has(key)) return key
  const broken = isHttp(key) && directBrokenHosts.has(hostOf(key))
  const first = broken ? (ehProxyImageSrc(s.raw, '', s.referer) || key) : key
  // ★ 必须用 reactive() 包一层再存进 Map:reactive(Map) 的 get 返回的是代理,
  //   而预载回调里改的是「原始对象」—— 直接改原始对象不会触发任何响应式更新,
  //   格子的背景永远停在 none。这里让状态本身就是一个响应式对象。
  const st = reactive({
    status: 'loading', src: first, trySrc: first,
    raw: s.raw, referer: s.referer, at: Date.now(), tries: 0, img: null
  })
  states.set(key, st)
  startProbe(st)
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

// 「还在加载,而且没超过兜底时间」——给分页闸门用:
// 首图迟迟没着落时最多等 ms 毫秒,超时也放行,不能把整本卡死。
export const spritePending = (s, ms = 1500) => {
  const st = stateOf(s)
  if (!st || st.status !== 'loading') return false
  return Date.now() - st.at < ms
}

// 手动重试(点格子上的 ↻):清掉「主机直连不行」的标记,让直连再试一次;
// 还是不行会自动落回代理。
export const retrySprite = (s) => {
  const st = stateOf(s)
  if (!st) { prepareSprite(s); return }
  const key = st.src && isHttp(st.src) ? st.src : spriteKeyOf(s.raw, s.referer)
  const host = hostOf(key)
  if (host) directBrokenHosts.delete(host)
  st.status = 'loading'
  st.tries = 0
  st.at = Date.now()
  st.trySrc = key || st.trySrc
  startProbe(st)
}
