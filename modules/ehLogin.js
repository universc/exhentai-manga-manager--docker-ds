// EH 账号密码登录(纯 Node,不需要 Electron —— 所以网页版/Docker 也能用)。
//
// 口径来自 JHenTai-8.0.16-334 lib/src/network/eh_request.dart 的 requestLogin:
//   POST https://forums.e-hentai.org/index.php?act=Login&CODE=01
//   Content-Type: application/x-www-form-urlencoded
//   referer=https://forums.e-hentai.org/index.php?&b=&bt=&UserName=<账号>&PassWord=<密码>&CookieDate=365
//   成功 = 响应里带 ipb_member_id + ipb_pass_hash 两个 Set-Cookie;
//   失败 = 页面里有验证码提示(The captcha was not entered correctly),否则视为账号密码不对。
// 拿到 ipb_* 之后再访问一次站点补 igneous / star(JHenTai 是访问 home.php「先拿 cookie」)。
//
// ⚠️ 用 Node 原生 http/https 而不是 fetch:Set-Cookie 必须是**数组**才能可靠解析,
//    而 fetch 会把多个 Set-Cookie 用逗号拼成一坨(Expires 里本身就有逗号),拆不开。

const http = require('http')
const https = require('https')
const { URL } = require('url')
const { HttpsProxyAgent } = require('https-proxy-agent')

// 写进设置的四项(其余如 session_id / __utmp 不入库)
const EH_COOKIE_NAMES = ['igneous', 'ipb_pass_hash', 'ipb_member_id', 'star']
// 默认站点(测试时可用 bases 指到本地假服务)
const EH_BASES = {
  forum: 'https://forums.e-hentai.org',
  ehome: 'https://e-hentai.org',
  ex: 'https://exhentai.org',
  // 收藏 / 种子 / 收藏弹窗(JHenTai eh_consts.dart:EFavorite / ETorrent / EPopup)
  favorite: '/favorites.php',
  torrent: '/gallerytorrents.php',
  popup: '/gallerypopups.php'
}
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'
const DEFAULT_TIMEOUT = 15000
// 流式响应(图片)的总预算换算:
// 「首字节预算」直接拿去卡整包会硬切慢但仍在传的大图(阅读器拿到半张 = 破图),
// 所以流式路径按体积折算预算 —— 只有平均吞吐低于这个容忍下限,才算坏节点。
const STREAM_MIN_RATE = 50 * 1024           // 50KB/s
// 不管体积多大,流式响应都有一个绝对硬上限:再慢也在这个时间收工,别把并发槽占几分钟。
// (体积未知/分块传输时也用它 —— 折不出来就别猜,否则「合法但慢」的分块大图会被首字节预算截断)
const STREAM_MAX_BUDGET_MS = 180 * 1000

// EH 的两个「偏好」Cookie,必须无条件带上 —— 照 JHenTai 的做法
// (002/JHenTai-8.0.16-334/lib/src/network/eh_cookie_manager.dart:14)。
//
//   nw=1        :跳過「This gallery is for adults」这类**成人内容确认拦截页**
//   datatags=1  :让标签以完整名称下发,不用二次请求补全
//
// 少了 nw=1 时,部分画廊(带 R18/R18G 或敏感标签的)返回的不是画廊页,
// 而是一张「需要确认访问」的中间页 —— 解析器拿不到详情/页列表,
// 表现就是「有的漫画能看,有的加载和下载都失败」(用户报的正是这个)。
// JHenTai 把这俩当常量塞在 cookie 列表里,且**不写回存储**(见 removeWhere('nw'))。
const EH_ALWAYS_COOKIES = { nw: '1', datatags: '1' }

const cookieHeaderOf = (cookies) => Object.entries({ ...EH_ALWAYS_COOKIES, ...(cookies || {}) })
  .filter(([, v]) => v !== undefined && v !== null && v !== '')
  .map(([k, v]) => `${k}=${v}`)
  .join('; ')

// 已经拼成 "a=1; b=2" 的 Cookie 串,补齐 EH 必需的那两项。
// 渲染进程只持有「登录四项」,页面请求却是把字符串原样发上来的 ——
// 不走这一步就会漏掉 nw=1,进而命中成人内容确认拦截页(见上面 EH_ALWAYS_COOKIES)。
const ensureEhCookies = (cookieString) => {
  const raw = String(cookieString || '').trim()
  const jar = {}
  for (const part of raw.split(';')) {
    const i = part.indexOf('=')
    if (i <= 0) continue
    const k = part.slice(0, i).trim()
    const v = part.slice(i + 1).trim()
    if (k) jar[k] = v
  }
  // 只补缺失的键,不覆盖调用方已有的同名值(以调用方为准)
  for (const [k, v] of Object.entries(EH_ALWAYS_COOKIES)) {
    if (jar[k] === undefined) jar[k] = v
  }
  return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ')
}

// ---------- 出网选路:**有代理就用代理,没代理才直连** ----------
// ★ 2026-12 改口径(用户要求)。以前照 JHenTai 的做法「H@H 图片节点一律直连」,
//   依据是 2026-11-06 的一次实测(直连 8/8 成功 334ms–2.7s、经代理 7/8 ECONNRESET)。
//   但那个结论只在「不挂代理也能通」的网络下成立。同一个用户、同一个代理,2026-12-03 实测:
//     · 直连 H@H + keepAlive + Referer:38,423ms / 46,073ms
//     · 经代理同一张图:             2,370ms / 10,410ms   ← 快 16~19 倍
//   也就是说「强制直连」在有代理的用户那里是纯粹的拖慢,还让预览图看起来像加载失败。
//
//   现在:图片节点与站点页**同一套口径** —— 配了代理就挂代理,没配代理才直连。
//   isEhImageHost 仍然保留,但它不再决定「走不走代理」,只用来判断
//   「这个地址能不能回图片页换 H@H 节点」(见 index.js / web-server.js 的 isHathNode)。
const isEhImageHost = (urlOrHost) => {
  const raw = String(urlOrHost || '').trim()
  if (!raw) return false
  let host = raw
  try {
    if (/^https?:/i.test(raw)) host = new URL(raw).host
  } catch (e) { return false }
  host = host.toLowerCase().replace(/^www\./, '')
  // *.hath.network(可能带非标端口,如 :32038)
  const bare = host.replace(/:\d+$/, '')
  return bare.endsWith('.hath.network')
}

// 返回 true 表示「这个请求不该挂代理」。
// ★ 现在只有「调用方根本没配代理」时才成立 —— 有代理就一律用它(含 H@H 图片节点),
//   没代理才直连。以前这里写的是 isEhImageHost(url),等于无论有没有代理都把
//   *.hath.network 强行掰成直连,实测比代理慢 16~19 倍。
const shouldBypassProxy = (url, proxy) => !String(proxy || '').trim()

// 代理地址归一化:用户习惯直接填 `127.0.0.1:7890`,而 HttpsProxyAgent 要的是带协议的 URL。
// 以前不补协议会直接抛 `Invalid URL`(实测:设置里明明填了代理,却一直「连接失败」)。
const normalizeProxyUrl = (proxy) => {
  const raw = String(proxy || '').trim()
  if (!raw) return ''
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return raw
  return 'http://' + raw
}

