// 网页版 HTTP 服务
// - 提供 dist/ 构建后的前端页面
// - POST /api/ipc/:channel 把浏览器请求分派到 ipcMain 处理器
// - GET /api/events SSE 推送(消息/进度/阅读器图片)
// - GET /api/file 提供封面与阅读图片(限定在数据目录与漫画库内)
// - GET /api/list-dir 供网页版文件夹选择器使用
const express = require('express')
const path = require('path')
const fs = require('fs')
const sharp = require('sharp')
const TRANSCODE_MAX_BYTES = 24 * 1024 * 1024
// ★ 2026-11:WebP→progressive JPEG 默认**关闭**(与桌面版同一套设置项)。
//   实测每张多 62–94ms CPU、体积涨 95%(q90)/32%(q80);阅读器里收益不稳定,
//   默认直通原始 WebP 更快。设置里打开 ehWebpTranscode 才转。
const transcodeToProgressiveJpeg = async (buffer, quality) => {
  if (!buffer || buffer.length > TRANSCODE_MAX_BYTES) return null
  try {
    const q = Number.isFinite(Number(quality)) ? Math.round(Number(quality)) : 82
    const out = await sharp(buffer, { animated: false })
      .jpeg({ quality: Math.min(100, Math.max(50, q)), progressive: true, mozjpeg: false })
      .toBuffer()
    return (out && out.length) ? out : null
  } catch (e) {
    return null
  }
}
const os = require('os')
const { ipcMain, setBroadcast } = require('./web-electron-shim.js')
const { STORE_PATH } = require('./modules/init_folder_setting.js')
const auth = require('./modules/auth.js')
const iprules = require('./modules/iprules.js')
const ehLogin = require('./modules/ehLogin.js')
// 出网分流(图片直连 / 站点走代理)由 modules/ehLogin.js 的 request() 统一负责
// 在线图片磁盘缓存(与桌面版 index.js 共用同一份实现)
// MAX_BYTES = 磁盘缓存的单张上限(4MB):流式路径要不要「整包攒下来落盘」按它判,别在本地另写一份
const { createCache: createEhImageCache, MAX_BYTES: IMG_DISK_MAX_BYTES } = require('./modules/ehImageCache.js')
// EH 取图限速器(令牌桶 + 熔断冷却)与魔数嗅探,与桌面版 index.js 共用同一份实现
const { createEhRateLimiter, sniffUpstreamHead, isImageMagic, isBanPage } = require('./modules/ehRateLimit.js')
const ehRate = createEhRateLimiter({})
auth.loadUsers(STORE_PATH)
iprules.loadRules(STORE_PATH)

const PORT = parseInt(process.env.WEB_PORT || '10000', 10)
const DIST_DIR = path.join(__dirname, 'dist')
const INDEX_HTML = path.join(DIST_DIR, 'index.html')

// index.js 通过 start({ getSetting, withAccount, settingForAccount }) 注入:
//   getSetting        —— 当前上下文下的设置(兼容保留)
//   withAccount       —— 把一次请求包进「该账户」的上下文(多账户并发互不干扰)
//   settingForAccount —— 取出某账户的设置对象(/api/file 的目录白名单用)
let getSetting = () => ({})
// 额外的放行目录(下载目录/移动目标):由 index.js 注入
let extraAllowedRoots = () => []
let withAccount = async (username, fn) => fn(username)
let settingForAccount = async () => getSetting()
// 会话 → 配置名:白名单 IP 的伪会话没有真实账户,沿用默认配置(setting.json)
const profileNameOf = (session) => {
  const name = session && session.username
  return (!name || name === 'whitelist') ? '' : name
}

const app = express()
// 登录接口单独压到 8kb:它在鉴权之前,全局放一个大 limit 等于给匿名用户开内存放大器。
// body-parser 解析过会置 req._body,后面的全局 parser 会自动跳过,不会重复解析。
app.use('/api/auth/login', express.json({ limit: '8kb' }))
app.use(express.json({ limit: '16mb' }))
app.disable('x-powered-by')

// ---------- IP 访问控制:黑名单全局拒绝 / 白名单免登录 ----------
const clientIp = (req) => String(req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, '')
// 黑名单:命中即拒绝一切请求(页面/API/SSE/静态资源),视为"无法连接"
app.use((req, res, next) => {
  if (iprules.isBlacklisted(clientIp(req))) {
    return res.status(403).send('Forbidden: 您的 IP 已被列入黑名单,无法访问')
  }
  next()
})

// ---------- 账户系统(普通账户只读 / 管理员全部功能) ----------
const TOKEN_COOKIE = 'emm_token'
const parseCookies = (req) => {
  const result = {}
  const header = req.headers.cookie
  if (!header) return result
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx > 0) {
      // 畸形 cookie(如 emm_token=%)会让 decodeURIComponent 抛 URIError。
      // 它是同步抛在 async handler 里 → Express 4 不接 → 请求永久挂起。这里必须容错。
      try {
        result[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim())
      } catch {
        result[part.slice(0, idx).trim()] = part.slice(idx + 1).trim()
      }
    }
  }
  return result
}
const sessionOf = (req) => {
  if (!auth.isEnabled()) return null
  // 白名单 IP:免登录直接访问(视为管理员);黑名单已在全局中间件拒绝
  if (iprules.isWhitelisted(clientIp(req))) {
    return { username: 'whitelist', role: 'admin', whitelisted: true }
  }
  return auth.getSession(parseCookies(req)[TOKEN_COOKIE])
}
// 统一登录校验:启用账户系统后,/api/file(封面与阅读图片)、/api/list-dir(目录列表)、
// /browse(目录浏览页)等都不能匿名访问 —— 未登录一律 401。
// 说明:白名单 IP 在 sessionOf 里已被视为管理员,所以白名单用户不受影响;
//       未配置 WEB_ADMIN_USER 时账户系统未启用,auth.isEnabled() 为 false,行为与旧版一致。
const requireLogin = (req, res, next) => {
  if (auth.isEnabled() && !sessionOf(req)) {
    return res.status(401).send('Unauthorized: 请先登录后再访问')
  }
  next()
}

// ---------- 绅士漫画登录页代理(网页版:在本页里完成登录) ----------
// 站点登录强制滑块验证码,服务端直接 POST 过不去;这里把站点登录页**经我们自己的代理**塞进 iframe:
// 用户在页面里自己拖滑块,登录后的 Cookie 落在这个代理会话里,再由前端取走存进设置。
// 每个浏览器一个 jar(用 HttpOnly cookie 认人),多开也不会串。
const WNACG_PROXY_PATH = '/wnacg-proxy/'
const WNACG_PROXY_TOKEN_COOKIE = 'emm_wnacg_proxy'
// 绅士漫画登录 iframe 的会话 jar。
// ★ 必须有上限 + 清理:以前是裸 Map,每个不带 cookie 的请求都会新建一个 jar,
//   永不删除 —— 长时间运行(尤其被扫描器/多标签刷)会一路涨内存。
//   现在:最多保留 200 个会话,超出淘汰最老的;并且每小时清一次 2 小时没动过的。
const wnacgProxyJars = new Map()
const WNACG_PROXY_JAR_MAX = 200
const WNACG_PROXY_JAR_TTL = 2 * 60 * 60 * 1000
const touchWnacgProxyJar = (token, jar) => {
  // 用「删除再插入」把最近使用的顶到 Map 末尾(插入序),淘汰时从头部删最老
  wnacgProxyJars.delete(token)
  wnacgProxyJars.set(token, jar)
  if (wnacgProxyJars.size > WNACG_PROXY_JAR_MAX) {
    const oldest = wnacgProxyJars.keys().next().value
    if (oldest !== undefined && oldest !== token) wnacgProxyJars.delete(oldest)
  }
}
setInterval(() => {
  const now = Date.now()
  for (const [tok, jar] of wnacgProxyJars) {
    const at = Number(jar && jar.__at) || 0
    if (at && now - at > WNACG_PROXY_JAR_TTL) wnacgProxyJars.delete(tok)
  }
}, 60 * 60 * 1000).unref?.()