// 直连用的 agent:必须开 keepAlive。
// Node 18+ 的全局 agent 默认 keepAlive=false,等于**每一个** H@H 图片请求都要重新
// TCP+TLS 握手(H@H 节点还多用非标端口,握手更贵)。图片并发 12 时这批握手就是纯浪费。
const directAgent = new https.Agent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 16, timeout: 60000 })

// 代理 agent 缓存:同一个代理地址复用同一个 agent 实例(避免每请求 new)。
// ⚠️ 下面传的 keepAlive / maxSockets / maxFreeSockets 对 HttpsProxyAgent **不生效**:
//    它继承自 agent-base,不实现连接池,每个请求仍是一条独立的 CONNECT 隧道
//    (硬把池化套上去会破坏隧道的生命周期)。真正能复用连接的是上面的 directAgent,
//    所以直连(含 *.hath.network 强制直连)那一半才是连接数的优化点。
const agentCache = new Map()
const agentFor = (proxy) => {
  const key = normalizeProxyUrl(proxy)
  if (!key) return undefined
  let a = agentCache.get(key)
  if (!a) {
    a = new HttpsProxyAgent(key, { keepAlive: true, maxSockets: 8, maxFreeSockets: 4 })
    agentCache.set(key, a)
  }
  return a
}

// 值得重试的错误:EH 的图片/图片页在高并发下常见 TLS reset、连接被断、超时。
// 这类「网络层抖动」重试一次基本就能过;4xx(403/404)重试没有意义,不重试。
// ⚠️ total-timeout 例外:那是「预算已经花完」,再试一次只会立刻超时,
//    却把占着并发槽的墙钟时间翻倍 —— 必须显式排除(它的字面量里带 "timeout",会被下面的正则命中)。
const isRetriableError = (e) => {
  const s = String((e && (e.code || e.message)) || '')
  if (/total-timeout/.test(s)) return false
  return /ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|ESOCKETTIMEDOUT|socket hang up|aborted|timeout|EAI_AGAIN|ENOTFOUND|Client network socket disconnected/i.test(s)
}

// 重定向状态码。EH 的图片页 / H@H 节点 / archiver 都会 302,以前 request() 不跟随,
// 调用方拿到的是一句空 body 或 "http 302",表现就是「noImageUrl / 封面空白 / 归档 0 个」。
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308])

// EH 家族域名:e-hentai / exhentai / ehgt / *.hath.network。
// 它们之间的跳转是「同一家的节点切换」—— Referer 是 H@H 节点校验的一部分,必须保留;
// 只有真正跳到第三方域时才把 Referer 丢掉。
const EH_FAMILY_RE = /^https?:\/\/([^/]+\.)?(hath\.network|ehgt\.org|e-hentai\.org|exhentai\.org)(:\d+)?\//i

// 跟随重定向时把「这一次要丢掉的响应体」处理干净:
//   · stream 模式:必须销毁上游流,否则这条没人读的 3xx 响应会一直占着 socket;
//   · 缓冲模式:body 在 requestOnce 里已经收完了(3xx 的 body 很小),不用再做什么。
const discardRedirectBody = (res) => {
  try {
    if (!res || !res.stream) return
    if (typeof res.stream.destroy === 'function') res.stream.destroy()
    else if (typeof res.stream.resume === 'function') res.stream.resume()
  } catch (e) { /* 忽略 */ }
}

// 发一个请求,回 { status, headers, setCookies, body, buffer }(raw: true 时 body 为空,只给 buffer)。
// retries:网络层错误自动重试次数(默认 2 次,配合短退避)。
// ⚠ 这里只负责「一发一收」;301/302/303/307/308 的跟随在下面 request() 里做。
const requestOnce = (url, options = {}) => new Promise((resolveOuter, rejectOuter) => {
  const maxRetries = Number.isFinite(options.retries) ? Number(options.retries) : 2
  // ★ totalTimeout 是**整个 requestOnce** 的预算,不是「每次尝试」的预算。
  //   写在 sendOnce 里的话 retries 会把它放大:20s → 40s,再叠上调用方「换节点再来一轮」= 80s,
  //   「总时长上限」等于没闭合(评审实测口径)。所以入口记一个 deadline,
  //   每次尝试只花「剩余时间」,退避 sleep 也算在里面。
  const totalMs = Number(options.totalTimeout) > 0 ? Number(options.totalTimeout) : 0
  const deadline = totalMs > 0 ? Date.now() + totalMs : 0
  const budgetLeft = () => (deadline ? Math.max(0, deadline - Date.now()) : 0)
  let attempt = 0
  const runOnce = () => {
    sendOnce().then(resolveOuter, (e) => {
      // 网络层抖动 → 短退避重试(0.3s、0.9s);4xx 之类的业务错误直接抛出。
      // 预算已经花完(或这一次就是被总时长掐掉的)时不再重试 —— 再试一次只会立刻超时,
      // 只会把「槽被占住的时间」白白翻倍。
      const exhausted = /total-timeout/i.test(String((e && e.message) || '')) ||
        (deadline > 0 && budgetLeft() <= 0)
      if (!exhausted && attempt < maxRetries && isRetriableError(e)) {
        attempt += 1
        setTimeout(runOnce, 300 * attempt)
        return
      }
      rejectOuter(e)
    })
  }
  const sendOnce = () => new Promise((resolve, reject) => {
  let u
  try {
    u = new URL(url)
  } catch (e) {
    return reject(new Error('badUrl'))
  }
  const lib = u.protocol === 'https:' ? https : http
  const body = options.form ? new URLSearchParams(options.form).toString() : null
  const headers = {
    'User-Agent': BROWSER_UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    Referer: options.referer || url
  }
  if (options.headers && typeof options.headers === 'object') {
    for (const [k, v] of Object.entries(options.headers)) {
      if (v !== undefined && v !== null && v !== '') headers[k] = String(v)
    }
  }
  if (options.cookie) headers.Cookie = options.cookie
  if (body) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded'
    headers['Content-Length'] = Buffer.byteLength(body)
  }
  const reqOptions = { method: options.method || 'GET', headers, timeout: options.timeout || DEFAULT_TIMEOUT }
  // 代理:https-proxy-agent 对 http/https 目标都可用。
  // ⚠ 这里**复用** agent(按代理地址缓存):以前每次请求都 new 一个 HttpsProxyAgent,
  //   等于每一张图都重新跟代理建立 TCP+TLS;EH 的图片页/图片主机在这种高频新建连接下
  //   很容易被 reset(实测报 ECONNRESET: Client network socket disconnected before secure
  //   TLS connection was established)。复用后 keep-alive 生效,连接数大幅下降。
  if (options.proxy) reqOptions.agent = agentFor(options.proxy)
  // 直连(没配代理 / *.hath.network 强制直连)用开了 keepAlive 的 agent:
  // 不挂 agent 就会落到 Node 全局 agent(Node 18+ 默认 keepAlive:false),
  // 每张 H@H 图都要重握手。http 目标不能挂 https.Agent(TLS 建连会失败),所以判一下协议。
  else if (u.protocol === 'https:') reqOptions.agent = directAgent
  // ★ totalTimeout:总时长上限(含收包),与 timeout(socket 空闲超时)并存。
  //   为什么不能只靠 timeout:那个只看「多久没收到字节」,一个慢慢滴数据的坏节点
  //   永不触发它 —— 实测能占着并发槽几百秒,后面的图全在排队。
  const leftMs = totalMs > 0 ? budgetLeft() : 0
  // 预算已经花完(上一次尝试吃掉了):不建连,直接按超时失败
  if (totalMs > 0 && leftMs <= 0) return reject(new Error('total-timeout'))
  let totalTimer = null
  const clearTotal = () => { if (totalTimer) { clearTimeout(totalTimer); totalTimer = null } }
  const armTotal = (ms) => {
    clearTotal()
    totalTimer = setTimeout(() => { totalTimer = null; req.destroy(new Error('total-timeout')) }, ms)
  }
  const req = lib.request(u, reqOptions, (res) => {
    // 计时器挂到响应的生命周期上:流式模式下 res 的 'end'/'close' 是「调用方读完/断开」时才来,
    // 所以总时长同样覆盖了推流阶段(缓冲模式则是收完 body 就清)。
    if (totalMs > 0) {
      res.on('end', clearTotal)
      res.on('error', clearTotal)
      res.on('close', clearTotal)
    }
    // ★ 流式模式:把原始 IncomingMessage 直接交出去,调用方边收边转,
    //   这样图片可以「一段一段地出来」(照浏览器 <img> 的行为),而不是等整包收完。
    //   注意:这个模式下重试只能覆盖「连不上/首字节前」的错误,一旦已开始推流就不能重来。
    if (options.stream) {
      // ★ 拿到响应头才可能知道体积,所以流式路径在这里**重新武装**这个 timer(从「响应头到」起算):
      //   4MB@50KB/s → 82s,而不是「20s 一刀切」把还在正常下载的大图截成破图。
      //   体积未知(分块传输,有的代理会剥掉 content-length)时折不出来,直接用宽松上限。
      //   完全不出数据的坏节点仍由 req.on('timeout')(socket 空闲 15s)兜住,这里只管总时长。
      if (totalMs > 0) {
        const bytes = Number(res.headers['content-length']) || 0
        const bySize = bytes > 0 ? (bytes / STREAM_MIN_RATE) * 1000 : STREAM_MAX_BUDGET_MS
        const allowMs = Math.min(STREAM_MAX_BUDGET_MS, Math.max(totalMs, bySize))
        armTotal(allowMs)
      }
      if (typeof options.onProgress === 'function') {
        try {
          const t = Number(res.headers['content-length']) || 0
          options.onProgress({ received: 0, total: t, ratio: t ? 0 : -1 })
        } catch (e) { /* 忽略 */ }
      }
      resolve({ status: res.statusCode, headers: res.headers, stream: res })
      return
    }
    const chunks = []
    // 下载进度(照 JHenTai 的 ImageChunkEvent):按「已收字节 / content-length」回报。
    // 没有 content-length 时报 -1,前端显示转圈而不是假百分比。
    const totalBytes = Number(res.headers['content-length']) || 0
    let received = 0
    // ⚠ 这里**不能**再加 !options.raw 的判断:图片请求恰恰是 raw: true,
    //   加了等于进度回调永远不触发(占位永远只有转圈,没有百分比)。
    if (typeof options.onProgress === 'function') {
      try { options.onProgress({ received: 0, total: totalBytes, ratio: totalBytes ? 0 : -1 }) } catch (e) { /* 忽略 */ }
    }
    res.on('data', (c) => {
      chunks.push(c)
      received += c.length
      if (typeof options.onProgress === 'function') {
        try { options.onProgress({ received, total: totalBytes, ratio: totalBytes ? Math.min(1, received / totalBytes) : -1 }) } catch (e) { /* 忽略 */ }
      }
    })
    res.on('end', () => {
      const buffer = Buffer.concat(chunks)
      resolve({
        status: res.statusCode,
        headers: res.headers,
        setCookies: Array.isArray(res.headers['set-cookie']) ? res.headers['set-cookie'] : [],
        // raw:图片等二进制别当字符串解(会把字节毁掉)
        body: options.raw ? '' : buffer.toString('utf-8'),
        buffer
      })
    })
    // ★ 必须监听响应流的 error。少了它,连接被中途重置(ECONNRESET)时
    //   Node 会把 'aborted' 抛成 uncaughtException:
    //     Error: aborted
    //       at connResetException (node:internal/errors)
    //       at TLSSocket.socketCloseListener (node:_http_client)
    //   这条错误不经过 req.on('error'),所以只能在 res 上接。
    //   用户日志里刷屏的「后台出错…:aborted」就是这一处漏了。
    res.on('error', (e) => {
      // 清掉监听,避免 destroy 时再次触发
      try { res.destroy() } catch (e2) { /* 忽略 */ }
      reject(e)
    })
    // 上游半路断开(没 end 也没 error 就被销毁):给一个明确的错误而不是静默挂起
    res.on('close', () => {
      if (!res.complete) reject(new Error('aborted'))
    })
  })
  req.on('timeout', () => req.destroy(new Error('timeout')))
  req.on('error', (e) => { clearTotal(); reject(e) })
  // 首次装表用「剩余预算」;流式路径在响应头到达后会按体积重算(见上面的 armTotal)
  if (totalMs > 0) armTotal(leftMs)
  if (body) req.write(body)
  req.end()
  })
  runOnce()
})

// 跟随一次(或多跳)重定向后再把最终响应交给调用方。
// 规则(照浏览器语义):
//   · 最多 5 跳(options.maxRedirects 可覆盖),超了就返回最后一个 3xx —— 调用方至少知道是 3xx;
//   · POST + 301/302/303 → 转成 GET 并丢掉表单;307/308 保持原方法和表单;
//   · 跨域时丢掉 Cookie(凭据不发给第三方);Referer 只在「跳出 EH 家族」时丢掉
//     (EH 内部节点切换必须保留 Referer,否则 H@H 会回 403 —— 那就等于没修);
//   · ★Set-Cookie 跨跳累积:论坛登录成功是靠 302 那一跳下发 ipb_member_id / ipb_pass_hash 的,
//     只保留最后一跳的 setCookies 会让「账号密码登录」直接失效(判成 badCredentials)。
const requestWithRedirects = async (url, options, depth, carriedCookies) => {
  const maxRedirects = Number.isFinite(options.maxRedirects) ? Math.max(0, Number(options.maxRedirects)) : 5
  const carried = Array.isArray(carriedCookies) ? carriedCookies : []
  const res = await requestOnce(url, options)
  const status = res && res.status
  const collected = (res && Array.isArray(res.setCookies)) ? carried.concat(res.setCookies) : carried
  const location = res && res.headers && res.headers.location
  if (!REDIRECT_STATUS.has(status) || !location || depth >= maxRedirects) {
    // 最终响应把「这一路收到的 Set-Cookie」全部带上,登录/取 cookie 的逻辑照旧可用
    if (res && collected.length) res.setCookies = collected
    return res
  }
  let nextUrl
  try {
    nextUrl = new URL(location, url).toString()
  } catch (e) {
    // location 是坏值:当成最终响应交出去,让调用方按状态码判断,别在这里抛
    if (res && collected.length) res.setCookies = collected
    return res
  }
  discardRedirectBody(res)
  const nextOptions = { ...options }
  // 跟随时用同一套选路口径:配了代理就一直挂着,没配代理本来就没有 proxy 可删
  if (shouldBypassProxy(nextUrl, nextOptions.proxy)) delete nextOptions.proxy
  const method = String(options.method || 'GET').toUpperCase()
  if ((status === 301 || status === 302 || status === 303) && method !== 'GET' && method !== 'HEAD') {
    nextOptions.method = 'GET'
    delete nextOptions.form
  }
  let sameOrigin = false
  try { sameOrigin = new URL(nextUrl).origin === new URL(url).origin } catch (e) { sameOrigin = false }
  if (!sameOrigin) {
    delete nextOptions.cookie
    const stayInFamily = EH_FAMILY_RE.test(nextUrl) && EH_FAMILY_RE.test(String(options.referer || url))
    if (!stayInFamily) delete nextOptions.referer
  }
  return requestWithRedirects(nextUrl, nextOptions, depth + 1, collected)
}