const wnacgProxyHost = () => {
  const s = (typeof getSetting === 'function' ? getSetting() : {}) || {}
  return String(s.wnacgHost || 'www.wnacg.com').replace(/^https?:\/\//i, '').replace(/\/+$/, '')
}
const wnacgProxySessionOf = (req, res) => {
  const known = parseCookies(req)[WNACG_PROXY_TOKEN_COOKIE]
  let token = known && wnacgProxyJars.has(known) ? known : ''
  if (!token) {
    token = Math.random().toString(36).slice(2) + Date.now().toString(36)
  }
  let jar = wnacgProxyJars.get(token)
  if (!jar) {
    jar = new Map()
    res.append('Set-Cookie', `${WNACG_PROXY_TOKEN_COOKIE}=${token}; HttpOnly; Path=/; SameSite=Lax`)
  }
  // 记录最后访问时间(给上面的 TTL 清理用),并把它顶到 LRU 末尾
  jar.__at = Date.now()
  touchWnacgProxyJar(token, jar)
  return { token, jar }
}
const wnacgProxyJarOf = (req, res) => wnacgProxySessionOf(req, res).jar

// 用户在设置里填过的账号密码:临时存在这个会话上(5 分钟),
// 登录页 iframe 载入后自己取回来填好 —— 不用再输一遍。
const wnacgProxyCreds = new Map()
const WNACG_PROXY_CREDS_TTL = 5 * 60 * 1000
const wnacgProxyCredsGet = (token) => {
  const c = wnacgProxyCreds.get(token)
  if (!c) return null
  if (Date.now() - c.at > WNACG_PROXY_CREDS_TTL) { wnacgProxyCreds.delete(token); return null }
  return c
}
const wnacgProxyCookieHeader = (jar) => [...jar.entries()].map(([k, v]) => k + '=' + v).join('; ')
const wnacgProxyAbsorb = (jar, upstream) => {
  for (const c of ((upstream && upstream.setCookies) || [])) {
    const kv = String(c).split(';')[0]
    const i = kv.indexOf('=')
    if (i > 0) jar.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim())
  }
}
// 站点页面里的根路径(/themes/…、/users-…、'/index.php…')要改到代理前缀下,
// 否则 CSS/JS/XHR 全打到我们自己的根上,登录页会是个没样式的空壳。
const wnacgProxyRewrite = (text) => String(text)
  .replace(/(\b(?:href|src|action)=["'])\/(?!\/)/g, '$1' + WNACG_PROXY_PATH)
  .replace(/url\(\s*\/(?!\/)/g, 'url(' + WNACG_PROXY_PATH)
  .replace(/(["'])\/(index\.php|users-|albums|photos-|themes\/|statics\/|favicon\.ico|feed\.html)/g, '$1' + WNACG_PROXY_PATH + '$2')

// 塞进代理后的登录页:取回刚才存的账号密码填进表单,然后替用户点一下「登錄」,
// 这样弹窗里出现的下一步就是滑块,而不是又让你输一遍账号密码。
const WNACG_AUTOFILL = `<script>(function () {
  var n = 0
  function fill(c) {
    var f = document.getElementById('login_form')
    if (!f) return false
    var u = f.querySelector('input[name="login_name"]')
    var p = f.querySelector('input[name="login_pass"]')
    if (!u || !p) return false
    if (c.username && !u.value) u.value = c.username
    if (c.password && !p.value) p.value = c.password
    return true
  }
  fetch('/api/wnacg-proxy/creds', { credentials: 'include' })
    .then(function (r) { return r.json() })
    .then(function (d) {
      if (!d || !d.ok || !d.username) return
      var t = setInterval(function () {
        n += 1
        if (fill(d)) {
          clearInterval(t)
          setTimeout(function () {
            var b = document.querySelector('#login_form input[name="submit"]')
            if (b) b.click()
          }, 300)
        } else if (n > 40) { clearInterval(t) }
      }, 250)
    })
    .catch(function () {})
})()</script>`

const rawBodyOf = (req) => new Promise((resolve) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => resolve(Buffer.concat(chunks)))
  req.on('error', () => resolve(Buffer.alloc(0)))
})

app.use(WNACG_PROXY_PATH, requireLogin, async (req, res) => {
  // ★必须包进「该账户」的上下文:代理 / 站点域名都存在账户自己的设置里,
  //   直接 getSetting() 拿到的是默认配置(没有代理)→ 一进代理就 fetch failed。
  return withAccount(profileNameOf(sessionOf(req)), async () => {
  const host = wnacgProxyHost()
  const jar = wnacgProxyJarOf(req, res)
  const rest = req.originalUrl.slice(WNACG_PROXY_PATH.length - 1)
  const target = 'https://' + host + rest
  try {
    // 出网统一走 ehLogin.request:它按域名决定直连/代理,并且已经处理了重定向与 Set-Cookie。
    // (这里不能用全局 fetch:它认不了 HttpsProxyAgent,直连站点必失败。)
    let form = null
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const raw = await rawBodyOf(req)
      const text = raw && raw.length ? raw.toString('utf8') : ''
      if (text) form = Object.fromEntries(new URLSearchParams(text))
      else if (req.body && typeof req.body === 'object') form = req.body
    }
    const upstream = await ehLogin.request(target, {
      proxy: ((typeof getSetting === 'function' ? getSetting() : {}) || {}).proxy,
      method: req.method,
      form,
      cookie: wnacgProxyCookieHeader(jar),
      referer: 'https://' + host + '/',
      headers: {
        'X-Requested-With': req.headers['x-requested-with'] || '',
        Accept: req.headers['accept'] || ''
      },
      raw: true,
      timeout: 20000,
      retries: 1
    })
    wnacgProxyAbsorb(jar, upstream)
    const ctype = String((upstream.headers && upstream.headers['content-type']) || 'text/html; charset=utf-8')
    const buf = (upstream && upstream.buffer) ? upstream.buffer : Buffer.from(String((upstream && upstream.body) || ''), 'utf8')
    res.status(Number(upstream.status) || 200)
    res.setHeader('Content-Type', ctype)
    res.setHeader('Cache-Control', 'no-store')
    if (/text\/html|text\/css|javascript|application\/json/i.test(ctype)) {
      let out = wnacgProxyRewrite(buf.toString('utf8'))
      // 只在登录页里注入自动填表脚本
      if (/text\/html/i.test(ctype) && out.includes('id="login_form"')) {
        out = out.replace('</body>', WNACG_AUTOFILL + '</body>')
      }
      res.send(out)
    } else {
      res.end(buf)
    }
  } catch (e) {
    res.status(502).send('代理登录页失败:' + String((e && e.message) || e))
  }
  })
})

// 暂存/取回本次登录要用的账号密码(只在服务端内存里,5 分钟过期)
app.post('/api/wnacg-proxy/creds', requireLogin, (req, res) => {
  const { token } = wnacgProxySessionOf(req, res)
  const body = req.body || {}
  wnacgProxyCreds.set(token, {
    username: String(body.username || ''),
    password: String(body.password || ''),
    at: Date.now()
  })
  res.json({ ok: true })
})
app.get('/api/wnacg-proxy/creds', requireLogin, (req, res) => {
  const { token } = wnacgProxySessionOf(req, res)
  const c = wnacgProxyCredsGet(token)
  if (!c || !c.username) return res.json({ ok: false })
  res.json({ ok: true, username: c.username, password: c.password })
})

// 登录状态 + Cookie:iframe 里登录成功后,前端靠这个接口把 Cookie 取走
app.get('/api/wnacg-proxy/status', requireLogin, async (req, res) => {
  return withAccount(profileNameOf(sessionOf(req)), async () => {
  const host = wnacgProxyHost()
  const jar = wnacgProxyJarOf(req, res)
  try {
    const upstream = await ehLogin.request('https://' + host + '/users-users_fav.html', {
      proxy: ((typeof getSetting === 'function' ? getSetting() : {}) || {}).proxy,
      cookie: wnacgProxyCookieHeader(jar),
      referer: 'https://' + host + '/',
      raw: true,
      timeout: 20000,
      retries: 1
    })
    wnacgProxyAbsorb(jar, upstream)
    const html = (upstream && upstream.buffer) ? upstream.buffer.toString('utf8') : ''
    // 未登录时站点给的是「您沒有權限,需要登錄!」那种空壳页(既没有列表也没有登录表单),
    // 所以不能只看有没有 login_form —— 必须认这句提示。
    const loggedIn = !!html && !/您沒有權限|您没有权限/.test(html) && !/users-check_login/.test(html)
    res.json({ ok: true, loggedIn, cookie: loggedIn ? wnacgProxyCookieHeader(jar) : '' })
  } catch (e) {
    res.json({ ok: false, error: String((e && e.message) || e) })
  }
  })
})

const setSessionCookie = (res, token) => {
  // 一年有效(登录后一直保持,直到用户主动退出登录)
  res.setHeader('Set-Cookie', `${TOKEN_COOKIE}=${token}; HttpOnly; Path=/; Max-Age=31536000; SameSite=Lax`)
}
const clearSessionCookie = (res) => {
  res.setHeader('Set-Cookie', `${TOKEN_COOKIE}=; HttpOnly; Path=/; Max-Age=0`)
}

// 登录失败限流。
// 双维度:
//   · 账户维度(u:)—— 阈值放宽到 20 次/60s,避免别人用 5 次错误密码就把真实用户永久锁死;
//   · 来源 IP 维度(i:)—— 阈值 30 次/5min,挡住换用户名撞库。
// 以前只按 username 计数且成功登录不清零,等于给了攻击者一个「定向锁死管理员」的开关。
const loginThrottle = new Map() // key -> { fails, lockUntil }
const userKey = (username) => 'u:' + String(username || '-')
const ipKey = (ip) => 'i:' + String(ip || '-')
const throttleWait = (key) => {
  const t = loginThrottle.get(key)
  if (!t) return 0
  if (t.lockUntil && Date.now() < t.lockUntil) return Math.ceil((t.lockUntil - Date.now()) / 1000)
  return 0
}
const throttleBump = (key, limit, lockMs) => {
  const t = loginThrottle.get(key) || { fails: 0, lockUntil: 0 }
  t.fails += 1
  if (t.fails >= limit) {
    t.lockUntil = Date.now() + lockMs
    t.fails = 0
  }
  loginThrottle.set(key, t)
}
const throttleFail = (username, ip) => {
  throttleBump(userKey(username), 20, 60 * 1000)
  throttleBump(ipKey(ip), 30, 5 * 60 * 1000)
}
const throttleClear = (username, ip) => {
  // 成功登录必须无条件清空,否则失败计数会一直累加到下一次手误就锁死
  loginThrottle.delete(userKey(username))
  loginThrottle.delete(ipKey(ip))
}

// 只读账户(viewer)允许的 IPC 通道:浏览/阅读/搜索类;写操作一律 403
const VIEWER_ALLOWED_CHANNELS = new Set([
  'load-setting', 'load-book-list', 'get-folder-tree', 'load-collection-list', 'load-manga-image-list', 'load-novel-content',
  // 库列表/活动库快照是纯读:切库失败时前端要靠它把界面状态拉回后端权威值,
  // 不给 viewer 会导致「回滚了界面、后端其实已切成功」的错位无法自愈。
  'get-libraries',
  'open-url', 'show-file', 'open-local-book', 'get-default-manga-reader',
  'get-locale', 'get-path-sep', 'copy-text-to-clipboard', 'copy-image-to-clipboard', 'image-file-info', 'image-file-mtime',
  'read-text-from-clipboard', 'update-window-title', 'switch-fullscreen',
  'set-viewer-active', 'set-progress-bar', 'extract-image-text',
  'ai-translate-text', 'ai-list-images',
  'list-title-translation-models', 'query-character-origins', 'test-title-translation',
  'request-thumbnails',
  // ---------- EH 在线阅读(只读) ----------
  // 这几个是网页版看 EH 在线画廊的必经通道;以前漏在白名单外,只读账户下:
  //   · 在线列表/详情/评论全空(get-ex-webpage 403 → DOMParser 拿到空文档)
  //   · 阅读器一直转圈(eh-gallery-page-links / eh-page-image 403 → 页链接和图片地址都拿不到)
  //   · 详情页预览条全空(book-preview-images 403)
  // 它们都只「读远端页面/读本地文件」,不写任何东西,所以对只读账户开放是安全的。
  'get-ex-webpage', 'eh-gallery-page-links', 'eh-gallery-page-links-fill', 'eh-page-image', 'eh-gallery-pages', 'book-preview-images',
  // 与 book-preview-images 同族:只读本地图片文件算出 GIF 首帧缓存,不泄露书名/不写任何东西。
  // 不加这条的话,网页版只读账户每次开详情/侧栏都会被 403 → 静默降级成动图(GIF 首帧能力对 viewer 失效)。
  'preview-thumbs',
  // 取「上一次 get-ex-webpage 失败的原因」,只读内存里的一个对象
  'eh-webpage-last-error',
  // 绅士漫画「加入書架」:提交站点弹窗页自己的表单(只写远端收藏夹,不碰本地文件)
  'post-ex-form',
  // 绅士漫画账号密码直登:只 POST 到站点换回 Cookie,不写本地文件
  'wnacg-password-login',
  // EH 登录诊断:只列出本机装了哪些浏览器 + Electron 的 UA,是纯读(给设置界面显示
  // 「登录窗口借的是哪个浏览器」)。没装浏览器时它很重要 —— 那就是「过不了人机验证」的原因。
  'eh-login-diagnose',
  // EH 账号密码直登 / Cookie 登录:只 POST 到站点换回 Cookie,不写本地文件(与 wnacg 同性质)
  'eh-password-login', 'eh-cookie-login',
  // ---------- EH 下载 ----------
  // ⚠ 下载是会**写文件**的操作(往下载目录写图片、写 downloads.json),
  //   按「读放行 / 写限管理员」的既有语义本不该放给只读账户;
  //   但用户明确要求「只读账户也要能下载」,所以这里显式放开,并且只放开 eh-download-* 这一组,
  //   其它写操作(删除书、改设置、移动文件……)仍然只在 ADMIN_ONLY_CHANNELS / 不在本表里。
  // ★这里放开通道不等于放开目录:只读账户的「写哪儿 / 读哪儿」由 index.js 收口在
  //   setting.downloadPath 之内 —— eh-download-gallery 忽略 saveDir、eh-download-files 越界回空、
  //   eh-download-action 的 resume/restart 要求记录落在下载目录内(restart 会 rmSync,最危险)。
  //   判定依据是下面分发时塞进 event 的 _emmRole,所以**不要**再在这里做路径特判,保持单一出口。
  'eh-download-gallery', 'eh-download-page', 'eh-download-records', 'eh-download-files',
  'eh-download-action', 'eh-download-clear', 'eh-download-set-tags', 'eh-download-page-by-index',
  // 绅士漫画下载(阅读=下拉阅读逐页图;Server1/2=站点下载页两条线路):
  // 与 eh-download-* 同组 —— 会写文件,但按「只读账户也能下载」的语义放行。
  // remove 只删任务记录(不删文件),和 eh-download-action 的「仅删除记录」同级。
  // action = 右栏那几颗按钮(暂停/继续/重下/仅删除记录/删除记录和文件),
  // 与 EH 的 eh-download-action 同级;删除文件同样只允许删「保存目录之内」的那一件。
  // move 是把下好的漫画移进本地库,属于写操作,和 move-downloads 一样**不给**只读账户。
  'wnacg-download', 'wnacg-download-remove', 'wnacg-download-action',
])

// 账户/写操作类敏感通道:即使将来有人不小心把它们加进 viewer 白名单,也必须管理员才行。
// 背景:index.js 的 requireAdmin() 在 WEB_MODE 直接 return null(它假设 web-server 会拦),
// 所以服务端实际上只有这一道闸 —— 必须显式白名单化,而不是靠「没写进白名单」这种默示约定。
const ADMIN_ONLY_CHANNELS = new Set([
  'auth-add-user', 'auth-remove-user', 'auth-change-password', 'auth-list-users',
  'save-setting', 'reset-setting', 'import-setting', 'save-settings',
  'delete-local-book', 'move-local-book', 'rename-local-book', 'ai-save-text',
  'ai-colorize-image', 'open-path', 'show-file',
  // 重新生成封面 = 删旧封面文件 + 写库(coverPath/hash/页数),属于写操作,只给管理员
  'regenerate-cover',
])

// 只读账户读取设置时抹掉敏感信息。
// 口径改「宁可多抹」:凡是能当凭据用的字段一律不发给 viewer。
// 尤其 webUsername/webPassword —— 它们是桌面端远程模式用来登录这台 NAS 的管理员口令(明文)。
const VIEWER_SETTING_BLOCKLIST = new Set([
  'igneous', 'ipb_pass_hash', 'ipb_member_id', 'star', 'proxy', 'cookie',
  'openaiApiKey', 'titleTranslationApiKey',
  'upscaleApiKey', 'colorizeApiKey', 'ocrApiKey', 'colorizeApiUrl', 'ocrApiUrl',
  'aiApiProfiles', 'webUsername', 'webPassword', 'remoteUsername', 'remotePassword',
])
const sanitizeSettingForViewer = (setting) => {
  const out = {}
  for (const [key, value] of Object.entries(setting || {})) {
    if (!VIEWER_SETTING_BLOCKLIST.has(key)) out[key] = value
  }
  return out
}

// ---------- SSE ----------
// 每个浏览器标签页一条长连接。这里必须自己管住「死连接」和「慢客户端」:
//   · 客户端关页面时 req 的 'close' 一定会来;但代理超时/断电/拔网线不会 ——
//     以前只靠 req.on('close'),死连接会永远留在 Set 里,心跳每 25s 往一个已销毁的 socket 上写,
//     Node 会异步 emit 'error',没人监听就是 uncaughtException(进程退出,浏览器一直转圈)。
//   · 慢客户端(标签页被浏览器节流/手机切后台)会让 res.write 的缓冲区无限涨,内存一路飙,
//     最后整进程 GC 停顿 —— 界面「点不动」的另一种成因。
// 现在:error/close/aborted 都摘链;写之前看积压,超阈值先跳过本次推送、再超就断开这条连接;
//       客户端总数也有上限,超出时踢掉最老的一条(同一标签页反复刷新不会越积越多)。
// 当前所有 SSE 长连接(每个浏览器标签页一条)
const sseClients = new Set()
const SSE_MAX_CLIENTS = 32
const SSE_SKIP_BUFFER = 1 * 1024 * 1024 // 积压 >1MB:这次推送直接跳过(客户端本来就追不上)
const SSE_KILL_BUFFER = 4 * 1024 * 1024 // 积压 >4MB:认为这条连接已死,断开
const sseDrop = (res) => {
  if (!res) return
  res._emmDead = true
  sseClients.delete(res)
  try { res.end() } catch (e) { /* 忽略 */ }
}
const sseWrite = (res, payload) => {
  if (!res || res._emmDead) return false
  try {
    if (res.writableLength > SSE_KILL_BUFFER) { sseDrop(res); return false }
    if (res.writableLength > SSE_SKIP_BUFFER) return false
    res.write(payload)
    return true
  } catch (e) {
    sseDrop(res)
    return false
  }
}
const broadcast = (channel, arg) => {
  const payload = `data: ${JSON.stringify({ channel, arg })}\n\n`
  // viewer(只读账户)不推送扫描/管理类消息,只保留阅读器图片等必要推送
  const isAdminOnly = channel === 'send-message' || channel === 'send-action'
  for (const res of [...sseClients]) {
    if (isAdminOnly && res._emmViewer) continue
    sseWrite(res, payload)
  }
}
setBroadcast(broadcast)

app.get('/api/events', (req, res) => {
  if (auth.isEnabled() && !sessionOf(req)) {
    res.status(401).end()
    return
  }
  // 记录该连接的角色,广播时用于过滤只读账户
  const sess = sessionOf(req)
  res._emmViewer = !!sess && sess.role === 'viewer'
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  // 连接数上限:超出时踢最老的一条(刷新页面时旧连接可能还没被 GC)
  if (sseClients.size >= SSE_MAX_CLIENTS) {
    const oldest = sseClients.values().next().value
    if (oldest) sseDrop(oldest)
  }
  sseClients.add(res)
  res.write('retry: 3000\n\n')
  // 告诉前端「这条流是通的」:断线重连后前端据此补一次任务记录(断线期间的事件是补不回来的)
  sseWrite(res, `data: ${JSON.stringify({ channel: 'sse-ready', arg: { at: Date.now() } })}\n\n`)
  const cleanup = () => { sseClients.delete(res) }
  req.on('close', cleanup)
  req.on('aborted', cleanup)
  res.on('close', cleanup)
  res.on('error', cleanup)
})
// 心跳,避免代理/浏览器把空闲连接掐掉
setInterval(() => {
  for (const res of [...sseClients]) sseWrite(res, ': ping\n\n')
}, 25000).unref()

// ---------- 登录 / 登出 / 当前用户 ----------
app.post('/api/auth/login', async (req, res) => {
  const username = String(req.body?.username || '').trim()
  const password = String(req.body?.password || '')
  const ip = clientIp(req)
  const wait = Math.max(throttleWait(userKey(username)), throttleWait(ipKey(ip)))
  if (wait) return res.status(429).json({ ok: false, error: `尝试过于频繁,请 ${wait} 秒后再试` })
  const user = auth.verify(username, password)
  if (!user) {
    throttleFail(username, ip)
    return res.status(401).json({ ok: false, error: '用户名或密码错误' })
  }
  throttleClear(username, ip)
  const token = auth.createSession(user)
  setSessionCookie(res, token)
  // 登录即加载该账户的设置(同名账户在 Win 与 NAS 共用同一份)
  try { await settingForAccount(user.username) } catch (e) { console.log('[profile] 加载账户设置失败:', String((e && e.message) || e)) }
  res.json({ ok: true, username: user.username, role: user.role })
})

app.post('/api/auth/logout', (req, res) => {
  auth.destroySession(parseCookies(req)[TOKEN_COOKIE])
  clearSessionCookie(res)
  res.json({ ok: true })
})

app.get('/api/auth/me', (req, res) => {
  const session = sessionOf(req)
  if (!session) return res.status(401).json({ ok: false, error: '未登录' })
  res.json({ ok: true, username: session.username, role: session.role })
})

// ---------- 基础信息 ----------
app.get('/api/info', (req, res) => {
  const session = sessionOf(req)
  // 滑动续期:每次打开页面都把有效期续满,长期不用也不会突然掉登录
  const tok = parseCookies(req)[TOKEN_COOKIE]
  if (tok && auth.getSession(tok)) setSessionCookie(res, tok)
  res.json({
    webMode: true,
    pathSep: path.sep,
    // 与主进程同一口径:版本号 + 构建时间戳(见 index.js 的 appVersion)
    version: (() => {
      const pkg = require('./package.json')
      return pkg.buildTime ? (pkg.version + '+' + pkg.buildTime) : pkg.version
    })(),
    port: PORT,
    auth: auth.isEnabled(),
    role: session ? session.role : null,
    username: session ? session.username : null,
  })
})

// ---------- IPC 桥 ----------
// 看门狗:浏览器对同一个源只有 6 条并发连接。任何一个 handler 永不返回,就永久占掉一条;
// 占满 6 条之后,页面连 CSS、封面、SSE 都发不出去 —— 表现就是
// 「点着点着所有按钮都没反应,重新打开浏览器一直转圈」。
// 以前 /api/ipc 完全没超时,而 handler 里不少路径是在 await 网络(取页面/取图/解析),
// 站点限速时一挂就是几分钟。这里兜一层:超时就回 504 把连接放掉。
// ⚠ 超时只是「不再等」,后台任务(下载/扫描)自己继续跑,进度照旧走 SSE。
//   长任务通道给 30 分钟,普通通道 2 分钟 —— 短通道挂 2 分钟一定是出问题了,
//   早点把连接还回连接池,比让整个界面陪葬好。
// 默认 2 分钟。排障时可用 EMM_IPC_TIMEOUT_MS 临时调小(例如 5000)来定位是哪个通道卡住。
const IPC_TIMEOUT_DEFAULT_MS = Math.max(1000, Number(process.env.EMM_IPC_TIMEOUT_MS) || 2 * 60 * 1000)
const IPC_TIMEOUT_LONG_MS = 30 * 60 * 1000
const IPC_LONG_CHANNELS = new Set([
  'load-book-list', 'import-sqlite', 'move-downloads', 'move-downloads-one',
  'move-local-book', 'delete-local-book', 'rename-local-book', 'regenerate-cover',
  'ai-colorize-image', 'ai-translate-text', 'extract-image-text', 'ai-save-text',
  'eh-debug-download', 'eh-debug-links', 'wnacg-download', 'eh-download-gallery',
])
const ipcTimeoutOf = (channel) => {
  // wnacg-download 是「整本跑完才 resolve」的长作业,3 小时还没返回才算异常(与前端同一口径)
  if (channel === 'wnacg-download') return 3 * 60 * 60 * 1000
  return IPC_LONG_CHANNELS.has(channel) ? IPC_TIMEOUT_LONG_MS : IPC_TIMEOUT_DEFAULT_MS
}
const IPC_TIMED_OUT = Symbol('ipc-timeout')

app.post('/api/ipc/:channel', async (req, res) => {
  const channel = req.params.channel
  const args = Array.isArray(req.body?.args) ? req.body.args : []
  const fakeEvent = {
    sender: { send: broadcast },
    returnValue: undefined,
    // 把「这次请求是谁」带进 index.js:index.js 的 requireAdmin() 在 WEB_MODE 下恒返回 null
    // (它假设角色校验在 web-server 做),所以 handler 里拿不到角色。凡是「必须按角色收紧」的
    // 逻辑(例如 eh-download-* 对只读账户只许读写 downloadPath 内),都要靠这个字段判断。
    // 桌面版走的是真实 IpcMainInvokeEvent,没有这个字段 → index.js 视为管理员,行为不变。
    _emmRole: '',
  }
  // 账户权限:未登录 401;普通账户(viewer)只允许浏览类通道,写操作 403
  let session = null
  if (auth.isEnabled()) {
    session = sessionOf(req)
    if (!session) return res.status(401).json({ ok: false, error: '未登录,请先登录' })
    fakeEvent._emmRole = String(session.role || '')
    if (session.role !== 'admin') {
      if (ADMIN_ONLY_CHANNELS.has(channel)) {
        return res.status(403).json({ ok: false, error: '只读账户无此权限(请使用管理员账户)' })
      }
      // load-book-list(scan=true) 会触发扫描建库(写操作),普通账户只能加载现有列表。
      // 闸门必须和 handler 用同一套布尔语义:以前这里写 `=== true`、handler 写 `if (scan)`,
      // 传 1 或 "1" 就能绕过(已实测)。
      const wantScan = args[0] === true || args[0] === 1 || args[0] === 'true' || args[0] === '1'
      if (channel === 'load-book-list' && wantScan) {
        return res.status(403).json({ ok: false, error: '只读账户无此权限(请使用管理员账户)' })
      }
      if (!VIEWER_ALLOWED_CHANNELS.has(channel)) {
        return res.status(403).json({ ok: false, error: '只读账户无此权限(请使用管理员账户)' })
      }
    }
  }
  // 用「该账户自己的设置」处理这次请求:多账户同时在线也互不干扰。
  // 外面套一层超时:到点就回 504 释放连接,不让一条永不返回的 handler 把浏览器连接池吃干净。
  const timeoutMs = ipcTimeoutOf(channel)
  let timer = null
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(IPC_TIMED_OUT), timeoutMs)
    if (timer.unref) timer.unref()
  })
  const work = withAccount(profileNameOf(session), async () => {
    try {
      const handler = ipcMain._handlers.get(channel)
      if (handler) {
        const result = await handler(fakeEvent, ...args)
        // 普通账户读取设置时抹掉敏感信息(cookie / API 密钥 / 代理)
        const finalResult = (auth.isEnabled() && sessionOf(req)?.role === 'viewer' && channel === 'load-setting')
          ? sanitizeSettingForViewer(result)
          : result
        return { status: 200, body: { ok: true, result: finalResult === undefined ? null : finalResult } }
      }
      const onHandler = ipcMain._onHandlers.get(channel)
      if (onHandler) {
        onHandler(fakeEvent, ...args)
        return { status: 200, body: { ok: true, result: fakeEvent.returnValue === undefined ? null : fakeEvent.returnValue } }
      }
      return { status: 404, body: { ok: false, error: `未知的 IPC 通道: ${channel}` } }
    } catch (e) {
      return { status: 500, body: { ok: false, error: String(e?.message || e) } }
    }
  })
  let out
  try {
    out = await Promise.race([work, timeoutPromise])
  } catch (e) {
    out = { status: 500, body: { ok: false, error: String(e?.message || e) } }
  } finally {
    if (timer) clearTimeout(timer)
  }
  // 客户端已经走了(刷新/关页面):没必要再写回包,更不能往已销毁的响应上写
  if (res.writableEnded || res.destroyed) return
  if (out === IPC_TIMED_OUT) {
    console.warn(`[ipc] ${channel} 超过 ${Math.round(timeoutMs / 1000)}s 未返回,已释放连接(后台任务继续跑)`)
    return res.status(504).json({ ok: false, error: '请求超时:服务器仍在后台处理,稍后刷新即可;若反复出现请查看日志' })
  }
  return res.status(out.status).json(out.body)
})

// ---------- 文件服务(封面 / 阅读图片) ----------
// 「数据目录里到底哪些子目录该发给浏览器」—— 白名单,不是黑名单。
// 绝不整目录放行 STORE_PATH:那里同时住着 users.json / sessions.json / setting*.json /
// *.sqlite / log.txt,一条 GET 就能把管理员 token 和 EH cookie 端走(已实测复现)。
const STORE_SUBDIRS = ['cover', 'viewer', 'tmp', 'download-covers', 'upscaled', 'custom-assets', 'libraries']
// 第二层:即使将来有人又把某个根目录加回来,这些文件也一律拒发。
const DENY_BASENAME = /^(users|sessions|iprules|libraries|collectionList|bootstrap|nas-session|downloads|tag-translation|secret_key|log)\./i
const DENY_EXT = /\.(json|jsonl|sqlite|sqlite3|db|log|env|pem|key|crt|p12|tmp|bak)$/i
const DENY_SEGMENT = /(^|[\\/])(\.trash|node_modules|\.git)([\\/]|$)/i
// 解析真实路径:软链一律跟到底,防止「库里放个软链指到 /etc」绕过前缀校验
const realOrResolve = (p) => {
  try { return fs.realpathSync(p) } catch { return path.resolve(p) }
}
const isUnder = (child, parent) => child === parent || child.startsWith(parent + path.sep)
const isDeniedFile = (p) => {
  const base = path.basename(p)
  return DENY_BASENAME.test(base) || DENY_EXT.test(base) || DENY_SEGMENT.test(p)
}

const allowedRoots = (setting) => {
  const s = setting || getSetting() || {}
  // 相对路径按「用户数据目录」解析,必须和 index.js 的 resolveDownloadRoot 保持同一规则:
  // 否则「相对下载目录」实际被写到 STORE_PATH 下,而白名单按进程 cwd 解析 → 网页版一律 403。
  const localRoot = (p) => {
    const t = String(p == null ? '' : p).trim()
    if (!t) return ''
    return path.isAbsolute(t) ? t : path.join(STORE_PATH, t)
  }
  // 多库:活动库 + 所有库的路径 + 元数据目录。
  // ⚠️ 桌面路径(path)与网页/容器路径(pathWeb)都要放行 ——
  //    以前只放行 path,网页版读 NAS 上的书时图片一律 403,表现就是「阅读器一直白」。
  // 库数据目录(每库的 cover / viewcache / 缩放缓存)也要放行:
  // 用户把它指到数据目录之外时,封面与阅读缓存在网页版会 403
  const libraryPaths = Array.isArray(s.libraries)
    ? s.libraries.flatMap(l => [l.path, l.pathWeb, l.dataPath, l.dataPathWeb])
    : []
  const roots = [
    // 数据目录下只放行这几个「本来就是公开图片」的子目录(见 STORE_SUBDIRS 注释)
    ...STORE_SUBDIRS.map(d => path.join(STORE_PATH, d)),
    localRoot(s.library),
    // 下载目录 / 移动目标目录:下载预览要读这些文件,不放开的话网页版会一律 403(预览全是「加载失败」)
    localRoot(s.downloadPath), localRoot(s.moveDefaultPath), localRoot(s.moveSinglePath),
    ...libraryPaths,
    ...(extraAllowedRoots() || []),
  ].filter(Boolean)
  return [...new Set(roots.map(realOrResolve))]
}

app.get('/api/file', requireLogin, async (req, res) => {
  const raw = String(req.query.path || '')
  // 前端 img 标签可能自带 ?id= 缓存参数,去掉
  const clean = raw.split('?id=')[0]
  // 先解真实路径(软链跟到底),再做前缀比较
  const p = realOrResolve(clean)
  if (isDeniedFile(p)) return res.status(403).send('Forbidden')
  // 用「这个账户」的库列表放行(桌面路径与容器路径都算),多账户并发各读各的
  const roots = allowedRoots(await settingForAccount(profileNameOf(sessionOf(req))))
  const ok = roots.some(root => isUnder(p, root))
  if (!ok) return res.status(403).send('Forbidden')
  if (!fs.existsSync(p) || !fs.statSync(p).isFile()) return res.status(404).send('Not found')
  // 缓存策略分三档(1.11.0):
  //  ① 封面(共享 cover 目录,文件名稳定)→ 长缓存;
  //  ② 阅读器自己生成的图(缩略图/缩放缓存/改名副本,文件名唯一且内容不会变)→ immutable 永久缓存:
  //     同一页来回滚动 = 零请求,这是网页版/远程模式最直接的提速点;
  //  ③ 其它(漫画库原图、压缩包解压产物:文件名可能在不同漫画间重名,内容也可能被超分替换)
  //     → 强制校验;Express sendFile 自带 ETag/Last-Modified,内容没变会返回 304,不再重传整张图。
  //     注意:这一档绝不能发 immutable,否则超分替换原文件后会一直显示旧图。
  // 封面现在按库存放:<数据目录>/libraries/<库名>/cover/
  const coverDir = path.join(STORE_PATH, 'cover')
  const isCover = p.startsWith(coverDir + path.sep)
    || (p.startsWith(path.join(STORE_PATH, 'libraries') + path.sep) && p.includes(path.sep + 'cover' + path.sep))
  const isGeneratedImage = /^(thumb_|rsz_|resized_|rename_)/.test(path.basename(p))
  res.sendFile(p, {
    headers: isCover
      ? { 'Cache-Control': 'public, max-age=86400' }
      : isGeneratedImage
        ? { 'Cache-Control': 'public, max-age=31536000, immutable' }
        : { 'Cache-Control': 'private, max-age=0, must-revalidate' }
  })
})

// ---------- 目录列表(网页版文件夹/文件选择器) ----------
// EH 在线图片代理:原图主机(*.hath.network)浏览器直连基本不可达,
// 在线读图与页预览一律由服务端带 Cookie + 代理取回再转发。
// 只放行 EH 的几个域名 —— 否则这就是一个「服务端任意 URL 代理」。
const EX_IMAGE_HOST_RE = /^https:\/\/([^/]+\.)?(hath\.network|ehgt\.org|e-hentai\.org|exhentai\.org)(:\d+)?\//i
// 紳士漫畫(wnacg)的封面/缩略图图床:与桌面版 emm-eh 同一份白名单
const WNACG_IMAGE_HOST_RE = /^https:\/\/([^/]+\.)?(qy0\.ru|wnacg[0-9a-z.-]*\.(com|ru|org|net|cc|link))(:\d+)?\//i
// ---------- EH 图片:内存缓存 + 有界并发 + 失败重试 ----------
// 用户反馈「在线图片一直失败 / 很慢,自己开网站却又快又少失败」。三个原因:
//   ① 每张图都现取、没有缓存 —— 翻回上一页、来回滚就又打一次 EH;
//   ② 阅读器一次会请求几十张,并发几十个连接直奔 hath 节点,很容易被限速/握手失败,
//      表现就是「大面积加载失败」;
//   ③ 失败一次就认输,没有重试。
// 这里补齐:LRU 内存缓存(TTL)、同时最多 N 个取图、失败快速重试一次、超时下调。
const IMG_CACHE_MAX_BYTES = 600 * 1024 * 1024
const IMG_CACHE_TTL = 30 * 60 * 1000
// 回到 6:12 是「磁盘缓存全命中」时代的经验值,冷启动补抓几千张时会被 EH 判
// excessive request rate 封出口 IP;6 + 令牌桶(8/s)能把补抓压到 EH 的容忍线内。
const IMG_MAX_CONCURRENCY = 6
const imgCache = new Map()
let imgCacheBytes = 0
const imgCacheGet = (url) => {
  const hit = imgCache.get(url)
  if (!hit) return null
  if (Date.now() - hit.at > IMG_CACHE_TTL) {
    imgCacheBytes -= hit.buffer.length
    imgCache.delete(url)
    return null
  }
  imgCache.delete(url)
  imgCache.set(url, hit)
  return hit
}
// 写内存缓存。
// ★ 以前这里只 imgCache.set,**从不累加 imgCacheBytes、也从不淘汰** ——
//   IMG_CACHE_MAX_BYTES(600MB)形同虚设,Map 只增不减。
//   绅士漫画一屏几十张封面、翻几页就上千张,内存一路涨到 V8 老生代打满,
//   GC 疯狂停顿 → 「浏览一会儿就卡死、然后突然全部涌出来」。
const imgCacheEvictTo = (targetBytes) => {
  // Map 的迭代顺序 = 插入顺序,最老的在最前;删除时顺便把字节数减回去
  for (const [k, v] of imgCache) {
    if (imgCacheBytes <= targetBytes) break
    imgCache.delete(k)
    imgCacheBytes -= v.buffer.length
  }
}
// 内存缓存单张上限 512KB(与桌面版 index.js 的 EH_IMG_MEM_MAX_BYTES 同一口径)。
// 大图交给磁盘缓存(仍然收)和浏览器自己的 private 缓存,内存 Map 只服务「翻回上一页立刻出图」。
const IMG_MEM_MAX_BYTES = 512 * 1024
const imgCachePut = (url, buffer, type) => {
  if (!buffer || !buffer.length) return
  // 单张超过 512KB 的不进内存缓存(磁盘缓存仍会留住它)
  if (buffer.length > IMG_MEM_MAX_BYTES) return
  const prev = imgCache.get(url)
  if (prev) {
    imgCacheBytes -= prev.buffer.length
    imgCache.delete(url)
  }
  imgCache.set(url, { buffer, type, at: Date.now() })
  imgCacheBytes += buffer.length
  // 超预算:一次收到 80% 以下,避免频繁触发(批量淘汰比逐张淘汰省 CPU)
  if (imgCacheBytes > IMG_CACHE_MAX_BYTES) {
    imgCacheEvictTo(Math.floor(IMG_CACHE_MAX_BYTES * 0.8))
  }
}

// ---------- 在线图片磁盘缓存(与桌面版 emm-eh:// 共用 modules/ehImageCache.js) ----------
// key 规则、淘汰策略、魔数嗅探只有一份实现,两边行为一致。
// 摘要:EH 图片 URL 里的 keystamp 实测 5–6 分钟失效,但 /h/<sha1>-<bytes>-<w>-<h>/ 是内容寻址的,
//      抹掉 keystamp/fileindex/xres 再哈希 → key 长期有效,重启后依然命中。
const ehImgDisk = createEhImageCache({ dir: () => path.join(STORE_PATH, 'ehimgcache') })
// get() 是 async(读盘不能阻塞事件循环),调用点必须 await
const ehImgDiskGet = (url) => ehImgDisk.get(url)
const ehImgDiskPut = (url, buffer) => ehImgDisk.put(url, buffer)
const trimEhImgCache = (maxFiles) => ehImgDisk.trim(maxFiles)
// ---------- 图片并发槽 ----------
// ★ 排队必须有超时。以前 acquireImgSlot 是裸 Promise:
//   并发 12 个槽被慢请求(单次 15s × 2 轮 = 30s)占满后,后面所有请求无限堆积,
//   浏览器那边早已超时/放弃,服务端队列却还在长 ——
//   等前面的陆续结束就「一次性全放行」,表现正是用户说的
//   「先一直转圈 → 突然全部涌出来 + 界面卡顿」。
//   现在:排队最多等 IMG_SLOT_WAIT_MS,超时立刻回 503,浏览器会按 img 的 error 处理,
//   不会再给服务端堆无意义的活儿;队列也有上限,超出直接拒绝。
const IMG_SLOT_WAIT_MS = 12000
const IMG_WAIT_QUEUE_MAX = 64
let imgRunning = 0
const imgWaiters = []
const acquireImgSlot = () => new Promise((resolve, reject) => {
  if (imgRunning < IMG_MAX_CONCURRENCY) { imgRunning += 1; return resolve() }
  if (imgWaiters.length >= IMG_WAIT_QUEUE_MAX) {
    const e = new Error('img queue full'); e.code = 'QUEUE_FULL'; return reject(e)
  }
  let settled = false
  const waiter = () => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    resolve()
  }
  const timer = setTimeout(() => {
    if (settled) return
    settled = true
    // 从队列里摘掉自己(可能已经被 shift 走了,indexOf 兜底)
    const i = imgWaiters.indexOf(waiter)
    if (i >= 0) imgWaiters.splice(i, 1)
    const e = new Error('img slot timeout'); e.code = 'SLOT_TIMEOUT'
    reject(e)
  }, IMG_SLOT_WAIT_MS)
  imgWaiters.push(waiter)
})
const releaseImgSlot = () => {
  const next = imgWaiters.shift()
  if (next) next()
  else imgRunning = Math.max(0, imgRunning - 1)
}