// ---------- 页面 HTML 缓存(照 JHenTai 的 eh_cache_manager)----------
// JHenTai 把「页面 HTML」按 (url, cookie) 缓存进 SQLite,默认 TTL 1 小时,
// 缓存键**忽略 nl 参数**(lib/src/network/eh_cache_manager.dart:38-61, 101-118;
//   TTL 在 lib/src/setting/network_setting.dart:14)。
// 收益:重进同一本书 / 翻回看过的页 / 换节点重试 —— 都是 0 请求。
// 这里用内存 LRU(重启后重新拉,不落盘:页面 HTML 体积大且时效性强,没必要长期存)。
const PAGE_CACHE_TTL_MS = 60 * 60 * 1000
const PAGE_CACHE_MAX_ENTRIES = 300
const pageCache = new Map()   // key -> { at, status, headers, body }

// 缓存键:必须忽略 keystamp / nl / fileindex 这类一次性参数,
// 否则「每次请求都是新 URL」,缓存永远不命中。
const pageCacheKey = (url, cookie) => {
  let clean = String(url || '')
    .replace(/([?&#])nl=[^&#]*/gi, '')
    .replace(/([?&;])keystamp=[^&;]*/gi, '')
    .replace(/([?&;])fileindex=[^&;]*/gi, '')
    .replace(/[?&]$/, '')
  // Cookie 决定登录态,必须参与 key(不同账号看到的页面不同)
  return clean + '\u0001' + String(cookie || '')
}

const pageCacheGet = (key) => {
  const hit = pageCache.get(key)
  if (!hit) return null
  if (Date.now() - hit.at > PAGE_CACHE_TTL_MS) { pageCache.delete(key); return null }
  // LRU:命中后移到队尾
  pageCache.delete(key)
  pageCache.set(key, hit)
  return hit
}

const pageCachePut = (key, entry) => {
  if (!entry || !entry.body) return
  pageCache.delete(key)
  pageCache.set(key, Object.assign({ at: Date.now() }, entry))
  while (pageCache.size > PAGE_CACHE_MAX_ENTRIES) {
    const oldest = pageCache.keys().next().value
    pageCache.delete(oldest)
  }
}

// 删掉某个 URL(忽略一次性参数后)的缓存。照 JHenTai removeCacheByUrl:
// 限速页/空页被缓存 1 小时 = 重试永远拿到同一份坏响应,必须先删。
const pageCacheDelete = (url, cookie) => {
  try { pageCache.delete(pageCacheKey(url, cookie)) } catch (e) { /* 忽略 */ }
}
const pageCacheClear = () => pageCache.clear()
const pageCacheStats = () => ({ entries: pageCache.size, ttlMs: PAGE_CACHE_TTL_MS })

// 对外的 request():自动跟随 301/302/303/307/308(最多 5 跳)。
// ★ 图片节点强制直连:即使调用方传了 proxy,只要目标是 *.hath.network 就不挂 agent。
//   JHenTai 就是这么做的(图片栈直连);本机实测代理对非标端口的隧道几乎全 ECONNRESET。
// ★ 站点页走页面缓存(opts.cache === false 可关闭;stream/raw 不缓存)。
const request = async (url, options = {}) => {
  const opts = options || {}
  const viaProxyOpts = shouldBypassProxy(url, opts.proxy)
    ? Object.assign({}, opts, { proxy: '' })
    : opts

  const cacheable = opts.cache !== false &&
    !opts.stream && !opts.raw &&
    String(opts.method || 'GET').toUpperCase() === 'GET'
  if (!cacheable) return requestWithRedirects(url, viaProxyOpts, 0, [])

  const key = pageCacheKey(url, viaProxyOpts.cookie)
  const hit = pageCacheGet(key)
  if (hit) {
    return {
      status: hit.status,
      headers: hit.headers,
      body: hit.body,
      buffer: Buffer.from(hit.body, 'utf8'),
      setCookies: hit.setCookies || [],
      fromCache: true
    }
  }
  const res = await requestWithRedirects(url, viaProxyOpts, 0, [])
  if (res && res.status === 200 && res.body) {
    pageCachePut(key, {
      status: res.status,
      headers: res.headers,
      body: res.body,
      setCookies: res.setCookies || []
    })
  }
  return res
}

// 从 Set-Cookie 数组里挑出关心的几项(同名后者覆盖前者;空值与 igneous=mystery 视为没有)
const pickCookies = (setCookies, names = EH_COOKIE_NAMES) => {
  const out = {}
  for (const line of setCookies || []) {
    const m = /^\s*([^=;\s]+)\s*=\s*([^;]*)/.exec(String(line))
    if (!m) continue
    const name = m[1]
    if (!names.includes(name)) continue
    const value = (m[2] || '').trim()
    if (!value || value === 'deleted' || value === 'mystery') continue
    out[name] = value
  }
  return out
}

// 补 Cookie:访问 e-hentai.org/home.php 与 exhentai.org,收集它们下发的 igneous / star
const fetchExtraCookies = async (cookies, { proxy, bases = EH_BASES } = {}) => {
  const targets = [bases.ehome + '/home.php', bases.ex + '/']
  const results = await Promise.all(targets.map(async (url) => {
    try {
      const res = await request(url, { cookie: cookieHeaderOf(cookies), proxy, referer: url })
      return pickCookies(res.setCookies)
    } catch (e) {
      return {} // 单个站点失败不影响登录结果(例如没有 igneous 时 exhentai 不可达)
    }
  }))
  return Object.assign({}, ...results)
}

// 账号密码登录。返回:
//   { ok:true,  cookies:{igneous,ipb_pass_hash,ipb_member_id,star} }
//   { ok:false, error:'emptyInput'|'captcha'|'badCredentials'|'network'|'timeout', detail? }
const passwordLogin = async ({ username, password, proxy, bases = EH_BASES } = {}) => {
  if (!String(username || '').trim() || !String(password || '')) return { ok: false, error: 'emptyInput' }
  const loginUrl = bases.forum + '/index.php?act=Login&CODE=01'
  let res
  try {
    res = await request(loginUrl, {
      method: 'POST',
      referer: bases.forum + '/index.php?act=Login&CODE=00',
      form: {
        referer: bases.forum + '/index.php?',
        b: '',
        bt: '',
        UserName: username,
        PassWord: password,
        CookieDate: 365
      },
      proxy
    })
  } catch (e) {
    const msg = String((e && e.message) || e)
    // 统一在这里归一化网络类错误,调用方(IPC)只管回给前端一个 code
    return { ok: false, error: /timeout/i.test(msg) ? 'timeout' : 'network', detail: msg }
  }
  const cookies = pickCookies(res.setCookies)
  if (!cookies.ipb_member_id || !cookies.ipb_pass_hash) {
    const html = res.body || ''
    if (/The captcha was not entered correctly/i.test(html)) return { ok: false, error: 'captcha' }
    // 论坛开着 Cloudflare 的 JS 挑战:响应头 Cf-Mitigated: challenge,页面是 "Just a moment..."。
    // 实测(2026-10-14,本机 Clash 出口)就是这么被拦的 —— 这不是密码错,不能报成 badCredentials,
    // 否则用户会一直去改密码。403 也按「被拦」处理(EH 的密码错返回的是 200 + 错误页)。
    // ★ IP 被临时封禁要先认出来:这时报「Cloudflare 挑战」会把人带偏 ——
    //   用户会以为是验证码问题,反复重试反而延长封禁。
    //   站点返回的是 200 + 一句 "This IP address has been temporarily banned …"。
    const banMatch = /The ban expires in\s*([^.<\n]+)/i.exec(html)
      || (/temporarily banned|excessive request rate/i.exec(html) ? [''] : null)
    if (banMatch) {
      return { ok: false, error: 'ipBanned', detail: String(banMatch[1] || '').trim() }
    }
    const cfChallenge = String(res.headers['cf-mitigated'] || '').toLowerCase() === 'challenge'
      || /just a moment|challenges\.cloudflare\.com/i.test(html)
      || res.status === 403
    if (cfChallenge) return { ok: false, error: 'cloudflare', detail: 'http ' + res.status }
    return { ok: false, error: 'badCredentials', detail: 'http ' + res.status }
  }
  const extra = await fetchExtraCookies(cookies, { proxy, bases })
  return { ok: true, cookies: Object.assign({ igneous: '', star: '' }, cookies, extra) }
}

// 论坛 showuser 页取用户名(JHenTai profilePage2UserInfo 的口径:.home > b > a)
const fetchUserName = async (memberId, cookies, { proxy, bases = EH_BASES } = {}) => {
  if (!memberId) return ''
  try {
    const res = await request(bases.forum + '/index.php?showuser=' + encodeURIComponent(memberId), {
      cookie: cookieHeaderOf(cookies),
      proxy
    })
    const m = /<div class="home">[\s\S]{0,600}?<b>\s*<a[^>]*>([^<]+)<\/a>/i.exec(res.body || '')
    return m ? m[1].trim() : ''
  } catch (e) {
    return ''
  }
}

// ---------- 在线阅读:把画廊各页的「真实图片地址」解析出来 ----------
// EH 的画廊页只有每页的链接(/s/<hash>/<gid>-<n>),真正的图片地址在那一页的 <img id="img" src>。
// 所以在线阅读要先把页链接收集齐,再逐页取图(限并发,失败的那页留空)。
// ★ 2026-11 新增:先拿「详情页自带的 20 条内联页链接」立刻开画(见 fetchDetailInlineLinks),
//   全量 sweep 降级成后台补全 —— 实测 977 页的画廊,全量 sweep 要 56 次请求 / 7 秒,
//   而详情页一次请求里就已经有前 20 条,足够用户从第 1 页读起来。

// 从画廊详情页 HTML 里抽「已经内联的页链接」。
// EH 的详情页(/g/<gid>/<token>/)把前 20 页缩略图直接写成 <a href="https://e-hentai.org/s/<hash>/<gid>-<n>">,
// 所以「打开在线画廊」不必先等全量 sweep 跑完,一次请求就能拿到开画所需的头几页。
// 返回 { links, total, error }:total 是页面上标的真实页数(拿不到就是 0,调用方按 links.length 兜底)
const parseDetailPageLinks = (html) => {
  const body = String(html || '')
  const links = []
  const seen = new Set()
  const re = /href="(https:\/\/e-hentai\.org\/s\/[0-9a-f]{10}\/\d+-\d+)"/gi
  let m
  while ((m = re.exec(body))) {
    const href = m[1]
    if (seen.has(href)) continue
    seen.add(href)
    links.push(href)
  }
  // 页码顺序:EH 详情页缩略图按 p=1..N 排,但同一页里可能因版式重排;
  // 按 URL 里的页码尾数(…-<gid>-<n>)升序排一次,保证「第 1 条 = 第 1 页」
  const pageNo = (u) => {
    const mm = /-(\d+)$/.exec(String(u).replace(/\/\/?$/, ''))
    return mm ? Number(mm[1]) : 0
  }
  links.sort((a, b) => pageNo(a) - pageNo(b))
  // 真实总页数:详情页信息表里的 "Length: 977 pages"
  const pm = /Length:[\s\S]{0,200}?<td[^>]*>([\d,]+)\s+pages/i.exec(body)
    || /([\d,]+)\s+pages/i.exec(body)
  const total = pm ? Number(String(pm[1]).replace(/,/g, '')) : 0
  return { links, total: Number.isFinite(total) ? total : 0, error: links.length ? '' : 'noInline' }
}

// 取详情页并抽出内联页链接(1 次请求)。失败返回空 links,调用方退回全量 sweep。
const fetchDetailInlineLinks = async (galleryUrl, { proxy, cookie } = {}) => {
  if (!galleryUrl) return { links: [], total: 0, error: 'noUrl' }
  const res = await request(galleryUrl, { proxy, cookie, timeout: 20000 })
  const body = res && res.body ? res.body : ''
  if (!body) return { links: [], total: 0, error: 'empty' }
  const out = parseDetailPageLinks(body)
  out.status = res && res.status
  return out
}
// ---------- 缩略图分页(照 JHenTai parseImageHrefTask)----------
// JHenTai 的口径(gallery_download_task_runner.dart:110-165):
//   ① 第 serialNo 页属于第 serialNo ~/ thumbnailsCountPerPage 个缩略图分页;
//   ② 只请求那一个分页 ?p=N,用「Showing a - b of c images」拿到这页覆盖的页号区间;
//   ③ c(tmp)同时给出**真实总页数**,不用再把每个 ?p= 都翻一遍去数;
//   ④ 这一页解析失败只重试这一页,绝不用「没解析到新链接 = 到头了」来收工。
//
// 旧实现是「从 ?p=0 一路并发扫到没有新链接为止」,有两个致命口子(实测复现):
//   · EH 限速/封禁时回的是 **HTTP 200 + 一句纯文本**(不是 4xx),stats.failed 仍是 0,
//     于是第二遍补扫不触发 —— 尾页链接静默丢失,那几页永远「页链接缺失」;
//   · 一个分页里哪怕只有 1 条被挤掉,也会让「整段没有新链接」提前 break,
//     后面所有分页一条都不再请求 —— 这就是「最后几张卡住」。
// 现在分页数由详情页给出,每页独立解析、独立重试,一个分页坏掉不会牵连其它分页。
const detailRangeOf = (body) => {
  const s = String(body || '')
  // <p class="gpc">Showing 161 - 200 of 1,034 images</p>
  const m = /Showing\s+([\d,]+)\s*-\s*([\d,]+)\s+of\s+([\d,]+)\s+images/i.exec(s)
  if (!m) return null
  const n = (v) => Number(String(v).replace(/,/g, ''))
  return { from: n(m[1]), to: n(m[2]), count: n(m[3]) }
}

// 缩略图分页总数(照 JHenTai _detailPageDocument2ThumbnailsPageCount:分页条最后一个页号)
//
// ★★ 这里原来是「按 class=ptds 抓 td,再取倒数几个格子里的数字」,实战里全错:
//   ① 那个正则 <td[^>]*class="[^"]*ptds?[^"]*"[^>]*>[\s\S]*?</td> 只会命中 ptdd(「<」)
//      和第一个 ptds(「1」)—— 分页条里后面那些**没有 class 的 td**(2、3、4…7)一个都匹配不到;
//   ② 于是循环拿到的是「1」,直接 return 1 → pages=1 → 只翻第 0 页 → **只收到 20 条链接**。
//   表现就是每本都停在 20 页:122 页的画廊也只下前 20 页,然后被判成「已完成」。
//
//   现在改成:直接从分页条(以及整页)里所有 ?p=N 取最大 N,页数 = N+1。
//   这比数格子稳 —— 分页条会截断显示(1 2 3 4 5 6 7 >),但 ?p= 链接本身覆盖到最后一页。
const detailPageCountOf = (body) => {
  const s = String(body || '')
  // 优先只看分页条那一段,避免页面别处的 ?p= 参数干扰
  const pager = (() => {
    const i = s.indexOf('class="ptt"')
    if (i < 0) return s
    const j = s.indexOf('</table>', i)
    return j > i ? s.slice(i, j) : s.slice(i, i + 4000)
  })()
  const maxP = (seg) => {
    let max = 0
    const re = /[?&]p=(\d+)/g
    let m
    while ((m = re.exec(seg))) {
      const v = Number(m[1])
      if (Number.isFinite(v) && v > max) max = v
    }
    return max
  }
  // ?p 是**0 基**的:?p=6 表示第 7 页 → 总页数 = 6+1
  let max = maxP(pager)
  if (!max) max = maxP(s)      // 分页条没抓到就退回整页
  if (max > 0) return max + 1
  // 一条 ?p= 都没有 = 只有一页
  return 1
}

// 详情页的页链接:优先按 #gdt 的缩略格取(照 JHenTai),取不到再退回全局正则。
const detailThumbLinks = (body) => {
  const s = String(body || '')
  const out = []
  const seen = new Set()
  const push = (u) => {
    const href = String(u || '').trim()
    if (!href || seen.has(href)) return
    seen.add(href)
    out.push(href)
  }
  const gdt = /<div[^>]*id="gdt"[\s\S]*?(?=<div[^>]*id="(?!gdt)|<\/body)/i.exec(s)
  const region = gdt ? gdt[0] : s
  const re = /href="(https?:\/\/[^"]*\/s\/[0-9a-f]{10}\/\d+-\d+)"/gi
  let m
  while ((m = re.exec(region))) push(m[1])
  if (!out.length) {
    const re2 = /href="(https?:\/\/[^"]*\/s\/[0-9a-f]{10}\/\d+-\d+)"/gi
    while ((m = re2.exec(s))) push(m[1])
  }
  return out
}

// 请求一个缩略图分页并解析(带 JHenTai 的 maxAttempts 语义:只重试这一页,页面缓存会先清掉)
const fetchDetailPage = async (galleryUrl, p, { proxy, cookie, maxAttempts = 5, beforeRetry = null, gate = null } = {}) => {
  const u = p === 0 ? galleryUrl : galleryUrl + (galleryUrl.includes('?') ? '&' : '?') + 'p=' + p
  let lastErr = null
  for (let attempt = 0; attempt < Math.max(1, maxAttempts); attempt++) {
    try {
      // 重试前清掉页面缓存:否则限速页/空页会被缓存 1 小时,重试等于白试
      if (attempt > 0 && typeof beforeRetry === 'function') beforeRetry(u)
      // 全局速率 + 并发槽(照 JHenTai:解析分页也排在同一个 executor 里)
      if (gate && gate.acquire) await gate.acquire()
      const res = gate && gate.slot
        ? await gate.slot(() => request(u, { proxy, cookie, timeout: 20000 }))
        : await request(u, { proxy, cookie, timeout: 20000 })
      const body = res && res.body ? res.body : ''
      if (!body) { lastErr = new Error('empty'); continue }
      const links = detailThumbLinks(body)
      if (!links.length) {
        // 200 但没缩略格 = 限速页 / 封禁页 / 成人确认页:必须当失败重试,不能当「这是最后一页」
        lastErr = new Error('noThumbs: ' + body.replace(/\s+/g, ' ').slice(0, 80))
        continue
      }
      return { links, range: detailRangeOf(body), pageCount: detailPageCountOf(body), status: res.status }
    } catch (e) {
      lastErr = e
    }
    await new Promise(r => setTimeout(r, Math.min(4000, 400 * Math.pow(2, attempt))))
  }
  throw lastErr || new Error('detailPageFailed')
}