app.get('/api/ex-image', requireLogin, async (req, res) => {
  const url = String(req.query.url || '')
  const isEhImg = EX_IMAGE_HOST_RE.test(url)
  if (!isEhImg && !WNACG_IMAGE_HOST_RE.test(url)) return res.status(400).send('bad url')
  // 换节点的窄判据(与桌面版 index.js 的 isHathNode 同一口径):只有 *.hath.network 才值得
  // 「回图片页重新解析」换节点。ehgt.org 的雪碧图/e-hentai 资源换不到节点 ——
  // 拿站点根当图片页解析必然拿不到 #img,白等一轮 20s×3 再撞同一个地址,白占 1/12 并发槽。
  const isHathNode = ehLogin.isEhImageHost(url)
  // r = 图片页 URL(/s/<hash>/<gid>-<n>);EH 的 H@H 节点会校验来源,用站点根当 referer 容易被拒。
  // ⚠️ 它会被当作 Referer 发给上游、并交给 resolvePageImageInfo 二次解析 —— 必须走同一份域名白名单,
  //    否则 url 拦得再严也没用:r 就是一个完整的 SSRF 入口(已实测服务端会真的发出请求)。
  const pageRefRaw = String(req.query.r || (isEhImg ? 'https://e-hentai.org/' : 'https://www.wnacg.com/'))
  const pageRef = (EX_IMAGE_HOST_RE.test(pageRefRaw) || WNACG_IMAGE_HOST_RE.test(pageRefRaw)) ? pageRefRaw : 'https://e-hentai.org/'
  // 缓存命中:①内存(同会话)②磁盘(跨重启/跨会话,key 抹掉了 keystamp)
  // max-age=3600 让浏览器自己也留一份;private 是因为这些图属于账号内容。
  const hit = imgCacheGet(url)
  if (hit) {
    res.set('Content-Type', hit.type)
    res.set('Cache-Control', 'private, max-age=3600')
    res.set('X-Img-Cache', 'mem')
    return res.send(hit.buffer)
  }
  const diskHit = await ehImgDiskGet(url)
  if (diskHit) {
    imgCachePut(url, diskHit.buffer, diskHit.type)
    res.set('Content-Type', diskHit.type)
    res.set('Cache-Control', 'private, max-age=3600')
    res.set('X-Img-Cache', 'disk')
    return res.send(diskHit.buffer)
  }
  // 熔断冷却期:快速失败,不打上游也不占并发槽 —— 排队等冷却结束会把槽占满,
  // 重演「全部转圈 → 突然涌出」;浏览器按图片加载失败处理,冷却结束自动恢复。
  const cooldownMs = ehRate.cooldownLeftMs()
  if (cooldownMs > 0) {
    res.set('Cache-Control', 'no-store')
    res.set('Retry-After', String(Math.ceil(cooldownMs / 1000)))
    return res.status(503).json({ error: 'EH 已限流本出口,请稍后或换代理节点', cooldownMs })
  }
  // ★ 并发槽的归还:整个请求只还一次。
  //   以前是在 finally 里还 —— 而 finally 在 `upstream.pipe(res); return` 的**那一刻**就执行了
  //   (图片才刚开始往浏览器传),等于 IMG_MAX_CONCURRENCY 完全没生效:几十张图同时打 EH,必被限速。
  //   现在:把归还挂到响应的生命周期上(finish = 正常传完 / close = 客户端断开 / error),
  //   并用 released 标志保证只减一次;只有「没走到流式返回」的分支才由 finally 兜底归还。
  let released = false
  const releaseSlot = () => {
    if (released) return
    released = true
    try { releaseImgSlot() } catch (e) { /* 忽略 */ }
  }
  let release = null
  let slotHeld = false
  // 槽是否已经「交给响应」:交给响应后由上面的 close/finish/error 归还,finally 不再插手
  let slotHandedToResponse = false
  try {
    try {
      await acquireImgSlot()
    } catch (slotErr) {
      // 排队超时 / 队列满:直接回 503,让浏览器按「图片加载失败」处理。
      // 以前这里没有超时,请求会一直挂在内存里等槽 —— 用户切走页面后它们还在排队,
      // 等槽空出来就一次性放行,造成「突然全部涌出 + 卡顿」。
      res.set('Cache-Control', 'no-store')
      return res.status(503).send('busy')
    }
    release = releaseSlot
    slotHeld = true
    // 该账户的设置(含 proxy);拿不到就退回全局设置
    let prof = {}
    try {
      prof = (await settingForAccount(profileNameOf(sessionOf(req)))) || {}
    } catch (e) {
      prof = (typeof getSetting === 'function' ? getSetting() : {}) || {}
    }
    let lastErr = null
    // ---------- 取上游(JHenTai 口径:图片节点直连,站点走代理)----------
    // 分流由 modules/ehLogin.js 的 request() 按目标域名统一负责:
    //   · *.hath.network → 忽略这里的 proxy,强制直连(实测代理对非标端口几乎全 ECONNRESET)
    //   · 其余站点页 → 用该账户配置的代理(实测直连必超时)
    // 所以这里只负责「拿 200 或者带 status 抛错」,不再做腿健康判断。
    const fetchUpstream = (target) => ehLogin.request(target, {
      proxy: prof.proxy,
      raw: true,
      stream: true,
      referer: pageRef,
      // ★ 单张图 15s 太长:绅士漫画的图床(qy0.ru)正常几十毫秒到 1s 就回,
      //   慢的都是坏节点。慢节点会把并发槽占死(还占两轮 = 30s),
      //   后面的图只能排队 → 就是「先转圈、后突然全部涌出」。
      //   收到 9s:快节点照样成功,坏节点尽早让出槽位。
      timeout: 9000,
      // 总时长上限:socket 空闲超时治不住「一直慢慢滴数据」的节点。
      // ★ 实测 H@H 的预览雪碧图(235KB)经代理要 16~31s 才传完,20s 会在半途掐断 ——
      //   掐断时已收到的字节被当完整图以 200 发给浏览器 →「加载完又变破图」。
      //   慢节点占槽改由 6 槽 + 8/s 令牌桶 + 12s 排队超时兜底,不靠掐断传输。
      totalTimeout: 75000,
      retries: 1
    })
    const dropStream = (r) => {
      try { if (r && r.stream && typeof r.stream.resume === 'function') r.stream.resume() } catch (e) { /* 忽略 */ }
    }
    // 返回 200 的响应;拿不到就抛(带 .status 供上层判断值不值得换节点)
    const openUpstream = async (target) => {
      // 每次真正发起上游请求都消耗一个令牌(换节点重试也算),8/s 之外的排队等窗口
      await ehRate.takeToken()
      const r = await fetchUpstream(target)
      if (r && r.status === 200) return r
      const st = Number((r && r.status) || 0)
      dropStream(r)
      const err = new Error('upstream ' + (st || 'error'))
      err.status = st
      throw err
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let target = url
      if (attempt >= 1 && isHathNode) {
        try {
          // totalTimeout 与桌面版同口径:换节点那一步占着图片并发槽,不能按默认重试跑满 60.9s
          const fresh = await ehLogin.resolvePageImageInfo(pageRef, { proxy: prof.proxy, cookie: prof.cookie || '', reloadKey: '', totalTimeout: 30000 })
          // 上游页面里解析出来的图片地址同样要过白名单 —— 否则被投毒的页面能把请求引到内网
          if (fresh && fresh.url && EX_IMAGE_HOST_RE.test(fresh.url)) target = fresh.url
        } catch (e) { /* 拿不到新节点就沿用原地址 */ }
      }
      let r = null
      try {
        r = await openUpstream(target)
      } catch (e) {
        lastErr = e
        const st = Number((e && e.status) || 0)
        if (isHathNode && attempt === 0 && (st === 403 || st === 429 || st === 509)) continue
        break
      }
      try {
        // 魔数嗅探:封禁页/限速页的 HTML 可能带着 image/* 的 content-type 回来
        // (本次事故的根因),不能只信响应头 —— 摘前 4KB 看字节;
        // rest 是含 head 在内的完整续传流,下游(pipe/落盘收集/转码)无感知。
        const sniffed = await sniffUpstreamHead(r.stream)
        r.stream = sniffed.rest
        if (!isImageMagic(sniffed.head)) {
          dropStream(r)
          if (isBanPage(sniffed.head)) {
            ehRate.noteBan()
            const cd = ehRate.cooldownLeftMs()
            res.set('Cache-Control', 'no-store')
            res.set('Retry-After', String(Math.ceil(cd / 1000)))
            // 封禁页 HTML 绝不发给浏览器、也绝不进 mem/disk 缓存
            return res.status(503).json({ error: 'EH 返回了限流/封禁页', cooldownMs: cd })
          }
          // 200 但不是图片(删图页等):换一个节点再试一轮
          lastErr = new Error('not-image:' + sniffed.head.toString('latin1').slice(0, 30).replace(/\s+/g, ' '))
          if (attempt === 0) continue
          break
        }
        // 真图到手:限流已解除,熔断计数清零
        ehRate.noteOk()
        const type = String((r.headers && r.headers['content-type']) || '')
        // ★ WebP 先整张取回并转成 progressive JPEG:浏览器对 WebP 是整张解码的,
        //   流式喂进去也不会逐段显示;progressive JPEG 才会先糊后清晰。
        // ★ 2026-11:默认关闭(见文件头说明),只有设置里打开 ehWebpTranscode 才转码。
        if (prof.ehWebpTranscode === true && /^image\/webp/i.test(type)) {
          try {
            const full = await new Promise((resolve, reject) => {
              const bufs = []
              let size = 0
              r.stream.on('data', (c) => {
                size += c.length
                if (size > TRANSCODE_MAX_BYTES) { try { r.stream.destroy() } catch (e) { /* 忽略 */ } ; reject(new Error('too-large')); return }
                bufs.push(c)
              })
              r.stream.on('end', () => resolve(Buffer.concat(bufs)))
              r.stream.on('error', reject)
            })
            const jpg = await transcodeToProgressiveJpeg(full, prof.ehWebpTranscodeQuality)
            if (jpg) {
              imgCachePut(url, jpg, 'image/jpeg')
              ehImgDiskPut(url, jpg)
              res.set('Content-Type', 'image/jpeg')
              res.set('Cache-Control', 'private, max-age=3600')
              res.set('X-Img-Cache', 'miss')
              res.send(jpg)
              return
            }
            imgCachePut(url, full, type)
            ehImgDiskPut(url, full)
            res.set('Content-Type', type)
            res.set('Cache-Control', 'private, max-age=3600')
            res.set('X-Img-Cache', 'miss')
            res.send(full)
            return
          } catch (e) { /* 太大或出错,落回流式路径 */ }
        }
        const total = Number((r.headers && r.headers['content-length']) || 0)
        const CACHE_LIMIT = IMG_DISK_MAX_BYTES
        const upstream = r.stream
        // ★ 小图(含 235KB 的预览雪碧图)**整包收完再发**。以前边收边 flushHeaders + 发完整
        //   Content-Length,上游一旦中途被掐断(20s totalTimeout),浏览器收到的半张图配着
        //   "完整大小"的头 → 等不到剩余字节 → 显示破图。现在:没收全就不发任何图片字节,
        //   宁可回 502 让浏览器重试(下次会更快),也绝不把半张图当完整图。
        if (total > 0 && total <= 2 * 1024 * 1024) {
          const bufs = []
          let received = 0
          let done = false
          try {
            const whole = await new Promise((resolve, reject) => {
              upstream.on('data', (chunk) => {
                received += chunk.length
                if (received > total + 64 * 1024) { try { upstream.destroy() } catch (e) { /* 忽略 */ } ; reject(new Error('oversize')); return }
                bufs.push(chunk)
              })
              upstream.on('end', () => resolve(Buffer.concat(bufs)))
              upstream.on('error', reject)
            })
            done = true
            if (received < total) throw new Error('incomplete')
            try { imgCachePut(url, whole, type) } catch (e) { /* 忽略 */ }
            if (whole.length <= CACHE_LIMIT) { try { ehImgDiskPut(url, whole) } catch (e) { /* 忽略 */ } }
            res.set('Content-Type', type)
            res.set('Cache-Control', 'private, max-age=3600')
            res.set('X-Img-Cache', 'miss')
            res.set('Content-Length', String(whole.length))
            res.send(whole)
          } catch (e) {
            try { if (!upstream.destroyed) upstream.destroy() } catch (e2) { /* 忽略 */ }
            if (!done) res.status(502).send('upstream incomplete')
          }
          if (release) release()
          return
        }
        // 大图/未知大小:沿用流式。★ 不设 Content-Length —— 掐断时不会留下「声称完整实则残缺」
        // 的响应;浏览器按 chunked 结束处理,配合 image error 重试。
        res.set('Content-Type', type)
        res.set('Cache-Control', 'private, max-age=3600')
        res.set('X-Img-Cache', 'miss')
        slotHandedToResponse = true
        res.on('close', releaseSlot)
        res.on('finish', releaseSlot)
        res.on('error', releaseSlot)
        res.flushHeaders()
        const collect = []
        let received = 0
        upstream.on('data', (chunk) => {
          received += chunk.length
          if (received <= CACHE_LIMIT) collect.push(chunk)
        })
        upstream.on('error', () => { try { res.destroy() } catch (e) { /* 忽略 */ } })
        upstream.on('end', () => {
          if (received <= CACHE_LIMIT && collect.length) {
            const whole = Buffer.concat(collect)
            try { imgCachePut(url, whole, type) } catch (e) { /* 忽略 */ }
            try { ehImgDiskPut(url, whole) } catch (e) { /* 忽略 */ }
          }
        })
        res.on('close', () => { if (!upstream.destroyed) upstream.destroy() })
        upstream.pipe(res)
        return
      } catch (e) {
        // 处理阶段出错(已经不是网络层):换节点也没用,交给浏览器自己重试
        lastErr = e
        break
      }
    }
    return res.status(502).send(String((lastErr && lastErr.message) || 'upstream error'))
  } catch (e) {
    res.status(502).send(String((e && e.message) || e))
  } finally {
    // 只有「没把槽交给响应」的分支(缓冲返回 / 502 / 早期异常)才需要在这里兜底归还;
    // 流式分支由 res 的 close/finish/error 归还,这里再还就变成负数了。
    if (slotHeld && release && !slotHandedToResponse) release()
  }
})