// 按「页范围」抓一段页链接:给后台增量补全用(每次只推进 [from, to) 这一段,不重头再扫)。
// 与 listGalleryPageLinks 共用同一套「分页 → 页链接」口径;并发宽同样夹在 1~12。
//
// ⚠ 两个必须处理的现实:
//   ① **同一段内会重复** —— EH 的 ?p=N 在 N 超过「这个画廊的缩略图分页数」时会回同一批内容
//      (小画廊更是每一页 ?p= 都返回同样的几条),所以段内必须按 href 去重。
//   ② **和已拿到的会重复** —— 调用方已经内联了前 20 条,这里必须把它们过滤掉,
//      否则补回来的「第 21 条」其实是第 1 条,前端按序号落位就会整本错位。
// 因此这里既做段内去重,也接收 known(已拥有的页链接)做过滤;返回的一定是**全新**的链接。
const fetchGalleryPageRange = async (galleryUrl, { from = 0, to = 0, proxy, cookie, batch = 8, known = null, stats, maxAttempts = 5, gate = null } = {}) => {
  const found = []
  const seen = new Set(Array.isArray(known) ? known : [])
  const width = Math.max(1, Math.min(Number(batch) || 8, 12))
  const hi = Math.max(Number(to) || 0, Number(from) || 0)
  for (let base = Number(from) || 0; base < hi; base += width) {
    const idx = []
    for (let i = 0; i < width && base + i < hi; i++) idx.push(base + i)
    // 每个分页独立请求、独立重试(照 JHenTai parseImageHrefTask):
    // 某一页被限速不会让整段「没有新链接」从而提前收工。
    const results = await Promise.all(idx.map(async (p) => {
      try {
        const r = await fetchDetailPage(galleryUrl, p, {
          proxy,
          cookie,
          maxAttempts,
          gate,
          beforeRetry: (u) => pageCacheDelete(u, cookie)
        })
        return r.links
      } catch (e) {
        if (stats) { stats.failed = (stats.failed || 0) + 1; stats.lastError = String((e && e.message) || e) }
        return []
      }
    }))
    let added = 0
    for (const arr of results) {
      for (const href of arr) {
        if (seen.has(href)) continue
        seen.add(href)
        found.push(href)
        added++
      }
    }
    // ⚠ 只有「所有分页都请求失败」才提前收工;只要有一个分页成功,就不能用 added===0 判定到头
    //   (那正是旧版丢尾页的地方:一个分页里少一条,后面所有分页都不再请求)
    if (!added && !results.some(a => a.length)) break
  }
  return found
}
const listGalleryPageLinks = async (galleryUrl, { proxy, cookie, limit = 40, maxPages = 200, batch = 8, onPage, stats, shouldStop = null, maxAttempts = 5, gate = null } = {}) => {
  const links = []
  const seen = new Set()
  const addAll = (arr) => {
    let added = 0
    for (const href of arr || []) {
      if (seen.has(href)) continue
      seen.add(href)
      links.push(href)
      added++
      if (links.length >= limit) break
    }
    return added
  }
  // ① 先取第 0 个缩略图分页:它同时给出「这页覆盖的页号区间」和**真实总页数**
  //    (照 JHenTai:pageCount 来自 .gpc 的 "of N images",不是靠数链接数出来的)
  let first = null
  try {
    first = await fetchDetailPage(galleryUrl, 0, {
      proxy,
      cookie,
      maxAttempts,
      gate,
      beforeRetry: (u) => pageCacheDelete(u, cookie)
    })
  } catch (e) {
    if (stats) { stats.failed = (stats.failed || 0) + 1; stats.lastError = String((e && e.message) || e) }
  }
  if (!first || !first.links.length) {
    if (stats && !stats.lastEmpty) stats.lastEmpty = 'http 200, 首个缩略图分页无缩略格(限速/封禁/需登录?)'
    return links
  }
  addAll(first.links)
  if (stats) { stats.pages = 1; stats.raw = (stats.raw || 0) + first.links.length }
  if (first.range && first.range.count) {
    // EH 给的是 1 基页号:imageNoFrom = 1 - 1 = 0
    if (stats) stats.imageCount = first.range.count
  }
  // ② 分页总数:优先用第一个分页里解析到的分页条,取不到就按「总页数 / 每页条数」估算
  const perPage = Math.max(1, first.links.length)
  let pages = Number(first.pageCount) || 0
  const known = Number((first.range && first.range.count) || 0)
  if (!pages && known) pages = Math.ceil(known / perPage)
  if (!pages) pages = 1
  pages = Math.min(pages, Math.max(1, Number(maxPages) || 200))

  // ③ 剩余分页:并发翻(上限 12 —— 再多容易招 EH 限速),每个分页独立重试。
  //    ⚠ 判断「到头了」只看「这一页请求是否成功」,绝不看「有没有新链接」:
  //      限速页是 200 + 纯文本,按新链接判断会把尾页整段丢掉。
  const width = Math.max(1, Math.min(Number(batch) || 8, 12))
  for (let p = 1; p < pages; p += width) {
    if (typeof shouldStop === 'function' && shouldStop()) break
    if (links.length >= limit) break
    const idx = []
    for (let i = 0; i < width && p + i < pages; i++) idx.push(p + i)
    const results = await Promise.all(idx.map(async (page) => {
      try {
        return await fetchDetailPage(galleryUrl, page, {
          proxy,
          cookie,
          maxAttempts,
          gate,
          beforeRetry: (u) => pageCacheDelete(u, cookie)
        })
      } catch (e) {
        if (stats) { stats.failed = (stats.failed || 0) + 1; stats.lastError = String((e && e.message) || e) }
        return null
      }
    }))
    let okPages = 0
    for (const r of results) {
      if (!r) continue
      okPages++
      if (stats) { stats.pages = (stats.pages || 0) + 1; stats.raw = (stats.raw || 0) + r.links.length }
      addAll(r.links)
    }
    if (typeof onPage === 'function') onPage(links.length)
    // 整批都失败 = 网络/限速彻底不通,再翻也没意义
    if (!okPages) break
  }
  return links
}

// 一页图片页 → { url: 正常图, originalUrl: 原图(没有则空), page: 这一页的地址 }
// 原图口径与 modules/ehDownload.js、JHenTai 的 _downloadUrlFor 一致:页面上「Download original」那句的链接
const resolvePageImageInfo = async (pageUrl, opts = {}) => {
  const { proxy, cookie } = opts
  // nl=<key>:EH 每次打开图片页都会下发一个新的 nl 值(页面里 return nl('...'))。
  // 带上它再请求一次 = 让 EH 重新挑一个 H@H 节点(JHenTai 的 _reParseImageUrlAndDownload 同理)。
  // 这正是用户看到的 ?nl=42598-498016:节点挂了/被限速时,换一个节点重试往往就好了。
  const reloadKey = String(opts.reloadKey || '')
  const u = reloadKey
    ? pageUrl + (pageUrl.includes('?') ? '&' : '?') + 'nl=' + encodeURIComponent(reloadKey)
    : pageUrl
  // timeout / retries 允许调用方覆盖:阅读器的解析链要「快速失败」,
  // 不能沿用默认的 20s×3 次(单页最坏 60.9s,4 轮就是 245 秒)。
  const timeout = Number.isFinite(opts.timeout) ? Number(opts.timeout) : 20000
  const retries = Number.isFinite(opts.retries) ? Number(opts.retries) : undefined
  // totalTimeout 同样透传:阅读器「换节点」时会调这里,那一步是占着图片并发槽做的,
  // 不能让它按默认重试跑满 60.9s。(注意:重定向跟随是逐跳调用,预算是**每跳**一份)
  const totalTimeout = Number.isFinite(opts.totalTimeout) ? Number(opts.totalTimeout) : undefined
  const res = await request(u, { proxy, cookie, timeout, retries, totalTimeout, referer: pageUrl })
  const body = res.body || ''
  const m = /<img[^>]*id="img"[^>]*src="([^"]+)"/i.exec(body) || /<img[^>]*src="([^"]+)"[^>]*id="img"/i.exec(body)
  const om = /href="(https?:\/\/[^"]+)"[^>]*>[^<]*Download\s+original/i.exec(body)
  const nlm = /return nl\('([^']+)'\)/i.exec(body)
  return { url: m ? m[1] : '', originalUrl: om ? om[1] : '', page: pageUrl, reloadKey: nlm ? nlm[1] : '' }
}

const resolvePageImage = async (pageUrl, opts = {}) => {
  const info = await resolvePageImageInfo(pageUrl, opts)
  return info.url
}

// 返回 { ok, images, total, collected }
const galleryPageImages = async ({ url, proxy, cookie, limit = 40, concurrency = 4 } = {}) => {
  if (!url) return { ok: false, error: 'noUrl', images: [], items: [], total: 0 }
  const links = await listGalleryPageLinks(url, { proxy, cookie, limit, maxPages: 200 })
  if (!links.length) return { ok: false, error: 'noPages', images: [], items: [], total: 0 }
  const items = new Array(links.length).fill(null)
  let cursor = 0
  const worker = async () => {
    while (cursor < links.length) {
      const i = cursor++
      try {
        const info = await resolvePageImageInfo(links[i], { proxy, cookie })
        items[i] = info.url ? info : null
      } catch (e) {
        items[i] = null
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, links.length)) }, worker))
  const kept = items.filter(Boolean)
  // images 给阅读器(只有地址);items 给下载用(带原图与图片页地址)
  return { ok: true, images: kept.map(it => it.url), items: kept, total: links.length, collected: links.length }
}

// ---------- EH 账号收藏(照 JHenTai requestAddFavorite / requestRemoveFavorite)----------
// POST /gallerypopups.php?gid=&t=&act=addfav;表单 favcat/favnote/apply/update。
// 分类是 0-9;取消收藏 = favcat 传 'favdel'。
const ehSiteBase = (bases, site) => {
  const b = bases || EH_BASES
  return String(site || '').includes('e-hentai') ? b.ehome : b.ex
}
const setFavorite = async ({ gid, token, favcat = 0, note = '', remove = false, site = '', proxy, cookie, bases = EH_BASES } = {}) => {
  if (!gid || !token) return { ok: false, error: 'noGid' }
  const url = `${ehSiteBase(bases, site)}${bases.popup || '/gallerypopups.php'}?gid=${gid}&t=${token}&act=addfav`
  const form = remove
    ? { favcat: 'favdel', favnote: '', apply: 'Apply Changes', update: 1 }
    : { favcat: String(favcat), favnote: note || '', apply: 'Add to Favorites', update: 1 }
  const res = await request(url, { method: 'POST', form, proxy, cookie, referer: url, timeout: 20000 })
  const body = res.body || ''
  if (/sadpanda|sad panda/i.test(body)) return { ok: false, error: 'notLoggedIn' }
  return { ok: res.status >= 200 && res.status < 400, status: res.status }
}