app.get('/api/list-dir', requireLogin, (req, res) => {
  // 目录选择器需要「管理员能自由浏览」,但只读账户不该有全盘枚举能力:
  // 它能配合 /api/file 精确定位 sessions.json 之类目标(已实测 ?path=/ 返回容器全盘)。
  const session = sessionOf(req)
  if (auth.isEnabled() && (!session || session.role !== 'admin')) {
    return res.status(403).json({ error: 'Forbidden: 只读账户无目录浏览权限' })
  }
  let p = String(req.query.path || '')
  if (!p) {
    p = process.platform === 'win32' ? 'C:\\' : '/'
  }
  p = path.resolve(p)
  const withFiles = req.query.files === '1'
  let dirs = []
  let files = []
  try {
    const entries = fs.readdirSync(p, { withFileTypes: true })
    dirs = entries.filter(d => d.isDirectory()).map(d => d.name).sort((a, b) => a.localeCompare(b))
    if (withFiles) {
      files = entries.filter(d => d.isFile()).map(d => d.name).sort((a, b) => a.localeCompare(b))
    }
  } catch (e) {
    return res.status(400).json({ error: String(e.message || e) })
  }
  const parent = p === path.parse(p).root ? null : path.dirname(p)
  res.json({ path: p, parent, dirs, files })
})

// ---------- 目录浏览页(网页版「打开所在目录」:新标签页打开 NAS 文件夹) ----------
app.get('/browse', requireLogin, (req, res) => {
  const roots = allowedRoots()
  if (!roots.length) return res.status(400).send('未配置可浏览目录')
  let target = path.resolve(String(req.query.path || roots[0]))
  const ok = roots.some(root => target === root || target.startsWith(root + path.sep))
  if (!ok) return res.status(403).send('Forbidden: 只能浏览漫画库/数据目录内的路径')
  let st = null
  try { st = fs.statSync(target) } catch (e) { return res.status(404).send('Not found: ' + target) }
  const dir = st.isDirectory() ? target : path.dirname(target)
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (e) { return res.status(400).send(String(e.message || e)) }
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  const enc = (s) => encodeURIComponent(s)
  const dirs = entries.filter(e => e.isDirectory()).map(e => e.name).sort((a, b) => a.localeCompare(b, 'zh'))
  const files = entries.filter(e => e.isFile()).map(e => e.name).sort((a, b) => a.localeCompare(b, 'zh', { numeric: true }))
  const rootPath = path.parse(dir).root
  const parent = dir === rootPath ? null : path.dirname(dir)
  const segs = dir.split(path.sep).filter(Boolean)
  let acc = rootPath
  const crumbs = segs.map(seg => { acc = path.join(acc, seg); return { name: seg, p: acc } })
  const rows = []
  if (parent) rows.push({ name: '..', url: '/browse?path=' + enc(parent), dir: true })
  dirs.forEach(n => rows.push({ name: n + '/', url: '/browse?path=' + enc(path.join(dir, n)), dir: true }))
  files.forEach(n => rows.push({ name: n, url: '/api/file?path=' + enc(path.join(dir, n)), dir: false }))
  const html = [
    '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1.0">',
    '<title>目录浏览 - ' + esc(path.basename(dir) || dir) + '</title>',
    '<style>',
    'body{font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;margin:0;background:#f5f6f8;color:#303133}',
    'header{position:sticky;top:0;background:#fff;border-bottom:1px solid #e4e7ed;padding:10px 14px;display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between}',
    '.crumb{font-size:13px;color:#606266;word-break:break-all}.crumb a{color:#409eff;text-decoration:none}.crumb a:hover{text-decoration:underline}',
    'main{padding:10px 14px 40px}ul{list-style:none;margin:0;padding:0}li{border-bottom:1px solid #ebeef5}',
    'a.row{display:flex;gap:10px;align-items:center;padding:10px 6px;color:#303133;text-decoration:none;font-size:14px;word-break:break-all}',
    'a.row:hover{background:#ecf5ff}.ico{flex:0 0 20px;text-align:center}.count{font-size:12px;color:#909399}',
    '</style></head><body>',
    '<header><div class="crumb">' + crumbs.map(c => '<a href="/browse?path=' + enc(c.p) + '">' + esc(c.name) + '</a>').join(' / ') + '</div>',
    '<div class="count">' + dirs.length + ' 个文件夹 / ' + files.length + ' 个文件</div></header>',
    '<main><ul>',
    rows.map(r => '<li><a class="row" href="' + r.url + '"' + (r.dir ? '' : ' target="_blank"') + '><span class="ico">' + (r.dir ? 'DIR' : 'FILE') + '</span><span>' + esc(r.name) + '</span></a></li>').join(''),
    '</ul></main></body></html>'
  ].join('')
  res.type('html').send(html)
})