// 收藏夹分类名与数量(照 JHenTai favoritePage2FavoriteTagsAndCounts,对着真实页面改的):
// 每个分类是一个 <div class="fp" onclick="...favcat=N">,里面有 count(第一个 div,加粗数字)、
// .i(title="Favorites N")、name(最后一个 div)。名字优先取 .i 的 title,取不到再退回最后一个 div 的文本。
const favoriteCategories = async ({ site = '', proxy, cookie, bases = EH_BASES } = {}) => {
  const url = ehSiteBase(bases, site) + (bases.favorite || '/favorites.php')
  const res = await request(url, { proxy, cookie, referer: url, timeout: 20000 })
  const body = String(res.body || '')
  const out = []
  const chunks = body.split(/<div class="fp"/i).slice(1)
  for (const chunk of chunks) {
    const idxM = /favcat=(\d+)/i.exec(chunk)
    const titleM = /title="([^"]*)"/i.exec(chunk)
    const countM = /<div[^>]*>\s*(\d+)\s*<\/div>/i.exec(chunk)
    if (!idxM && !titleM) continue
    const index = idxM ? Number(idxM[1]) : out.length
    let name = titleM ? titleM[1].trim() : ''
    if (!name) {
      const divs = chunk.match(/<div[^>]*>([^<]*)<\/div>/gi) || []
      const last = divs.length ? divs[divs.length - 1].replace(/<[^>]*>/g, '').trim() : ''
      name = last || ('Favorite ' + index)
    }
    out.push({ index, name, count: countM ? Number(countM[1]) : -1 })
  }
  out.sort((a, b) => a.index - b.index)
  return out
}

// ---------- 种子列表(照 JHenTai torrentPage2GalleryTorrent)----------
// GET /gallerytorrents.php?gid=&t=;每条种子在一个 <form> 里,取名称/大小/做种/下载/发布者/是否过期
const galleryTorrents = async ({ gid, token, site = '', proxy, cookie, bases = EH_BASES } = {}) => {
  if (!gid || !token) return { ok: false, error: 'noGid', torrents: [] }
  const url = `${ehSiteBase(bases, site)}${bases.torrent || '/gallerytorrents.php'}?gid=${gid}&t=${token}`
  const res = await request(url, { proxy, cookie, referer: url, timeout: 20000 })
  const body = String(res.body || '')
  const torrents = []
  const forms = body.split(/<form/i).slice(1)
  for (const block of forms) {
    // ⚠ 这里原本是 /\.torrent/ —— 少写一个 t,会把 URL 截成 ".torren"(少一个 t),
    //   于是「打开种子」下载到的是坏链接。用 \.torrent 完整匹配。
    const link = /<a[^>]+href="(https?:\/\/[^"]+\.torrent)"[^>]*>([^<]*)<\/a>/i.exec(block)
    if (!link) continue
    const flat = block.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ')
    const pick = (re) => { const m = re.exec(flat); return m ? m[1].trim() : '' }
    const num = (s) => { const m = /(\d+)/.exec(s || ''); return m ? Number(m[1]) : 0 }
    const hash = /([0-9a-f]{40})/i.exec(link[1])
    // 发布时间:真实页面里是 <span style="color:red">2026-10-10 23:38</span> 这类时间戳,
    // 取第一个像日期的 span(别取最后一个 —— 末尾还有 tracker announce 那种 span)
    const spans = [...block.matchAll(/<span[^>]*>([^<]*)<\/span>/gi)].map(m => m[1].trim()).filter(Boolean)
    const postTime = spans.find(s => /^\d{4}-\d{2}-\d{2}/.test(s)) || spans.find(s => /ago$/i.test(s)) || ''
    // 名称里常带 HTML 实体(&amp; &quot; &#39; 等):不解码的话界面上显示成 "[FOE &amp; JINGG]"
    const decodeEntities = (s) => String(s || '')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&nbsp;/g, ' ')
    torrents.push({
      name: decodeEntities(String(link[2] || '').trim()) || 'torrent',
      url: link[1],
      magnet: hash ? 'magnet:?xt=urn:btih:' + hash[1] : '',
      // 大小带单位(真实页面是「Size:</span> 27.15 MiB」,只取第一个词会丢掉单位)
      size: pick(/Size:\s*([\d.]+\s*[KMGT]?i?B)/i) || pick(/Size:\s*([^ ]+)/i),
      seeds: num(pick(/Seeds:\s*(\d+)/i)),
      peers: num(pick(/Peers:\s*(\d+)/i)),
      downloads: num(pick(/Downloads:\s*(\d+)/i)),
      uploader: pick(/Uploader:\s*([^ <]+)/i),
      postTime,
      // 过期种子:发布时间那格带 style="color:red"(JHenTai 同判法)
      outdated: /<span[^>]*style="[^"]*color:\s*red[^"]*"[^>]*>[^<]*<\/span>/i.test(block)
    })
  }
  return { ok: true, torrents }
}

module.exports = {
  EH_COOKIE_NAMES,
  EH_BASES,
  // 浏览器 UA:index.js 的 get-ex-webpage / post-ex-form 用 node-fetch 发页面请求,
  // 必须带同一份 UA(否则 node-fetch 自报 "node-fetch/1.0",EH 直接回限速页)。别复制第二份。
  BROWSER_UA,
  cookieHeaderOf,
  // 已有 "a=1; b=2" 串补上 nw/datatags(渲染进程传来的 Cookie 只含登录四项)
  ensureEhCookies,
  request,
  // 图片节点判定(所有调用方共用一个口径:图片直连,站点走代理)
  isEhImageHost,
  shouldBypassProxy,
  // 页面 HTML 缓存(照 JHenTai 的 eh_cache_manager,TTL 1h)
  pageCacheClear,
  pageCacheStats,
  // 单条缓存删除(照 JHenTai removeCacheByUrl):换节点重试前必须先清,否则重试拿到同一份坏响应
  pageCacheDelete,
  // 代理 agent 缓存(index.js 的 get-ex-webpage 要复用它,别再每次 new HttpsProxyAgent)
  agentFor,
  // 代理地址补协议(host:port → http://host:port)
  normalizeProxyUrl,
  pickCookies,
  fetchExtraCookies,
  passwordLogin,
  fetchUserName,
  parseDetailPageLinks,
  fetchDetailInlineLinks,
  fetchGalleryPageRange,
  listGalleryPageLinks,
  // 照 JHenTai parseImageHrefTask 的分页口径(整页解析 + 只重试这一页 + 用 .gpc 拿真实总页数)
  fetchDetailPage, detailRangeOf, detailPageCountOf, detailThumbLinks,
  resolvePageImage,
  resolvePageImageInfo,
  galleryPageImages,
  setFavorite,
  favoriteCategories,
  galleryTorrents
}