// ---------- 前端静态资源 ----------
app.use(express.static(DIST_DIR))
// SPA 回退(API 之外的所有 GET 都返回 index.html)
app.get(/^\/(?!api\/).*/, (req, res) => {
  if (fs.existsSync(INDEX_HTML)) {
    res.sendFile(INDEX_HTML)
  } else {
    res.status(500).send('未找到 dist/index.html,请先运行 npm run build 构建前端')
  }
})

function getLanAddresses () {
  const result = []
  const nets = os.networkInterfaces()
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) result.push(net.address)
    }
  }
  return result
}

function start (options) {
  if (options?.getSetting) getSetting = options.getSetting
  if (options?.withAccount) withAccount = options.withAccount
  if (options?.settingForAccount) settingForAccount = options.settingForAccount
  if (options?.extraAllowedRoots) extraAllowedRoots = options.extraAllowedRoots
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log('')
    console.log('============================================')
    console.log('  exhentai-manga-manager 网页版已启动')
    console.log(`  本机访问:   http://127.0.0.1:${PORT}`)
    for (const addr of getLanAddresses()) {
      console.log(`  局域网访问: http://${addr}:${PORT}`)
    }
    console.log('============================================')
    console.log('')
  })
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      console.error(`端口 ${PORT} 被占用,可用环境变量 WEB_PORT 指定其他端口(例如 set WEB_PORT=23788 && node web.js)`)
    } else {
      console.error(e)
    }
    process.exit(1)
  })
  return server
}

module.exports = { start, broadcast }
