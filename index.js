const { app, BrowserWindow, ipcMain, session, dialog, shell, screen, Menu, clipboard, nativeImage, Tray, globalShortcut, protocol } = require('electron')
const path = require('path')
const fs = require('fs')
const { brotliDecompress } = require('zlib')
const { promisify, format } = require('util')
const { Op } = require('sequelize')
const _ = require('lodash')
const { nanoid } = require('nanoid')
const sharp = require('sharp')
// 代理 agent 统一走 ehLogin.agentFor()(按代理地址缓存 + keep-alive),所以这里不再引 https-proxy-agent
const { exec } = require('child_process')
const { createHash } = require('crypto')
const sqlite3 = require('sqlite3')
const { open } = require('sqlite')
const fetch = require('node-fetch')
const windowStateKeeper = require('electron-window-state')
const express = require('express')
const { glob } = require('glob')

const { prepareMangaModel, prepareMetadataModel } = require('./modules/database')
const { translateBookTitle, translateTitle, listTitleTranslationModels, queryCharacterOrigins, analyzeTitleCharacters, extractBookInfo, extractImageText, extractImageTextWithUrl } = require('./modules/translate')
const { prepareTemplate } = require('./modules/prepare_menu.js')
const { getBookFilelist, geneCover, getImageListByBook, deleteImageFromBook, listArchiveImages, extractArchiveFiles } = require('./fileLoader/index.js')
const { parseTxtStructured, parseEpubStructured } = require('./fileLoader/novel.js')
const {
  STORE_PATH, DEFAULT_DATA_PATH, isPortable,
  TEMP_PATH, VIEWER_PATH,
  prepareSetting, prepareCollectionList, preparePath,
  setBootstrapDataPath,
  dataPathFallback,
  SETTING_FILE,
  SETTING_FILE_NAME,
  SETTING_PROFILE,
  getSettingFilePath,
  getActiveProfile,
  setActiveProfile,
  resolveSettingReadPath,
  safeProfile,
  runWithProfile,
  readLibrariesFile,
  writeLibrariesFile,
  extractLibraryConfig,
  applyLibraryConfig,
  _mange_reader
} = require('./modules/init_folder_setting.js')
const { findSameFile } = require('./fileLoader/folder.js')
const { inventoryLibrary, diffInventory, snapshotFromInventory, loadSnapshotFile, saveSnapshotFile, archiveTypeOf, typeOfFile, isJunkNovelName, excludeRuleToRegex } = require('./fileLoader/incremental.js')
const localModels = require('./modules/localModels.js')
const ehLogin = require('./modules/ehLogin.js')
// 出网分流(图片直连 / 站点走代理)由 modules/ehLogin.js 的 request() 统一负责,
// 与 JHenTai 同一口径,这里不再单独做「腿健康度」判断。
// 在线图片磁盘缓存:桌面版(本文件)与网页版(web-server.js)共用同一份实现
// MAX_BYTES = 磁盘缓存的单张上限(4MB):流式路径要不要「整包攒下来落盘」按它判,别在本地另写一份
const { createCache: createEhImageCache, MAX_BYTES: EH_IMG_DISK_MAX_BYTES } = require('./modules/ehImageCache.js')
// EH 取图限速器(令牌桶 + 熔断冷却)与魔数嗅探,与网页版 web-server.js 共用同一份实现
const { createEhRateLimiter, sniffUpstreamHead, isImageMagic, isBanPage } = require('./modules/ehRateLimit.js')
const ehRate = createEhRateLimiter({})
const ehDownload = require('./modules/ehDownload.js')
const collectionAuto = require('./modules/collectionAuto.js')
const {
  ensureLibraries, libraryDataDir, libraryRuntimePaths, isLibraryActive, shouldMoveLibraryData, migrateLibraryData,
  coverDirName, migrateCoverDir,
  runtimeLibraries, localLibraryPath, localLibraryDataPath,
  // 旧版单库 → 默认库迁移要用:新库 id 与「按文件夹名取库名」
  newLibraryId, libraryNameFromPath,
  // 库盘离线(NAS/USB 掉线)时用:safeDirName 拼离线兜底目录名,isPathReachable 判可达性
  safeDirName, isPathReachable
} = require('./modules/libraries.js')

const WEB_MODE = process.env.WEB_MODE === '1'

// ---------- 版本号显示 ----------
// 需求:版本号不再一路 +1,而是「当前版本号 + 构建时间戳」,例如 1.17.9+20261107-0024。
// 为什么 package.json 里仍是纯数字(1.17.9):
//   electron-builder / NSIS / Windows 文件版本号都不接受 "+xxx"(semver 的 build metadata
//   会被剥掉,而且 NSIS 的 VIProductVersion 只认四段数字)。
// 所以时间戳单独放 build-info.json,由这里拼出来给界面/窗口标题用。
const pkgJson = require('./package.json')
const pkgVersion = pkgJson.version
// 构建时间戳由 scripts/stamp-version.js 写进 package.json 的 buildTime 字段
const appVersion = pkgJson.buildTime ? (pkgVersion + '+' + pkgJson.buildTime) : pkgVersion

// 在线图片专用协议:EH 的原图主机(*.hath.network)浏览器直连基本不可达,
// 所以渲染进程只发 emm-eh://img/?u=<原图地址>,由主进程带 Cookie 与代理取回再交给它。
// 必须在 app ready 之前注册为 privileged,否则 <img> 不让用。
const EH_IMG_SCHEME = 'emm-eh'
const EH_IMG_HOST_RE = /^https:\/\/([^/]+\.)?(hath\.network|ehgt\.org|e-hentai\.org|exhentai\.org)(:\d+)?\//i
// 紳士漫畫(wnacg)的图床:封面/缩略图都在 *.qy0.ru 这类 CDN 上(实测国内直连不通、走代理正常),
// 所以同样交给本协议取回,只是不带 EH 的 Cookie、也不做 H@H 换节点。
const WNACG_IMG_HOST_RE = /^https:\/\/([^/]+\.)?(qy0\.ru|wnacg[0-9a-z.-]*\.(com|ru|org|net|cc|link))(:\d+)?\//i

// ---------- 在线图片:内存缓存 + 有界并发(桌面版 emm-eh 协议用) ----------
// 与网页版 /api/ex-image 同一套策略:翻回上一页不再重新下载,并发过多不会被 EH 限速打死。
const EH_IMG_CACHE_MAX_BYTES = 600 * 1024 * 1024
const EH_IMG_CACHE_TTL = 30 * 60 * 1000
// 回到 6:12 是「磁盘缓存全命中」时代的经验值,冷启动补抓几千张时会被 EH 判
// excessive request rate 封出口 IP;6 + 令牌桶(8/s)能把补抓压到 EH 的容忍线内。
const EH_IMG_MAX_CONCURRENCY = 6
const ehImgCache = new Map()
let ehImgCacheBytes = 0
const ehImgCacheGet = (url) => {
  const hit = ehImgCache.get(url)
  if (!hit) return null
  if (Date.now() - hit.at > EH_IMG_CACHE_TTL) {
    ehImgCacheBytes -= hit.buffer.length
    ehImgCache.delete(url)
    return null
  }
  ehImgCache.delete(url)
  ehImgCache.set(url, hit)
  return hit
}
// 内存缓存单张上限 512KB(与网页版 web-server.js 的 IMG_MEM_MAX_BYTES 同一口径)。
// ★ 以前是「单张 > 总预算/4(=150MB)才不收」,等于什么图都往 Map 里塞:
//   一屏几十张原图很快把 600MB 预算打满,淘汰抖动 + Buffer.concat 峰值翻倍,
//   主进程老生代被打满 → 卡顿。内存缓存只该服务「翻回上一页立刻出图」的小图/缩略图,
//   大图交给磁盘缓存(仍然收)和浏览器的 private 缓存。
const EH_IMG_MEM_MAX_BYTES = 512 * 1024
const ehImgCachePut = (url, buffer, type) => {
  if (!buffer || !buffer.length) return
  if (buffer.length > EH_IMG_MEM_MAX_BYTES) return
  const prev = ehImgCache.get(url)
  if (prev) { ehImgCacheBytes -= prev.buffer.length; ehImgCache.delete(url) }
  ehImgCache.set(url, { buffer, type, at: Date.now() })
  ehImgCacheBytes += buffer.length
  while (ehImgCacheBytes > EH_IMG_CACHE_MAX_BYTES && ehImgCache.size) {
    const oldest = ehImgCache.keys().next().value
    const v = ehImgCache.get(oldest)
    ehImgCache.delete(oldest)
    if (v) ehImgCacheBytes -= v.buffer.length
  }
}
// ---------- 在线图片磁盘缓存(跨会话、跨重启有效) ----------
// 实现在 modules/ehImageCache.js:网页版(web-server.js)用的是同一个模块,
// 所以 key 规则、淘汰策略、魔数嗅探只有一份,不会出现「桌面版和网页版缓存行为不一致」。
// 摘要:EH 图片 URL 里的 keystamp 实测 5–6 分钟就失效,但 /h/<sha1>-<bytes>-<w>-<h>/ 是内容寻址的,
//      抹掉 keystamp / fileindex / xres 再哈希 → key 长期有效;翻回上一页/重进/重试全走本地读盘。
const ehImgDisk = createEhImageCache({ dir: () => path.join(STORE_PATH, 'ehimgcache') })
// get() 是 async(读盘不能阻塞主进程),凡是调用点都必须 await
const ehImgDiskGet = (url) => ehImgDisk.get(url)
const ehImgDiskPut = (url, buffer) => ehImgDisk.put(url, buffer)
const trimEhImgCache = (maxFiles) => ehImgDisk.trim(maxFiles)

// 图片并发槽。★ 排队必须有超时与上限(与网页版 web-server.js 的 acquireImgSlot 同一口径):
//   以前 ehImgAcquire 是裸 Promise,12 个槽被慢请求占满后,后面的请求无限堆积 ——
//   渲染进程早就放弃/换成别的页了,队列还在长;等前面的陆续结束就「一次性全放行」。
//   现在:最多等 EH_IMG_SLOT_WAIT_MS,超时回 503;队列也有上限,超出直接拒绝。
const EH_IMG_SLOT_WAIT_MS = 12000
const EH_IMG_WAIT_QUEUE_MAX = 64
let ehImgRunning = 0
const ehImgWaiters = []
const ehImgAcquire = () => new Promise((resolve, reject) => {
  if (ehImgRunning < EH_IMG_MAX_CONCURRENCY) { ehImgRunning += 1; return resolve() }
  if (ehImgWaiters.length >= EH_IMG_WAIT_QUEUE_MAX) {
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
    const i = ehImgWaiters.indexOf(waiter)
    if (i >= 0) ehImgWaiters.splice(i, 1)
    const e = new Error('img slot timeout'); e.code = 'SLOT_TIMEOUT'
    reject(e)
  }, EH_IMG_SLOT_WAIT_MS)
  ehImgWaiters.push(waiter)
})
const ehImgRelease = () => {
  const next = ehImgWaiters.shift()
  if (next) next()
  else ehImgRunning = Math.max(0, ehImgRunning - 1)
}

// ---------- 让图片能「一段一段地显示」 ----------
// 实测结论(在本机 Electron 26 用真实截图逐帧验证):
//   · baseline JPEG → <img> 边收边画,从上往下逐行出现 ✓
//   · progressive JPEG → 先出整页模糊、再逐层变清晰 ✓
//   · **WebP → 整张不显示(naturalWidth=0),直到 complete** ✗
// EH 的原图大量是 WebP,这就是「看着不流式」的真正根因 —— 不是协议层的问题。
//
// 所以:对 WebP 原图,在服务端用 sharp 转成 **progressive JPEG** 再下发,
// 视觉上就是「先糊一片、再逐段清晰」,和浏览器里看 e-hentai 一致。
const TRANSCODE_MAX_BYTES = 24 * 1024 * 1024   // 超过这个体积不转(太占内存)
// ★ 2026-11:WebP→progressive JPEG 默认**关闭**,改成设置项 ehWebpTranscode(默认 false)。
//   实测代价:每张多 62–94ms CPU,输出体积涨 95%(q90)/32%(q80);
//   而它换来的「渐进显示」收益在实测里并不稳定 —— 用户更常见的抱怨是「慢」。
//   现在默认直通原始 WebP(浏览器整张解码但要等整包,总比多等一次转码+多传一倍字节快)。
//   想要「先糊后清晰」的老行为,可以在设置里打开。
const webpTranscodeEnabled = () => setting.ehWebpTranscode === true
const TRANSCODE_QUALITY = () => {
  const q = Number(setting.ehWebpTranscodeQuality)
  return Number.isFinite(q) && q >= 50 && q <= 100 ? Math.round(q) : 82
}
const isWebpType = (type, buffer) => {
  if (/^image\/webp/i.test(String(type || ''))) return true
  // 兜底看魔数:RIFF....WEBP
  return !!(buffer && buffer.length > 12 &&
    buffer.slice(0, 4).toString('latin1') === 'RIFF' &&
    buffer.slice(8, 12).toString('latin1') === 'WEBP')
}
const transcodeToProgressiveJpeg = async (buffer) => {
  if (!buffer || buffer.length > TRANSCODE_MAX_BYTES) return null
  try {
    const out = await sharp(buffer, { animated: false })
      // 默认 q82 + 不开 mozjpeg:实测 q85+mozjpeg 是 62ms/+54%,q82 普通编码只要 23ms,
      // 视觉上两者在阅读器里几乎看不出差别。
      .jpeg({ quality: TRANSCODE_QUALITY(), progressive: true, mozjpeg: false })
      .toBuffer()
    return (out && out.length) ? out : null
  } catch (e) {
    return null
  }
}

if (!WEB_MODE) {
  try {
    protocol.registerSchemesAsPrivileged([{
      scheme: EH_IMG_SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, bypassCSP: true }
    }])
  } catch (e) { /* 已经注册过(热重载)时忽略 */ }
}

preparePath()
let defaultSetting = prepareSetting()

// ---------- 库配置与账户解耦(库单独存 <数据目录>/libraries.json) ----------
// 库是「这个数据目录」的属性,不该跟着账户设置走。
// 启动时只认 libraries.json 一份:有就用,没有就是空列表(全新安装由用户新建库)。
// ★ 不再从 setting.library / 其它账户的 setting 文件里恢复库 —— 那条路径正是串库事故的源头。
const LIBRARY_CONFIG_KEYS = ['libraries', 'activeLibraryId', 'switchBoxes', 'activeBoxIndex', 'librariesCleared']

// ★ 库列表只认 <数据目录>/libraries.json 本身。
//   以前这里会从旧版 setting.library / 其它账户的 setting 文件里「迁移出默认库」——
//   线上串库事故(1.3 万本漫画被灌进小说库)就是这条路径 + 「猜不出归属就落当前活动库」造成的。
//   现在整段删除:没有 libraries.json(全新安装)= 空库列表,由用户在设置里新建库。
const bootstrapLibrariesConfig = (() => {
  const read = readLibrariesFile()
  const hasLibs = (c) => Array.isArray(c && c.libraries) && c.libraries.length > 0
  if (hasLibs(read)) return { ...read, librariesCleared: false }
  const cfg = { libraries: [], activeLibraryId: '', switchBoxes: [], activeBoxIndex: 0, librariesCleared: false }
  writeLibrariesFile(cfg)
  return cfg
})()
applyLibraryConfig(defaultSetting, bootstrapLibrariesConfig)
// ---------- 每个账户一份设置(网页版多账户并发时互不干扰) ----------
// 键 = 配置名(账户名);'' = 未登录 / 桌面版默认。
// 谁在请求由 modules/init_folder_setting.js 的 AsyncLocalStorage 决定(getActiveProfile),
// web-server 用 withAccount() 把每个请求包进对应账户的上下文里。
// 配置名(账户名)必须真的存在于「当前数据目录」里,否则会错位:
// 例如 bootstrap.json 还记着 admin,但这个数据目录(如 NAS 共享)里只有 universc,
// 于是设置被写进 setting.admin.json,而另一端读的是 setting.universc.json —— 两端永远对不上。
const knownUsersInStore = () => {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(STORE_PATH, 'users.json'), 'utf-8'))
    return Object.keys(j.users || {})
  } catch { return [] }
}
if (getActiveProfile()) {
  const known = knownUsersInStore()
  if (known.length && !known.includes(getActiveProfile())) {
    console.log(`[profile] 配置名「${getActiveProfile()}」在当前数据目录里没有对应账户,回退默认配置(setting.json)`)
    setActiveProfile('')
  }
}
const settingsByProfile = new Map([[safeProfile(getActiveProfile() || ''), defaultSetting]])
const currentSettingObj = () => settingsByProfile.get(getActiveProfile()) || defaultSetting
// index.js 里大量 setting.xxx 读写不用改:Proxy 把它们代理到「当前账户那一份」
let setting = new Proxy({}, {
  // 代理地址统一补成 http://host:port 再交出去:用户常直接填 `127.0.0.1:7890`,
  // 而 HttpsProxyAgent 拿到不带协议的串会抛 Invalid URL(表现为「填了代理却连接失败」)。
  get: (_, key) => key === 'proxy'
    ? ehLogin.normalizeProxyUrl(currentSettingObj()[key])
    : currentSettingObj()[key],
  set: (_, key, value) => { currentSettingObj()[key] = value; return true },
  deleteProperty: (_, key) => { delete currentSettingObj()[key]; return true },
  has: (_, key) => key in currentSettingObj(),
  ownKeys: () => Reflect.ownKeys(currentSettingObj()),
  getOwnPropertyDescriptor: (_, key) => {
    const d = Reflect.getOwnPropertyDescriptor(currentSettingObj(), key)
    return d ? { ...d, configurable: true } : undefined
  },
})
// 整体替换「当前账户那份设置」(原来是 setting = xxx)
const replaceCurrentSetting = (obj) => {
  settingsByProfile.set(getActiveProfile(), obj)
  return obj
}

// ---------- 路径归属校验(网页版 IPC 的读写闸门) ----------
// 网页版把 IPC 通道原样暴露成 POST /api/ipc/:channel,handler 的参数完全来自请求体。
// 所以「这个 path 能不能碰」必须在 handler 里自己判 —— 前端校验一律不算数。
// (曾经 ai-save-text 直接把 book.filepath + fileName 拼起来落盘,只读账户就能写任意文件。)
const serveRootsOf = () => {
  const s = setting || {}
  const out = [s.library, s.downloadPath, s.moveDefaultPath, s.moveSinglePath]
  for (const l of (Array.isArray(s.libraries) ? s.libraries : [])) {
    out.push(l.path, l.pathWeb, l.dataPath, l.dataPathWeb)
  }
  return out.filter(Boolean).map((p) => {
    try { return fs.realpathSync(p) } catch { return path.resolve(String(p)) }
  })
}
const insideServeRoots = (target) => {
  if (!target) return false
  let real
  try { real = fs.realpathSync(target) } catch { real = path.resolve(String(target)) }
  return serveRootsOf().some((root) => real === root || real.startsWith(root + path.sep))
}

// 本地超分模型目录:<数据目录>/models/upscale/<模型 id>
localModels.init(STORE_PATH)
// ★ 2026-12 起:**有代理就用代理,没代理才直连** —— 图片节点(*.hath.network)与站点页
// 同一套口径。以前这里把 *.hath.network 放进 bypass 名单,让 Chromium 直连 H@H 节点;
// 实测在有代理的环境里,直连一张 252KB 的预览雪碧图要 38~46 秒,走代理只要 2~10 秒。
// 现在留空:配了代理时 Chromium 里所有请求(含 hath.network 的封面)都走代理。
// ⚠ 这里**不能**写 `<-loopback>`:它是「减去隐式规则」,含义是让 localhost 也走代理
//   (Chromium 默认已隐式 bypass loopback)。加上就会把远程模式的 http://127.0.0.1:<port>
//   界面地址塞进用户的代理 → 远程模式直接打不开。留空则隐式规则原样保留,远程模式不受影响。
const PROXY_BYPASS_RULES = ''

// ---------- 系统代理兜底 ----------
// 用户经常是「浏览器能上 EH、应用上不了」:浏览器走系统代理(Clash 等),而 setting.proxy 是空的。
// 这里在没配置代理时读一次系统代理(Electron 的 resolveProxy 会读 Windows 的 WinINET/系统设置),
// 写进内存里的 setting.proxy —— 所有 EH 请求/模型下载都复用它,不再直连被墙的地址。
const applySystemProxyIfNeeded = async () => {
  if (String(setting.proxy || '').trim()) return
  try {
    const { session } = require('electron')
    const res = await session.defaultSession.resolveProxy('https://e-hentai.org')
    const m = /PROXY\s+([^\s;]+)/i.exec(String(res || ''))
    if (!m) return
    const addr = m[1].replace(/^https?:\/\//i, '')
    setting.proxy = 'http://' + addr
    localModels.setProxy(setting.proxy)
    console.log('[proxy] 未配置代理,自动跟随系统代理:' + setting.proxy)
  } catch (e) { /* 读不到就保持直连 */ }
}

// 下载走用户配置的代理,或镜像前缀(国内直连 GitHub 大文件经常被重置)
localModels.setProxy(setting.proxy || process.env.HTTPS_PROXY || process.env.https_proxy || '')
localModels.setMirror(setting.localModelMirror || '')

// 容器模式(WEB_LIBRARY 环境变量):数据目录挂载为 /data、漫画库挂载为 /library。
// 只对「Windows 盘符路径」(桌面端写进共享 setting.json 的 Y:\... 等)做跨平台映射;
// 用户在容器内设置的合法路径(以 / 开头,如 /library/sub、/data/xxx)一律尊重,
// 不再无条件强制回 /library,避免「库文件夹/元数据目录设置后又被重置」的问题。
// 抽成函数:网页版按账户切换设置文件时,要对新读进来的那份重新套用一次。
// 容器/网页模式的「库根」:
//   · compose 会给 WEB_LIBRARY=/library;
//   · 但镜像本身只带 WEB_MODE=1 —— 以前只看 WEB_LIBRARY,导致「只用镜像建容器」时
//     应用把自己当桌面端(用 lib.path 而不是 pathWeb、跨端路径互译全关),
//     结果是封面和阅读图片全线 404。这里让 WEB_MODE=1 也等价于容器模式。
const WEB_LIBRARY_ENV = String(process.env.WEB_LIBRARY || (process.env.WEB_MODE === '1' ? '/library' : '')).trim()
const IS_WEB_ENV = !!WEB_LIBRARY_ENV

const applyContainerLibraryMapping = (target) => {
  if (!WEB_LIBRARY_ENV) return target
  const forcedLibrary = path.resolve(WEB_LIBRARY_ENV)
  const lib = String(target.library || '')
  if (/^[A-Za-z]:[\\/]/.test(lib)) {
    // Windows 盘符:记录为外部根,并在容器内强制为挂载路径
    if (!target.externalLibraryRoot) target.externalLibraryRoot = lib
    target.library = forcedLibrary
  } else if (!lib || lib === '/') {
    // 未设置 / 根目录:回退到默认挂载路径
    target.library = forcedLibrary
  }
  // 元数据目录:仅 Windows 盘符时映射;容器内合法路径尊重
  const meta = String(target.metadataPath || '')
  if (/^[A-Za-z]:[\\/]/.test(meta)) {
    if (!target.externalMetadataPath) target.externalMetadataPath = meta
    if (!target.externalCoverRoot) target.externalCoverRoot = path.join(meta, 'cover').replace(/\//g, '\\')
    target.metadataPath = null
  }
  return target
}
applyContainerLibraryMapping(setting)

// ---------- 漫画库列表 + 每库数据目录(第二十七/二十八轮) ----------
// 兼容层:旧版只有单个 setting.library,这里迁移出 setting.libraries,并把 setting.library
// 继续同步为活动库路径 —— 扫描/删除等现有逻辑不用改。
// 数据归属:scan-snapshot.json / database.sqlite / viewcache 属于「库」,放库数据目录;
// metadata.sqlite / setting.json / collectionList.json / cover 等属于「用户统一配置」,仍在数据存放目录。
// 当前活动库(多库管理 UI 切换的就是它)。第 3 条 C:没填「库数据存放位置」的库不生效、不参与。
// 当前环境:网页版/容器 还是 桌面版(IS_WEB_ENV 定义在上面,与 WEB_LIBRARY_ENV 同源)。
// libraries 里存了两组路径(path/dataPath = 桌面,pathWeb/dataPathWeb = 网页),
// 业务代码统一通过 runtimeLibs() 拿到「本端」那一组 —— 两端共用同一份 setting.json 也不会互相打架。
const runtimeLibs = (s = setting) => runtimeLibraries(s, IS_WEB_ENV)

const activeLibraryOf = (s = setting) => {
  const list = runtimeLibs(s)
  const byId = list.find(l => l.id === s.activeLibraryId)
  if (byId && isLibraryActive(byId, IS_WEB_ENV)) return byId
  return list.find(l => isLibraryActive(l, IS_WEB_ENV)) || null
}
// ---------- 库切换框(工具栏「切换库」按框循环) ----------
// 每个框 = 一组库;点一下工具栏按钮就切到下一个框,书架显示该框内所有库合并的漫画。
const activeBoxOf = (s = setting) => {
  const boxes = Array.isArray(s.switchBoxes) ? s.switchBoxes : []
  if (!boxes.length) return null
  const n = boxes.length
  const idx = Number.isInteger(s.activeBoxIndex) ? ((s.activeBoxIndex % n) + n) % n : 0
  return boxes[idx] || null
}
// 当前框里「已生效」的库;没配置框 / 框为空时退化成「所有已生效的库」
const boxLibraries = (s = setting) => {
  const active = runtimeLibs(s).filter(l => isLibraryActive(l, IS_WEB_ENV))
  const box = activeBoxOf(s)
  if (!box) return active              // 完全没配置切换框 → 退化成「所有已生效的库」
  const ids = Array.isArray(box.libraryIds) ? box.libraryIds : []
  if (!ids.length) return active       // 框里没选库 → 显示全部已生效的库(下拉/设置里都写明「未选库 = 显示全部」)
  return active.filter(l => ids.includes(l.id))
}
// ---------- 库切换「世代号」(generation) ----------
// ★ 任何一次切库都会 +1。耗时/异步的读写路径在开头记下当时的世代,写回前再对一次:
//   对不上就说明期间用户已经切过库,这次结果属于旧库 —— 必须丢弃或按新库重算。
// 解决两类事故:
//   ① 并发连点「切换库」:旧的那次最后完成,把全局运行时覆盖回旧库;
//   ② 读书架/扫描走到一半切库:旧库的列表或旧库的写入结果被交给新库界面。
// 注意:世代号只用于「识别陈旧结果」,不参与业务数据,也不改变任何对外数据格式。
let libraryEpoch = 0
// 当前「库上下文」的稳定签名:活动库 + 当前框 + 框内库集合。
// 读书架结束时比对它,可以识别出「没有走 switchActiveLibraryRuntime、但 setting 被改了」的情况。
const currentLibraryKey = () => {
  const s = setting
  const active = activeLibraryOf(s)
  const ids = boxLibraries(s).map(l => String(l.id || '')).sort()
  return [
    String((active && active.id) || ''),
    String(s.activeLibraryId || ''),
    String(Number.isInteger(s.activeBoxIndex) ? s.activeBoxIndex : 0),
    ids.join(',')
  ].join('|')
}

// 每个库一个 sequelize 实例:合并书架要同时读多个库数据库
const mangaModels = new Map()
// 丢掉某个库的数据库连接:库被删除、或库数据目录被换到别处时必须调用 ——
// 否则旧实例一直指向老文件(读出来的是旧数据),Windows 下还会锁住文件让目录删不掉。
const closeLibraryModel = (libraryId) => {
  const model = mangaModels.get(libraryId)
  if (!model) return
  mangaModels.delete(libraryId)
  // ⚠ 按文件路径的缓存也必须一起清:否则库数据目录改过之后,
  //   旧 dbFile 的条目还留着,后面按文件复用时会拿到指向**老文件**的实例。
  for (const [file, m] of [...mangaModelsByFile.entries()]) {
    if (m === model) mangaModelsByFile.delete(file)
  }
  try { model.sequelize.close() } catch (e) { /* 忽略:连接可能已断 */ }
}
// 只读场景的容错版:库不存在/未生效时返回 null,让调用方跳过这库,而不是让整页 500。
// ⚠ 绝不回退到全局 Manga —— 那正是把 A 库数据写进 B 库的来源。
const modelForLibraryOrNull = async (libraryId) => {
  try {
    return await modelForLibrary(libraryId)
  } catch (e) {
    console.warn('[libraries] 跳过库 ' + String(libraryId) + ':' + String((e && e.message) || e))
    return null
  }
}
const modelForLibrary = async (libraryId) => {
  const lib = (setting.libraries || []).find(l => l.id === libraryId)
  if (!lib) {
    // ⚠ 以前这里 return Manga —— 会在「库不存在/未配置好」时**静默退回到当前全局模型**,
    //   而那个模型很可能属于另一个库。扫描循环里一旦发生,数据就会写进错误的库
    //   (线上事故:小说库里混进 1.4 万条漫画,filepath 形如 "S/作者/作品")。
    //   现在:找不到库就抛错,让调用方明确跳过,绝不猜。
    throw new Error('[libraries] 找不到库:' + String(libraryId))
  }
  if (!isLibraryActive(lib, IS_WEB_ENV)) {
    // ⚠ 必须显式传 IS_WEB_ENV:不传时 libraries.js 内部会用「只认 WEB_LIBRARY」的旧判定,
    //   与 index.js 的 IS_WEB_ENV(WEB_LIBRARY || WEB_MODE)不一致 —— 容器只设 WEB_MODE 时,
    //   好库会被误判「未生效」,进而静默回退到别的库模型(事故根因之一)。
    throw new Error('[libraries] 库未生效(缺 path 或 dataPath):' + String(lib.name || lib.id))
  }
  const cached = mangaModels.get(lib.id)
  if (cached) return cached
  // 库盘离线:不要在这里创建 sqlite(会在不可达路径上失败,或建出一个空库)。
  // 放在 cached 之后:本会话里已经打开过的模型继续可用,只有「新开连接」才需要探测磁盘
  // (避免每次查找都对慢速网络盘做一次 existsSync)。
  if (!isPathReachable(localLibraryPath(lib, IS_WEB_ENV))) {
    throw new Error('[libraries] 库路径不可用(磁盘未挂载):' + String(lib.name || lib.id))
  }
  const paths = libraryRuntimePaths(STORE_PATH, lib)
  // ⚠️ 先按「文件路径」找:同一个数据库文件(例如库数据目录就是数据目录时)
  //    必须复用同一个 sequelize 实例,否则两个连接会互相锁死(SQLITE_IOERR)。
  const byFile = mangaModelsByFile.get(paths.dbFile)
  if (byFile) {
    mangaModels.set(lib.id, byFile)
    return byFile
  }
  const model = prepareMangaModel(paths.dbFile)
  await ensureMangaSchema(model)
  mangaModelsByFile.set(paths.dbFile, model)
  mangaModels.set(lib.id, model)
  return model
}
// 合并书架:记住「哪本书属于哪个库」——写操作/查找必须回到它自己的库,不然会写脏别的库
const bookLibraryById = new Map()
const bookLibraryByHash = new Map()
const rememberBookLibrary = (b) => {
  if (!b || !b.libraryId) return
  if (b.id) bookLibraryById.set(b.id, b.libraryId)
  if (b.hash) bookLibraryByHash.set(b.hash, b.libraryId)
}
// 按 id 找「这本书真正所在的库」的模型。
// 以前只查内存索引 bookLibraryById,没登记(重建库/后台生成封面/切库后索引过期)时
// 直接 modelForLibrary(undefined) 抛错;这里补一个按 id 的精确回查,
// 并把结果记回索引。绝不退回「当前活动库」—— 那会把封面写到别的库。
const modelForBookId = async (id) => {
  const known = bookLibraryById.get(id)
  if (known) {
    try { return await modelForLibrary(known) } catch (e) { /* 库被删/改名了,继续精确回查 */ }
  }
  for (const lib of runtimeLibs().filter(l => isLibraryActive(l, IS_WEB_ENV))) {
    const model = await modelForLibraryOrNull(lib.id)
    if (!model) continue
    const hit = await model.findOne({ where: { id }, attributes: ['id'], raw: true }).catch(() => null)
    if (hit) {
      bookLibraryById.set(id, lib.id)
      return model
    }
  }
  throw new Error('[libraries] 找不到书籍所属的库:' + String(id))
}
// 在「当前框的所有库 + 当前库」里找一条记录,返回 { model, row, libraryId }
const findBookAcrossLibraries = async (where) => {
  const entries = []
  const seen = new Set()
  for (const lib of boxLibraries()) {
    seen.add(lib.id)
    entries.push({ lib, model: await modelForLibraryOrNull(lib.id) })
  }
  // 「当前活动库」可能不在当前框里,也要能查到 —— 但必须按它自己的 id 取模型。
  // ⚠ 以前这里直接塞全局 Manga,查不到书时又 `return { model: Manga }`:
  //   切库后 Manga 已经换成新库,一个来自旧库的陈旧 id/path 会被拿去 destroy/update,
  //   结果就是删错库 / 写脏新库。现在找不到就明确返回 null 模型,调用方必须自己处理。
  const active = activeLibraryOf(setting)
  if (active && !seen.has(active.id)) {
    entries.push({ lib: active, model: await modelForLibraryOrNull(active.id) })
  }
  for (const e of entries) {
    if (!e.model) continue
    try {
      const row = await e.model.findOne({ where, raw: true })
      if (row) return { model: e.model, row, libraryId: e.lib ? e.lib.id : undefined }
    } catch (err) { /* 忽略:某个库查不动不影响其它库 */ }
  }
  return { model: null, row: null, libraryId: undefined }
}
// storePath:旧版单库迁移出默认库时,用它算出「默认库数据目录」并写进 dataPath
// (dataPath 为空会被 isLibraryActive 判成未配置完成 → 书架 0 条)
const libraryState = ensureLibraries(setting, { nameHint: setting.externalLibraryRoot, storePath: STORE_PATH })
const activeLibrary = libraryState.active
// 库盘可能没挂载(NAS/USB 掉线):此时绝不能让模块级初始化抛异常,也不能把库数据建到错误位置。
// 判定两处:库根本身 + 库数据目录的盘符/UNC 根(用户可能把 dataPath 指到另一个盘)。
const activeLibraryRoot = activeLibrary ? localLibraryPath(activeLibrary, IS_WEB_ENV) : ''
const startupPathsProbe = libraryRuntimePaths(STORE_PATH, activeLibrary)
const startupDataDirProbe = startupPathsProbe.dataDir
const libraryOffline = !!(activeLibrary && (
  (activeLibraryRoot && !isPathReachable(activeLibraryRoot)) ||
  (startupDataDirProbe && !isPathReachable(path.dirname(startupDataDirProbe)))
))
const offlineFallbackDir = activeLibrary
  ? path.join(STORE_PATH, '.offline', safeDirName(activeLibrary.name || activeLibrary.id))
  : ''
// 离线时把「本进程用到的所有库路径」全部指向数据存放目录下的 .offline/<库名>/:
// 这样即便有漏网的写操作,也只会落到本机数据目录里,绝不会去碰 Y: 上的半截路径。
const startupLibraryPaths = libraryOffline
  ? {
      dataDir: offlineFallbackDir,
      viewcacheDir: path.join(offlineFallbackDir, 'viewcache'),
      snapshotFile: path.join(offlineFallbackDir, 'scan-snapshot.json'),
      dbFile: path.join(offlineFallbackDir, 'database.sqlite'),
      // 封面目录名沿用 coverDirName(lib)(与 libraryRuntimePaths 完全同构),
      // 这样离线期间产生的封面路径形状与正常运行一致,盘回来后不会出现"两种目录名"
      coverDir: path.join(offlineFallbackDir, coverDirName(activeLibrary)),
      deleteLogFile: path.join(offlineFallbackDir, 'delete-log.jsonl')
    }
  : libraryRuntimePaths(STORE_PATH, activeLibrary)
// 给「启动后弹一次提示」+「拒绝写库操作」用的一次性快照
let libraryOfflineInfo = libraryOffline
  ? { name: activeLibrary.name, id: activeLibrary.id, path: activeLibraryRoot, dataDir: startupDataDirProbe }
  : null
// 活动库的运行时路径:切换活动库时由 switchActiveLibraryRuntime() 重新计算,所以都是 let
let LIBRARY_DATA_DIR = startupLibraryPaths.dataDir
let LIBRARY_VIEWCACHE_DIR = startupLibraryPaths.viewcacheDir
// 封面缓存也属于「那个库」(用户要求:每个库独自生成封面)—— 用可变变量,随运行时切库走
let CURRENT_COVER_DIR = startupLibraryPaths.coverDir
try { fs.mkdirSync(CURRENT_COVER_DIR, { recursive: true }) } catch (e) { /* 稍后生成封面时再试 */ }
// 首次升级:把旧版放在数据存放目录根部的库数据搬进库数据目录(绝不覆盖已有文件)
// 库盘离线时不做任何迁移(源和目标都可能不可用),也不碰 Y: 上的任何文件
let libraryDataMigration = (activeLibrary && !dataPathFallback && !libraryOffline)
  ? migrateLibraryData(STORE_PATH, LIBRARY_DATA_DIR)
  : { moved: [], kept: [] }
if (libraryOffline) {
  console.warn('[libraries] 库盘不可达,已进入离线模式:' + String(libraryOfflineInfo.path || '') + ' / 数据目录:' + String(libraryOfflineInfo.dataDir || ''))
}
let SNAPSHOT_FILE = startupLibraryPaths.snapshotFile
let LIBRARY_DB_FILE = startupLibraryPaths.dbFile

let collectionList = prepareCollectionList()

// 按「数据库文件路径」复用同一个 sequelize 实例:
// 同一个 .sqlite 被两个连接打开时,Windows 上会直接报
// SQLITE_IOERR: disk I/O error(进而连锁成 Transaction cannot be rolled back)。
const mangaModelsByFile = new Map()
let Manga = prepareMangaModel(LIBRARY_DB_FILE)
mangaModelsByFile.set(LIBRARY_DB_FILE, Manga)
let metadataSqliteFile
if (setting.metadataPath) {
  metadataSqliteFile = path.join(setting.metadataPath, './metadata.sqlite')
} else {
  metadataSqliteFile = path.join(STORE_PATH, './metadata.sqlite')
}
let Metadata = prepareMetadataModel(metadataSqliteFile)
// 元数据库初始化失败的原因(数据目录在离线盘上时会出现)。
// 留给前端/日志排查用,不再让它变成 unhandledRejection。
let metadataInitError = ''
// 重建 Metadata 模型:必须先关掉旧连接 —— 同一个 metadata.sqlite 被两个连接打开,
// SQLite 会报 SQLITE_IOERR: disk I/O error,并连锁成
// "Transaction cannot be rolled back because it has been finished with state: commit"。
const rebuildMetadataModel = (file) => {
  const prev = Metadata
  metadataSqliteFile = file
  Metadata = prepareMetadataModel(file)
  if (prev && prev !== Metadata) {
    try { prev.sequelize.close() } catch (e) { /* 已关就忽略 */ }
  }
  return Metadata
}
const getColumns = async (sequelize, tableName) => {
  const query = `PRAGMA table_info(${tableName})`
  const [results] = await sequelize.query(query)
  return results.map(column => column.name)
}
// sqlite 下 sequelize 的 sync({alter:true}) 采用"备份表"策略,复制数据时会引用
// 旧表尚不存在的列而失败,因此新增可选列统一用原生 ALTER TABLE ADD COLUMN 幂等补列
const ensureColumns = async (sequelize, tableName, columnDefs) => {
  const columns = await getColumns(sequelize, tableName)
  for (const [column, definition] of Object.entries(columnDefs)) {
    if (!columns.includes(column)) {
      await sequelize.query(`ALTER TABLE ${tableName} ADD COLUMN ${column} ${definition}`)
    }
  }
}
// 保证一个「库数据库」的表结构与索引就绪(新库建表;老库幂等补列/补索引)。
// 切换活动库时会拿新库的 model 再调一次。
const ensureMangaSchema = async (model) => {
  await model.sync()
  await ensureColumns(model.sequelize, 'Mangas', {
    hiddenBook: 'BOOLEAN DEFAULT false',
    readCount: 'INTEGER DEFAULT 0',
    title_cn: 'TEXT',
    description: 'TEXT'
  })
  await model.sequelize.query('CREATE INDEX IF NOT EXISTS idx_mangas_filepath ON Mangas (filepath)')
  await model.sequelize.query('CREATE INDEX IF NOT EXISTS idx_mangas_hash ON Mangas (hash)')
  await model.sequelize.query('CREATE INDEX IF NOT EXISTS idx_mangas_bundle_mtime ON Mangas (bundleSize, mtime)')
}
// 切换活动库:关闭旧库数据库连接 → 切到新库的数据目录/快照/缓存 → 重新打开并同步库数据库。
// 多库管理 UI 的 apply-libraries 会调用它。
// 扫描循环用:把运行时切到指定库(搬数据只发生在设置页改目录/改名时,这里不搬)
const openLibraryForScan = async (lib) => {
  if (!lib) return false
  const epoch = libraryEpoch
  const paths = libraryRuntimePaths(STORE_PATH, lib)
  // ★先把模型准备好再动全局:期间若用户切了库,这次「扫描收尾对齐」直接作废,
  //   否则会把刚切好的新库运行时又打回扫描开始时的那个库。
  const model = await modelForLibrary(lib.id)
  if (epoch !== libraryEpoch) return false
  LIBRARY_DATA_DIR = paths.dataDir
  LIBRARY_VIEWCACHE_DIR = paths.viewcacheDir
  CURRENT_COVER_DIR = paths.coverDir
  SNAPSHOT_FILE = paths.snapshotFile
  LIBRARY_DB_FILE = paths.dbFile
  setting.library = localLibraryPath(lib, IS_WEB_ENV)
  Manga = model
  try { fs.mkdirSync(CURRENT_COVER_DIR, { recursive: true }) } catch (e) { /* 稍后生成封面时再试 */ }
  return true
}

// ★ 扫描用的「上下文」:把「这个库是谁、它的模型、它的根目录」打包成一个不可变对象,
//   传给 runScan 全程使用 —— 不再在中途读全局 Manga / setting.library。
//   事故复盘:以前 runScan 里写入用全局 Manga、路径换算用 scanLib,两者不同源。
//   扫描循环 openLibraryForScan(下一个库) 一旦参与了时序,就可能出现
//   「路径按 A 库算、数据写进 B 库数据库」——小说库混进 1.4 万条漫画就是这么来的。
const scanContextFor = async (lib) => {
  if (!lib) throw new Error('[scan] 没有可用的库')
  const model = await modelForLibrary(lib.id)
  const paths = libraryRuntimePaths(STORE_PATH, lib)
  return {
    lib,
    model,
    root: String(lib.path || '').replace(/[\/]+$/, ''),
    dataDir: paths.dataDir,
    dbFile: paths.dbFile,
    coverDir: paths.coverDir,
    snapshotFile: paths.snapshotFile,
    viewcacheDir: paths.viewcacheDir
  }
}

// 已经做过「旧版库数据迁移」的库 id:迁移是一次性的历史动作,不该每次切库都跑。
const libraryDataMigrated = new Set()
const switchActiveLibraryRuntime = async (prevLibrary, prevDataDir, options = {}) => {
  // ★每次切库先领一个世代号。下面唯一的 await 之后必须复核:
  //   期间又发生了一次切库 → 本次结果已过期,直接放弃(绝不覆盖 newer 的运行时)。
  //   连点「切换库」时,旧的那次不会再最后完成并把全局量改回旧库。
  const epoch = ++libraryEpoch
  // 切换账户(另一份 setting.<账户>.json)时只切运行时,绝不搬数据 ——
  // 两个账户可能给同一个库配了不同的库数据目录,搬一次就是灾难。
  const allowMove = options.allowMove !== false
  const lib = activeLibraryOf(setting)
  const paths = libraryRuntimePaths(STORE_PATH, lib)
  // 同一个库改了「库数据存放位置」:先把原库数据整体搬到新目录(绝不覆盖)
  const movedFromOldDir = (allowMove && !dataPathFallback && shouldMoveLibraryData(prevLibrary, lib, prevDataDir, paths.dataDir))
    ? migrateLibraryData(prevDataDir, paths.dataDir)
    : { moved: [], kept: [] }
  // ⚠ 只跑一次:旧版放在数据存放目录根部的库数据,迁进库数据目录。
  //   以前这里**每次切库都跑**:默认 dataDir=libraries/<库名>,src≠dst 恒成立,
  //   于是每次切库都 mkdirSync + 6 个文件各 2 次 existsSync(网络盘 50~300ms),
  //   renameSync 失败时还会走 cpSync 把上万张缩略图整份拷贝 —— 秒级到分钟级阻塞。
  //   迁移是一次性的历史动作, 每个库迁过就记下来不再跑。
  let migration = { moved: [], kept: [] }
  if (lib && !libraryDataMigrated.has(lib.id)) {
    libraryDataMigrated.add(lib.id)
    migration = migrateLibraryData(STORE_PATH, paths.dataDir)
  }
  // ★★ 先把新库的模型准备好(唯一的 await),再一次性替换全部全局量。
  //   以前是先改 LIBRARY_DATA_DIR / CURRENT_COVER_DIR / SNAPSHOT_FILE,再 await modelForLibrary:
  //   那个窗口里任何 IPC 读写都会看到「新库路径 + 旧库模型」的混合态 —— 正是串库的来源。
  // 不关旧连接:每个库的 model 缓存在 mangaModels 里复用,关掉会破坏合并书架
  // ⚠️ 替换全局 Manga 之前,先关掉「没人认领」的旧实例:
  //   启动时会先用 LIBRARY_DB_FILE 建一个 Manga;若某个库的「库数据目录」
  //   正好等于数据目录,那个库的数据库就是同一个文件 ——
  //   两个连接同时写会报 SQLITE_IOERR: disk I/O error(SQLite 是单写者的)。
  const prevManga = Manga
  let nextManga
  if (lib) {
    nextManga = await modelForLibrary(lib.id)
  } else {
    const byFile = mangaModelsByFile.get(paths.dbFile)
    nextManga = byFile || prepareMangaModel(paths.dbFile)
    mangaModelsByFile.set(paths.dbFile, nextManga)
  }
  if (!lib) await ensureMangaSchema(nextManga)
  // 世代复核:有更新的切库已经完成,本次作废(一个全局量都不写)
  if (epoch !== libraryEpoch) {
    console.warn(`[libraries] 忽略过期的库切换(期间又切过库):${lib ? lib.name : '(无)'}`)
    return false
  }
  // ↓ 原子区:全是同步赋值,中间不能有 await。
  //   保证任何时刻看到的 LIBRARY_* / Manga 都属于同一个库,不存在中间态。
  LIBRARY_DATA_DIR = paths.dataDir
  LIBRARY_VIEWCACHE_DIR = paths.viewcacheDir
  CURRENT_COVER_DIR = paths.coverDir
  SNAPSHOT_FILE = paths.snapshotFile
  LIBRARY_DB_FILE = paths.dbFile
  libraryDataMigration = migration
  Manga = nextManga
  // ↑ 原子区结束
  try { fs.mkdirSync(CURRENT_COVER_DIR, { recursive: true }) } catch (e) { /* 稍后生成封面时再试 */ }
  if (prevManga && prevManga !== nextManga && ![...mangaModels.values()].includes(prevManga)) {
    try { prevManga.sequelize.close() } catch (e) { /* 已关就忽略 */ }
  }
  console.log(`[libraries] 已切换活动库「${lib ? lib.name : '(无)'}」;库数据目录:${LIBRARY_DATA_DIR}`)
  console.log(`[libraries] 库数据库:${LIBRARY_DB_FILE};扫描快照:${SNAPSHOT_FILE};缩略图缓存:${LIBRARY_VIEWCACHE_DIR}`)
  if (movedFromOldDir.moved.length) console.log(`[libraries] 已把库数据从旧位置搬到新位置:${movedFromOldDir.moved.join('、')}`)
  if (libraryDataMigration.moved.length) console.log(`[libraries] 已把库数据搬进库数据目录:${libraryDataMigration.moved.join('、')}`)
  // 切库后封面目录也跟着换了:先把「新活动库」的旧 cover 目录改名成 <库名>-cover
  // (不迁的话会读到旧共享目录里其他库的封面)。这里只做「mkdir + 改名迁移」,
  // 0 字节残留清理是逐文件 stat 的重活,只在启动时(ensureCoverDirsMigrated)做。
  // 只处理活动库这一个:切库是高频动作,没必要把所有库都扫一遍。
  prepareCoverDirFor(activeLibraryOf(setting))
  return true
}
;(async () => {
  // 先建表再补列:全新数据库(无表)时 ALTER 会失败。
  // ★ 必须整段兜住:metadata.sqlite 的用户配置目录(metadataPath)如果在**离线盘**上
  //   (例如被设到 Y:\01-漫画\S\数据存放 这种库盘路径),Y 盘不在时 sequelize 的
  //   getConnection 会在 mkdir 阶段抛 ENOENT。以前这段是裸 IIFE,
  //   异常直接冒成 unhandledRejection 写进崩溃日志(crash-*.log:ENOENT mkdir)。
  //   现在降级成一条 console 提示,程序继续跑(元数据功能暂不可用,但书架/阅读不受影响)。
  try {
    await ensureMangaSchema(Manga)
    await Metadata.sync()
    await ensureColumns(Metadata.sequelize, 'Metadata', {
      title_cn: 'TEXT',
      description: 'TEXT'
    })
  } catch (e) {
    const msg = String((e && e.message) || e)
    console.error('[meta] 元数据库初始化失败(数据目录可能不可达):' + msg)
    // 记一笔给前端:设置界面可以把「元数据目录」标红,而不是让用户对着空列表猜
    metadataInitError = msg
  }
})()

const logFile = fs.createWriteStream(path.join(STORE_PATH, 'log.txt'), { flags: 'w' })
const logStdout = process.stdout
const logStderr = process.stderr
// 日志上限:以前是无上限追加,一个未鉴权的畸形请求就能把数据目录写满(bind mount 到宿主机),
// 写满之后 sqlite 写失败,标签/书库全部存不进去。到上限就停止写文件,但控制台照常输出。
const LOG_FILE_MAX = 10 * 1024 * 1024
let logWritten = 0
const writeLogFile = (text) => {
  if (logWritten > LOG_FILE_MAX) return
  const line = text + '\n'
  logWritten += Buffer.byteLength(line)
  try { logFile.write(line) } catch (e) { /* 磁盘满/句柄坏都不该影响主流程 */ }
}

console.log = (...message) => {
  writeLogFile(format(...message))
  logStdout.write(format(...message) + '\n')
}

console.error = (...message) => {
  writeLogFile(format(...message))
  logStderr.write(format(...message) + '\n')
}

// ---------- 崩溃日志采集 ----------
// 用户反馈闪退两次但完全无日志可查:Electron 默认不落盘任何崩溃信息,
// 而上面那个 log.txt 是 flags:'w'(每次启动清空),重启一次现场就没了。
// 这里把主进程未捕获异常、渲染进程崩溃、子进程崩溃统一**追加**写到
// userData/logs/crash-YYYY-MM-DD.log,按天分文件 + 单文件 2MB 轮转。
const crashLogDir = path.join(app.getPath('userData'), 'logs')
const crashLogFile = () => {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return path.join(crashLogDir, `crash-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}.log`)
}
const writeCrashLog = (tag, detail) => {
  try {
    if (!fs.existsSync(crashLogDir)) fs.mkdirSync(crashLogDir, { recursive: true })
    const file = crashLogFile()
    // 单文件超过 2MB 就换一个后缀,避免无限增长
    if (fs.existsSync(file) && fs.statSync(file).size > 2 * 1024 * 1024) {
      fs.renameSync(file, file.replace(/\.log$/, `-${Date.now()}.log`))
    }
    const line = `[${new Date().toISOString()}] [${tag}] ${detail}\n`
    fs.appendFileSync(file, line, 'utf8')
  } catch (e) { /* 日志失败不能影响主流程 */ }
}
process.on('uncaughtException', (err) => {
  // 只记录不退出:退出会让日志刚写完进程就没了,用户还是什么都看不到。
  // (退出策略由下面那段带「时间窗 + 网络噪音」判断的老处理器负责,这里纯采集)
  writeCrashLog('uncaughtException', (err && err.stack) || String(err))
})
process.on('unhandledRejection', (reason) => {
  writeCrashLog('unhandledRejection', (reason && reason.stack) || String(reason))
})
app.on('render-process-gone', (e, wc, details) => {
  writeCrashLog('render-process-gone', `reason=${details && details.reason} exitCode=${details && details.exitCode}`)
})
app.on('child-process-gone', (e, details) => {
  writeCrashLog('child-process-gone', `type=${details && details.type} reason=${details && details.reason} exitCode=${details && details.exitCode}`)
})

process
  .on('unhandledRejection', (reason, promise) => {
    console.log('Unhandled Rejection at:', promise, 'reason:', reason)
  })
  .on('uncaughtException', err => {
    console.log(err, 'Uncaught Exception thrown')
    // ⚠ 这里以前是 process.exit(1) —— 任何一个没接住的小错误都会把整个客户端关掉
    //    (用户点「测试代理」闪退就是这么来的:IPC 回调里一处 ReferenceError)。
    //    现在:记日志 + 通知界面,进程继续跑。只有「连弹错误 20 次」才判定为不可恢复并退出,
    //    避免真的进入死循环时一直空转。
    // ★ 「连续」必须真的是连续:以前这个计数器从不清零,只要累计到 21 次就退出进程。
    //   而 ECONNRESET 这类网络抖动在弱网/代理不稳时会短时间刷出几十条,
    //   于是程序在几分钟内自己退出(用户日志末尾的「连续未捕获异常过多,退出」就是这么来的)。
    //   现在用「时间窗」判定:距上一次异常超过 60 秒就重新计数,
    //   只有**短时间内连续**爆 20 次才认为真的进入了死循环。
    const now = Date.now()
    const lastAt = Number(globalThis.__emmUncaughtLastAt) || 0
    if (now - lastAt > 60 * 1000) globalThis.__emmUncaughtCount = 0
    globalThis.__emmUncaughtLastAt = now
    globalThis.__emmUncaughtCount = (globalThis.__emmUncaughtCount || 0) + 1
    // 网络抖动是「预期内」的异常:只记日志、不打扰用户(否则一次断网弹一串提示)。
    // 真正需要用户知道的(代码 bug 类)才弹消息。
    const msg = String((err && (err.message || err.code)) || err || '')
    const isNetworkNoise = /aborted|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|Client network socket disconnected/i.test(msg)
    if (!isNetworkNoise) {
      try { sendMessageToWebContents('后台出错(已记录日志,程序继续运行):' + msg.slice(0, 120)) } catch (e) { /* 界面可能还没好 */ }
    }
    if (globalThis.__emmUncaughtCount > 20) {
      console.log('短时间内连续未捕获异常过多,退出')
      process.exit(1)
    }
  })

let settingWriteSeq = 0
const settingTmpPath = () => getSettingFilePath() + '.' + process.pid + '.' + (++settingWriteSeq) + '.tmp'
// ---------- 漫画库列表日志(第二十七/二十八轮) ----------
// ensureLibraries 与每库数据目录在文件上方(setting 就绪后、打开数据库之前)已算好;
// 这里只负责把结果写进 log.txt,并在本地模式把 setting.json 落盘。
if (libraryState.migrated || libraryState.changed) {
  console.log(`[libraries] 漫画库列表已初始化:${setting.libraries.map(l => `${l.name}(${l.path})`).join('、') || '(空)'}`)
  // 只在本地模式落盘:容器模式(共享 /data/setting.json)下 library 会写回 Windows 侧,
  // 这里避免把容器路径 /library 覆盖进跨平台共享的 setting.json。
  if (!process.env.WEB_LIBRARY && !dataPathFallback) {
    try {
      const settingPath = getSettingFilePath()
      const settingTempPath = settingTmpPath()
      fs.writeFileSync(settingTempPath, JSON.stringify(setting, null, '  '), { encoding: 'utf-8' })
      fs.renameSync(settingTempPath, settingPath)
      console.log('[libraries] 已写入 setting.json')
    } catch (e) {
      console.error('[libraries] 写入 setting.json 失败', e)
    }
  }
}
if (activeLibrary) {
  console.log(`[libraries] 活动库「${activeLibrary.name}」;库数据目录:${LIBRARY_DATA_DIR}`)
  console.log(`[libraries] 库数据库:${LIBRARY_DB_FILE};扫描快照:${SNAPSHOT_FILE};缩略图缓存:${LIBRARY_VIEWCACHE_DIR}`)
  if (libraryDataMigration.moved.length) console.log(`[libraries] 已把库数据搬进库数据目录:${libraryDataMigration.moved.join('、')}`)
  if (libraryDataMigration.kept.length) console.log(`[libraries] 目标已存在、保留原地数据(未覆盖):${libraryDataMigration.kept.join('、')}`)
  if (libraryDataMigration.error) console.error(`[libraries] 迁移库数据出错:${libraryDataMigration.error}`)
}

// 网页版(WEB_MODE)没有 app.on('ready'):磁盘缓存的容量修剪在这里单独挂一次。
// setTimeout 是为了让它落在「服务已经起来、首屏请求发出去之后」,别和首屏抢磁盘。
if (WEB_MODE) setTimeout(() => { trimEhImgCache().catch(() => {}) }, 5000)

const sendMessageToWebContents = (message) => {
  console.log(message)
  if (WEB_MODE) {
    require('./web-electron-shim.js').broadcast('send-message', message)
  } else {
    mainWindow.webContents.send('send-message', message)
  }
}

// 有界并发:最多 concurrency 个任务同时执行,单个任务异常不会中断整个批次
const runConcurrent = async (items, concurrency, worker) => {
  let next = 0
  const run = async () => {
    while (next < items.length) {
      const index = next++
      try {
        await worker(items[index], index)
      } catch (e) {
        // worker 内部应自行捕获并记录错误;此处兜底避免整个批次被中断
        console.error(e)
      }
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => run())
  await Promise.all(workers)
}

let mainWindow
let tray
let screenWidth
let sendImageLock = false

// ---------- setting.json 落盘:串行队列 + rename 短退避重试 ----------
// 线上报错:`EPERM: operation not permitted, rename '...setting.json.<pid>.<seq>.tmp' -> '...setting.json'`
// 两个来源:
//   ① Windows 上杀毒/搜索索引/同步盘会**短暂**占用目标文件 → rename 当场失败(重试即可);
//   ② 多个写者并发(连点切库、设置页同时保存、登录切账户)→ 后完成的把先完成的覆盖掉,
//      文件和内存里的设置不一致。
// 处理:
//   · 异步写(applySetting)全部排进一条 Promise 链,**串行**落盘;
//   · rename 对 EPERM/EBUSY/EACCES 做 3 次指数退避重试,最终失败打明确日志并清理临时文件;
//   · 同步写(persistSetting / persistSettingNow)不进链 —— 同步函数没法等 Promise,
//     进链必然死锁;它们靠「唯一临时文件名 + 同步 rename 重试」保证原子性。
let settingWriteChain = Promise.resolve()
let settingApplySeq = 0          // 每次 applySetting 进入时领取的序号(到达顺序)
let settingWriteAppliedSeq = 0   // 已经真正落盘的最大序号(用于丢弃陈旧写入)
const sleepAsync = (ms) => new Promise(resolve => setTimeout(resolve, ms))
// 同步 sleep:只服务于 rename 重试,主线程可用,不占 CPU
const sleepSync = (ms) => {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch (e) {
    const end = Date.now() + ms
    while (Date.now() < end) { /* 没有 SharedArrayBuffer 时的兜底忙等 */ }
  }
}
const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const renameAsyncWithRetry = async (tmp, target) => {
  const delays = [40, 120, 300]
  for (let i = 0; ; i++) {
    try {
      await fs.promises.rename(tmp, target)
      return true
    } catch (e) {
      const code = e && e.code
      if (!RENAME_RETRY_CODES.has(code) || i >= delays.length) {
        console.error(`[setting] 落盘失败(${code || 'unknown'}) → ${target};已重试 ${i} 次:`, String((e && e.message) || e))
        try { await fs.promises.unlink(tmp) } catch (e2) { /* 临时文件清不掉也无害 */ }
        throw e
      }
      await sleepAsync(delays[i])
    }
  }
}
const renameSyncWithRetry = (tmp, target) => {
  const delays = [30, 80, 200]
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, target)
      return true
    } catch (e) {
      const code = e && e.code
      if (!RENAME_RETRY_CODES.has(code) || i >= delays.length) {
        console.error(`[setting] 落盘失败(${code || 'unknown'}) → ${target};已重试 ${i} 次:`, String((e && e.message) || e))
        try { fs.unlinkSync(tmp) } catch (e2) { /* 临时文件清不掉也无害 */ }
        throw e
      }
      sleepSync(delays[i])
    }
  }
}
// 串行队列:失败也要放行后续任务(否则一次 EPERM 会让之后所有设置都写不进去 = 死锁感)
const queueSettingWrite = (task) => {
  const run = settingWriteChain.then(task, task)
  settingWriteChain = run.then(() => undefined, () => undefined)
  return run
}

// ---------- Windows 客户端增强功能 ----------
// 原子写入 setting.json(与 save-setting 处理器末尾逻辑一致)
// setting.json 原子写:临时文件必须唯一 —— persistSetting(同步)与 applySetting(异步)可能并发,
// 以前都用 setting.json.tmp,先完成的那次会把临时文件 rename 走,后一次就 ENOENT(用户报的 bug)
const persistSetting = () => {
  // 库配置单独落盘,不写进按账户的设置文件(库跟数据目录走,不跟账户走)
  writeLibrariesFile(extractLibraryConfig(setting))
  const forFile = { ...setting }
  for (const k of LIBRARY_CONFIG_KEYS) delete forFile[k]
  const targetPath = getSettingFilePath()
  const tempPath = settingTmpPath()
  fs.writeFileSync(tempPath, JSON.stringify(forFile, null, '  '), { encoding: 'utf-8' })
  renameSyncWithRetry(tempPath, targetPath)
}

// ---------- 设置按账户隔离(同名账户在 Win 与 NAS 上共用同一份) ----------
// 网页版一个进程要服务多个账户,所以:
//   · ensureProfileSetting —— 每个账户一份设置对象,首次用到时读它自己的 setting.<账户>.json
//     (不存在则回退 setting.json 平滑迁移),之后一直复用缓存;
//   · withAccount —— 把一次请求包进该账户的上下文(AsyncLocalStorage),
//     请求内所有 setting 读写与落盘路径都指向这个账户,多账户并发互不干扰;
//   · switchProfile —— 桌面版登录后切到该账户(单进程单用户,连活动库运行时一起切)。
const ensureProfileSetting = async (username) => {
  const key = safeProfile(username || '')
  const cached = settingsByProfile.get(key)
  if (cached) return cached
  const prev = getActiveProfile()
  let obj
  try {
    // prepareSetting 是同步读文件,这里临时切一下 profile 只为算出正确的文件名,读完立刻还原
    setActiveProfile(key)
    obj = prepareSetting()
    applyContainerLibraryMapping(obj)
    // 库配置与账户无关:一律以 libraries.json 为准(账户文件里即使残留旧库也不认)
    const libCfg = readLibrariesFile()
    if (libCfg) applyLibraryConfig(obj, libCfg)
    ensureLibraries(obj, { nameHint: obj.externalLibraryRoot || setting.externalLibraryRoot, storePath: STORE_PATH })
  } finally {
    setActiveProfile(prev)
  }
  settingsByProfile.set(key, obj)
  console.log(`[profile] 已加载账户配置「${key || '(默认)'}」:${resolveSettingReadPath(key)}`)
  return obj
}

// 网页版:按账户处理一次请求(返回 Promise;请求内 setting 全部指向该账户)
const withAccount = async (username, fn) => {
  const profile = safeProfile(username || '')
  await ensureProfileSetting(profile)
  return runWithProfile(profile, () => fn(profile))
}

// 桌面版:登录后切到该账户的设置(下次启动由 bootstrap.json 的 profile 决定)
const switchProfile = async (username) => {
  const key = safeProfile(username || '')
  const prevProfile = getActiveProfile()
  const prevLib = activeLibraryOf(setting)
  const prevDataDir = LIBRARY_DATA_DIR
  const obj = await ensureProfileSetting(key)
  setActiveProfile(key)
  // 元数据目录可能跟着账户变(metadata.sqlite 属于用户统一配置)
  const newMetaFile = obj.metadataPath
    ? path.join(obj.metadataPath, './metadata.sqlite')
    : path.join(STORE_PATH, './metadata.sqlite')
  if (newMetaFile !== metadataSqliteFile) {
    metadataSqliteFile = newMetaFile
    rebuildMetadataModel(metadataSqliteFile)
    try {
      await Metadata.sync()
      await ensureColumns(Metadata.sequelize, 'Metadata', { title_cn: 'TEXT', description: 'TEXT' })
    } catch (err) { console.log('[profile] 元数据库初始化失败:', String((err && err.message) || err)) }
  }
  await switchActiveLibraryRuntime(prevLib, prevDataDir, { allowMove: false })
  // 桌面端:把该账户的设置落盘(首次登录会把 setting.json 的内容平滑写进 setting.<账户>.json)
  if (!process.env.WEB_LIBRARY && !dataPathFallback) {
    try { persistSetting() } catch (err) { console.log('[profile] 写回设置失败:', String((err && err.message) || err)) }
  }
  console.log(`[profile] 已切换到账户配置「${key || '(默认)'}」:${resolveSettingReadPath(key)}`)
  return { ok: true, changed: key !== prevProfile, profile: key }
}

const showMainWindow = () => {
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.setSkipTaskbar(false)
  mainWindow.focus()
}

// 全局快捷键/托盘点击:显示 ↔ 隐藏(驻留后台继续运行)
const toggleMainWindow = () => {
  if (!mainWindow) return
  if (mainWindow.isVisible() && !mainWindow.isMinimized()) {
    mainWindow.hide()
    mainWindow.setSkipTaskbar(true)
  } else {
    showMainWindow()
  }
}

const applyAlwaysOnTop = (flag) => {
  if (WEB_MODE || !mainWindow || mainWindow.isDestroyed()) return
  mainWindow.setAlwaysOnTop(!!flag, 'floating')
}

// 开机自启动:携带 --autostart 参数,启动后按设置自动最小化/驻留托盘
const setStartOnLogin = (openAtLogin) => {
  if (WEB_MODE) return
  app.setLoginItemSettings({
    openAtLogin: !!openAtLogin,
    args: ['--autostart']
  })
}

// 注册全局快捷键(显示/隐藏窗口),留空则禁用
const registerGlobalHotkey = () => {
  if (WEB_MODE) return
  globalShortcut.unregisterAll()
  const combo = setting.globalHotkey
  if (!combo) return
  try {
    const registered = globalShortcut.register(combo, toggleMainWindow)
    if (!registered) console.log('注册全局快捷键失败(可能已被其他程序占用): ' + combo)
  } catch (e) {
    console.log('注册全局快捷键失败: ' + combo, e)
  }
}

// 归一化 NAS 服务器地址:去首尾空白/斜杠,自动补 http:// 前缀
const normalizeServerUrl = (url) => {
  let target = String(url || '').trim().replace(/[\\/]+$/, '')
  if (!target) return ''
  if (!/^https?:\/\//i.test(target)) target = 'http://' + target
  return target
}

// ============================================================
// 远程 NAS 模式本地代理
// 窗口加载「本地打包的最新界面」(Win 版功能永远可用,与 NAS 网页版版本无关),
// 所有数据请求由本代理转发到 NAS 服务器:
//   POST /api/ipc/:channel → NAS IPC 桥(携带 NAS 会话 Cookie,自动登录)
//   GET  /api/file         → NAS 封面/阅读图片(流式转发)
//   GET  /api/events       → NAS SSE 事件(流式转发)
//   /api/auth/*            → NAS 登录/登出(成功后缓存会话 Cookie)
//   /api/info              → NAS 信息;NAS 不可达时返回兜底信息
// ============================================================
let remoteProxyPort = 0
let remoteProxyServer = null

// NAS 会话持久化:登录 Cookie 存到数据目录,重启后免登录(NAS 会话 7 天内有效)
const nasSessionFile = () => path.join(STORE_PATH, 'nas-session.json')
const loadNasCookie = () => {
  try {
    return JSON.parse(fs.readFileSync(nasSessionFile(), 'utf-8')).cookie || ''
  } catch {
    return ''
  }
}
const saveNasCookie = (cookie) => {
  try {
    fs.writeFileSync(nasSessionFile(), JSON.stringify({ cookie, savedAt: Date.now() }), 'utf-8')
  } catch {}
}
const clearNasCookie = () => {
  try { fs.unlinkSync(nasSessionFile()) } catch {}
}

// 客户端专属设置键:远程模式下这些键保存在本机(其余设置来自/保存到服务器)
const CLIENT_SETTING_KEYS = new Set([
  'remoteServer', 'webUsername', 'webPassword',
  'startOnLogin', 'alwaysOnTop', 'globalHotkey',
  'minimizeOnStart', 'minimizeToTray', 'closeToTray',
])

// 应用客户端专属设置(窗口/托盘/登录项即时生效,写入本地 setting.json)
const applyClientSetting = async (part) => {
  if (part.startOnLogin !== undefined && part.startOnLogin !== setting.startOnLogin) {
    setStartOnLogin(part.startOnLogin)
  }
  if (part.alwaysOnTop !== undefined && part.alwaysOnTop !== setting.alwaysOnTop) {
    applyAlwaysOnTop(part.alwaysOnTop)
    sendWindowState()
  }
  if (part.globalHotkey !== undefined && part.globalHotkey !== setting.globalHotkey) {
    registerGlobalHotkey()
  }
  Object.assign(setting, part)
  if (tray && !setting.minimizeToTray && !setting.closeToTray) {
    tray.destroy()
    tray = null
  }
  if (tray) buildTrayMenu()
  persistSetting()
}

const startRemoteProxy = (remoteServer) => new Promise((resolve) => {
  const proxy = express()
  proxy.disable('x-powered-by')
  proxy.use(express.json({ limit: '100mb' }))
  let nasCookie = ''
  let nasSettingCache = null
  const nasHeaders = () => (nasCookie ? { Cookie: nasCookie } : {})

  // 验证持久化会话是否仍有效
  const verifyNasSession = async () => {
    if (!nasCookie) return false
    try {
      const r = await fetch(remoteServer + '/api/auth/me', { headers: nasHeaders() })
      if (r.status === 200) return true
    } catch {}
    return false
  }

  // 自动登录:先复用持久化会话;失效则用配置的账户重新登录
  const autoLogin = async () => {
    nasCookie = loadNasCookie()
    if (await verifyNasSession()) {
      console.log('NAS 会话已恢复(免登录)')
      return
    }
    clearNasCookie()
    nasCookie = ''
    // 兼容旧字段名:设置页里那两个框曾经写成 remoteUsername / remotePassword
    const username = setting.webUsername || setting.remoteUsername
    const password = setting.webPassword || setting.remotePassword
    if (!username || !password) return
    try {
      const r = await fetch(remoteServer + '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password })
      })
      const data = await r.json().catch(() => null)
      const sc = r.headers.get('set-cookie') || ''
      if (data && data.ok) {
        nasCookie = sc.split(';')[0]
        saveNasCookie(nasCookie)
        console.log('NAS 自动登录成功: ' + username)
      } else {
        console.log('NAS 自动登录失败: ' + (data && data.error ? data.error : '未知错误'))
      }
    } catch (e) {
      console.log('NAS 自动登录失败:', String(e.message || e))
    }
  }

  proxy.post('/api/auth/login', async (req, res) => {
    try {
      const r = await fetch(remoteServer + '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(req.body || {})
      })
      const data = await r.json().catch(() => null)
      const sc = r.headers.get('set-cookie') || ''
      if (data && data.ok) {
        nasCookie = sc.split(';')[0]
        saveNasCookie(nasCookie)
        // 记住这次登录用的账户:下次启动 autoLogin 直接自动登录,
        // 用户只需在登录框输入一次(不再每次重开都要求重输)
        const u = String((req.body && req.body.username) || '').trim()
        const p = String((req.body && req.body.password) || '')
        if (u) {
          setting.webUsername = u
          setting.webPassword = p
          // 旧字段一并清掉,避免两套值打架
          setting.remoteUsername = ''
          setting.remotePassword = ''
          try { persistSetting() } catch (e) { console.log('保存远程账户失败:', String((e && e.message) || e)) }
          console.log('已记住远程账户: ' + u + '(下次自动登录)')
        }
      }
      res.status(r.status).json(data || { ok: false, error: '登录响应异常' })
    } catch (e) {
      res.status(502).json({ ok: false, error: '无法连接 NAS 服务器:' + (e.message || e) })
    }
  })

  proxy.post('/api/auth/logout', async (req, res) => {
    nasCookie = ''
    clearNasCookie()
    try { await fetch(remoteServer + '/api/auth/logout', { method: 'POST', headers: nasHeaders() }) } catch {}
    res.json({ ok: true })
  })

  proxy.get('/api/auth/me', async (req, res) => {
    try {
      const r = await fetch(remoteServer + '/api/auth/me', { headers: nasHeaders() })
      res.status(r.status).set('Content-Type', 'application/json').send(await r.text())
    } catch (e) {
      res.status(502).json({ ok: false, error: '无法连接 NAS 服务器' })
    }
  })

  proxy.get('/api/info', async (req, res) => {
    try {
      const r = await fetch(remoteServer + '/api/info', { headers: nasHeaders() })
      const info = await r.json()
      // 标记:Windows 客户端远程桌面模式(前端据此按桌面模式显示设置界面)
      info.remoteDesktop = true
      res.json(info)
    } catch (e) {
      // NAS 不可达:返回兜底信息,前端显示登录/连接提示
      res.json({
        webMode: true,
        remoteDesktop: true,
        pathSep: '\\',
        version: appVersion,
        port: remoteProxyPort,
        auth: true,
        role: null,
        username: null,
        proxyError: '无法连接 NAS 服务器: ' + (e.message || e)
      })
    }
  })

  proxy.post('/api/ipc/:channel', async (req, res) => {
    const channel = req.params.channel
    const args = Array.isArray(req.body?.args) ? req.body.args : []
    // 本地拦截的通道(不转发 NAS)
    if (channel === 'update-window-title') {
      const version = appVersion
      const title = args[0] ? `exhentai-manga-manager ${version} | ${args[0]}` : `exhentai-manga-manager ${version}`
      if (mainWindow) mainWindow.setTitle(title)
      return res.json({ ok: true, result: null })
    }
    if (channel === 'open-url') {
      const url = args[0]
      if (url) shell.openExternal(String(url))
      return res.json({ ok: true, result: null })
    }
    // 设置类通道:服务器模式下配置信息从服务器获取,仅客户端专属键保存在本机
    if (channel === 'load-setting') {
      let r
      try {
        r = await fetch(remoteServer + '/api/ipc/load-setting', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...nasHeaders() },
          body: JSON.stringify({ args: [] })
        })
        const text = await r.text()
        let data
        try {
          data = JSON.parse(text)
        } catch (e) {
          console.log('代理 load-setting: NAS 返回非 JSON(HTTP ' + r.status + '): ' + text.slice(0, 120))
          return res.status(r.status).json({ ok: false, error: '服务器返回异常响应(HTTP ' + r.status + ')' })
        }
        if (data.ok && data.result) {
          // 缓存服务器设置(供 save-setting 拆分时补全敏感字段)
          nasSettingCache = data.result
          // 服务器配置为主,客户端专属键(运行模式/窗口/托盘)用本机值覆盖
          const merged = { ...data.result }
          for (const key of CLIENT_SETTING_KEYS) {
            if (setting[key] !== undefined) merged[key] = setting[key]
          }
          return res.json({ ok: true, result: merged })
        }
        return res.status(r.status).json(data)
      } catch (e) {
        // NAS 不可达:回退本机设置
        console.log('代理 load-setting 回退本地(服务器不可达):', String(e && e.message || e))
        return res.json({ ok: true, result: setting })
      }
    }
    if (channel === 'save-setting') {
      const receive = args[0] || {}
      try {
        // 拆分:客户端专属键 → 本机;其余 → 服务器
        const clientPart = {}
        const serverPart = {}
        for (const [key, value] of Object.entries(receive)) {
          if (CLIENT_SETTING_KEYS.has(key)) clientPart[key] = value
          else serverPart[key] = value
        }
        if (Object.keys(clientPart).length > 0) await applyClientSetting(clientPart)
        if (Object.keys(serverPart).length > 0) {
          // 服务器端 save-setting 会对比 metadataPath,缺失时用缓存的服务器值补全
          if (serverPart.metadataPath === undefined && nasSettingCache && nasSettingCache.metadataPath !== undefined) {
            serverPart.metadataPath = nasSettingCache.metadataPath
          }
          const r = await fetch(remoteServer + '/api/ipc/save-setting', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...nasHeaders() },
            body: JSON.stringify({ args: [serverPart] })
          })
          const data = await r.json().catch(() => null)
          if (!r.ok || !data || data.ok !== true) {
            return res.status(r.status || 500).json(data || { ok: false, error: '保存到服务器失败' })
          }
          // 保存成功后刷新缓存
          nasSettingCache = { ...(nasSettingCache || {}), ...serverPart }
        }
        return res.json({ ok: true, result: null })
      } catch (e) {
        return res.status(500).json({ ok: false, error: String(e.message || e) })
      }
    }
    // 桌面窗口/本地功能通道:本地处理(不转发 NAS)
    if (channel === 'window-minimize') {
      if (mainWindow) mainWindow.minimize()
      return res.json({ ok: true, result: getWindowState() })
    }
    if (channel === 'window-toggle-maximize') {
      if (mainWindow) {
        if (mainWindow.isMaximized()) mainWindow.unmaximize()
        else mainWindow.maximize()
      }
      return res.json({ ok: true, result: getWindowState() })
    }
    if (channel === 'window-set-always-on-top') {
      setting.alwaysOnTop = !!args[0]
      applyAlwaysOnTop(setting.alwaysOnTop)
      persistSetting()
      if (tray) buildTrayMenu()
      sendWindowState()
      return res.json({ ok: true, result: getWindowState() })
    }
    if (channel === 'window-toggle-always-on-top') {
      if (mainWindow) {
        setting.alwaysOnTop = !mainWindow.isAlwaysOnTop()
        applyAlwaysOnTop(setting.alwaysOnTop)
        persistSetting()
        if (tray) buildTrayMenu()
        sendWindowState()
      }
      return res.json({ ok: true, result: getWindowState() })
    }
    if (channel === 'get-window-state') {
      return res.json({ ok: true, result: getWindowState() })
    }
    if (channel === 'get-data-path') {
      return res.json({ ok: true, result: { dataPath: STORE_PATH, defaultDataPath: DEFAULT_DATA_PATH, isPortable } })
    }
    if (channel === 'set-data-path') {
      try {
        setBootstrapDataPath(String(args[0] || '').trim())
      } catch (e) {
        return res.json({ ok: false, error: String(e.message || e) })
      }
      app.relaunch()
      app.exit(0)
      return res.json({ ok: true, result: null })
    }
    if (channel === 'open-library-folder') {
      try {
        const err = await shell.openPath(setting.library || app.getPath('downloads'))
        return res.json({ ok: !err, result: null })
      } catch (e) {
        return res.json({ ok: false, error: String(e.message || e) })
      }
    }
    if (channel === 'test-remote-server') {
      return res.json({ ok: true, result: { ok: true, version: appVersion, remote: true } })
    }
    if (channel === 'relaunch-app') {
      app.relaunch()
      app.exit(0)
      return res.json({ ok: true, result: null })
    }
    if (channel === 'switch-to-local-mode') {
      setting.remoteServer = ''
      setting.webUsername = ''
      setting.webPassword = ''
      persistSetting()
      app.relaunch()
      app.exit(0)
      return res.json({ ok: true, result: null })
    }
    if (channel === 'enable-LAN-browsing') {
      // 远程模式无需局域网浏览(数据本身来自 NAS)
      return res.json({ ok: true, result: false })
    }
    try {
      const r = await fetch(remoteServer + '/api/ipc/' + encodeURIComponent(channel), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...nasHeaders() },
        body: JSON.stringify({ args })
      })
      // 会话失效:清除持久化会话,前端会弹出登录框
      if (r.status === 401) clearNasCookie()
      res.status(r.status).set('Content-Type', 'application/json').send(await r.text())
    } catch (e) {
      res.status(502).json({ ok: false, error: '无法连接 NAS 服务器:' + (e.message || e) })
    }
  })

  proxy.get('/api/file', (req, res) => {
    const target = remoteServer + '/api/file?path=' + encodeURIComponent(String(req.query.path || ''))
    fetch(target, { headers: nasHeaders() })
      .then(r => {
        res.status(r.status)
        r.body.pipe(res)
      })
      .catch(() => res.status(502).send('proxy error'))
  })

  // 目录浏览页:转发到 NAS,远程桌面模式也能新开页面浏览 NAS 文件夹
  proxy.get('/browse', (req, res) => {
    const target = remoteServer + '/browse?path=' + encodeURIComponent(String(req.query.path || ''))
    fetch(target, { headers: nasHeaders() })
      .then(r => { res.status(r.status).set('Content-Type', 'text/html; charset=utf-8'); r.body.pipe(res) })
      .catch(() => res.status(502).send('proxy error'))
  })

  proxy.get('/api/events', (req, res) => {
    fetch(remoteServer + '/api/events', { headers: nasHeaders() })
      .then(r => {
        if (r.status !== 200) return res.status(r.status).end()
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        })
        res.write('retry: 3000\n\n')
        r.body.pipe(res)
        req.on('close', () => { try { r.body.destroy() } catch {} })
      })
      .catch(() => res.status(502).end())
  })

  // 本地打包的最新界面(静态文件 + SPA 回退)
  proxy.use(express.static(path.join(__dirname, 'dist')))
  proxy.get(/^\/(?!api\/).*/, (req, res) => {
    res.sendFile(path.join(__dirname, 'dist/index.html'))
  })

  // 固定端口:前端 localStorage 按页面 origin(含端口)隔离,
  // 随机端口会导致阅读器模式/排序/阅读进度等设置每次重启丢失
  const PROXY_BASE_PORT = 23886
  const startListen = (port) => {
    remoteProxyServer = proxy.listen(port, '127.0.0.1', async () => {
      remoteProxyPort = remoteProxyServer.address().port
      await autoLogin()
      console.log(`远程模式本地代理已启动: http://127.0.0.1:${remoteProxyPort} → ${remoteServer}`)
      resolve(remoteProxyPort)
    })
    remoteProxyServer.on('error', (e) => {
      if (e.code === 'EADDRINUSE' && port < PROXY_BASE_PORT + 20) {
        startListen(port + 1)
      } else {
        console.log('远程模式本地代理启动失败:', e.message || e)
        resolve(0)
      }
    })
  }
  startListen(PROXY_BASE_PORT)
})

// 远程模式自动登录已由本地代理 startRemoteProxy 完成(携带会话 Cookie 转发请求)

const getWindowState = () => {
  if (!mainWindow || mainWindow.isDestroyed()) return null
  return {
    isMaximized: mainWindow.isMaximized(),
    isMinimized: mainWindow.isMinimized(),
    isAlwaysOnTop: mainWindow.isAlwaysOnTop(),
    isVisible: mainWindow.isVisible()
  }
}

const sendWindowState = () => {
  if (WEB_MODE || !mainWindow || mainWindow.isDestroyed()) return
  mainWindow.webContents.send('window-state-changed', getWindowState())
}

const buildTrayMenu = () => {
  if (!tray) return
  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Show / Hide Window',
      click: toggleMainWindow
    },
    { type: 'separator' },
    {
      label: 'Always on Top',
      type: 'checkbox',
      checked: !!(setting.alwaysOnTop),
      click: (menuItem) => {
        setting.alwaysOnTop = !!menuItem.checked
        applyAlwaysOnTop(setting.alwaysOnTop)
        persistSetting()
        buildTrayMenu()
        sendWindowState()
      }
    },
    {
      label: 'Minimize to Tray',
      type: 'checkbox',
      checked: !!(setting.minimizeToTray),
      click: (menuItem) => {
        setting.minimizeToTray = !!menuItem.checked
        persistSetting()
        buildTrayMenu()
      }
    },
    {
      label: 'Start on Login',
      type: 'checkbox',
      checked: !!(setting.startOnLogin),
      click: (menuItem) => {
        setting.startOnLogin = !!menuItem.checked
        setStartOnLogin(setting.startOnLogin)
        persistSetting()
      }
    },
    { type: 'separator' },
    {
      // 远程 NAS 模式下,网页版界面内无法改客户端设置,托盘提供退出远程模式的出口
      label: 'Exit Remote NAS Mode',
      visible: !!normalizeServerUrl(setting.remoteServer),
      click: () => {
        setting.remoteServer = ''
        persistSetting()
        app.relaunch()
        app.exit(0)
      }
    },
    { type: 'separator' },
    {
      label: 'Exit',
      click: () => {
        if (mainWindow) mainWindow.destroy()
      }
    }
  ])
  tray.setContextMenu(contextMenu)
}

const createTray = () => {
  if (tray) return
  const iconPath = path.join(__dirname, 'public/icon.png')
  tray = new Tray(iconPath)
  tray.setToolTip('exhentai-manga-manager')
  tray.on('click', toggleMainWindow)
  buildTrayMenu()
}

const createWindow = () => {
  const mainWindowState = windowStateKeeper({
    defaultWidth: 1560,
    defaultHeight: 1000,
    maximize: true
  })
  // NAS 远程模式:填写服务器地址后直接加载远程网页版/Docker 服务
  const remoteServer = normalizeServerUrl(setting.remoteServer)
  const win = new BrowserWindow({
    'x': mainWindowState.x,
    'y': mainWindowState.y,
    'width': mainWindowState.width,
    'height': mainWindowState.height,
    webPreferences: {
      webSecurity: app.isPackaged ? true : false,
      // 远程模式使用空 preload:不暴露本地 IPC,前端自动走网页版桥直连服务器
      preload: path.join(__dirname, remoteServer ? 'preload-remote.js' : 'preload.js')
    },
    show: false
  })
  if (remoteServer) {
    // 远程模式:加载本地打包的最新界面,数据经本地代理转发到 NAS
    win.loadURL(remoteProxyPort ? `http://127.0.0.1:${remoteProxyPort}/` : remoteServer)
  } else if (app.isPackaged) {
    win.loadFile('dist/index.html')
  } else {
    // 开发模式:加载 Vite dev server(热更新)。
    // npm run dev:desktop 会先把这个服务拉起来再启动 Electron;
    // 直接 npm start 而没开 vite 时会白屏 —— 给一句明确的提示,而不是让人对着白屏猜。
    win.loadURL('http://localhost:5374').catch(() => {
      console.error('[dev] 连不上 Vite( http://localhost:5374 )。请用 npm run dev:desktop 启动,或先另开一个终端跑 npm run dev。')
    })
  }
  win.setMenuBarVisibility(false)
  win.setAutoHideMenuBar(true)
  // 窗口置顶设置
  if (setting.alwaysOnTop) win.setAlwaysOnTop(true, 'floating')
  const menu = Menu.buildFromTemplate(prepareTemplate(win))
  Menu.setApplicationMenu(menu)
  win.webContents.on('did-finish-load', () => {
    const name = require('./package.json').name
    const version = appVersion
    // 开发模式标题带标记:一眼看得出「这开的是源码 + 热更新」,不是装好的正式版
    const devTag = app.isPackaged ? '' : ' [dev·HMR]'
    win.setTitle(remoteServer ? `${name} ${version}${devTag} | NAS: ${remoteServer}` : name + ' ' + version + devTag)
    // 远程模式的自动登录已由本地代理(startRemoteProxy)完成
    // 开发模式自动开 DevTools(脚本传 --devtools 才会开;npm start 不受影响)
    if (!app.isPackaged && process.argv.includes('--devtools')) {
      try { win.webContents.openDevTools({ mode: 'detach' }) } catch (e) { /* 忽略 */ }
    }
  })
  win.once('ready-to-show', () => {
    // 开机自启动(带 --autostart 参数)时默认不打扰:按设置最小化或驻留托盘
    const autoStarted = process.argv.includes('--autostart') || app.getLoginItemSettings().wasOpenedAtLogin
    if (setting.minimizeToTray && (autoStarted || setting.minimizeOnStart)) {
      createTray()
      win.hide()
      win.setSkipTaskbar(true)
    } else if (setting.minimizeOnStart || autoStarted) {
      win.minimize()
    } else {
      win.show()
    }
  })
  win.on('close', (event) => {
    if (setting.closeToTray) {
      event.preventDefault()
      createTray()
      win.hide()
      win.setSkipTaskbar(true)
    }
  })
  win.on('minimize', (event) => {
    if (setting.minimizeToTray) {
      event.preventDefault()
      createTray()
      win.hide()
      win.setSkipTaskbar(true)
    }
    sendWindowState()
  })
  win.on('maximize', () => sendWindowState())
  win.on('unmaximize', () => sendWindowState())
  win.on('restore', () => {
    win.show()
    win.setSkipTaskbar(false)
    sendWindowState()
  })
  win.on('show', () => {
    win.setSkipTaskbar(false)
    mainWindowState.manage(win)
  })
  return win
}

if (!WEB_MODE) {
  app.commandLine.appendSwitch('js-flags', '--max-old-space-size=65536')
  // app.disableHardwareAcceleration()
  // 单实例:重复启动时聚焦已有窗口,而不是再开一个
  if (!app.requestSingleInstanceLock()) {
    app.quit()
  } else {
    app.on('second-instance', () => {
      showMainWindow()
    })
    app.whenReady().then(() => {
  applySystemProxyIfNeeded()
      // 在线图片代理(桌面版):只放行 EH 的几个域名,避免变成任意 URL 的代理
      try {

        protocol.handle(EH_IMG_SCHEME, async (req) => {
          try {
            const reqUrl = new URL(req.url)
            const raw = reqUrl.searchParams.get('u') || ''
            // t = 前端这一页的 id:用来把下载进度回推给对应的占位环
            const progressTag = reqUrl.searchParams.get('t') || ''
            // referer 由前端带过来:必须是「图片所在的 /s/<hash>/<gid>-<n> 页」。
            // EH 的 H@H 节点会校验收图来源;用站点根当 referer 更容易被拒。
            const pageRef = reqUrl.searchParams.get('r') || 'https://e-hentai.org/'
            const isEhImg = EH_IMG_HOST_RE.test(raw)
            if (!isEhImg && !WNACG_IMG_HOST_RE.test(raw)) return new Response('bad url', { status: 400 })
            // 换节点的窄判据:只有 *.hath.network 的地址才可能「回图片页重新解析」换到别的节点。
            // ★ 以前这几处用的是上面的宽判据 isEhImg → ehgt.org 的雪碧图一 403 也去换节点:
            //   拿站点根页解析必然找不到 <img id="img">,白等 20s×3 之后再撞同一个地址,
            //   一张失败图就这么按死 1/12 并发槽 75–90 秒。
            const isHathNode = ehLogin.isEhImageHost(raw)
            // 缓存命中:①内存(同一会话最快)②磁盘(跨重启/跨会话,key 已抹掉 keystamp)
            // ★ Cache-Control 从 no-store 改成 private,max-age:让 Chromium 自己也能留住,
            //   来回滚动/翻回上一页时连协议处理都不用进(no-store 等于把浏览器缓存整个扔掉)。
            //   用 private 而不是 public:这些图属于账号内容,只让本机缓存持有。
            const cached = ehImgCacheGet(raw)
            if (cached) {
              return new Response(cached.buffer, {
                status: 200,
                headers: { 'Content-Type': cached.type, 'X-Img-Cache': 'mem', 'Cache-Control': 'private, max-age=86400' }
              })
            }
            const diskHit = await ehImgDiskGet(raw)
            if (diskHit) {
              ehImgCachePut(raw, diskHit.buffer, diskHit.type)
              return new Response(diskHit.buffer, {
                status: 200,
                headers: { 'Content-Type': diskHit.type, 'X-Img-Cache': 'disk', 'Cache-Control': 'private, max-age=86400' }
              })
            }
            // 熔断冷却期:快速失败,不打上游也不占并发槽 —— 排队等冷却结束会把槽占满。
            // 503 让 Chromium 按「这张图加载失败」处理,冷却结束自动恢复。
            const cooldownMs = ehRate.cooldownLeftMs()
            if (cooldownMs > 0) {
              return new Response(JSON.stringify({ error: 'EH 已限流本出口,请稍后或换代理节点', cooldownMs }), {
                status: 503,
                headers: { 'Retry-After': String(Math.ceil(cooldownMs / 1000)) }
              })
            }
            try {
              await ehImgAcquire()
            } catch (e) {
              // 排队超时 / 队列满:回 503,让 Chromium 按「这张图加载失败」处理。
              // 不能让它变成 Promise 的 rejection —— 那会变成协议层的未捕获异常。
              return new Response('busy', { status: 503 })
            }
            // ★ 并发槽只归一次。
            //   以前把归还写在 finally 里,而 finally 在 `return new Response(imgStream)` 的**那一刻**
            //   就执行了 —— 图片才刚开始往渲染进程传,槽已经还掉,于是 EH_IMG_MAX_CONCURRENCY=6
            //   形同虚设(实测同时几十张在飞,EH 直接限速)。
            //   现在:正常交付出流时把「归还」交给流自己(收完/出错/cancel 时各触发一次),
            //   finally 只在「没交付出流」的分支(缓存命中、转码返回、502…)兜底归还。
            let slotReleased = false
            let slotHandedToStream = false
            const releaseSlot = () => {
              if (slotReleased) return
              slotReleased = true
              try { ehImgRelease() } catch (e) { /* 忽略 */ }
            }
            try {
              let lastErr = null
              // ---------- 取上游响应(JHenTai 口径:图片节点直连,不挂代理)----------
              //
              // JHenTai 的图片栈就是直连 H@H 节点(不带 cookie / 不带代理):
              //   lib/src/widget/eh_image.dart:205-258
              // 本机实测同样成立(2026-11-06):
              //   · *.hath.network 直连 8/8 成功(334ms–2.7s)
              //   · 同一批图片经代理 7/8 失败(ECONNRESET,非标端口隧道被打断)
              // 而站点页反过来:直连必超时、代理可用。
              // 这个分流已经在 modules/ehLogin.js 的 request() 里按目标域名硬分,
              // 所以这里**不需要**再判断走哪条腿 —— 交给 request() 统一处理。
              //
              // 只在 403/429/509 或「200 但回 HTML(限速页)」时才回图片页换节点(最多再来一轮);
              // 纯网络错误不空转,直接失败交给渲染进程重试。
              const fetchUpstream = (target) => ehLogin.request(target, {
                // proxy 传进去也没关系:request() 会认出 *.hath.network 并忽略它
                proxy: setting.proxy,
                raw: true,
                stream: true,
                referer: pageRef,
                timeout: 15000,
                // ★ 总时长上限:H@H 预览雪碧图(235KB)实测 16~31s 才传完,20s 会掐成半张图
                //   并以 200 发出去 → 浏览器显示破图。慢节点占槽交给并发槽排队超时兜底。
                totalTimeout: 75000,
                retries: 1
              })
              const dropStream = (r) => {
                try { if (r && r.stream && typeof r.stream.resume === 'function') r.stream.resume() } catch (e) { /* 忽略 */ }
              }
              // 返回 200 的响应;拿不到就抛(带 .status,供上层判断值不值得换节点)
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
              // 两轮:第一轮原地址;第二轮(仅 403/429/509/限速页)回图片页换节点
              for (let attempt = 0; attempt < 2; attempt++) {
                let target = raw
                if (attempt >= 1 && isHathNode) {
                  // 必须回到「图片页」读 return nl('...') 才能真正换节点(?nl 拼到图片 URL 上无效)
                  try {
                    const fresh = await ehLogin.resolvePageImageInfo(pageRef, {
                      // 这一步是占着图片并发槽做的,给总预算:默认重试能跑到 60.9s,
                      // 慢站点会把 1/12 的槽白占一分钟
                      proxy: setting.proxy, cookie: ehCookieHeader(), reloadKey: '', totalTimeout: 30000
                    })
                    if (fresh && fresh.url && fresh.url !== raw) target = fresh.url
                  } catch (e) { /* 拿不到新节点就沿用原地址 */ }
                }
                let r = null
                try {
                  r = await openUpstream(target)
                } catch (e) {
                  lastErr = e
                  const st = Number((e && e.status) || 0)
                  // 只有「被 EH 挡住」(403/429/509)才值得换节点;网络层全挂就到此为止
                  if (isHathNode && attempt === 0 && (st === 403 || st === 429 || st === 509)) continue
                  break
                }
                try {
                  // 魔数嗅探:封禁页/限速页的 HTML 可能带着 image/* 的 content-type 回来,
                  // 不能只信响应头 —— 摘前 4KB 看字节;rest 是含 head 在内的完整续传流,
                  // 下游(转码整包读/收集落盘/pipe)无感知。
                  const sniffed = await sniffUpstreamHead(r.stream)
                  r.stream = sniffed.rest
                  if (!isImageMagic(sniffed.head)) {
                    dropStream(r)
                    if (isBanPage(sniffed.head)) {
                      ehRate.noteBan()
                      const cd = ehRate.cooldownLeftMs()
                      // 封禁页 HTML 绝不发给渲染进程、也绝不进 mem/disk 缓存;
                      // 返回错误让 Chromium 显示「加载失败」,冷却结束自动恢复。
                      return new Response(JSON.stringify({ error: 'EH 返回了限流/封禁页', cooldownMs: cd }), {
                        status: 503,
                        headers: { 'Retry-After': String(Math.ceil(cd / 1000)) }
                      })
                    }
                    // 200 但不是图片(删图页等):换一个 H@H 节点再试一轮
                    lastErr = new Error('not-image:' + sniffed.head.toString('latin1').slice(0, 30).replace(/\s+/g, ' '))
                    if (isHathNode && attempt === 0) continue
                    break
                  }
                  // 真图到手:限流已解除,熔断计数清零
                  ehRate.noteOk()
                  const ctype = String((r.headers && r.headers['content-type']) || '')
                  // WebP 转 progressive JPEG(默认关闭,见 webpTranscodeEnabled):
                  //   老行为是「整张收完 → sharp 转码 → 才返回」,换来「先糊后清晰」;
                  //   代价是每张多 60–90ms 且体积翻倍。默认直通原始 WebP 更快,
                  //   想渐进显示的用户可在设置里打开 ehWebpTranscode。
                  if (webpTranscodeEnabled() && /^image\/webp/i.test(ctype)) {
                    try {
                      const full = await new Promise((resolve, reject) => {
                        const bufs = []
                        let size = 0
                        // 转码要等整张收完(可能好几秒):期间必须持续上报进度,
                        // 否则前端占位会停在 0% 像卡死,Chromium 也可能先给出一次 error。
                        const tTotal = Number((r.headers && r.headers['content-length']) || 0)
                        let tLastEmit = 0
                        let tLastRatio = -1
                        r.stream.on('data', (c) => {
                          size += c.length
                          if (size > TRANSCODE_MAX_BYTES) { reject(new Error('too-large')) ; try { r.stream.destroy() } catch (e) { /* 忽略 */ } ; return }
                          bufs.push(c)
                          if (progressTag) {
                            const now = Date.now()
                            const ratio = tTotal ? Math.min(0.95, size / tTotal * 0.95) : -1
                            const due = ratio < 0 ? (now - tLastEmit >= 120) : (ratio - tLastRatio >= 0.05 || now - tLastEmit >= 120)
                            if (due) {
                              tLastRatio = ratio
                              tLastEmit = now
                              try { emitToRenderer('eh-image-progress', { t: progressTag, ratio }) } catch (e) { /* 忽略 */ }
                            }
                          }
                        })
                        r.stream.on('end', () => resolve(Buffer.concat(bufs)))
                        r.stream.on('error', reject)
                      })
                      const jpg = await transcodeToProgressiveJpeg(full)
                      if (jpg) {
                        ehImgCachePut(raw, jpg, 'image/jpeg')
                        ehImgDiskPut(raw, jpg)
                        if (progressTag) {
                          try { emitToRenderer('eh-image-progress', { t: progressTag, ratio: 1 }) } catch (e) { /* 忽略 */ }
                        }
                        return new Response(jpg, {
                          status: 200,
                          headers: { 'Content-Type': 'image/jpeg', 'X-Img-Cache': 'miss', 'Cache-Control': 'private, max-age=86400' }
                        })
                      }
                      // 转码失败:退回把原始 WebP 直接给(至少能显示)
                      return new Response(full, {
                        status: 200,
                        headers: { 'Content-Type': ctype, 'X-Img-Cache': 'miss', 'Cache-Control': 'private, max-age=86400' }
                      })
                    } catch (e) {
                      // 太大或取流出错:继续走下面的通用流式路径
                    }
                  }
                  // ★ 关键改造:边收边转,而不是等整包收完再回 Response。
                  //   浏览器直接看 EH 之所以「从不失败」,很大一部分原因是首块到达就开始画;
                  //   以前要 Buffer 收满才返回,慢节点会白屏很久并最终被判失败。
                  const total = Number((r.headers && r.headers['content-length']) || 0)
                  const sink = r.stream
                  let received = 0
                  const collect = []
                  // 口径分两层,别看混:
                  //   · 能不能进内存 Map → 512KB(EH_IMG_MEM_MAX_BYTES)
                  //   · 能不能整包攒下来落磁盘 → EH_IMG_DISK_MAX_BYTES(4MB,与磁盘缓存单张上限同口径)
                  // 所以这里按磁盘上限攒:4MB 以内的图收完后能落盘(跨会话命中靠它);
                  // 超过 4MB 的磁盘缓存本来也不收,再攒就是白占内存。
                  const COLLECT_MAX = EH_IMG_DISK_MAX_BYTES
                  // 进度节流状态(每 5% 或 120ms 才发一次 IPC)
                  let lastRatio = -1
                  let lastEmit = 0
                  const imgStream = new ReadableStream({
                    start (controller) {
                      const endWith = (err) => {
                        if (!err && received <= COLLECT_MAX && collect.length) {
                          const whole = Buffer.concat(collect)
                          try { ehImgCachePut(raw, whole, ctype) } catch (e) { /* 忽略 */ }
                          // 同一份字节落磁盘:下次重进/重启直接命中,不再打 H@H
                          try { ehImgDiskPut(raw, whole) } catch (e) { /* 忽略 */ }
                        }
                        if (err) { lastErr = err; try { controller.error(err) } catch (e) { /* 已关闭 */ } }
                        else { try { controller.close() } catch (e) { /* 已关闭 */ } }
                        // 这一页真的收完了(或出错):到这里才归还并发槽
                        releaseSlot()
                      }
                      sink.on('data', (chunk) => {
                        received += chunk.length
                        if (received <= COLLECT_MAX) collect.push(chunk)
                        // 进度节流:不是每块都发 IPC(几百条会把渲染进程压垮)
                        if (progressTag) {
                          const now = Date.now()
                          const ratio = total ? Math.min(1, received / total) : -1
                          const due = ratio < 0 ? (now - lastEmit >= 120) : (ratio >= 1 || ratio - lastRatio >= 0.05 || now - lastEmit >= 120)
                          if (due) {
                            lastRatio = ratio
                            lastEmit = now
                            try { emitToRenderer('eh-image-progress', { t: progressTag, ratio }) } catch (e) { /* 忽略 */ }
                          }
                        }
                        try { controller.enqueue(new Uint8Array(chunk)) } catch (e) { /* 已关闭 */ }
                        // 背压:下游缓冲满了就暂停上游,别把内存灌爆
                        if (controller.desiredSize !== null && controller.desiredSize <= 0) sink.pause()
                      })
                      sink.on('end', () => endWith(null))
                      sink.on('error', (e) => endWith(e))
                      // 兜底:上游既没 end 也没 error 就被销毁(节点断开)时,'close' 一定会来
                      sink.on('close', () => releaseSlot())
                    },
                    pull () {
                      if (typeof sink.isPaused === 'function' && sink.isPaused()) sink.resume()
                    },
                    // 用户滑走/关阅读器时 Chromium 会 cancel:断开上游并立刻归还并发槽,
                    // 否则「没人看的页」会把槽占死,后面的页只能排队。
                    // releaseSlot 内部有 slotReleased 标志 —— 和 endWith / 'close' 里那几次释放互不重复。
                    cancel () {
                      try { if (sink.destroy) sink.destroy() } catch (e) { /* 忽略 */ }
                      releaseSlot()
                    }
                  })
                  const hdrs = { 'Content-Type': ctype, 'X-Img-Cache': 'miss', 'Cache-Control': 'private, max-age=86400' }
                  if (total) hdrs['Content-Length'] = String(total)
                  // ★从这里开始,槽由 imgStream 负责归还(收完 / 出错 / cancel / close)
                  slotHandedToStream = true
                  return new Response(imgStream, { status: 200, headers: hdrs })
                } catch (e) {
                  // 处理/转码阶段出错(已经不是网络层):换节点也没用,交给渲染进程自己重试
                  lastErr = e
                  break
                }
              }
              return new Response(String((lastErr && lastErr.message) || 'upstream error'), { status: 502 })
            } finally {
              // 只有「没把流交出去」的分支(WebP 转码整包返回 / 502 / 缓存异常)才需要在这里归还
              if (!slotHandedToStream) releaseSlot()
            }
          } catch (e) {
            return new Response(String((e && e.message) || e), { status: 502 })
          }
        })

      } catch (e) { console.error('register eh image protocol failed', e) }
    })

    app.whenReady().then(async () => {
      // Windows 任务栏正确分组与通知归属
      app.setAppUserModelId('electron.e-hentai.tagger')
      const primaryDisplay = screen.getPrimaryDisplay()
      screenWidth = Math.floor(primaryDisplay.workAreaSize.width * primaryDisplay.scaleFactor)
      // 远程模式:先启动本地代理(窗口加载本地界面,数据转发到 NAS)
      const remoteServer = normalizeServerUrl(setting.remoteServer)
      if (remoteServer) {
        try {
          remoteProxyPort = await startRemoteProxy(remoteServer)
        } catch (e) {
          console.log('远程模式本地代理启动失败:', e)
        }
      }
      // 封面目录迁移/清理:必须在窗口创建(→ 前端开始请求封面)之前完成,
      // 否则会先按旧目录读一次封面、再按新目录重新生成一遍。
      // 库盘离线时跳过:它会对不可达的库路径做 mkdir/rename,只会刷一堆失败日志。
      if (!libraryOfflineInfo) ensureCoverDirsMigrated()
      // 缩略图/在线封面现在由前端直接把 https://... 交给 Chromium 走(拿回连接池 + HTTP 缓存),
      // 但站点会校验图片来源,少了 Referer 一律 403。这里统一补一个站点根 Referer。
      // 两个域对齐前端直连白名单:封面偶尔落在站点域而不是 ehgt.org,少一条就会缺 Referer 被拒。
      // 封面也吃这条规则;直连失败时前端会一次性切回 emm-eh://(BookCard 的 coverViaProxy),
      // 所以这里漏一条域不会导致整墙空白。
      // ⚠ 不含 exhentai.org:那个域必须有 sadpanda Cookie,而 defaultSession 里没有 EH 登录态
      //   (全文件无 cookies.set),补了 Referer 也拿不到图,回退由前端走 emm-eh://。
      // ⚠ 不含 *.hath.network:阅读器仍走 emm-eh://,那条链路自己带正确的 /s/<hash>/ 图片页
      //   来源(且带 Cookie),这里再覆盖反而会把它冲掉。
      // ⚠ types 限定 image:只碰图片请求,HTML/XHR/导航一律不动。
      // ⚠ 只影响 Chromium 的请求;主进程 get-ex-webpage 走 node-fetch,不经过 webRequest。
      // ⚠ webRequest 同一 session 只能注册一次同名监听,所以只放在这里(whenReady 内,单次执行)。
      session.defaultSession.webRequest.onBeforeSendHeaders(
        { urls: ['*://*.ehgt.org/*', '*://*.e-hentai.org/*'], types: ['image'] },
        (details, cb) => {
          const h = details.requestHeaders || {}
          if (!h.Referer && !h.referer) h.Referer = 'https://e-hentai.org/'
          cb({ requestHeaders: h })
        }
      )
      mainWindow = createWindow()
      registerGlobalHotkey()
      // 数据目录不可用:明确弹窗,绝不静默换目录
      if (dataPathFallback) {
        setTimeout(() => {
          dialog.showMessageBox({
            type: 'warning',
            title: '数据目录不可用',
            message: '你设置的数据目录打不开,本次已临时改用默认目录。',
            detail: '设置的目录:' + dataPathFallback.configured
              + '\n错误:' + dataPathFallback.error
              + '\n本次实际使用:' + dataPathFallback.actual
              + '\n\n为避免弄乱默认目录里的旧数据,本次启动不会搬迁、也不会写入任何设置与库数据。'
              + '\n请检查该目录(例如网络盘/NAS 是否已挂载)后重启客户端。',
            buttons: ['知道了'],
            noLink: true
          }).catch(() => {})
        }, 1500)
      }
      // 库盘不可用(NAS/移动盘未挂载、盘符变了):同样明确弹窗说明「本次是离线模式」,
      // 不能让用户看到一个空书架却不知道为什么。
      // ⚠ 网页版(Docker)不弹原生对话框:容器里没有可点击的窗口,模态框会把启动卡死;
      //   网页版只写日志(界面本来就是空的,提示走书架空态)。
      if (libraryOfflineInfo && !IS_WEB_ENV) {
        setTimeout(() => {
          dialog.showMessageBox({
            type: 'warning',
            title: '漫画库暂不可用',
            message: '漫画库「' + (libraryOfflineInfo.name || '未命名') + '」所在的磁盘现在打不开。',
            detail: '库路径:' + libraryOfflineInfo.path
              + '\n库数据目录:' + libraryOfflineInfo.dataDir
              + '\n\n本次启动已进入「离线模式」:书架为空、不会扫描、也不会写入任何库数据。'
              + '\n请检查该磁盘(NAS/移动盘是否挂载、盘符是否变化)后重启客户端。',
            buttons: ['知道了'],
            noLink: true
          }).catch(() => {})
        }, 1500)
      }
    })
  }
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createWindow()
    }
  })

  app.on('ready', async () => {
    if (setting.proxy) {
      await session.defaultSession.setProxy({
        mode: 'fixed_servers',
        proxyRules: setting.proxy,
        proxyBypassRules: PROXY_BYPASS_RULES
      })
    }
    // 在线图片磁盘缓存:启动后用空闲时间做一次容量修剪(文件数超限就按 mtime 删最旧 25%)。
    // 放 setTimeout 是为了不跟窗口创建/首屏抢 IO;网页版在下面单独挂(没有这个 app 事件)。
    // 启动清理:按 7 天 TTL 删过期图片 + 超上限按 mtime 删最旧 25%(JHenTai 同策略)
    setTimeout(() => { trimEhImgCache().catch(() => {}) }, 3000)
    // session.defaultSession.loadExtension(path.join(__dirname, './devtools'))
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit()
    }
  })

  app.on('will-quit', () => {
    globalShortcut.unregisterAll()
  })
}

process.on('exit', () => {
  if (!WEB_MODE) app.quit()
})

// ---------- 按「书所属的库」翻译路径(多库 + 跨端) ----------
// 约定:数据库里的 filepath 统一按「桌面(Windows)形式」保存(= 该库 path 的前缀),
// 网页端读写时按同一个库的 pathWeb 做双向映射。库按名字归并(见 modules/libraries.js),
// 所以两端同名库的 path / pathWeb 一定在同一条记录里。
// 旧实现只有全局 externalLibraryRoot,多库时非活动库的书翻译不了 ——
// 这正是「网页版能看封面、阅读器却一直白」的根因(图片路径根本没落到容器里)。
const {
  localizeBookPath: localizeBookPathIn, externalizeBookPath: externalizeBookPathIn,
  isAbsoluteStoredPath, isUrlLike, relativeToLibrary, resolveFromLibrary, libraryOwnerOfPath, relByRootTail, relForStoredPath
} = require('./modules/libraryPaths.js')
// 以「当前库列表 + 当前端」为准的翻译(纯函数见 modules/libraryPaths.js,可单独测试)
const localizeBookPath = (p) => localizeBookPathIn(p, setting.libraries, IS_WEB_ENV)
const externalizeBookPath = (p) => externalizeBookPathIn(p, setting.libraries, IS_WEB_ENV)

// ---------- 「这本书属于哪个库」的唯一判定入口 ----------
// 判据从强到弱(全部是**证据**,不是猜测):
//   ① book.libraryId —— 读库时按库写进每一行,最可靠;
//   ② bookLibraryById 归属索引 —— 前端回传的书对象常常只有 id;
//   ③ 全库唯一 —— 当前只有一个已生效库时,任何书必然属于它(这是推断,不涉及歧义)。
// 三条都不成立 → 返回 { lib:null },调用方**必须**自己决定拒绝还是只读兜底。
// 为什么必须收口:以前三个函数各自 `|| 活动库 || CURRENT_COVER_DIR`,切库后到达的旧请求
// 就会把封面写进新库目录、把 A 库的路径按 B 库根拼(串库事故的直接来源)。
const ownerLibraryOfBook = (book) => {
  const libs = runtimeLibs()
  const id = String((book && book.libraryId) || (book && book.id ? bookLibraryById.get(book.id) : '') || '')
  if (id) {
    const hit = libs.find(l => l.id === id)
    if (hit) return { lib: hit, source: 'id' }
    // 有 id 但在当前库列表里找不到(库被删了 / 不属于当前框):明确记 id,便于日志定位
    return { lib: null, source: 'unknown-id', id }
  }
  const active = libs.filter(l => isLibraryActive(l, IS_WEB_ENV))
  if (active.length === 1) return { lib: active[0], source: 'single' }
  return { lib: null, source: 'none' }
}

// 这本书属于哪个库:多库合并书架下,相对路径必须按「它自己那个库」的库根拼。
// ⚠ 只允许用在**只读**用途(拼展示路径 / 读文件)。归属不明时退回活动库:
//   单库场景这是对的;多库场景拼出来的路径可能指向错库,但不会写坏任何数据。
//   要写盘(生成封面 / 改封面 / 写库)请用 libForBookStrict(),拿不到就拒绝。
const libForBook = (book) => {
  const { lib } = ownerLibraryOfBook(book)
  if (lib) return lib
  return activeLibraryOf(setting) || null
}
// 写路径专用:归属不明一律返回 null,由调用方拒绝并记录日志(绝不猜)
const libForBookStrict = (book, what = '') => {
  const { lib, source, id } = ownerLibraryOfBook(book)
  if (lib) return lib
  console.warn(`[libraries] 无法确定这本书所属的库,已拒绝${what ? '「' + what + '」' : '写操作'}:`
    + `book=${String((book && book.id) || '')} libraryId=${String((book && book.libraryId) || id || '')} 原因=${source}`)
  return null
}
// 当前「活动 / 正在写库」的那个库(按 setting.library 匹配,匹配不上回退 activeLibraryOf)。
// ⚠ 只给「切库 / 扫描收尾 / 重建库 / 增量扫描选目标」这类入口用;
//   扫描过程本身**不读它**(全程用 ctx)。openLibraryForScan() 也只在切库与扫描收尾时调用,
//   用来把 setting.library 与 Manga / CURRENT_COVER_DIR 等运行时重新对齐到活动库。
const currentLibrary = () => activeLibraryOf(setting) || null

// 跨端路径翻译(读库后、展示/取图前调用)。两种存储形式都读得懂:
//   ① 相对路径(当前格式,相对该库根)—— 按「这本书所属的库」的本端库根拼回绝对路径;
//     这样同一份库数据库在桌面(Y:\01-漫画)、容器(/library)、换盘符换共享后都能读;
//   ② 绝对路径(老格式:Windows 盘符 / UNC / 容器 /library…)—— 按下面的老规则翻译。
const translateBookPath = (p, kind, lib, coverDir) => {
  if (!p) return p
  if (kind === 'filepath') {
    if (isUrlLike(p)) return p
    if (!isAbsoluteStoredPath(p)) {
      // 相对路径只有知道「属于哪个库」才拼得出来;拿不到库上下文时退一步:
      // 只有唯一一个库才敢拼(宁可拼不出来,也不要拼到别的库上去)
      const libs = runtimeLibs()
      const owner = lib || (libs.length === 1 ? libs[0] : null)
      const local = owner ? resolveFromLibrary(p, owner, IS_WEB_ENV) : null
      return local || p
    }
    // ① 多库:按书所属库翻译(网页端阅读能否取到图,全靠这一步)
    const localized = localizeBookPath(p)
    if (localized !== p) return localized
    // ② 旧版单库兜底:externalLibraryRoot(容器模式按 WEB_LIBRARY 设置)
    //   ★基准库根优先用**传进来的库**(scan 全程都在传),只有没传时才退回全局 setting.library —
    //     「扫描 A 库时用户切到 B 库」会让 setting.library 变成 B,拿它拼路径就等于把 A 的书
    //     拼到 B 库根下面(事故根因之一)。
    const root = setting.externalLibraryRoot || setting.windowsLibraryRoot
    const rootBase = String((lib && lib.path) || setting.library || '')
    if (root && rootBase && p.startsWith(root)) {
      const rel = p.slice(root.length).replace(/\\/g, '/').replace(/^\/+/, '')
      return rel ? path.join(rootBase, rel) : rootBase
    }
    return p
  }
  if (kind === 'coverPath' && (/^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\') || p.startsWith('/'))) {
    // 封面绝对路径(Windows 盘符 / UNC / Linux 如 /data/cover/...) →
    // 只取文件名,映射到当前封面目录(封面文件统一存在共享 cover 目录,
    // NAS 端写入的 /data/cover/x.webp 在 Windows 桌面也能据此读到)
    const base = p.split(/[\\/]/).pop()
    return base ? path.join(coverDir || CURRENT_COVER_DIR, base) : p
  }
  return p
}

// 反向翻译(写库前调用)。新格式:写「相对所属库根」的相对路径 —— 两端、换盘符、换共享都读得懂;
// 只有路径不在任何库根下时(理论上不该出现)才退回原来的绝对形式,至少不丢路径。
const toExternalPath = (p, kind, lib, coverDir) => {
  if (!p) return p
  if (kind === 'filepath') {
    if (isUrlLike(p)) return p
    // ★ 严格归属校验(事故根因修复):
    //   以前是 owner = lib || libraryOwnerOfPath(p, ...) —— 传进来的 lib 会被无条件采信,
    //   于是「扫描小说库时把漫画的绝对路径 /library/S/xxx 传进来」会被压成
    //   「相对小说库根」的 "S/xxx",写进小说库后已无从判断归属(线上就是这么脏了 1.4 万行)。
    //   现在:传了 lib 就必须真的落在该库根下才折算;否则退回自动识别,绝不硬猜。
    let owner = null
    if (lib) {
      const rel = relativeToLibrary(p, lib, IS_WEB_ENV)
      if (rel !== null && rel !== '' && !rel.split(/[\\/]/).includes('..')) owner = lib
    }
    if (!owner) owner = libraryOwnerOfPath(p, runtimeLibs(), IS_WEB_ENV)
    if (owner) {
      const rel = relativeToLibrary(p, owner, IS_WEB_ENV)
      if (rel !== null && rel !== '' && !rel.split(/[\\/]/).includes('..')) return rel
    }
    // ① 老规矩:本端路径 → 桌面(规范)形式
    const externalized = externalizeBookPath(p)
    if (externalized !== p) return externalized
    // ② 旧版单库兜底(基准同样优先用传进来的库,别读会被切库改掉的 setting.library)
    const libRoot = String((lib && lib.path) || setting.library || '')
    if (setting.externalLibraryRoot && libRoot && p.startsWith(libRoot)) {
      const rel = p.slice(libRoot.length).replace(/[/\\]+/g, '\\')
      return setting.externalLibraryRoot + rel
    }
    return p
  }
  const covDir = coverDir || CURRENT_COVER_DIR
  if (kind === 'coverPath' && setting.externalCoverRoot && p.startsWith(covDir)) {
    return setting.externalCoverRoot + '\\' + p.slice(covDir.length).replace(/[/\\]+/g, '\\')
  }
  return p
}

// 库数据库里的行:它属于哪个库(findBookAcrossLibraries 的返回值 / 行自带 libraryId 都认)
const libForRow = (found) => {
  const id = String((found && (found.libraryId || (found.row && found.row.libraryId))) || '')
  const libs = runtimeLibs()
  return (id ? libs.find(l => l.id === id) : null) || activeLibraryOf(setting) || null
}
// 库数据库里的行 → 本端绝对路径(相对路径按它所属库的库根拼;老格式绝对路径照老规则翻译)
const localizeRowPath = (row, lib) => translateBookPath(row && row.filepath, 'filepath', lib || null)

// ---------- 库数据库里的路径规范化:老格式绝对路径 → 相对库根 ----------// 升级到「相对路径存储」时,把库里已经存在的绝对路径行转成相对形式:
//   · 前缀正好是本库根(正常情况)→ 去掉前缀;
//   · 前缀已经失效(换过盘符/共享,例如库里全是 T:\01-漫画\... 而库根是 Y:\01-漫画)→
//     用「库根末尾几段」当锚点定位,锚点后面的部分就是相对路径;
//   · 认不出来的行原样保留(照旧按绝对路径读,不会丢数据)。
// 幂等:库里没有绝对路径行时什么都不写,可以每次启动都跑。
const normalizeLibraryPaths = async (lib) => {
  const model = await modelForLibrary(lib.id)
  const rows = await model.findAll({ attributes: ['id', 'filepath'], raw: true })
  const todo = []
  let byPrefix = 0
  let byAnchor = 0
  let unknown = 0
  for (const row of rows) {
    const p = String(row.filepath || '')
    if (!p || !isAbsoluteStoredPath(p)) continue
    const hit = relForStoredPath(p, lib, IS_WEB_ENV)
    if (!hit) {
      unknown++
      continue
    }
    if (hit.how === 'prefix') byPrefix++
    else byAnchor++
    todo.push({ id: row.id, rel: hit.rel })
  }
  if (todo.length) {
    // 分批提交(每批 500 行):一万多行挤进一个事务,在网络盘上很容易超时/报
    // SQLITE_IOERR disk I/O error(连接会被 sequelize 判为不可用而强杀);
    // 分批既有进度、失败也只影响当前这一批
    const BATCH = 500
    for (let i = 0; i < todo.length; i += BATCH) {
      const chunk = todo.slice(i, i + BATCH)
      await model.sequelize.transaction(async (t) => {
        for (const it of chunk) {
          await model.update({ filepath: it.rel }, { where: { id: it.id }, transaction: t })
        }
      })
    }
  }
  return { total: rows.length, changed: todo.length, byPrefix, byAnchor, unknown }
}
// 每个库只规范化一次(库数据目录变了/新加的库会各自再算一次)
const normalizedLibraryKeys = new Set()
const pathNormalizeJobs = new Map()
// opts.skipIds:Set<string> —— 这些库这一次先不做(调用方保证「它们正在被扫描」,别跟扫描抢写锁)
// opts.onlyIds:Set<string> —— 只做这些库(扫描自己调用时用:只规范化**本次扫描的那个库**,
//   绝不顺手去 UPDATE 用户正在操作的别的库 —— 用户侧的写操作没有 BUSY 重试,撞锁就是「保存失败」)
const ensureLibraryPathsNormalized = async (opts = {}) => {
  const skipIds = (opts && opts.skipIds instanceof Set) ? opts.skipIds : null
  const onlyIds = (opts && opts.onlyIds instanceof Set) ? opts.onlyIds : null
  const libs = runtimeLibs().filter(l => isLibraryActive(l, IS_WEB_ENV))
  for (const lib of libs) {
    if (skipIds && lib.id && skipIds.has(lib.id)) continue
    if (onlyIds && !(lib.id && onlyIds.has(lib.id))) continue
    const key = lib.id + '|' + (libraryRuntimePaths(STORE_PATH, lib).dbFile || '')
    if (normalizedLibraryKeys.has(key)) continue
    let job = pathNormalizeJobs.get(key)
    if (!job) {
      job = normalizeLibraryPaths(lib).then(r => {
        normalizedLibraryKeys.add(key)
        if (r.changed || r.unknown) {
          console.log(`[paths] 库「${lib.name}」路径规范化:${r.changed} 条绝对路径 → 相对路径(按库根前缀 ${r.byPrefix}、按库名锚点 ${r.byAnchor}),无法识别保留 ${r.unknown} 条`)
        }
        return r
      }).catch(e => {
        console.error(`[paths] 库「${lib.name}」路径规范化失败:${String((e && e.message) || e)}`)
      }).finally(() => pathNormalizeJobs.delete(key))
      pathNormalizeJobs.set(key, job)
    }
    await job
  }
}

// ---------- 封面懒加载(用户使用时按需生成,以漫画名命名) ----------
// 文件名清洗:去掉 Windows 非法字符/控制字符/结尾空格点,规避保留名,限制长度
const sanitizeFileName = (name) => {
  let n = String(name || '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '')
    .replace(/[. ]+$/g, '')
    .trim()
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(n)) n = '_' + n
  if (n.length > 180) n = n.slice(0, 180)
  return n || 'unnamed'
}

// 以漫画名(文件名去扩展名)生成封面文件名:
// 用 openSync('wx') 独占创建占位文件,同名自动加序号,并发生成也不会互相覆盖
// 某本书的封面目录 —— 必须是【它自己所属库】的封面目录。
// 之前一律用全局 CURRENT_COVER_DIR(跟着"活动库"走),合并书架里只要书的库 ≠ 活动库,
// 封面就会写错目录/找不到 —— 这就是「同一个库在 Win 上没封面、NAS 上有」的根因。
const coverDirOf = (lib) => libraryRuntimePaths(STORE_PATH, lib).coverDir
// 严格版(唯一入口):归属不明返回 null,调用方必须拒绝并记录日志。
// 封面目录里全是写操作(建占位文件 / 生成 webp / 删旧封面),判错一次就是「封面串库」。
// ⚠ 第 2 轮起**不再提供**「退回 CURRENT_COVER_DIR」的宽松版本:
//   它会让「归属不明的书」把封面写进当前活动库(或只是读错目录而误判为已有封面),
//   所有调用点已改为判定 null 后拒绝/跳过 —— 即「写路径无法确定归属必须拒绝」。
const bookCoverDirOrNull = (book) => {
  const { lib } = ownerLibraryOfBook(book)
  return lib ? coverDirOf(lib) : null
}

// 封面文件名清洗 + 0 字节残留自愈:
// 强杀进程/生成中途出错会在封面目录留下 0 字节占位文件,而 isUsableCover 判它「不可用」→
// 每次都要再建一个「书名 (2).webp」「书名 (3).webp」…… 目录里垃圾文件越滚越多。
// 所以遇到 0 字节同名文件就地删掉重建(同名复用),不再往后加序号。
const acquireCoverName = (filepath, coverDir) => {
  const base = sanitizeFileName(path.basename(String(filepath || '').replace(/[\\/]+$/, '')).replace(/\.[^.]+$/, ''))
  const dir = coverDir || CURRENT_COVER_DIR
  let coverName = `${base}.webp`
  for (let i = 2; ; i++) {
    const target = path.join(dir, coverName)
    try {
      const st = fs.statSync(target)
      if (st.size === 0) {
        // 0 字节残留:删掉后用同名的独占创建,把序号「还回去」
        try { fs.rmSync(target, { force: true }) } catch (e) { /* 删不掉就让下面的 wx 抛 EEXIST */ }
        const fd = fs.openSync(target, 'wx')
        fs.closeSync(fd)
        // 建了占位文件 → 目录内容变了,封面目录索引必须失效(否则别的书会以为这个名字还空着)
        invalidateCoverDirIndex(dir)
        return coverName
      }
    } catch (e) {
      if (e.code === 'ENOENT') {
        try {
          const fd = fs.openSync(target, 'wx')
          fs.closeSync(fd)
          invalidateCoverDirIndex(dir)
          return coverName
        } catch (e2) {
          if (e2.code !== 'EEXIST') throw e2
        }
      } else if (e.code !== 'EEXIST' && e.code !== 'EBUSY' && e.code !== 'EPERM') {
        throw e
      }
    }
    coverName = `${base} (${i}).webp`
  }
}

// 生成失败时释放占位文件(sharp 成功输出时会直接覆盖占位文件)
const releaseCoverName = (coverName, coverDir) => {
  try { fs.rmSync(path.join(coverDir || CURRENT_COVER_DIR, coverName), { force: true }) } catch {}
}

// ---------- 封面目录索引 / 封面归属索引 ----------
// 封面目录索引:一次 readdir 换掉最多 50 次 statSync。
// 每本「coverPath 为空」的书都要走复用判断,NAS 上 50 次同步 stat(50~500ms/次)会卡死主进程。
const coverDirIndexCache = new Map() // dir -> { at, set }
const COVER_DIR_INDEX_TTL = 5000
const getCoverDirIndex = (dir) => {
  const hit = coverDirIndexCache.get(dir)
  const now = Date.now()
  if (hit && now - hit.at < COVER_DIR_INDEX_TTL) return hit.set
  const set = new Set()
  try {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (d.isFile() && /\.webp$/i.test(d.name)) set.add(d.name)
    }
  } catch (e) { /* 目录不存在/读不了:当作空目录 */ }
  coverDirIndexCache.set(dir, { at: now, set })
  return set
}
const invalidateCoverDirIndex = (dir) => { if (dir) coverDirIndexCache.delete(dir) }

// 封面归属索引:同一个库内「封面文件名 → book.id」。
// 为什么必须有:封面文件名是「书名.webp」这种确定性名字,库里两本同名书
// (Series-AAA/Vol.01.zip、Series-BBB/Vol.01.zip)会同时看上同一张 Vol.01.webp ——
// 第二本显示第一本的封面,且任意一本「设为封面」删旧文件时会把另一本搞成破图。
// 所以复用前必须确认「这个文件名没被别的书占用」。
const coverOwnerCache = new Map() // libId -> { at, map }
const COVER_OWNER_TTL = 30000
const coverOwnerKey = (libId) => String(libId || '')
// truncate 之后所有 id 都换新,归属索引整体作废(否则 30s 内每本都会多生成一份重复封面)
const clearCoverOwners = () => coverOwnerCache.clear()
const getCoverOwners = async (model, libId) => {
  const key = coverOwnerKey(libId)
  const hit = coverOwnerCache.get(key)
  const now = Date.now()
  if (hit && now - hit.at < COVER_OWNER_TTL) return hit.map
  const map = new Map()
  try {
    const rows = await model.findAll({
      attributes: ['id', 'coverPath'],
      where: { coverPath: { [Op.ne]: null } },
      raw: true
    })
    for (const r of rows) {
      const base = coverBaseNameOf(r.coverPath)
      // 同一个文件名被多行引用(历史脏数据)时保留先出现的那个,后面的一致性判断更保守
      if (base && !map.has(base)) map.set(base, r.id)
    }
    // 只有查询成功才写缓存:失败时写空 map 会让 30s 内所有同名书重新共用封面
    coverOwnerCache.set(key, { at: now, map })
  } catch (e) {
    // 查不动就不做占用校验:不写缓存,下次重试(宁可重新生成,也不能让扫描挂掉)
    return map
  }
  return map
}
// 写库后增量更新归属索引(不整表重建):批量修补几千本时也不会变 O(n²)。
// 旧的 basename 条目故意保留 —— 它仍然指向同一个 id,只会让别的书「少复用一次」,绝不会复用错。
const rememberCoverOwner = (libId, coverPath, id) => {
  const hit = coverOwnerCache.get(coverOwnerKey(libId))
  if (!hit || !id) return
  const base = coverBaseNameOf(coverPath)
  if (base) hit.map.set(base, id)
}

// 在封面目录里找「按书名命名的已有封面」,供 coverPath 为空的书复用。
// 为什么需要它:重建库时 coverPath 会被写成 null(懒加载),但封面文件名是确定性的
// (书名.webp)——文件其实还在,不查一遍就白白重新解压一遍压缩包。
// 只读:不创建任何文件;文件清单来自目录索引(一次 readdir),不再逐个 statSync。
// 命中候选后还要确认没被别的书占用(见上面 coverOwnerCache 的注释)。
const findReusableCover = async (book, coverDir, model, libId) => {
  if (!book || !coverDir) return null
  // ★归属模型拿不到时**不做复用判断**:getCoverOwners 查不动会返回空 map,
  //   那样等于「任何同名封面都不属于别人」→ 两本同名书会共用一张封面(用户看到的是串封面)。
  //   这里直接跳过复用(返回 null),调用方会重新生成一张,数据是对的、只是多解压一次。
  if (!model) {
    console.warn(`[cover] 归属模型不可用,跳过同名封面复用(改为重新生成):book=${String(book.id || '')} lib=${String(libId || '')}`)
    return null
  }
  try {
    const base = sanitizeFileName(path.basename(String(book.filepath || '').replace(/[\\/]+$/, '')).replace(/\.[^.]+$/, ''))
    const files = getCoverDirIndex(coverDir)
    const candidates = [`${base}.webp`]
    for (let i = 2; i <= 50; i++) candidates.push(`${base} (${i}).webp`)
    let owners = null
    for (const name of candidates) {
      if (!files.has(name)) continue
      // 索引只保证「文件存在」,还要确认不是 0 字节残留(占位文件写坏了)。
      // 只对命中的这一个候选做一次 stat,不是 50 次。
      if (!isUsableCover(path.join(coverDir, name))) continue
      // 归属校验才需要查库,命中候选之前一次查询都不做
      if (!owners) owners = await getCoverOwners(model, libId)
      const owner = owners.get(name)
      if (owner && owner !== book.id) continue // 别人的封面:跳过,继续找下一个候选
      return name
    }
    return null
  } catch (e) {
    return null
  }
}

// 清理封面目录里的 0 字节残留(占位文件写坏了留下的垃圾),返回删除数量。
// 同步实现:只在启动时跑一次,目录里通常就几百上千个文件(NAS 上可能要几秒,别放进切库路径)。
const cleanupZeroByteCovers = (dir) => {
  let removed = 0
  try {
    if (!dir || !fs.existsSync(dir)) return 0
    for (const name of fs.readdirSync(dir)) {
      if (!/\.webp$/i.test(name)) continue
      const p = path.join(dir, name)
      try {
        const st = fs.statSync(p)
        if (st.isFile() && st.size === 0) { fs.rmSync(p, { force: true }); removed++ }
      } catch (e) { /* 单条失败不影响其余 */ }
    }
    if (removed > 0) invalidateCoverDirIndex(dir)
  } catch (e) { /* 整个目录读不了就当作没清理 */ }
  return removed
}

// 单独处理一个库的封面目录:旧共享 cover 目录改名。
// 用 function 声明(而不是 const)是为了让上面 switchActiveLibraryRuntime 里也能调用,
// 不受 TDZ 影响 —— 它可能在模块求值期间的早期调用路径上被执行。
// ⚠ 这里只做「mkdir + migrateCoverDir」(两次 existsSync,毫秒级),**不做 0 字节清理**:
//   cleanupZeroByteCovers 是 readdirSync + 每文件 statSync,NAS 上 1000 个封面要 5~10s,
//   放进切库路径会直接把前端「切换库」的 5s 兜底撑爆。清理只在启动时做一次。
function prepareCoverDirFor(lib) {
  try {
    if (!lib) return
    const migrated = migrateCoverDir(STORE_PATH, lib)
    if (migrated && migrated.moved) {
      console.log(`[cover] 库「${lib.name || lib.id}」封面目录已迁移:${migrated.from} → ${migrated.to}`)
      invalidateCoverDirIndex(migrated.to)
    }
  } catch (e) {
    // 迁移失败只是没优化,不能让启动/切库挂掉
    console.log('[cover] 封面目录迁移失败:', String((e && e.message) || e))
  }
}

// 启动时把「所有已生效的库」的封面目录都准备好。
// 必须在任何封面读写之前跑完:否则会同时在旧目录与新目录里各生成一份封面。
const ensureCoverDirsMigrated = () => {
  const libs = runtimeLibs().filter(l => isLibraryActive(l, IS_WEB_ENV))
  // 迁移很快(mkdir + rename),同步做完保证一定先于封面读写
  for (const lib of libs) prepareCoverDirFor(lib)
  // 0 字节清理要逐文件 stat,网络盘上能到秒级 —— 丢到 setImmediate 里做,别堵住窗口创建。
  // 延迟清也安全:0 字节文件本来就被 isUsableCover 判为不可用,acquireCoverName 也会就地自愈。
  setImmediate(() => {
    try {
      for (const lib of libs) {
        const dir = coverDirOf(lib)
        const removed = cleanupZeroByteCovers(dir)
        if (removed > 0) console.log(`[cover] 清理 0 字节封面 ${removed} 个:${dir}`)
      }
    } catch (e) { /* 清理失败只是留垃圾,不影响启动 */ }
  })
}

// 生成封面(指定漫画名)并返回 geneCover 的完整探测结果;失败/无效返回 null。
// 返回整个对象(而不是只 coverPath)是为了让调用方能复用同一次解压得到的 hash/页数,
// 修掉「首次浏览时同一本书被解压两遍」。
const generateCoverByName = async (book, coverDir) => {
  // ★写路径:封面目录 + 库根都必须能确定归属。拿不到就抛(调用方按「没有封面」处理),
  //   绝不退回 CURRENT_COVER_DIR —— 那样会把 A 库的封面写进 B 库目录。
  const dir = coverDir || bookCoverDirOrNull(book)
  const ownerLib = libForBookStrict(book, '生成封面')
  if (!dir || !ownerLib) throw new Error('unknownLibrary')
  const filepath = translateBookPath(book.filepath, 'filepath', ownerLib)
  const type = book.type || 'archive'
  const coverName = acquireCoverName(filepath, dir)
  try {
    const r = await geneCover(filepath, type, coverName, dir)
    const coverPath = r && r.coverPath
    if (!coverPath || !fs.existsSync(coverPath)) {
      releaseCoverName(coverName, dir)
      invalidateCoverDirIndex(dir)
      return null
    }
    // 目录里多了一个封面文件:复用判断用的索引必须立刻失效
    invalidateCoverDirIndex(dir)
    return {
      coverPath,
      hash: r.hash || null,
      pageCount: r.pageCount === undefined ? null : r.pageCount,
      bundleSize: r.bundleSize,
      mtime: r.mtime,
      coverHash: r.coverHash || null
    }
  } catch (e) {
    releaseCoverName(coverName, dir)
    invalidateCoverDirIndex(dir)
    throw e
  }
}

// 把封面路径写回共享数据库(路径按当前环境转外部格式)
const updateBookCoverPath = async (id, coverPath, coverDir, libId) => {
  const ext = toExternalPath(coverPath, 'coverPath', null, coverDir)
  // 合并书架下必须写回这本书自己的库
  const model = await modelForBookId(id)
  await model.update({ coverPath: ext }, { where: { id } })
  // 归属索引增量更新:这个文件名从此归这本书,别的同名书不会再复用它。
  // libId 由调用方直接给(book.libraryId),不依赖 bookLibraryById 是否已记住 —— 漏记会让索引滞后 30s。
  rememberCoverOwner(libId || bookLibraryById.get(id), ext, id)
  return ext
}

// 全局封面生成并发限制:同时最多 4 个(解压+sharp 较吃磁盘/CPU)
let coverSlots = 0
const coverWaiters = []
const takeCoverSlot = () => new Promise(resolve => {
  const max = coverConcurrency()
  if (coverSlots < max) { coverSlots++; resolve() } else coverWaiters.push(resolve)
})
const releaseCoverSlot = () => {
  coverSlots--
  const next = coverWaiters.shift()
  if (!next) return
  // 等待者出队时再确认一次名额:coverConcurrency() 是随时可改的设置,
  // 名额被调小之后「出队即占用」会让并发数永远压不下来 —— 压不住就塞回队头等下一轮。
  if (coverSlots < coverConcurrency()) { coverSlots++; next() } else coverWaiters.unshift(next)
}

// 每本书的生成任务锁:并发请求只生成一次
const coverJobs = new Map()

// 封面文件必须「存在且不为空」才算可用。
// 背景:封面是先建 0 字节占位文件、再让 sharp 覆盖写入的;如果生成环节出错或写到别处,
// 就会留下 0 字节文件 —— 只判 existsSync 会把空文件当封面,表现就是「封面全是破图」。
const isUsableCover = (p) => {
  if (!p) return false
  try { return fs.statSync(p).size > 0 } catch (e) { return false }
}

// 取一个 coverPath 的「文件名」(用来和封面目录里的文件比对)。
// ⚠ 必须自己按 / 和 \\ 切:Linux 的 path.basename() 不认反斜杠,
//   以前直接用 path.basename('D:\\cover\\x.webp') 会得到整串,匹配不上 →
//   把整目录的封面全当孤儿删掉(用户反馈的「全库扫描后封面全丢」就是这个)。
const coverBaseNameOf = (p0) => String(p0 || '').replace(/[\\/]+$/, '').replace(/\\/g, '/').split('/').pop()

// 探测图片能否真正被解码。封面「文件非空但内容坏了」时,
// 前端 img onerror → 再请求主进程 → 主进程只判 size>0 又原样返回 → 无限重试。
// 只有前端第 2 次以后带上 verify 才走这一步(解码有开销)。
// 这些错误码说明「读不到文件」而不是「文件内容坏」:当成可用,别把好封面删了
const IMAGE_IO_ERROR_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'EMFILE', 'ENFILE', 'ENOENT', 'EIO', 'ETIMEDOUT', 'UNKNOWN'])
const isDecodableImage = async (p) => {
  try {
    await sharp(p).metadata()
    return true
  } catch (e) {
    // 只有「真的是坏图」才返回 false;占用/权限/句柄耗尽/网络抖动一律按可用放行,
    // 否则 verify 分支会把一个能用的封面 rmSync 掉(网络盘上抽风一次就丢一张封面)
    if (e && IMAGE_IO_ERROR_CODES.has(e.code)) return true
    return false
  }
}

// 按需确保封面存在:
// 1) DB 里 coverPath 翻译成本地路径后文件存在 → 直接复用(opts.verify 时还要能解码);
// 2) 否则按 basename 在共享封面目录里找(另一平台生成的旧封面) → 复用并修正 DB 路径;
// 3) 再按「书名.webp」在封面目录里找已有文件(重建库后 coverPath 为 null 但文件还在);
// 4) 都没有 → 生成并以漫画名命名。
// 返回 { coverPath, info }:info 是生成时顺带探测到的 hash/页数(geneCover 的完整结果),
// 可能为 null(走了复用分支),调用方可据此免掉一次解压。
const ensureBookCover = (book, opts = {}) => {
  if (!book || !book.id) return Promise.resolve({ coverPath: null, info: null })
  if (coverJobs.has(book.id)) return coverJobs.get(book.id)
  const verify = !!(opts && opts.verify)
  const job = (async () => {
    try {
      // ★写路径:封面目录跟着「这本书所属的库」走。归属不明就直接拒绝 ——
      //   退回 CURRENT_COVER_DIR 会把封面写进「此刻正在看的那个库」,是最典型的串库。
      const coverDir = bookCoverDirOrNull(book)
      if (!coverDir) {
        console.warn(`[cover] 无法确定这本书所属的库,拒绝生成封面:book=${String(book.id || '')} libraryId=${String(book.libraryId || '')} filepath=${String(book.filepath || '')}`)
        return { coverPath: null, info: null }
      }
      try { fs.mkdirSync(coverDir, { recursive: true }) } catch (e) { /* 稍后生成时再试 */ }
      // 归属校验/复用判断都要用「这本书自己所属库」的模型。放在并发闸门外面,
      // 避免一次全表查询占着名额把封面生成的并发压成 1。
      // 优先按 book.libraryId 取(后台补全只给了 libraryId,没走 rememberBookLibrary)。
      // ★第 2 轮修正:以前 catch 里 `ownerModel = Manga`(全局模型 = 切库后指向别的库),
      //   会把「别的库的同名封面」当成自己的复用。现在拿不到就是 null,
      //   findReusableCover 会跳过复用(重新生成一张),绝不猜。
      let ownerModel = null
      try {
        ownerModel = book.libraryId ? await modelForLibrary(book.libraryId) : await modelForBookId(book.id)
      } catch (e) {
        ownerModel = null
        console.warn(`[cover] 取不到这本书的库模型(不做同名复用):book=${String(book.id || '')} — ${String((e && e.message) || e)}`)
      }
      if (book.coverPath) {
        const local = translateBookPath(book.coverPath, 'coverPath', null, coverDir)
        if (isUsableCover(local)) {
          if (!verify) return { coverPath: local, info: null }
          if (await isDecodableImage(local)) return { coverPath: local, info: null }
          // 非空但解码不了 = 坏文件:删掉当作没有封面,继续往下走(最终会重新生成)
          try { fs.rmSync(local, { force: true }); invalidateCoverDirIndex(coverDir) } catch (e) { /* 删不掉也继续 */ }
        }
        // basename 兜底:文件可能被另一端生成在同一个封面目录里
        const base = String(book.coverPath).replace(/[\\/]+$/, '').split(/[\\/]/).pop()
        if (base) {
          const fallback = path.join(coverDir, base)
          if (isUsableCover(fallback)) {
            await updateBookCoverPath(book.id, fallback, coverDir, book.libraryId)
            return { coverPath: fallback, info: null }
          }
        }
      }
      // ③ coverPath 为空(重建库后是常态)也先找同名已有封面:文件名是确定性的,不该重复解压。
      //    ⚠ 必须带归属校验:库里两本同名书(《Vol.01.zip》在不同目录)否则会共用同一张封面,
      //    表现是「第二本显示第一本的封面」,而且任意一本换封面时会把另一本删成破图。
      const reused = await findReusableCover(book, coverDir, ownerModel, book.libraryId)
      if (reused) {
        const reusedPath = path.join(coverDir, reused)
        const oldBase = book.coverPath ? coverBaseNameOf(book.coverPath) : ''
        // 已指向同一个文件就不写库,省一次 UPDATE
        if (oldBase !== reused) await updateBookCoverPath(book.id, reusedPath, coverDir, book.libraryId)
        return { coverPath: reusedPath, info: null }
      }
      await takeCoverSlot()
      try {
        const info = await generateCoverByName(book, coverDir)
        if (info && info.coverPath) {
          await updateBookCoverPath(book.id, info.coverPath, coverDir, book.libraryId)
          return { coverPath: info.coverPath, info }
        }
        return { coverPath: null, info: null }
      } finally {
        releaseCoverSlot()
      }
    } catch (e) {
      console.error(`生成封面失败 ${book.filepath}:`, e)
      return { coverPath: null, info: null }
    }
  })()
  coverJobs.set(book.id, job)
  job.finally(() => coverJobs.delete(book.id)).catch(() => {})
  return job
}

// 把「一次探测结果」写回库(建库阶段跳过了 hash/页数,浏览时顺带补上)
const applyCoverInfoToBook = async (model, book, info) => {
  if (!model || !book || !book.id || !info) return false
  try {
    await model.update({
      hash: info.hash || null,
      pageCount: info.pageCount === undefined ? null : info.pageCount,
      bundleSize: info.bundleSize,
      mtime: info.mtime ? (info.mtime.toJSON ? info.mtime.toJSON() : info.mtime) : book.mtime,
      coverHash: info.coverHash || null
    }, { where: { id: book.id } })
    return true
  } catch (e) {
    return false
  }
}

ipcMain.handle('ensure-book-cover', async (event, id, opts = {}) => {
  try {
    const found = await findBookAcrossLibraries({ id })
    const book = found.row
    if (!book) return null
    book.libraryId = found.libraryId || bookLibraryById.get(id)
    if (book.libraryId) rememberBookLibrary(book)
    const { coverPath, info } = await ensureBookCover(book, opts || {})
    // 建库阶段跳过了页数/hash 的探测(那步要打开压缩包,很贵):
    // 用户浏览到这本书时顺便补上 —— 补完它才会出现在「按页数排序」、也才能关联到标签。
    // 生成分支已经把探测结果带回来了(info),直接写库,不用再解压一遍。
    if (info) {
      if (!book.hash) await applyCoverInfoToBook(found.model, book, info)
    } else if (!book.hash) {
      // 走了复用分支(没解压):只有这时才需要补一次探测
      try {
        const lib = (setting.libraries || []).find(l => l.id === book.libraryId)
        const fp2 = translateBookPath(book.filepath, 'filepath', lib)
        const r = await geneCover(fp2, book.type, null, coverDirOf(lib))
        await found.model.update({
          hash: r.hash || null,
          pageCount: r.pageCount || null,
          bundleSize: r.bundleSize,
          mtime: r.mtime ? r.mtime.toJSON() : book.mtime,
          coverHash: r.coverHash || null
        }, { where: { id: book.id } })
      } catch (e) { /* 补不上就算了,不影响封面 */ }
    }
    return coverPath ? { coverPath } : null
  } catch (e) {
    console.error(e)
    return null
  }
})

// 重新生成封面(前端「重新生成封面」入口)。
// 与 ensure-book-cover 的差别:**不复用**旧封面 —— 老封面可能不是当前算法生成的(比如不是居中裁切),
// 或者文件非空但内容是坏的;ensure-book-cover 只要看到「文件存在且非空」就直接复用,用户永远修不好。
// ⚠ 实现上必须「先生成、后替换」:以前是「先删旧封面 → geneCover」,一旦生成失败
//   (压缩包被占用 / 图片损坏 / sharp 报错),旧封面已经没了,卡片直接变空白 ——
//   用户点一下「重新生成」反而把能用的封面弄丢了。
//   现在:写到**同目录**的隐藏临时文件 → 成功后 fs.renameSync 原子覆盖 → 失败删临时文件、旧封面原样保留。
ipcMain.handle('regenerate-cover', async (event, id) => {
  // 会写库 + 删文件:未登录(桌面)一律不给(网页版只读账户由 ADMIN_ONLY_CHANNELS 拦)
  if (!isDesktopAuthed()) return { ok: false, error: 'needLogin' }
  try {
    const found = await findBookAcrossLibraries({ id })
    const book = found && found.row
    if (!book) return { ok: false, error: 'notFound' }
    book.libraryId = found.libraryId || bookLibraryById.get(id)
    if (book.libraryId) rememberBookLibrary(book)
    // 封面目录必须是「这本书自己所属库」的封面目录(用全局 CURRENT_COVER_DIR 会写错/删错库的封面)
    // ★写路径:归属不明 → 拒绝(不回退活动库/全局封面目录)
    const coverDir = bookCoverDirOrNull(book)
    const ownerLib = libForBookStrict(book, '重新生成封面')
    if (!coverDir || !ownerLib) {
      return { ok: false, error: '无法确定这本书属于哪个漫画库,已取消(请先刷新书架)' }
    }
    try { fs.mkdirSync(coverDir, { recursive: true }) } catch (e) { /* 稍后生成时再报 */ }
    const localFile = translateBookPath(book.filepath, 'filepath', ownerLib)
    const type = book.type || 'archive'

    // ① 决定最终文件名:
    //    沿用这本书现在的封面名(这样目录里不会多出第二份、DB 里的路径也不用改),
    //    但必须先校验它确实在封面目录内(历史脏数据可能是别的盘的绝对路径,甚至是漫画文件本身)。
    const oldName = coverBaseNameOf(book.coverPath)
    const oldFile = oldName ? path.join(coverDir, oldName) : ''
    const keepOld = !!(oldName && isUnder(oldFile, coverDir))
    // 没有可复用的旧名字时现取一个(acquireCoverName 会建 0 字节占位文件,失败分支要负责清掉)
    const finalName = keepOld ? oldName : acquireCoverName(localFile, coverDir)
    const finalPath = path.join(coverDir, finalName)

    // ② 先写到同目录的隐藏临时文件:
    //    · 同目录 → rename 才可能是原子的(跨盘 rename 会 EXDEV);
    //    · `.tmp-` 前缀 + nanoid → 不会和任何真封面撞名,也不会被 acquireCoverName 的「书名.webp」规则命中;
    //    · 后缀仍是 .webp → sharp 才知道该按 webp 编码。
    const tempName = '.tmp-' + nanoid(8) + '-' + finalName
    const tempPath = path.join(coverDir, tempName)
    let info = null
    try {
      const r = await geneCover(localFile, type, tempName, coverDir)
      const produced = r && r.coverPath ? path.resolve(r.coverPath) : ''
      if (!produced || !fs.existsSync(produced) || fs.statSync(produced).size === 0) throw new Error('noCover')
      info = {
        tempPath: produced,
        hash: r.hash || null,
        pageCount: r.pageCount === undefined ? null : r.pageCount,
        bundleSize: r.bundleSize,
        mtime: r.mtime,
        coverHash: r.coverHash || null
      }
    } catch (e) {
      // ★失败:删掉临时文件 + 释放这次新建的占位名,旧封面**一动不动**
      try { fs.rmSync(tempPath, { force: true }) } catch (e2) { /* 忽略 */ }
      if (!keepOld) releaseCoverName(finalName, coverDir)
      invalidateCoverDirIndex(coverDir)
      return { ok: false, error: String((e && e.message) || e) || 'noCover' }
    }

    // ③ 原子替换:同目录 rename(Windows 上 Node 的 rename 也是覆盖语义)。
    //    覆盖失败(旧封面被别的进程占用)时同样保留旧封面,只清临时文件。
    try {
      fs.renameSync(info.tempPath, finalPath)
    } catch (e) {
      try { fs.rmSync(info.tempPath, { force: true }) } catch (e2) { /* 忽略 */ }
      if (!keepOld) releaseCoverName(finalName, coverDir)
      invalidateCoverDirIndex(coverDir)
      return { ok: false, error: 'replaceFailed: ' + String((e && e.message) || e) }
    }
    // 目录内容变了:复用判断用的索引必须立刻失效
    invalidateCoverDirIndex(coverDir)

    // ④ 写回 coverPath,顺带把这次探测到的 hash/页数/体积/封面指纹一起补上
    //    (以前这里只写 coverPath,导致「重新生成后按页数排序还是错的」)
    const ext = await updateBookCoverPath(book.id, finalPath, coverDir, book.libraryId)
    try {
      await found.model.update({
        hash: info.hash,
        pageCount: info.pageCount,
        bundleSize: info.bundleSize,
        mtime: info.mtime ? (info.mtime.toJSON ? info.mtime.toJSON() : info.mtime) : book.mtime,
        coverHash: info.coverHash
      }, { where: { id: book.id } })
    } catch (e) {
      // 封面文件已经好了:写库失败只影响「按页数排序 / 标签关联」,不该让整个操作报错
      console.warn('[cover] 重新生成后写库失败:' + String((e && e.message) || e))
    }
    return { ok: true, coverPath: ext }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
})

let noLibraryNotified = false
// 库路径不存在(最常见:容器挂载点和设置里写的路径不一致)→ 明确告诉用户,别默默扫出 0 本
const warnedMissingLibrary = new Set()
const warnMissingLibraryPaths = () => {
  try {
    for (const lib of runtimeLibs()) {
      const p = String(lib.path || '')
      if (!p) continue
      if (fs.existsSync(p)) { warnedMissingLibrary.delete(p); continue }
      if (warnedMissingLibrary.has(p)) continue
      warnedMissingLibrary.add(p)
      const msg = `库「${lib.name}」的路径在容器里不存在:${p} —— 检查 docker 挂载点是否和设置里一致`
      console.error('[library] ' + msg)
      sendMessageToWebContents(msg)
      break
    }
  } catch (e) { /* 忽略 */ }
}

// 元数据缓存:切库时 metadata 通常不变,没必要每次重读 1.6 万行(含 tags JSON)。
// 签名用「行数 + 最大 updatedAt」:任何一条被写(扫描/导入/改标签)都会变,此时才重读。
const metadataCache = { list: null, sig: null }
// 任何一次写 Metadata(扫描补写、导入、改标签)都要调用它:
// 否则签名会命中旧值,切库时把**改标签之前**的旧数据又读回来。
const invalidateMetadataCache = () => {
  metadataCache.list = null
  metadataCache.sig = null
}
const metadataSignature = async () => {
  try {
    const [row] = await Metadata.sequelize.query(
      'SELECT COUNT(*) AS c, COALESCE(MAX(updatedAt), \'\') AS u FROM Metadata',
      { type: Metadata.sequelize.QueryTypes.SELECT }
    )
    return String((row && row.c) || 0) + '|' + String((row && row.u) || '')
  } catch (e) {
    return ''   // 查询失败 → 不命中缓存,走完整读(宁可慢也不出错)
  }
}
// ★「正在被后台扫描的库 id」。
// 扫描现在不阻塞切库(用户要求「点了就切、扫描继续跑」),于是「扫描在写 A 库」和
// 「读书架时顺手给 A 库做路径规范化」可能同时发生 —— 两者都要写同一个 sqlite 文件,
// SQLite 单写者会直接报 SQLITE_BUSY / database is locked。
// 这里记下被扫描的库,读书架时**跳过它的路径规范化**(扫描结束后由 runScanAll 补跑)。
let scanningLibraryId = ''
// 扫描期间被跳过规范化的库(扫描结束后补跑;一个 Set,多库依次扫描也能全部记下)
let normalizeDeferred = new Set()
let normalizeSkippedWarned = false
// 扫描结束后补跑「扫描期间被跳过的路径规范化」。
// 不补的话:老格式绝对路径要等到「下次读书架」才转换 —— 而下次读书架可能又撞上新的扫描,
// 于是一直流着绝对路径(换盘/换端后那些书会找不到)。
// 只补被跳过的库(不重跑全部);失败只 warn:规范化只是优化,不该让扫描/切库报错。
const flushDeferredPathNormalization = async () => {
  if (!normalizeDeferred.size) return
  const pending = [...normalizeDeferred]
  normalizeDeferred = new Set()
  for (const id of pending) {
    const lib = runtimeLibs().find(l => l && l.id === id)
    if (!lib) continue
    try {
      const r = await normalizeLibraryPaths(lib)
      // 写进缓存:下次 ensureLibraryPathsNormalized() 不会为同一个库再扫一遍全表
      normalizedLibraryKeys.add(id + '|' + (libraryRuntimePaths(STORE_PATH, lib).dbFile || ''))
      if (r && (r.changed || r.unknown)) {
        console.log(`[paths] 扫描后补规范化「${lib.name}」:${r.changed} 条绝对路径 → 相对路径,无法识别保留 ${r.unknown} 条`)
      }
    } catch (e) {
      console.warn(`[paths] 扫描后补规范化失败「${lib.name || id}」:${String((e && e.message) || e)}`)
    }
  }
}

const loadBookListFromDatabase = async () => {
  try { warnMissingLibraryPaths() } catch (e) { /* 忽略 */ }
  // 库数据库里的老格式绝对路径先转成相对路径(每个库只做一次;之后新写入的都是相对路径)
  // ★扫描中的库跳过:它正在被批量写入,这里再开一个 UPDATE 事务只会抢锁。
  //   (被跳过的库记进 normalizeDeferred,扫描结束后 runScanAll 补跑一次)
  let skipIds = null
  if (scanningLibraryId) {
    skipIds = new Set([scanningLibraryId])
    normalizeDeferred.add(scanningLibraryId)
    if (!normalizeSkippedWarned) {
      normalizeSkippedWarned = true
      console.warn('[paths] 库正在扫描中,本次跳过路径规范化(扫描结束后自动补跑):' + scanningLibraryId)
    }
  }
  await ensureLibraryPathsNormalized(skipIds ? { skipIds } : {})
  // 多库:当前「切换框」里所有已生效的库各读各的库数据库,合并成一个书架(同一本书不去重)
  const libs = boxLibraries()
  let bookList = []
  if (libs.length) {
    for (const lib of libs) {
      // ★库盘离线(或库路径临时不可达)时 modelForLibrary 会抛:这里必须兜住。
      //   不兜的话整条「读书架」链路直接 reject,前端连空书架都拿不到 —— 而离线模式
      //   的正确表现恰恰是「书架为空 + 明确提示」,不是白屏。
      let model
      try {
        model = await modelForLibrary(lib.id)
      } catch (e) {
        console.warn(`[libraries] 跳过不可读的库「${lib.name || lib.id}」:${String((e && e.message) || e)}`)
        continue
      }
      let rows = []
      try {
        rows = await model.findAll()
      } catch (e) {
        // 单个库读失败(例如数据库正被写)不能把整个书架打崩
        console.error(`读取库「${lib.name}」失败:`, String((e && e.message) || e))
        continue
      }
      let foreign = 0
      for (const row of rows) {
        const b = row.toJSON()
        // ★ 归属硬校验:相对路径按存储约定就属于本库;绝对路径必须能落回本库根。
        //   落不回去的(典型是历史遗留的 /library/... 容器路径、别的库的绝对路径)一律不显示,
        //   也不会被前端保存回本库。在线书(filepath 是 URL)不是磁盘路径,放行。
        const storedPath = String(b.filepath || '')
        if (storedPath && isAbsoluteStoredPath(storedPath) && !isUrlLike(storedPath) &&
            relativeToLibrary(storedPath, lib, IS_WEB_ENV) === null) {
          foreign++
          continue
        }
        b.libraryId = lib.id
        b.libraryName = lib.name
        b.filepath = translateBookPath(b.filepath, 'filepath', lib)
        b.coverPath = translateBookPath(b.coverPath, 'coverPath', null, coverDirOf(lib))
        rememberBookLibrary(b)
        bookList.push(b)
      }
      if (foreign) {
        console.warn(`[libraries] 库「${lib.name}」跳过 ${foreign} 条路径不属于本库的记录(已阻止显示/改写)`)
      }
    }
  } else {
    // 没有任何已生效的库:不再退回"全局默认库数据库" ——
    // 那会让同一个数据目录里出现一个跟设置无关的库文件(libraries/library/database.sqlite),
    // 扫描/书架各写一处、互相看不见。这里直接给空列表,界面提示去添加漫画库。
    if (!noLibraryNotified) {
      noLibraryNotified = true
      sendMessageToWebContents('还没有可用的漫画库:请在 设置 → 常用 里「添加库」并选好文件夹')
    }
    bookList = []
  }
  // ★ 元数据全表(16436 行,含 tags 这个最大的 JSON 字段,网络盘上 1~3s)。
  //   用户的元数据在一次会话里几乎不变(只有扫描/导入才写),所以切库时没必要重读。
  //   这里按「行数 + updatedAt 最大值」做签名:签名没变就复用内存里那份。
  let metadataList = null
  if (metadataCache.list && metadataCache.sig && metadataCache.sig === await metadataSignature()) {
    metadataList = metadataCache.list
  } else {
    const rows = await Metadata.findAll()
    metadataList = rows.map(m => m.toJSON())
    metadataCache.list = metadataList
    metadataCache.sig = await metadataSignature()
  }
  // 用 Map 按 hash 索引,替代 O(n²) 的数组 find
  const metadataMap = new Map(metadataList.map(m => [m.hash, m]))
  const bookListLength = bookList.length
  const pendingUpserts = []
  for (let i = 0; i < bookListLength; i++) {
    const book = bookList[i]
    const findMetadata = metadataMap.get(book.hash)
    if (findMetadata) {
      if (book.status === 'non-tag' && findMetadata.status !== 'non-tag') await (await modelForLibrary(book.libraryId)).update(findMetadata, { where: { id: book.id } })
      Object.assign(book, findMetadata)
    } else {
      // 每 50 本才刷新一次进度,减少 IPC 往返
      if ((i + 1) % 50 === 0) setProgressBar((i + 1) / bookListLength)
      // ⚠️ Metadata 表主键是 hash:两阶段扫描里还没探测过的新书 hash 为 null,
      //    写进去会 notNull Violation,让整个书架 500。跳过,等补全补上 hash 再写。
      if (book.hash) pendingUpserts.push(book)
    }
  }
  // 所有缺失元数据分批写入。
  // ⚠️ 两处必须这么写:
  //   ① 分批:元数据库是空的时候(首次建库 / 刚换「元数据存放目录」)会有「书的数量」那么多行要补,
  //      一万多行挤进一个事务,提交时会在 Windows 上直接报 SQLITE_IOERR disk I/O error;
  //   ② 整块容错:元数据只是「书架用的缓存」,写不进去最多是标签/评分晚一点补上,
  //      但绝不能因此让 load-book-list 抛错 —— 那会让整个书架变成 500 打不开
  //      (sequelize 在 commit 失败后还会杀掉连接,后续读写一起废掉)。
  if (pendingUpserts.length) {
    const META_BATCH = 500
    for (let i = 0; i < pendingUpserts.length; i += META_BATCH) {
      const t = await Metadata.sequelize.transaction()
      try {
        for (const book of pendingUpserts.slice(i, i + META_BATCH)) {
          await Metadata.upsert(book, { transaction: t })
          invalidateMetadataCache()
        }
        await t.commit()
      } catch (e) {
        try { await t.rollback() } catch (_) { /* 连接可能已被杀,忽略 */ }
        console.error(`[meta] 元数据补写失败(第 ${i / META_BATCH + 1} 批,不影响书架显示):${String((e && e.message) || e)}`)
        break
      }
    }
  }
  setProgressBar(-1)
  return bookList
}

// ★返回给渲染进程的书架,必须反映「响应发出时」的当前库。
// 读书架要读多个库数据库 + 元数据全表,期间用户完全可能切库;若把发起请求时那个库
// 的结果直接返回,前端就会把旧库列表摆在新库界面上(数量/内容全错)。
// 不做协议变更:返回结构仍是数组,服务端发现世代号变了就自己重读一次。
//
// ★第 2 轮回归修复(QA 反馈 #5):旧实现重试 3 次后直接 `return loadBookListFromDatabase()`,
//   这一次既不看世代号也不看库签名 —— 恰好用户还在连点时,交出去的可能又是旧库列表。
//   现在:① 重试上限提到 10 次;② **每一次**(包括最后一次)都校验世代号 + 库签名;
//        ③ 10 次都被打断才返回最后一次读到的结果,并明确 warning(前端以「库切换响应」为准)。
const LOAD_BOOK_LIST_MAX_ATTEMPTS = 10
const loadBookListForCurrentLibrary = async () => {
  let lastList = []
  for (let attempt = 1; attempt <= LOAD_BOOK_LIST_MAX_ATTEMPTS; attempt++) {
    const epoch = libraryEpoch
    const key = currentLibraryKey()
    lastList = await loadBookListFromDatabase()
    if (epoch === libraryEpoch && key === currentLibraryKey()) return lastList
    console.warn(`[libraries] 读书架期间发生切库(第 ${attempt}/${LOAD_BOOK_LIST_MAX_ATTEMPTS} 次),按当前库重读书架`)
  }
  // 走到这里说明 10 次都被切库打断(用户一直在连点):不再无限重读,
  // 但要明确日志 —— 这份结果对应的库上下文已经过期,前端应以库切换响应里的列表为准。
  console.warn(`[libraries] 连续 ${LOAD_BOOK_LIST_MAX_ATTEMPTS} 次读书架都被切库打断,返回最后一次读取结果(可能短暂陈旧)`)
  return lastList
}

const saveBookToDatabase = async (book) => {
  // ★严格归属校验(切库竞态):book.libraryId 优先,其次用「这本书登记过的库」兜底。
  //   再找不到就**拒绝写入** —— 绝不退回「当前活动库」。切库后到达的陈旧回调如果
  //   带着旧库的书对象、却没有库标识,以前 libForBook() 会静默按新活动库折算路径,
  //   把旧库的相对路径写成新库的路径/schema,库就串了。
  if (!book || !book.id) throw new Error('[libraries] saveBookToDatabase: 缺少书籍 id,拒绝写入')
  let libId = String(book.libraryId || bookLibraryById.get(book.id) || '')
  if (!libId) {
    // 老前端 / 外部调用可能没带 libraryId:按 id 在「所有已生效库」里找它真正所在的库。
    // 只在这个罕见分支多几次查询;绝不用「当前活动库」去猜。
    for (const candidate of runtimeLibs().filter(l => isLibraryActive(l, IS_WEB_ENV))) {
      const model = await modelForLibraryOrNull(candidate.id)
      if (!model) continue
      const hit = await model.findOne({ where: { id: book.id }, attributes: ['id'], raw: true }).catch(() => null)
      if (hit) { libId = candidate.id; break }
    }
  }
  if (!libId) throw new Error('[libraries] saveBookToDatabase: 无法确定书籍所属库,拒绝写入(防止串库)')
  const ownerLib = runtimeLibs().find(l => l.id === libId)
  if (!ownerLib) throw new Error('[libraries] saveBookToDatabase: 库已不存在 ' + libId + ',拒绝写入')
  // 写共享数据库时路径转换为 Windows / 相对库根格式,保证两端都能读。
  // filepath / coverPath 一律按「这本书自己所属库」的根与封面目录翻译,
  // 不碰会被切库改掉的 CURRENT_COVER_DIR / setting.library。
  // ★ createdAt/updatedAt 是**只读**时间戳:客户端回传的 book 上这两个字段可能已被抹成 null
  //   (Metadata 合并时拿到 Invalid Date → JSON 变 null;在线书 / 老数据根本没有)。
  //   Mangas.createdAt / updatedAt 都是 NOT NULL,直接写进去就是
  //   "NOT NULL constraint failed: Mangas.createdAt" —— 用户看到的就是
  //   「管理 → 更改类别 / 更改状态 → 应用出现错误」。这里一律剔除,
  //   updatedAt 由 sequelize 自己维护,createdAt 保持库里原值。
  const extBook = {
    ...book,
    filepath: toExternalPath(book.filepath, 'filepath', ownerLib),
    coverPath: toExternalPath(book.coverPath, 'coverPath', null, coverDirOf(ownerLib))
  }
  delete extBook.libraryId
  delete extBook.libraryName
  delete extBook.createdAt
  delete extBook.updatedAt
  const target = await modelForLibrary(libId)
  // update 带 where id 不会插入新行:这里不可能凭空「新增漫画」
  await target.update(extBook, { where: { id: extBook.id } })
  // ★ 元数据(全局 metadata.sqlite)按 **hash** 做主键:还没有 hash 的书
  //   (扫描两阶段里还没探测到 / 手动放进库的散图)在这里 upsert 会抛
  //   "notNull Violation: Metadata.hash cannot be null"。
  //   与 loadBookListFromDatabase 的补写口径保持一致:没有 hash 就跳过,
  //   等扫描补上 hash 之后自然会被写进去。
  // ★ 并且元数据写失败**绝不能**让整次保存失败:书库那边上面已经写成功了,
  //   抛出去前端只会看到「应用出现错误」——用户以为没生效,库里其实已经改了
  //   (旧实现就是这样:500 报错 + Mangas 已更新)。元数据只是书架的缓存,
  //   写不进去最多是标签/评分晚一点补上(与 loadBookListFromDatabase 同一口径)。
  if (extBook.hash) {
    try {
      await Metadata.upsert(extBook)
      invalidateMetadataCache()
    } catch (e) {
      console.warn(`[meta] 元数据写入失败(不影响本次保存):${String((e && e.message) || e)}`)
    }
  }
  console.log(`Saved ${extBook.title}`)
}

const setProgressBar = (progress) => {
  if (WEB_MODE) {
    require('./web-electron-shim.js').broadcast('send-action', {
      action: 'send-progress',
      progress
    })
    return
  }
  mainWindow.setProgressBar(progress)
  mainWindow.webContents.send('send-action', {
    action: 'send-progress',
    progress
  })
}

// 扫描"边扫边显示":每批新书入库后通知前端刷新,让扫到多少就显示多少,
// 不需要等整轮扫描完成(扫描与加载互不阻塞;前端会做 900ms 节流合并)
const sendScanBatch = () => {
  const payload = { action: 'scan-batch' }
  if (WEB_MODE) {
    require('./web-electron-shim.js').broadcast('send-action', payload)
  } else if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('send-action', payload)
  }
}

const clearFolder = async (Folder) => {
  try {
    await fs.promises.rm(Folder, { recursive: true, force: true })
    await fs.promises.mkdir(Folder, { recursive: true })
  } catch (err) {
    console.log(err)
  }
}


// library and metadata
let isScanning = false
// 扫描并发:可按设备性能在 设置 → 高级 里调(1~16,默认 4)。
// 太高会拖慢 NAS 上的磁盘/CPU,也会影响你同时在阅读时的体验。
// 封面生成并发(设置 → 高级 → 扫描与性能):解压 + sharp 较吃磁盘/CPU,默认 4
const coverConcurrency = () => {
  const n = Number(setting && setting.coverConcurrency)
  if (!Number.isFinite(n) || n < 1) return 4
  return Math.min(16, Math.floor(n))
}
const scanConcurrency = () => {
  const n = Number(setting && setting.scanConcurrency)
  if (!Number.isFinite(n) || n < 1) return 4
  return Math.min(16, Math.floor(n))
}
// 扫描状态:网页版关掉页面后重开也能立刻知道「扫描还在后台跑」(SSE 建连时会补推一次)
const scanState = {
  scanning: false,
  message: '',
  found: 0,
  saved: 0,
  startedAt: 0,
  finishedAt: 0,
  error: ''
}
const broadcastScanStatus = () => {
  const payload = { ...scanState }
  try {
    if (WEB_MODE) require('./web-electron-shim.js').broadcast('scan-status', payload)
    else if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('scan-status', payload)
  } catch (e) { /* 没人听也无所谓 */ }
}
const beginScan = (message) => {
  scanState.scanning = true
  scanState.message = message || '开始加载漫画库'
  scanState.found = 0
  scanState.saved = 0
  scanState.error = ''
  scanState.startedAt = Date.now()
  scanState.finishedAt = 0
  broadcastScanStatus()
}
const endScan = (error) => {
  scanState.scanning = false
  scanState.message = error ? ('扫描失败:' + error) : 'Scan complete'
  scanState.error = error ? String(error) : ''
  scanState.finishedAt = Date.now()
  broadcastScanStatus()
}
let viewerActive = false
let viewerActiveAt = 0
const VIEWER_IDLE_TIMEOUT = 3 * 60 * 1000
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
// 扫描取消开关:提前声明,因为 waitViewerIdle 里要读它
// (目前全仓没有地方置 true —— 留给以后的「停止扫描」按钮;切库**不会**取消扫描,见下)
let scanCancelRequested = false
// 用户正在阅读漫画时,扫描暂停,把 CPU/磁盘让给阅读器
const waitViewerIdle = async () => {
  // 超过 3 分钟没有心跳 = 阅读器已不在(网页被强关),不再无限等待
  while (viewerActive && Date.now() - viewerActiveAt < VIEWER_IDLE_TIMEOUT) {
    // 如果将来加了「停止扫描」按钮:置上 scanCancelRequested 后不必再为「等阅读器」干等 3 分钟
    if (scanCancelRequested) return
    await sleep(500)
  }
}

// ---------- 扫描「可取消」 ----------
// ⚠ 现状:**没有任何地方会取消扫描**。
//   · 切库/切框/改库设置都不再取消扫描(用户要求「点了就切、后台继续跑」,
//     扫描全程只读 ctx,所以换库不影响它);
//   · 下面这套检查点 + finishCancelledScan 保留,是为了以后加「停止扫描」按钮时能安全收摊。
// 取消是「安全取消」,不是「半截取消」:
//   · 已经扫到并入库的书**保留**(下次扫描会自然对上,不会缺书);
//   · 绝不执行「删除库里已不存在的书」(否则取消时那批还没扫到的书会被当成「已删除」整批清掉);
//   · 绝不写扫描快照(否则快照会记下「整库已核对完」,下次增量扫描就会漏掉没扫到的部分)。
// 取消时的统一收尾(两个扫描入口共用):不打错误、不删数据、不写快照。
// 这里也**不**给用户发 toast:文案走 scanState.message → scan-status 推送。
const finishCancelledScan = (where) => {
  setProgressBar(-1)
  console.warn('[scan] 已取消:' + String(where || ''))
  return { ok: true, cancelled: true }
}

// ---------- 元信息后台补全(页数 / hash) ----------
// 建库阶段只登记「路径 + 指纹」(秒级完成),页数/hash 由这里补:
//   · 只在「没有扫描、且没人在阅读」时跑(waitViewerIdle 会让路);
//   · 并发固定 2,后台任务不抢资源;
//   · 只探测信息,不生成封面(coverName 传 null → 封面仍按需生成)。
// 补完之后这些书才会出现在「按页数排序」里、也才能关联到 metadata 的标签。
const metaBackfill = { running: false, done: 0, total: 0, stop: false }
const broadcastBackfill = () => {
  const payload = { running: metaBackfill.running, done: metaBackfill.done, total: metaBackfill.total }
  try {
    if (WEB_MODE) require('./web-electron-shim.js').broadcast('meta-backfill', payload)
    else if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('meta-backfill', payload)
  } catch (e) { /* 没人听无所谓 */ }
}
ipcMain.handle('scan-status', async () => ({ ...scanState }))
ipcMain.handle('meta-backfill-status', async () => ({ ...metaBackfill }))
// 启动后延迟补全:容器/客户端重启时,把上次没补完的页数/hash/封面接着补上。
// 但补全会逐本解压 7z 取页数/hash,体感等同一次扫描:
// 必须跟随「设置 → 高级 → 启动时扫描」,否则用户在关掉开关后仍会看到整库扫一遍
if (setting.loadOnStart && !libraryOfflineInfo) {
  setTimeout(() => { if (boxLibraries().length) runMetaBackfill().catch(() => {}) }, 30000)
} else {
  console.log('[meta] 未开启「启动时扫描」或库盘离线,跳过启动补全')
}
ipcMain.handle('meta-backfill-stop', async () => {
  metaBackfill.stop = true
  return { ok: true }
})
const runMetaBackfill = async () => {
  if (metaBackfill.running) return { ok: true, already: true }
  metaBackfill.running = true
  metaBackfill.stop = false
  metaBackfill.done = 0
  metaBackfill.total = 0
  broadcastBackfill()
  try {
    const pending = []
    for (const lib of boxLibraries()) {
      const model = await modelForLibrary(lib.id)
      // 只挑还没探测过的书(hash 为空)
      const rows = await model.findAll({ where: { hash: null }, raw: true })
      for (const row of rows) pending.push({ lib, model, row })
    }
    metaBackfill.total = pending.length
    console.log(`[meta] 待补全 ${pending.length} 本`)
    broadcastBackfill()
    // 一本都没待补全时直接收工:否则下面的循环空转,日志还会写「结束:0/0」让人以为扫了一遍
    if (!pending.length) {
      console.log('[meta] 没有待补全的书')
      metaBackfill.running = false
      broadcastBackfill()
      return { ok: true, done: 0, total: 0 }
    }
    // ⚠️ 必须串行:SQLite 是单写者,两路 update 并发会把事务冲掉,
    //    连带"读书架"都会报 Transaction cannot be rolled back。
    //    探测本身不并发,但配合「有人在阅读就等」已经够温和。
    for (const { lib, model, row } of pending) {
      if (metaBackfill.stop) break
      await waitViewerIdle()
      if (isScanning) { metaBackfill.stop = true; break }
      try {
        const filepath = translateBookPath(row.filepath, 'filepath', lib)
        const coverDir = coverDirOf(lib)
        // 用户要求:后台补全时把封面一并生成(以前只探测信息)。
        // 走 ensureBookCover:自带每本一次的任务锁 + 全局 4 路并发限制。
        // 生成分支会把这次解压探测到的 hash/页数一起带回来 → 不用再解压第二遍。
        let r = null
        try {
          const r0 = await ensureBookCover({ ...row, filepath, libraryId: lib.id })
          r = (r0 && r0.info) || null
        } catch (e) { /* 封面失败不影响补页数/hash */ }
        if (!r) r = await geneCover(filepath, row.type, null, coverDir)
        await model.update({
          hash: r.hash || null,
          pageCount: r.pageCount || null,
          bundleSize: r.bundleSize,
          mtime: r.mtime ? r.mtime.toJSON() : row.mtime,
          coverHash: r.coverHash || null
        }, { where: { id: row.id } })
      } catch (e) { /* 单本失败跳过,不影响其它 */ }
      metaBackfill.done++
      if (metaBackfill.done % 20 === 0) broadcastBackfill()
    }
  } catch (e) {
    console.log('[meta] 后台补全出错:', String((e && e.message) || e))
  } finally {
    metaBackfill.running = false
    broadcastBackfill()
    // 空跑(没有待补全)已经在上面单独打过日志,不再重复「结束:0/0」
    if (metaBackfill.total > 0 || metaBackfill.done > 0) {
      console.log(`[meta] 后台补全结束:${metaBackfill.done}/${metaBackfill.total}`)
    }
  }
  return { ok: true, done: metaBackfill.done, total: metaBackfill.total }
}


// ---------- AI 批量任务暂停控制 ----------
let aiTaskPaused = false
const waitIfAiPaused = async () => {
  while (aiTaskPaused) await sleep(300)
}
ipcMain.handle('set-ai-task-paused', (event, paused) => {
  aiTaskPaused = !!paused
  sendMessageToWebContents(aiTaskPaused ? 'AI任务已暂停' : 'AI任务已继续')
})

// AI 综合信息写入元数据:标题翻译 + 角色 + 出处 + 作者 + 类型
const mergeBookInfo = (book, info) => {
  const changes = []
  if (info.titleCn && info.titleCn !== (book.title_jpn || book.title)) {
    book.title_cn = info.titleCn
    changes.push('标题')
  }
  if (!book.tags) book.tags = {}
  const mergeTags = (key, list) => {
    if (!Array.isArray(list)) return 0
    if (!Array.isArray(book.tags[key])) book.tags[key] = []
    let n = 0
    for (const v of list) {
      if (v && !book.tags[key].includes(v)) {
        book.tags[key].push(v)
        n++
      }
    }
    return n
  }
  const cn = mergeTags('character', info.characters)
  const pn = mergeTags('parody', info.parodies)
  const an = mergeTags('artist', info.artists)
  if (cn) changes.push(`角色${cn}`)
  if (pn) changes.push(`出处${pn}`)
  if (an) changes.push(`作者${an}`)
  if (info.category && book.category !== info.category) {
    book.category = info.category
    changes.push('类型')
  }
  return changes
}

ipcMain.handle('set-viewer-active', (event, active) => {
  viewerActive = !!active
  // 记录最后一次上报时间:浏览器被强关/断网时前端来不及发 false,
  // viewerActive 会永远停在 true,让扫描/补全/封面任务全部卡在 waitViewerIdle。
  // 前端阅读时每 60 秒心跳一次,超过 3 分钟没上报就视为不活跃。
  viewerActiveAt = Date.now()
})

// 自动排除规则:这些是「软件自己的数据」,绝不能被当成漫画扫描进来
// (设置 → 高级 → 排除文件 下方会用灰字列出来,让用户知道它们始终生效)
const AUTO_EXCLUDE_PATTERNS = [
  // 库自身产生的目录/文件:绝不能被当成漫画扫描进来
  '(.trash)', 'viewcache', 'cover', 'viewer', 'libraries', 'models', 'tmp',
  '(database.sqlite)', '(metadata.sqlite)', '(setting.json)', '(scan-snapshot.json)', '(delete-log.jsonl)', '(.deleted-)',
  // 系统/网盘常见的缩略图与回收站目录
  '(@eaDir)', '(#recycle)', '(\\$RECYCLE.BIN)', '(System Volume Information)', '(Thumbs.db)', '(.DS_Store)',
]
// 正则元字符转义:数据目录路径里可能有 \\ ( ) 等字符
const escapeRegExp = (str) => String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// 目录路径 → 排除正则:只匹配这个目录本身和它下面的东西,
// 不误伤名字只是前缀相同的兄弟目录(例如「数据存放」vs「数据存放2」)
const dirExcludePattern = (dir) => escapeRegExp(String(dir || '').replace(/[\\/]+$/, '')) + '(?:[\\\\/]|$)'
// p 是否是 root 本身或 root 下面的路径(都用绝对路径比较)
const isSameOrUnder = (p, root) => {
  if (!p || !root) return false
  try {
    const P = path.resolve(p).toLowerCase()
    const R = path.resolve(root).toLowerCase()
    return P === R || P.startsWith(R.endsWith(path.sep) ? R : R + path.sep)
  } catch (e) { return false }
}
// 编译排除规则正则:用户规则 + 自动规则(任一命中即排除)
// ★ 2026-12:用户填的规则先过 excludeRuleToRegex 归一化 ——
//   界面提示写的是正则,但很多人按通配符填(`*.txt` / `*广告*`),直接丢给 RegExp 会抛错,
//   而下面的 catch 会把**用户规则整条丢掉**只剩自动规则,界面上毫无提示
//   → 表现就是「设置里填了排除文件,扫描照样把文件扫进来」。现在通配符会被翻译成等价正则。
// ★ 规则统一按**大小写不敏感**匹配:Windows 的库路径大小写本来就不固定
//   (`\.JPG$` / `广告` 这类规则不该因为大小写写错就整条失效)。
let excludeRuleNote = ''
const compileExclude = () => {
  const rule = excludeRuleToRegex(setting.excludeFile)
  const user = rule ? rule.source : ''
  excludeRuleNote = ''
  if (rule && rule.mode === 'glob') {
    excludeRuleNote = `排除文件规则「${String(setting.excludeFile).trim()}」不是标准正则,已按通配符理解(* = 任意字符)`
  } else if (rule && rule.mode === 'literal') {
    excludeRuleNote = `排除文件规则「${String(setting.excludeFile).trim()}」无法作为正则,已按字面子串理解`
  }
  // 数据目录本身必须排除:漫画库常常把数据目录放在自己内部(例如 /library/S/数据存放),
  // 里面的 cover / viewer / tmp / models / 数据库 全都不该出现在书架里。
  // 书路径的相对基准永远是「库文件夹」,所以「数据存放目录」和每个库自己的
  // 「库数据存放位置」都要整体排除 —— 否则从数据目录里扫出来的书会带着一条
  // 相对库文件夹、却指向数据目录的路径进书架。
  const libRoots = runtimeLibs().map(l => localLibraryPath(l, IS_WEB_ENV)).filter(Boolean)
  const dataDirs = [STORE_PATH, ...runtimeLibs().map(l => libraryDataDir(STORE_PATH, l, IS_WEB_ENV))]
    // 数据目录是库文件夹本身/上层时不能排除(否则整个库都扫不到)
    .filter(d => d && !libRoots.some(r => isSameOrUnder(r, d)))
  const base = dataDirs.map(dirExcludePattern).concat(AUTO_EXCLUDE_PATTERNS)
  const all = (user ? [user] : []).concat(base)
  const buildRe = (arr) => new RegExp('(' + arr.join(')|(') + ')', 'i')
  try {
    return buildRe(all)
  } catch (e) {
    // 用户规则写坏了:仍然保留数据目录与自动规则 —— 它们不能因为一条坏正则就失效
    try { return buildRe(base) } catch (e2) { return null }
  }
}

// ---------- 扫描写库的 SQLITE_BUSY 兜底 ----------
// 背景:「边扫边切」放开之后,用户可能正在同一个库上写(改标签 / 移动 / 删书 / 补元数据),
// 而 SQLite 是单写者 —— 扫描的 bulkCreate/destroy/update 会偶发 SQLITE_BUSY / database is locked。
// 以前靠「扫描中不许切库」把这种并发挡在门外,现在必须自己在写点上兜一下。
// 口径:只对**写操作**包一层「等 200ms 重试一次」,不重试第三次 ——
//   扫描是后台任务,一次失败宁可让这一本书/这一批失败并被计入 failed,也不能让整轮扫描崩掉;
//   也不包整个 runScan(那会把「枚举失败」「上下文错误」这类真问题一起重试,掩盖 bug)。
const withBusyRetry = async (fn, label = '') => {
  try {
    return await fn()
  } catch (e) {
    if (!/SQLITE_BUSY|database is locked/i.test(String((e && e.message) || e))) throw e
    await sleep(200)
    console.warn(`[scan] ${label} 命中 SQLITE_BUSY,重试一次`)
    return await fn()
  }
}

// 共享:处理一本"枚举结果"漫画的 DB 比对(全量扫描与增量扫描共用)
// 命中数据库 → 标记 exist;路径未命中但找到"搬家" → 更新 filepath 沿用封面;
// 全新 → geneCover 探测并推入 batchNewBooks(由调用方批量入库)
// 封面懒加载为固定行为:扫描只探测信息不生成封面(geneCover 传 null),
// 封面由用户浏览时按需生成(见 ensureBookCover),不再提供切换开关
// fp = inventoryLibrary 顺手拿到的指纹 { m: mtimeMs, s?: size } —— 免费,不用再 stat/dirSize
const processScanItem = async (ctx, filepath, type, fp) => {
  // ★ 全程只用 ctx 里的模型与封面目录(哪本书属于哪个库就写哪个库)。
  //   ⚠ 这里**不再**回退到 CURRENT_COVER_DIR / SNAPSHOT_FILE / LIBRARY_VIEWCACHE_DIR:
  //   那几个是「用户当前活动库」的运行时值,而扫描现在允许边扫边切库 ——
  //   一旦回退,就会把 A 库的封面路径写成 B 库的目录(两个库都错)。
  const { bookMap, bookIdMap, batchNewBooks, skipRelocateLookup } = ctx
  const Db = ctx.model
  const scanCtx = { coverDir: ctx.coverDir, snapshotFile: ctx.snapshotFile, viewcacheDir: ctx.viewcacheDir }
  if (!Db || !scanCtx.coverDir) throw new Error('[scan] 扫描上下文不完整:缺少 model / coverDir')
  const foundData = bookMap.get(filepath)
  if (foundData === undefined) {
    /*
    * check whether the file is the relocated only
    * return the existing data if and only if there is one match
    * */
    // 首次建库(库里一条记录都没有)不可能存在"搬家的老书" → 直接跳过这趟全表查询
    const existingManga = skipRelocateLookup ? null : await findSameFile(filepath, type, Db, fp)
    if (existingManga) {
      // the file is relocated only, so no need to regenerate the cover
      const foundPrevBook = bookIdMap.get(existingManga.id)
      if (foundPrevBook) {
        // this is necessary otherwise it will be deleted in the next step
        foundPrevBook.exist = true
        // update the Mangas table in database.sqlite(路径写 Windows 格式)
        // 懒加载模式下旧封面可能为空:保留空,由用户使用时按需生成
        const newCoverPath = foundPrevBook.coverPath
          ? path.join(scanCtx.coverDir, path.basename(foundPrevBook.coverPath))
          : null
        foundPrevBook.coverPath = newCoverPath
        await withBusyRetry(() => Db.update(
          {
            filepath: toExternalPath(filepath, 'filepath', ctx.lib),
            // ★必须把本次扫描的 coverDir 传进去:不传会用全局 CURRENT_COVER_DIR,
            //   而「边扫边切库」时它已经指向新库的封面目录了
            coverPath: newCoverPath ? toExternalPath(newCoverPath, 'coverPath', null, scanCtx.coverDir) : null
          },
          { where: { id: existingManga.id } }
        ), 'update(relocated)')
      }
    } else {
      // 新书:轻量入库 —— 只用遍历时拿到的指纹,不打开文件。
      // 页数 / hash / 封面 由「浏览到时」或「空闲后台补全」再补上
      // (以前这里每次都 geneCover:压缩包要调 7z 解压出封面、还要 sha1 读整图,
      //  14343 本就要跑很久;现在建库阶段只登记路径与指纹)。
      const id = nanoid()
      batchNewBooks.push({
        title: path.basename(filepath),
        coverPath: null,
        hash: null,
        filepath,
        type,
        id,
        pageCount: null,
        bundleSize: (fp && fp.s !== undefined) ? fp.s : null,
        mtime: new Date((fp && fp.m) || Date.now()).toJSON(),
        coverHash: null,
        status: 'non-tag',
        exist: true,
        date: Date.now()
      })
    }
  } else {
    foundData.exist = true
    if (isPortable) {
      const newCoverPath = foundData.coverPath
        ? path.join(scanCtx.coverDir, path.basename(foundData.coverPath))
        : null
      if (foundData.coverPath !== newCoverPath) {
        foundData.coverPath = newCoverPath
        await withBusyRetry(() => Db.update({ coverPath: newCoverPath ? toExternalPath(newCoverPath, 'coverPath', null, scanCtx.coverDir) : null }, { where: { id: foundData.id } }), 'update(coverPath)')
      }
    }
  }
}

// 扫描收尾信号:'Scan complete' 一到,前端就弹「扫描完成」并收掉进度条、重读书架。
// ★多库依次扫描时只在**最后一个库**发一次:以前每个库各发一次,两个库就会连弹两次提示、
//   而且第一库扫完就把进度条收了(后面的库还在跑,界面却显示已完成)。
const signalScanComplete = (opts) => {
  if (opts && opts.signalComplete === false) return
  sendMessageToWebContents('Scan complete')
}

const runScan = async (ctx, opts = {}) => {
  // ★ ctx 由 runScanAll 显式传入(哪个库、哪个模型、哪个根目录/封面目录/快照文件),
  //   全程不再读全局 Manga / CURRENT_COVER_DIR / SNAPSHOT_FILE。
  //   事故复盘:这些全局量会在「几万文件的 await」期间被别的入口改掉,
  //   结果就是「枚举 A 库、写进 B 库、清 C 库封面」。ctx 把它们钉死在本次扫描上。
  // ★ ctx 必须完整:扫描全程只读它,**不许**回退到 CURRENT_COVER_DIR / SNAPSHOT_FILE /
  //   LIBRARY_VIEWCACHE_DIR / Manga / setting.library —— 那些都是「用户当前活动库」的运行时值,
  //   而切库不再取消扫描(边扫边切),它们随时会变成另一个库的值。
  if (!ctx || !ctx.lib || !ctx.model || !ctx.coverDir) throw new Error('[scan] 缺少扫描上下文 ctx(lib/model/coverDir)')
  const scanLib = ctx.lib
  const Db = ctx.model
  const scanCtx = {
    model: Db,
    lib: scanLib,
    coverDir: ctx.coverDir,
    snapshotFile: ctx.snapshotFile,
    viewcacheDir: ctx.viewcacheDir
  }
  // 这两个目录属于「本次扫描的库」:dataDir 要给快照落盘、coverDir 要读孤儿封面。
  // 以前是靠 openLibraryForScan 顺手 mkdir 的;现在不再切全局,所以这里显式建(建不了就跳过,后面各自有 try/catch)。
  try { if (scanCtx.snapshotFile) fs.mkdirSync(path.dirname(scanCtx.snapshotFile), { recursive: true }) } catch (e) { /* 忽略 */ }
  try { fs.mkdirSync(scanCtx.coverDir, { recursive: true }) } catch (e) { /* 忽略 */ }
  // 库里老格式的绝对路径先规范化成相对路径,否则下面按「本端绝对路径」索引会对不上。
  // ★只规范化**本次扫描的这个库**:以前是无参调用(遍历所有生效库),
  //   会把用户正在操作的别的库也 UPDATE 一遍 —— 而用户侧的写没有 BUSY 重试,撞锁就是「保存失败」。
  await ensureLibraryPathsNormalized({ onlyIds: new Set([ctx.lib.id]) })
  const bookList = await Db.findAll({ raw: true })
  bookList.forEach(b => {
    b.filepath = translateBookPath(b.filepath, 'filepath', scanLib)
    // 封面按**本次扫描的库**的封面目录翻译(不传就会用 CURRENT_COVER_DIR → 切库后指向别的库)
    b.coverPath = translateBookPath(b.coverPath, 'coverPath', null, scanCtx.coverDir)
    b.exist = false
  })
  // 用 Map 按 filepath / id 索引,替代 O(n²) 的数组 find
  const bookMap = new Map(bookList.map(b => [b.filepath, b]))
  const bookIdMap = new Map(bookList.map(b => [b.id, b]))
  // 库里一条记录都没有 = 首次建库:不可能有"搬家的老书",省掉每本一次的全表查询
  const skipRelocateLookup = bookMap.size === 0

  // 枚举阶段先给一点进度,避免界面长时间无反馈
  setProgressBar(0.02)
  // 统一单次遍历:等价于原「文件夹并发BFS + rar/7z glob + zip glob」三次遍历,
  // 同时产出目录/压缩包指纹,供增量扫描快照使用
  const excludeRe = compileExclude()
  // ⚠ 用本次扫描的库对象,不要读全局 setting.library ——
  //   多库依次扫描时,全局值可能已被别的库改掉,导致「扫的是 A 库、快照写的是 B 库、
  //   清理封面却清的是当前 scanCtx.coverDir」,书单和封面目录对不上 → 整目录被当孤儿删掉。
  //   ★现在切库不再取消扫描,所以这里更要只用 ctx:lib.path 为空说明这条库配置有问题,直接跳过。
  const scanRoot = String(scanLib.path || '')
  if (!scanRoot) {
    sendMessageToWebContents(`跳过库「${scanLib.name || scanLib.id}」:没有配置库文件夹路径`)
    setProgressBar(-1)
    signalScanComplete(opts)
    return
  }
  if (excludeRuleNote) sendMessageToWebContents(excludeRuleNote)
  const inv = await inventoryLibrary(scanRoot, { excludeRe })
  let list = inv.books
  const listLength = list.length
  if (listLength === 0) {
    // 0 本 = 路径不对 / 没挂载 / 里面确实没有可识别的书,直接把看到的目录内容告诉用户
    const root = scanRoot
    let sample = ''
    try {
      const names = fs.readdirSync(root).slice(0, 8)
      sample = names.length ? `(里面前几个:${names.join('、')})` : '(目录是空的)'
    } catch (e) { sample = '(这个目录读不了:可能没挂载或没有权限)' }
    sendMessageToWebContents(`漫画库「${root}」里没找到任何漫画/小说 ${sample} —— 支持:含图片的文件夹、zip/cbz/rar/7z、epub、txt`)
    // 一本书都没扫到 = 这次扫描没有任何可信结果:直接收工。
    // 以前会继续往下走,bookList 为 0 时连「存活率 <30%」那道保护都绕过,
    // 接着清理孤儿封面时"现有封面集合"是空的 → 把当前库的封面目录清空。
    setProgressBar(-1)
    signalScanComplete(opts)
    return
  } else {
    sendMessageToWebContents(`从漫画库找到 ${listLength} 本漫画`)
  }

  const CONCURRENCY = scanConcurrency()
  const BATCH_SIZE = 200
  setProgressBar(0.05)
  // ★取消标记:一旦置上,跳过「删记录 / 删封面 / 写快照」,只带着已入库的部分收工
  let scanCancelled = false
  // 分批并发处理,批次间清理 TEMP_PATH(替代原来每 50 本就递归删除一次)
  for (let start = 0; start < listLength; start += BATCH_SIZE) {
    if (scanCancelRequested) { scanCancelled = true; break }
    // 用户在阅读漫画时暂停扫描,让出 CPU/磁盘
    await waitViewerIdle()
    const end = Math.min(start + BATCH_SIZE, listLength)
    const chunk = list.slice(start, end)
    const batchNewBooks = []
    await runConcurrent(chunk, CONCURRENCY, async ({ filepath, type }, chunkIndex) => {
      const i = start + chunkIndex
      // ★取消检查点(每本开始处):本批剩下的书不再处理。
      // 这里**不用 throw**:runConcurrent 会逐项 catch 并 console.error,取消会被刷成一屏错误日志。
      if (scanCancelRequested) return
      // 用户在阅读时暂停任务,让出 CPU/磁盘
      await waitViewerIdle()
      if (scanCancelRequested) return
      try {
        // ★把完整 ctx 传下去(模型 / 库 / 封面目录 / 快照 / 缓存目录):
        //   只传 lib 的话,processScanItem 里的 `ctx.coverDir || CURRENT_COVER_DIR` 会退回全局 —
        //   而「边扫边切库」时全局已经是新库的封面目录了,会把封面路径写成别的库的。
        await processScanItem({
          bookMap, bookIdMap, batchNewBooks, skipRelocateLookup,
          lib: scanLib, model: Db,
          coverDir: scanCtx.coverDir, snapshotFile: scanCtx.snapshotFile, viewcacheDir: scanCtx.viewcacheDir
        }, filepath, type, inv.dirs[filepath] || inv.arch[filepath])
      } catch (e) {
        sendMessageToWebContents(`加载 ${filepath} 失败:${e}(${i + 1}/${listLength})`)
      }
    })
    // 批量入库:一个事务写入一批,避免逐条 fsync(路径写入 Windows 格式)
    if (batchNewBooks.length) {
      // ★ 最后一道防线:入库前确认每本书的绝对路径**真的落在本次扫描的库根下**。
      //   事故复盘:一旦「枚举的是 A 库、写入时模型/库上下文是 B 库」,就会把 A 库的
      //   书压成相对 B 库根的路径写进 B 库(小说库里那 1.4 万条 "S/作者/作品" 就是)。
      //   这里做零 I/O 的归属校验:不属于本库的直接剔除并记日志,绝不写进去。
      const rootForCheck = String(scanLib.path || '').replace(/[\/]+$/, '')
      const owned = []
      const rejected = []
      for (const b of batchNewBooks) {
        const abs = String(b.filepath || '')
        const inRoot = rootForCheck && (abs === rootForCheck || abs.startsWith(rootForCheck + '/') || abs.startsWith(rootForCheck + '\\'))
        if (inRoot) owned.push(b)
        else rejected.push(abs)
      }
      if (rejected.length) {
        console.error(`[scan-guard] 剔除 ${rejected.length} 本不属于本库「${rootForCheck}」的记录:`, rejected.slice(0, 3).join(' | '))
        sendMessageToWebContents(`已跳过 ${rejected.length} 本不属于当前库「${scanLib.name || rootForCheck}」的书(路径不符,已阻止写入)`)
      }
      if (owned.length) {
        await withBusyRetry(() => Db.bulkCreate(owned.map(b => ({
          ...b,
          filepath: toExternalPath(b.filepath, 'filepath', scanLib),
          // 封面按本次扫描库的封面目录折算(不传会用 CURRENT_COVER_DIR,切库后就指错了)
          coverPath: toExternalPath(b.coverPath, 'coverPath', null, scanCtx.coverDir)
        }))), 'bulkCreate')
      }
      for (const newBook of batchNewBooks) {
        bookMap.set(newBook.filepath, newBook)
        bookList.push(newBook)
      }
    }
    // 边扫边显示:本批已入库,通知前端先刷新出这批
    if (batchNewBooks.length) sendScanBatch()
    if (end < listLength) await clearFolder(TEMP_PATH)
    setProgressBar(end / listLength)
    if (scanCancelRequested) { scanCancelled = true; break }
  }
  await clearFolder(TEMP_PATH)

  // ★★取消分支:必须在「删记录 / 删封面 / 写快照」之前返回。
  //   一旦往下走:removeData 里全是这次还没扫到的书(exist=false),会被整批 destroy ——
  //   用户看到的将是「点了取消,书架少了一大半」;快照也会被写成「整库已核对完」,
  //   下次增量扫描不再核对那部分 → 书就真的回不来了。
  if (scanCancelled || scanCancelRequested) return finishCancelledScan('runScan')

  const existData = bookList.filter(b => b.exist === true)
  const removeData = bookList.filter(b => b.exist === false)
  // 安全防护:若枚举结果异常(例如 NAS/网络盘掉线导致几乎找不到书),
  // 跳过清理,避免把整个数据库和封面误删
  if (bookList.length > 0 && existData.length / bookList.length < 0.3) {
    sendMessageToWebContents(`扫描结果异常:仅找到 ${existData.length}/${bookList.length} 本漫画,已跳过清理,请检查漫画库是否可访问`)
    setProgressBar(-1)
    signalScanComplete(opts)
    return
  }
  // ⚠ 顺序很重要:必须先删数据库记录,再删封面文件。
  //   以前先删封面、后删记录,而删记录用的是一条 `IN (上万 id)`,SQLite 变量数超限会抛错,
  //   错误被 catch 吞掉 → 书还在、封面已经没了(用户遇到的"封面全没、书全在")。
  if (removeData.length) {
    try {
      const removeIds = removeData.map(b => b.id)
      const removeHashes = removeData.map(b => b.hash).filter(Boolean)
      for (let i = 0; i < removeIds.length; i += 400) {
        await withBusyRetry(() => Db.destroy({ where: { id: { [Op.in]: removeIds.slice(i, i + 400) } } }), 'destroy')
      }
      for (let i = 0; i < removeHashes.length; i += 400) {
        await withBusyRetry(() => Metadata.destroy({ where: { hash: { [Op.in]: removeHashes.slice(i, i + 400) } } }), 'metadata.destroy')
      }
      sendMessageToWebContents(`清理了 ${removeData.length} 本不存在的漫画`)
    } catch (e) {
      console.error(e)
      sendMessageToWebContents(`清理不存在的漫画失败:${e}`)
    }
  }
  try {
    // 清理孤儿封面。封面文件都存放在 scanCtx.coverDir,而数据库里的 coverPath 可能是
    // Windows 盘符 / UNC / Linux(/data/...) 任意一种格式 —— 统一取「文件名」再比较。
    // (取文件名用的 coverBaseNameOf 是模块级函数,按 / 和 \\ 手动切,见它的注释)
    // 只看真正的文件 + .webp:目录里的子目录(macOS 的 ._xxx、系统缩略图缓存之类)
    // 和数据文件不能被当成「封面」列进删除候选。
    const entries = await fs.promises.readdir(scanCtx.coverDir, { withFileTypes: true })
    const coverList = entries
      .filter(d => d.isFile() && /\.webp$/i.test(d.name))
      .map(d => d.name)
    const existCoverSet = new Set(existData.map(b => coverBaseNameOf(b.coverPath)).filter(Boolean))
    // 安全阀:一条都没匹配上,或要删掉一大半 —— 一律不删,只提示。
    // 宁可留几个孤儿文件,也不能再把用户封面清空。
    if (!existCoverSet.size) {
      sendMessageToWebContents('封面清理已跳过:数据库里没有可匹配的封面路径(不会删除任何封面)')
    } else {
      const removeCoverList = coverList.filter(name => !existCoverSet.has(name))
      // 要删的比例超过一半、或绝对数量超过 500,一律跳过:
      // 前者防「库掉线/路径算错把整目录当孤儿」,后者防「目录本来就只有二三十个文件时被清空」
      if (removeCoverList.length > coverList.length * 0.5 || removeCoverList.length > 500) {
        sendMessageToWebContents(`封面清理已跳过:本次要删 ${removeCoverList.length}/${coverList.length} 个封面,数量/比例异常`)
      } else {
        for (const name of removeCoverList) {
          // 单条删不掉(占用/权限/网络盘抖动)不能中断整轮:以前裸 rm 一抛错,后面的封面全不删了
          await fs.promises.rm(path.join(scanCtx.coverDir, name), { force: true }).catch(() => {})
        }
        if (removeCoverList.length) invalidateCoverDirIndex(scanCtx.coverDir)
      }
    }
  } catch (err) {
    console.log(err)
  }
  // 全量扫描成功收尾:保存目录指纹快照,供增量扫描使用
  try {
    await saveSnapshotFile(scanCtx.snapshotFile, snapshotFromInventory(scanRoot, setting.excludeFile || '', inv))
  } catch (e) {
    console.log('save scan snapshot failed', e)
  }
  setProgressBar(-1)
  signalScanComplete(opts)
}

// 依次扫描「当前切换框」里的每个库(用户要求:扫描按钮改成依次扫每个库)
// ★ libsOverride:由发起扫描的 IPC 在**请求当时**抓一份库列表钉住。
//   扫描是 setImmediate 后台任务,里面再读 boxLibraries() 会拿到「切库之后的新框」,
//   于是「点一次扫描 + 切库」变成扫了另一批库;固定下来才不会把结果写错归属。
const runScanAll = async (libsOverride = null) => {
  const scanEpoch = libraryEpoch
  const libs = Array.isArray(libsOverride) ? libsOverride : boxLibraries()
  if (!libs.length) {
    sendMessageToWebContents('没有已生效的漫画库:请先在 设置 → 常用 给库填「库数据存放位置」')
    setProgressBar(-1)
    sendMessageToWebContents('Scan complete')
    return
  }
  for (let i = 0; i < libs.length; i++) {
    // ★取消检查点(库之间):已被请求取消就不再开下一个库,直接跳到末尾的「还原活动库」
    if (scanCancelRequested) {
      console.warn(`[scan] 已取消,跳过剩余 ${libs.length - i} 个库`)
      break
    }
    const lib = libs[i]
    sendMessageToWebContents(`[${i + 1}/${libs.length}] 开始扫描库「${lib.name}」:${lib.path}`)
    // ★ 先建 ctx(把这个库的模型/根目录/数据目录绑死),再用 ctx 扫描。
    //   以前是「切运行时 → runScan() 里读全局」:扫描中途全局被改动就会
    //   「路径按 A 库算、数据写进 B 库」。ctx 让这一层不再依赖全局状态。
    let ctx = null
    try {
      ctx = await scanContextFor(lib)
    } catch (e) {
      sendMessageToWebContents(`跳过库「${lib.name}」:${String((e && e.message) || e)}`)
      continue
    }
    // ★ 不再 openLibraryForScan(lib)!
    //   那一步会把 LIBRARY_DATA_DIR / LIBRARY_VIEWCACHE_DIR / CURRENT_COVER_DIR / SNAPSHOT_FILE /
    //   setting.library / Manga 全部指向「正在扫的库」,于是「边扫边切库」根本不可能 ——
    //   用户切到 B 库后,全局又被打回 A 库,书架和封面全指错。
    //   现在 ctx 已经把这个库的 model / coverDir / snapshotFile / viewcacheDir 全带上了,
    //   扫描全程只读 ctx,不再碰任何全局运行时。
    // ★登记「正在扫描哪个库」:读书架(loadBookListFromDatabase)看到它就会跳过该库的路径规范化,
    //   别和扫描抢 SQLite 写锁;扫描结束后在末尾补跑(见下面)。
    scanningLibraryId = String(lib.id || '')
    try {
      await runScan(ctx)
    } finally {
      // 单个库扫完/扫崩都要清掉,否则后续读书架会一直跳过这个库的规范化
      scanningLibraryId = ''
    }
  }
  // 扫完把运行时对齐到「用户当前的活动库」。
  // ★扫描期间切过库就**不要**再动全局运行时:最新那次切库已经把 Manga / 路径 / 封面目录
  //   全部原子地对齐好了,这里再写一次只会用扫描开始时抓到的 active 把新库打回去。
  //   openLibraryForScan 内部还有一层世代号复核,双保险。
  if (libraryEpoch === scanEpoch) {
    const active = activeLibraryOf(setting)
    if (active) await openLibraryForScan(active)
  }

  // ★扫描结束后补跑「扫描期间被跳过的路径规范化」(见 flushDeferredPathNormalization)
  await flushDeferredPathNormalization()
}

// ★库盘离线(NAS/移动盘未挂载)时的统一守卫:任何「会扫描 / 会写库」的入口先过这里。
// 返回 true = 已拦截(调用方立刻返回);false = 可以继续。纯读取(书架本身就是空的)不拦。
// 不抛异常:启动/交互链路里抛错会直接弹崩溃栈,这不是用户能处理的错误。
const rejectIfLibraryOffline = (what) => {
  if (!libraryOfflineInfo) return false
  try {
    console.warn('[libraries] 离线模式拒绝操作:' + String(what || ''))
    sendMessageToWebContents('漫画库暂不可用(磁盘未挂载),已跳过本次操作:' + String(what || ''))
  } catch (e) { /* 提示失败也不影响拦截本身 */ }
  return true
}

// ★「未登录不许出书架」闸门(桌面端)。
// 背景:桌面版 preload 把所有通道原样透传,而 load-book-list / load-collection-list / get-all-tags
// 这些只读通道原本一行鉴权都没有 —— 没登录(或退出登录后)照样能 invoke 一次拿到整库的书名、
// 文件路径、标签。网页版有 web-server 的 401/403,桌面版这里全是裸的。
// 口径(三条,按顺序):
//   ① 网页版 → 直接放行:会话校验在 web-server 的 /api/ipc(那里已经 401/403),这里再判会打架;
//   ② 桌面版但账户系统没启用(没有任何账户文件,老用户)→ 放行:行为与升级前完全一致,
//      绝不能把人锁在门外(没有任何账户时也没人能登录);
//   ③ 桌面版 + 账户系统启用 → 必须有有效会话(currentAuth 且 token 没过期/没被改密码作废)。
// 与 requireAdmin()(见文件末尾)是同一套现实:那个只管「写操作要管理员」,这里只管「读操作要登录」。
function isDesktopAuthed () {
  if (WEB_MODE) return true
  if (!auth.isEnabled()) return true
  // 会话可能已被改密码/删账户作废(与 authStatus() 用同一套判定),否则会「显示已退出但仍能读书架」
  if (currentAuth && currentAuth.token && !auth.getSession(currentAuth.token)) currentAuth = null
  return !!currentAuth
}

ipcMain.handle('load-book-list', async (event, scan) => {
  // ★桌面端「未登录不许出书架」兜底:
  //   桌面版的 preload 是所有通道全透传的,这个 handler 原本没有任何鉴权 ——
  //   没登录也能 invoke 一次拿到整库的书名/路径/标签(等于绕过登录框)。
  //   未登录时**不读数据库**,直接给空书架(返回结构与正常路径一致:数组)。
  if (!isDesktopAuthed()) return []
  // 离线模式:允许「读取」(书架空着),但绝不允许扫描 —— 扫描会建库/写快照/写封面目录
  if (scan && rejectIfLibraryOffline('扫描漫画库')) return await loadBookListForCurrentLibrary()
  if (scan) {
    if (isScanning) {
      sendMessageToWebContents('扫描正在进行中,已跳过重复扫描')
    } else {
      isScanning = true
      scanCancelRequested = false
      // ★同步登记「马上要扫的库」:本 handler 紧接着就要读一次书架(下面的 loadBookListFromDatabase),
      //   那次读取的路径规范化必须跳过正在扫的库,否则会和刚启动的扫描抢 SQLite 写锁。
      //   (多库依次扫描时,runScanAll 会在进入每个库前更新它。)
      const scanTargets = boxLibraries()
      scanningLibraryId = scanTargets.length ? String(scanTargets[0].id || '') : ''
      beginScan('开始加载漫画库')
      sendMessageToWebContents('开始加载漫画库')
      // 后台扫描:立即返回当前列表,不阻塞 UI,扫描完成后再通知前端刷新
      // ★把「这次扫哪些库」当成不可变参数传进去:切库不会让后台任务改扫另一批库。
      setImmediate(async () => {
        let cancelled = false
        try {
          await runScanAll(scanTargets)
          cancelled = scanCancelRequested
          endScan(null)
          // 取消时不改 error 字段(否则界面会显示成失败),只把文案说清楚
          if (cancelled) { scanState.message = '扫描已取消'; broadcastScanStatus() }
        } catch (e) {
          console.error(e)
          sendMessageToWebContents(`扫描失败:${e}`)
          endScan(e)
        } finally {
          isScanning = false
          // ★必须复位:否则下一次扫描一进来就立刻自我取消
          scanCancelRequested = false
          // 扫描结束时一定要清掉「正在扫描的库」,否则后续读书架会一直跳过它的规范化。
          // (runScanAll 正常收尾时已经清过;这里兜住「扫描中途抛错」的情况)
          scanningLibraryId = ''
          setProgressBar(-1)
          // 扫描期间被跳过的路径规范化在这里补跑(runScanAll 正常收尾时也调过一次,是幂等的)
          flushDeferredPathNormalization().catch(() => {})
          // 扫描(建库/刷新)完成后:空闲时把还没探测过的书的页数/hash 补上。
          // 用户刚点了取消就别马上又跑一遍重活,把机会留给下一次正常扫描。
          if (!cancelled) setImmediate(() => { runMetaBackfill().catch(() => {}) })
        }
      })
    }
  }
  return await loadBookListForCurrentLibrary()
})

// ---------- 增量扫描(快照式增量对账) ----------
// 与全量扫描不同:依赖上次扫描保存的目录指纹快照(scan-snapshot.json),
// 只对"目录 mtime 变化"的子树 readdir 下钻,其余目录仅做 stat,秒级完成。
// 无有效快照 / 库路径或排除规则变化时自动退化为全量扫描(全量会重建快照)。
// ★ 全程只用 ctx(模型/根目录/封面目录/快照文件),不再读全局 Manga / SNAPSHOT_FILE / setting.library。
//   事故:增量扫描期间点了「库切换」,全局被换成别的库 → 枚举 A 库的书 bulkCreate 进 B 库、
//   快照写进 B 库目录、删封面删到 B 库目录。ctx 把这一层钉死在本次扫描的库上。
const runIncrementalScan = async (ctx, opts = {}) => {
  if (!ctx || !ctx.lib) {
    sendMessageToWebContents('增量扫描失败:没有可用的漫画库')
    setProgressBar(-1)
    signalScanComplete(opts)
    return
  }
  const scanLib = ctx.lib
  const Db = ctx.model
  const scanRoot = ctx.root
  const coverDir = ctx.coverDir
  const snapshotFile = ctx.snapshotFile
  const oldSnap = await loadSnapshotFile(snapshotFile)
  const excludeStr = setting.excludeFile || ''
  const libStat = await fs.promises.stat(scanRoot).catch(() => null)
  if (!libStat || !libStat.isDirectory()) {
    sendMessageToWebContents('扫描结果异常:漫画库目录不可访问,请检查挂载')
    setProgressBar(-1)
    signalScanComplete(opts)
    return
  }
  // 快照里的库路径可能是带结尾分隔符的原样值(ctx.root 去掉了结尾分隔符):
  // 比较时统一去掉结尾分隔符,否则 Y:/漫画/ 这种库会「每轮都判无有效快照 → 全量扫描」
  const sameLibrary = String(oldSnap && oldSnap.library || '').replace(/[\\/]+$/, '') === String(scanRoot || '').replace(/[\\/]+$/, '')
  if (!oldSnap || !sameLibrary || (oldSnap.excludeFile || '') !== excludeStr) {
    sendMessageToWebContents('增量扫描:无有效快照(库路径或排除规则变化),转为全量扫描')
    // 退化也走 ctx:否则又把「按哪个库扫」交回给全局状态
    // ★opts 一并透传:多库依次增量扫描时,退化出来的全量扫描也不能在库与库之间发「Scan complete」
    await runScan(ctx, opts)
    return
  }
  setProgressBar(0.02)
  const excludeRe = compileExclude()
  if (excludeRuleNote) sendMessageToWebContents(excludeRuleNote)
  const diff = await diffInventory(scanRoot, oldSnap, { excludeRe })
  // 读取数据库并建立索引(与全量扫描相同的路径翻译;内存 Map 成本远低于枚举成本)
  // ★只规范化本次增量扫描的这个库(理由同 runScan:不能顺手 UPDATE 用户正在操作的其它库)
  await ensureLibraryPathsNormalized({ onlyIds: new Set([scanLib.id]) })
  const bookList = await Db.findAll({ raw: true })
  bookList.forEach(b => {
    b.filepath = translateBookPath(b.filepath, 'filepath', scanLib)
    b.coverPath = translateBookPath(b.coverPath, 'coverPath', null, coverDir)
    b.exist = false
  })
  const bookMap = new Map(bookList.map(b => [b.filepath, b]))
  const bookIdMap = new Map(bookList.map(b => [b.id, b]))
  const skipRelocateLookup = bookMap.size === 0
  // 候选 = 目录变化发现的新书 + 快照有记录但数据库缺失的书(补上次探测失败的书)
  const candidates = [...diff.newBooks]
  const seenCand = new Set(candidates.map(c => c.filepath))
  for (const p of Object.keys(diff.nextSnap.arch)) {
    if (seenCand.has(p) || bookMap.has(p)) continue
    // ★ 2026-12:这里也要认纯文本小说(.txt)。以前只用 archiveTypeOf(),txt 虽然记在快照里,
    //   却永远不会被补进候选 —— 「上次入库失败/漏项」的 txt 小说就再也补不回来了。
    //   垃圾名的 txt(说明/广告/群号)与全量扫描同口径剔除,免得把漫画夹带的小文件当书。
    const t = typeOfFile(p)
    if (!t) continue
    if (t === 'novel' && isJunkNovelName(p)) continue
    if (!(excludeRe && excludeRe.test(p))) {
      seenCand.add(p)
      candidates.push({ filepath: p, type: t })
    }
  }
  for (const p of Object.keys(diff.nextSnap.dirs)) {
    if (seenCand.has(p) || bookMap.has(p) || !diff.nextSnap.dirs[p].img) continue
    if (!(excludeRe && excludeRe.test(p))) {
      seenCand.add(p)
      candidates.push({ filepath: p, type: 'folder' })
    }
  }
  // ★与全量扫描同款的归属校验(零 I/O):候选路径必须真的落在**本次扫描的库根**下。
  //   快照是历史文件,可能来自换了库根/换了库的那台机器;不校验就直接 bulkCreate,
  //   会把别的库的书压成「相对本库根」的路径写进本库(线上 1.4 万条脏数据就是这么来的)。
  const rootForCheck = String(scanRoot || '').replace(/[\/]+$/, '')
  const inScanRoot = (p) => {
    const abs = String(p || '')
    return !!rootForCheck && (abs === rootForCheck || abs.startsWith(rootForCheck + '/') || abs.startsWith(rootForCheck + '\\'))
  }
  let rejected = 0
  for (let k = candidates.length - 1; k >= 0; k--) {
    if (!inScanRoot(candidates[k].filepath)) { candidates.splice(k, 1); rejected++ }
  }
  if (rejected) {
    console.error(`[scan-guard] 增量扫描剔除 ${rejected} 条不属于库「${rootForCheck}」的候选(已阻止写入)`)
    sendMessageToWebContents(`已跳过 ${rejected} 本不属于当前库「${scanLib.name || rootForCheck}」的书(路径不符,已阻止写入)`)
  }
  sendMessageToWebContents(`从漫画库找到 ${candidates.length} 本待处理漫画(增量扫描)`)
  // 安全阀:大比例目录消失 → 判定漫画库掉线,跳过清理并保留原快照
  if (diff.totalDirsCount > 50 && diff.removedDirsCount / diff.totalDirsCount > 0.8) {
    sendMessageToWebContents('扫描结果异常:检测到大量目录消失,可能漫画库不可访问,已跳过清理')
    setProgressBar(-1)
    signalScanComplete(opts)
    return
  }
  const CONCURRENCY = scanConcurrency()
  const BATCH_SIZE = 200
  setProgressBar(0.1)
  let scanCancelled = false
  for (let start = 0; start < candidates.length; start += BATCH_SIZE) {
    if (scanCancelRequested) { scanCancelled = true; break }
    // 用户在阅读漫画时暂停扫描,让出 CPU/磁盘
    await waitViewerIdle()
    const end = Math.min(start + BATCH_SIZE, candidates.length)
    const chunk = candidates.slice(start, end)
    const batchNewBooks = []
    await runConcurrent(chunk, CONCURRENCY, async ({ filepath, type }, chunkIndex) => {
      const i = start + chunkIndex
      // ★取消检查点:每本开始处(不 throw —— runConcurrent 会逐项 catch 刷屏)
      if (scanCancelRequested) return
      await waitViewerIdle()
      if (scanCancelRequested) return
      try {
        await processScanItem({ bookMap, bookIdMap, batchNewBooks, lib: scanLib, model: Db, coverDir, snapshotFile, viewcacheDir: ctx.viewcacheDir }, filepath, type)
      } catch (e) {
        sendMessageToWebContents(`加载 ${filepath} 失败:${e}(${i + 1}/${candidates.length})`)
      }
    })
    // 批量入库:一个事务写入一批,避免逐条 fsync(路径写入 Windows 格式)
    if (batchNewBooks.length) {
      await withBusyRetry(() => Db.bulkCreate(batchNewBooks.map(b => ({
        ...b,
        filepath: toExternalPath(b.filepath, 'filepath', scanLib),
        coverPath: toExternalPath(b.coverPath, 'coverPath', null, coverDir)
      }))), 'bulkCreate(incremental)')
      for (const newBook of batchNewBooks) {
        bookMap.set(newBook.filepath, newBook)
        bookList.push(newBook)
      }
    }
    // 边扫边显示:本批已入库,通知前端先刷新出这批
    if (batchNewBooks.length) sendScanBatch()
    if (end < candidates.length) await clearFolder(TEMP_PATH)
    setProgressBar(0.1 + 0.7 * (end / Math.max(1, candidates.length)))
    if (scanCancelRequested) { scanCancelled = true; break }
  }
  await clearFolder(TEMP_PATH)
  // ★★取消分支:与全量扫描同理 —— 这里往下会删「快照认为已消失」的记录、删封面、写新快照。
  //   增量扫描只处理变化的那部分,取消时 diff.removedBooks 的判定并不可信(还没核对完),
  //   硬着头皮删就是「点一下取消,书架少一片」;快照更不能写(会把「已核对」的错误状态固化)。
  if (scanCancelled || scanCancelRequested) return finishCancelledScan('runIncrementalScan')
  // 清理增量发现的消失书目(封面文件 / 数据库记录 / 关联元数据)
  const removedRows = []
  const seenRemove = new Set()
  for (const rb of diff.removedBooks) {
    if (seenRemove.has(rb.filepath)) continue
    seenRemove.add(rb.filepath)
    const row = bookMap.get(rb.filepath)
    if (row) removedRows.push(row)
  }
  if (removedRows.length) {
    let deleted = false
    try {
      // 先删记录(分批),确认成功后再删封面文件 —— 反过来就会出现"记录还在、封面没了"
      const removeIds = removedRows.map(b => b.id)
      const removeHashes = removedRows.map(b => b.hash).filter(Boolean)
      for (let i = 0; i < removeIds.length; i += 400) {
        await withBusyRetry(() => Db.destroy({ where: { id: { [Op.in]: removeIds.slice(i, i + 400) } } }), 'destroy')
      }
      for (let i = 0; i < removeHashes.length; i += 400) {
        await withBusyRetry(() => Metadata.destroy({ where: { hash: { [Op.in]: removeHashes.slice(i, i + 400) } } }), 'metadata.destroy')
      }
      deleted = true
      sendMessageToWebContents(`清理了 ${removedRows.length} 本不存在的漫画`)
    } catch (e) {
      console.error(e)
      sendMessageToWebContents(`清理不存在的漫画失败:${e}`)
    }
    if (deleted) {
      // 删封面用「本次被扫的这个库」的封面目录(ctx.coverDir):
      // 增量扫描是单库操作,CURRENT_COVER_DIR 只是活动库的,切过框就会删错目录
      for (const row of removedRows) {
        if (!row.coverPath) continue
        const coverFile = path.join(coverDir, coverBaseNameOf(row.coverPath))
        await fs.promises.rm(coverFile, { force: true }).catch(() => {})
      }
      // 目录内容变了:封面目录索引必须失效,否则接下来的复用判断会看到已删掉的文件
      invalidateCoverDirIndex(coverDir)
    }
  }
  // 无变化时不重写快照(避免每轮都全量写 1MB+ 的 scan-snapshot.json)
  if (candidates.length || diff.removedBooks.length) {
    try {
      await saveSnapshotFile(snapshotFile, diff.nextSnap)
    } catch (e) {
      console.log('save scan snapshot failed', e)
    }
  }
  setProgressBar(-1)
  signalScanComplete(opts)
}

ipcMain.handle('incremental-scan', async () => {
  // 桌面端未登录:扫描会写库,一律不给(与 load-book-list 的兜底同一套口径)
  if (!isDesktopAuthed()) return []
  // 离线模式:增量扫描会写快照/建库,直接拒
  if (rejectIfLibraryOffline('增量扫描')) return await loadBookListForCurrentLibrary()
  if (isScanning) {
    sendMessageToWebContents('扫描正在进行中,已跳过重复扫描')
  } else {
    isScanning = true
    scanCancelRequested = false
    // ★ 2026-12 修「两个库放一个切换框里,增量扫描只扫了其中一个库」:
    //   以前这里只取 currentLibrary()(活动库)扫一遍,而书架显示的是**整个切换框**的合并结果 ——
    //   非活动库的新文件永远不会被增量扫进来(要等一次全量扫描)。
    //   现在与全量扫描(runScanAll)同一口径:请求当时抓一份 boxLibraries() 钉住,
    //   依次对每个库各建 ctx 各扫一遍。切库不会改变这次要扫的库集合。
    const scanTargets = boxLibraries()
    // ★同步登记被扫的库(理由同 load-book-list 的 scan 分支:本 handler 紧接着要读一次书架)
    scanningLibraryId = scanTargets.length ? String(scanTargets[0].id || '') : ''
    beginScan('开始增量扫描')
    sendMessageToWebContents('开始加载漫画库')
    // 后台执行:立即返回当前列表,不阻塞 UI,完成后通知前端刷新
    setImmediate(async () => {
      let cancelled = false
      try {
        // 兜底:boxLibraries() 为空(没配切换框)时退回「活动库 + 所有已生效的库」,
        // 保证老配置(不建切换框、只用一个库)行为不变。
        const libs = scanTargets.length ? scanTargets : (currentLibrary() ? [currentLibrary()] : [])
        if (!libs.length) {
          sendMessageToWebContents('没有已生效的漫画库:请先在 设置 → 常用 给库填「库数据存放位置」')
        }
        for (let i = 0; i < libs.length; i++) {
          // ★取消检查点(库之间):已经点过取消就不开下一个库
          if (scanCancelRequested) { cancelled = true; break }
          const lib = libs[i]
          if (libs.length > 1) {
            sendMessageToWebContents(`[${i + 1}/${libs.length}] 开始增量扫描库「${lib.name}」:${lib.path}`)
          }
          let ctx = null
          try {
            // ★ 每个库各自一份 ctx(模型/根目录/封面目录/快照/缓存目录),
            //   runIncrementalScan 全程只读 ctx,不碰全局运行时 —— 扫 A 库不会写进 B 库。
            ctx = await scanContextFor(lib)
          } catch (e) {
            sendMessageToWebContents(`跳过库「${lib.name}」:${String((e && e.message) || e)}`)
            continue
          }
          // ★登记「正在扫描哪个库」:读书架看到它会跳过该库的路径规范化,别和扫描抢 SQLite 写锁
          scanningLibraryId = String(lib.id || '')
          try {
            // ★库级完成信号一律压住:多库依次扫描时,第一库扫完就发「Scan complete」会让前端
            //   提前弹「扫描完成」并收掉进度条(后面的库还在跑)。整轮结束后在下面统一发一次。
            await runIncrementalScan(ctx, { signalComplete: false })
          } finally {
            // 单个库扫完/扫崩都要清掉,否则后续读书架会一直跳过这个库的规范化
            scanningLibraryId = ''
          }
        }
        cancelled = cancelled || scanCancelRequested
        // 增量扫描完成后同样要触发后台补全(以前只有全量扫描才触发,导致增量扫完的书一直没补)
        // 取消时不补:用户刚点了取消,别马上又跑一遍重活
        if (!cancelled) setImmediate(() => { runMetaBackfill().catch(() => {}) })
        // 整轮(可能多个库)结束:统一发一次完成信号(前端靠它收进度条 + 重读书架 + 弹提示)
        sendMessageToWebContents('Scan complete')
        endScan(null)
        if (cancelled) { scanState.message = '扫描已取消'; broadcastScanStatus() }
      } catch (e) {
        console.error(e)
        sendMessageToWebContents(`扫描失败:${e}`)
        endScan(e)
      } finally {
        isScanning = false
        // ★必须复位:否则下一次扫描一进来就立刻自我取消
        scanCancelRequested = false
        // 清掉「正在扫描的库」并补跑被跳过的路径规范化(失败只 warn)
        scanningLibraryId = ''
        setProgressBar(-1)
        flushDeferredPathNormalization().catch(() => {})
      }
    })
  }
  return await loadBookListForCurrentLibrary()
})

ipcMain.handle('force-gene-book-list', async (event, arg) => {
  // 离线模式:重建库会 truncate 数据库 + 清封面目录,必须拒绝
  if (rejectIfLibraryOffline('重建漫画库')) return await loadBookListForCurrentLibrary()
  // 重建库会清空数据库与封面目录,扫描进行中绝不能执行
  // (重建自己也占着 isScanning,所以「连点两次重建」也会在这里被拦住)
  if (isScanning) {
    sendMessageToWebContents('正在扫描漫画库,请等扫描结束后再重建')
    return await loadBookListForCurrentLibrary()
  }
  // ★把「重建哪个库」钉成 ctx,全程只用 ctx.model / ctx.root / ctx.coverDir。
  //   隐患(切库放行之后才出现):重建过程中用户切库 → switchActiveLibraryRuntime 会把全局
  //   Manga / CURRENT_COVER_DIR 换成新库 → 枚举的是 A 库、书却写进 B 库。
  //   以前切库会先取消扫描,所以撞不上;现在必须自己钉住。
  let ctx = null
  try {
    ctx = await scanContextFor(activeLibraryOf(setting))
  } catch (e) {
    // 库离线 / 未生效:直接报错返回,**绝不退回全局 Manga**(那正是「写错库」的入口)
    const msg = String((e && e.message) || e)
    console.error('[rebuild] 无法重建漫画库:' + msg)
    sendMessageToWebContents(`重建漫画库失败:${msg}`)
    setProgressBar(-1)
    return await loadBookListForCurrentLibrary()
  }
  const Db = ctx.model
  const rebuildLib = ctx.lib
  // 与扫描同款的「占用标记」:① 读书架会跳过这个库的路径规范化(别和重建抢 SQLite 写锁);
  // ② 第二次点「重建库」会被入口的 isScanning 拦下。
  isScanning = true
  scanningLibraryId = String(rebuildLib.id || '')
  try {
    // ⚠ 先枚举、后清库:以前是先 truncate 再 getBookFilelist,
    //   库路径不可访问(网络盘没挂上 / 文件夹被改名)时 list 为空,
    //   结果「点一下重建,一万多本书和封面全没了」。枚举成功才允许动数据。
    sendMessageToWebContents('开始加载漫画库')
    setProgressBar(0.02)
    let list = await getBookFilelist(ctx.root)
    // ★ 2026-12:以前这段是「正则编译失败 → 静默跳过过滤」(整个 list 原样入库),
    //   等于「重建库时排除文件完全失效」,而且只在控制台留一句 Illegal regular expressions。
    //   现在规则已经过 excludeRuleToRegex 归一化,基本不会再抛;仍然兜住 null 的情况,
    //   并把「规则按通配符/字面理解」这件事告诉用户。
    const rebuildExcludeRe = compileExclude()
    if (excludeRuleNote) sendMessageToWebContents(excludeRuleNote)
    if (rebuildExcludeRe) {
      list = _.filter(list, file => !rebuildExcludeRe.test(file.filepath))
    } else {
      console.log('[rebuild] 排除规则不可用,本次未按排除规则过滤')
    }
    if (!list || list.length === 0) {
      // 一本都没枚举到 = 路径不可用或选错了库:直接取消,不碰数据库、不碰封面
      sendMessageToWebContents('漫画库为空或不可访问,已取消重建(未改动任何数据)')
      setProgressBar(-1)
      return await loadBookListForCurrentLibrary()
    }
    // 封面懒加载为固定行为:重建库也不生成封面,由用户浏览时按需生成
    await Db.destroy({ truncate: true })
    // 整表清空 + 重新入库会换一批新 id:归属索引必须整体作废(否则 30s 内每本都会多生成一份封面)
    clearCoverOwners()
    await clearFolder(TEMP_PATH)
    // 封面目录不再清空:文件名是确定性的(书名.webp),重建后按 basename 直接复用,避免「点一次重建封面全没」
    const listLength = list.length
    sendMessageToWebContents(`从漫画库找到 ${listLength} 本漫画`)
    const CONCURRENCY = scanConcurrency()
    const BATCH_SIZE = 200
    setProgressBar(0.05)
    for (let start = 0; start < listLength; start += BATCH_SIZE) {
      // 用户在阅读漫画时暂停扫描,让出 CPU/磁盘
      await waitViewerIdle()
      const end = Math.min(start + BATCH_SIZE, listLength)
      const chunk = list.slice(start, end)
      const batchNewBooks = []
      await runConcurrent(chunk, CONCURRENCY, async ({ filepath, type }, chunkIndex) => {
        const i = start + chunkIndex
        // 用户在阅读时暂停任务,让出 CPU/磁盘
        await waitViewerIdle()
        try {
          const id = nanoid()
          // 封面目录用 ctx.coverDir(本次重建的库),不用全局 CURRENT_COVER_DIR
          const { targetFilePath, hash, coverPath, pageCount, bundleSize, mtime, coverHash } = await geneCover(filepath, type, null, ctx.coverDir)
          // 懒加载模式下 coverPath 为 null(封面按需生成),书仍然入库
          if (targetFilePath) {
            batchNewBooks.push({
              title: path.basename(filepath),
              coverPath,
              hash,
              filepath,
              type,
              id,
              pageCount,
              bundleSize,
              mtime: mtime.toJSON(),
              coverHash,
              status: 'non-tag',
              date: Date.now()
            })
          }
        } catch (e) {
          sendMessageToWebContents(`加载 ${filepath} 失败:${e}(${i + 1}/${listLength})`)
        }
      })
      // 批量入库:一个事务写入一批(路径写入相对库根的相对路径)
      if (batchNewBooks.length) await Db.bulkCreate(batchNewBooks.map(b => ({
        ...b,
        filepath: toExternalPath(b.filepath, 'filepath', rebuildLib),
        coverPath: toExternalPath(b.coverPath, 'coverPath', null, ctx.coverDir)
      })))
      if (end < listLength) await clearFolder(TEMP_PATH)
      setProgressBar(end / listLength)
    }
    await clearFolder(TEMP_PATH)
  } finally {
    isScanning = false
    scanningLibraryId = ''
    setProgressBar(-1)
  }
  return await loadBookListForCurrentLibrary()
})

ipcMain.handle('patch-local-metadata', async (event, arg) => {
  // 离线模式:逐本重建封面会写不可达的库封面目录,直接拒(书架原样返回)
  if (rejectIfLibraryOffline('批量补全元数据/封面')) return await loadBookListForCurrentLibrary()
  const bookList = await loadBookListFromDatabase()
  const bookListLength = bookList.length
  await clearFolder(TEMP_PATH)
  // ⚠ 这里以前是先 clearFolder 清空整个封面目录、再逐本重建。
  //   一万多本重建很慢,中途退出/出错 = 全部封面消失(用户遇到的正是这个)。
  //   修补元数据不应该销毁已有封面:现在只重建缺失的,已有的一律保留。

  const CONCURRENCY = scanConcurrency()
  const BATCH_SIZE = 200
  setProgressBar(0.05)
  for (let start = 0; start < bookListLength; start += BATCH_SIZE) {
    // 用户在阅读漫画时暂停扫描,让出 CPU/磁盘
    await waitViewerIdle()
    const end = Math.min(start + BATCH_SIZE, bookListLength)
    const chunk = bookList.slice(start, end)
    await runConcurrent(chunk, CONCURRENCY, async (book, chunkIndex) => {
      const i = start + chunkIndex
      // 用户在阅读时暂停任务,让出 CPU/磁盘
      await waitViewerIdle()
      try {
        // 占位文件与封面都必须落在「这本书所属库」的封面目录:
        // 合并书架下活动库 ≠ 书的库时,用 CURRENT_COVER_DIR 会把封面写进别人的目录
        // ★写路径:归属不明 → 单本跳过并提示,绝不在别人的库目录里建文件
        const coverDir = bookCoverDirOrNull(book)
        if (!coverDir) {
          sendMessageToWebContents(`跳过 ${book.filepath}:无法确定它属于哪个漫画库`)
          return
        }
        // 已经有可用封面 → 跳过(只补缺失的,不再重复生成)。
        // 这里也用上面算出来的 coverDir:避免「拿活动库的目录去判存在性」而误判成已有封面
        const had = book.coverPath ? translateBookPath(book.coverPath, 'coverPath', null, coverDir) : ''
        if (had && isUsableCover(had)) return
        let { filepath, type } = book
        if (!type) type = 'archive'
        // 封面以漫画名命名(占位防并发)
        const coverName = acquireCoverName(filepath, coverDir)
        try {
          const { targetFilePath, hash, coverPath, pageCount, bundleSize, mtime, coverHash } = await geneCover(filepath, type, coverName, coverDir)
          if (targetFilePath && coverPath) {
            // 这条路不走 updateBookCoverPath,必须自己更新归属索引,否则同名书会复用它刚生成的封面
            rememberCoverOwner(book.libraryId, coverPath, book.id)
            _.assign(book, { type, coverPath, hash, pageCount, bundleSize, mtime: mtime.toJSON(), coverHash })
            await saveBookToDatabase(book)
          } else {
            releaseCoverName(coverName, coverDir)
          }
        } catch (e) {
          releaseCoverName(coverName, coverDir)
          throw e
        }
      } catch (e) {
        sendMessageToWebContents(`补全 ${bookList[i].filepath} 失败:${e}`)
      }
    })
    if (end < bookListLength) await clearFolder(TEMP_PATH)
    setProgressBar(end / bookListLength)
  }

  await clearFolder(TEMP_PATH)
  setProgressBar(-1)
  return bookList
})

ipcMain.handle('patch-local-metadata-by-book', async (event, book) => {
  // 离线模式:拒绝写库。返回 {} 是刻意的 —— 前端是 `_.assign(book, bookInfo)`,
  // 给 {} 等于什么都不改;用户已经从 sendMessage 的提示里知道原因了。
  if (rejectIfLibraryOffline('重新扫描这本漫画')) return {}
  let { filepath, type } = book
  if (!type) type = 'archive'
  // ★切库后到达的旧请求可能没带 libraryId:用归属索引补齐,
  //   否则封面占位会落进「新活动库」的目录(串库)。
  if (!book.libraryId && book.id) book.libraryId = bookLibraryById.get(book.id)
  // 同 patch-local-metadata:占位文件与封面都走「这本书所属库」的封面目录
  // ★写路径:归属不明 → 拒绝(返回 {} = 前端什么都不改),绝不在别人的库目录里建文件
  const coverDir = bookCoverDirOrNull(book)
  if (!coverDir) {
    // 记录一条带归属诊断的日志(哪个库 id / 为什么判不出来),再让前端保持原样
    libForBookStrict(book, '补全元数据/封面')
    sendMessageToWebContents(`无法确定这本漫画属于哪个库,已跳过:${String(filepath || '')}`)
    return {}
  }
  // 封面以漫画名命名(占位防并发)
  const coverName = acquireCoverName(filepath, coverDir)
  try {
    const { targetFilePath, hash, coverPath, pageCount, bundleSize, mtime, coverHash } = await geneCover(filepath, type, coverName, coverDir)
    if (targetFilePath && coverPath) {
      // 同 patch-local-metadata:不走 updateBookCoverPath,自己登记归属
      // (这条路径的 book 可能来自前端,没有 libraryId,用已记住的库兜底)
      rememberCoverOwner(bookLibraryById.get(book.id) || book.libraryId, coverPath, book.id)
      await clearFolder(TEMP_PATH)
      return Promise.resolve({ coverPath, hash, pageCount, bundleSize, mtime: mtime.toJSON(), coverHash })
    }
    releaseCoverName(coverName, coverDir)
  } catch (e) {
    releaseCoverName(coverName, coverDir)
    sendMessageToWebContents(`补全 ${book.filepath} 失败:${e}`)
    await clearFolder(TEMP_PATH)
    return Promise.reject()
  }
})

// Function to read the .ehviewer file
function getEhviewerDataManually(dir) {
  try {
    const filePath = path.join(dir, '.ehviewer')
    if (fs.existsSync(filePath)) {
      const fileContent = fs.readFileSync(filePath, 'utf-8')
      const lines = fileContent.split('\n')
      if (lines.length >= 4) {
        const gid = lines[2].trim()
        const token = lines[3].trim()
        return { gid, token }
      }
    }
    return null
  } catch (error) {
    console.error('Failed to read .ehviewer file:', error)
    return null
  }
}

ipcMain.handle('get-ehviewer-data', async (event, dir) => {
  return getEhviewerDataManually(dir)
})

// ---------- EH 出网公共 helper ----------
// ⚠️ 必须定义在所有使用者之前:这些是 const,提升到前面也没用(暂时性死区),
//    在主进程顶层/回调里"先引用后定义"会抛 ReferenceError。
//    「设置 → 测试代理」一点就闪退就是这个原因:test-proxy 用了下面的 ehCookieHeader,
//    而它当时定义在文件更后面 → IPC 回调里抛错 → 主进程崩掉。
// 出网口径与 eh-gallery-pages 一致:Cookie + 代理,超时自己控制(见 modules/ehLogin.js 的 request)。
const ehCookieHeader = () => ehLogin.cookieHeaderOf({
  igneous: setting.igneous,
  ipb_pass_hash: setting.ipb_pass_hash,
  ipb_member_id: setting.ipb_member_id,
  star: setting.star
})
// 有有效 igneous 走 exhentai,否则 e-hentai(与前端 ehOnline.js 的 useExSite 同判法)
const ehSiteName = () => {
  const v = String(setting.igneous || '').trim()
  return (v && v !== 'null' && v !== 'mystery' && v !== 'deleted') ? 'exhentai' : 'e-hentai'
}
const ehGidToken = (url) => {
  const m = /\/g\/(\d+)\/([0-9a-z]{10})/i.exec(String(url || ''))
  return m ? { gid: m[1], token: m[2] } : null
}
const emitToRenderer = (channel, arg) => {
  if (WEB_MODE) require('./web-electron-shim.js').broadcast(channel, arg)
  else if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, arg)
}

// 测试「设置 → 代理」是否真的能用:必须在**主进程**里带 setting.proxy 发请求。
// 以前这项测试是渲染进程直接 fetch EH —— 浏览器的 fetch 根本不走 setting.proxy,
// 于是「代理明明已经连上,测试却永远报连接错误」。
ipcMain.handle('test-proxy', async (event, arg) => {
  const proxy = String((arg && arg.proxy) || setting.proxy || '').trim()
  const testUrl = String((arg && arg.url) || 'https://e-hentai.org/')
  const started = Date.now()
  const cookie = ehCookieHeader()
  // ★ cache: false 是必须的。request() 的页面缓存 key 只含「URL + Cookie」,**不含代理**,
  //   而这里测的永远是同一个 URL(https://e-hentai.org/)。
  //   以前不关缓存 → 只要一小时内成功取过一次(哪怕用的是另一个代理或直连),
  //   之后填一个**根本连不上**的代理也照样秒回 200 → 测试显示「可用」。
  //   实测:localhost:7890(容器内 ECONNREFUSED)也返回 ok:true、ms:1、bytes:62841。
  const opts = { timeout: 15000, cookie, cache: false }
  if (proxy) opts.proxy = proxy
  try {
    const res = await ehLogin.request(testUrl, opts)
    const ms = Date.now() - started
    const body = res.body || ''
    // 200/302/403 都说明「代理通了」:能拿到 EH 的响应(哪怕是登录墙/ Cloudflare)就不是代理问题
    const reachable = res.status > 0
    return {
      ok: reachable,
      status: res.status || 0,
      ms,
      bytes: body.length,
      title: (/<title>([^<]*)<\/title>/i.exec(body) || [])[1] ? String((/<title>([^<]*)<\/title>/i.exec(body) || [])[1]).trim().slice(0, 60) : '',
      proxy: proxy || '(未设置,直连)'
    }
  } catch (e) {
    // Node 18 的 happy-eyeballs 会把「IPv6+IPv4 都连不上」包成 AggregateError,
    // e.message 只有 "AggregateError" 三个字(界面上完全看不出原因),要扒出子错误的 code。
    const errDetail = (() => {
      if (!e) return ''
      if (e.code) return String(e.code)
      const list = Array.isArray(e.errors) ? e.errors : []
      const codes = [...new Set(list.map(x => x && x.code).filter(Boolean))]
      if (codes.length) return codes.join('/')
      return String(e.message || e)
    })()
    return { ok: false, status: 0, ms: Date.now() - started, error: errDetail, proxy: proxy || '(未设置,直连)' }
  }
})

// 取一个 EH 页面(带 Cookie,可走代理)。
// 返回值约定:
//   · 成功 → **原始 HTML 字符串**(老调用方 `new DOMParser().parseFromString(html)` 行为不变);
//   · 失败 → **null**。
// ⚠️ 以前失败时 catch 里没有 return → 调用方拿到 `undefined`,丢进 DOMParser 得到空文档,
//    界面就是「在线列表/详情/评论全空」而且一点提示都没有(原因只进了主进程日志)。
// 为什么失败返回 null 而不是 `{ ok:false }` 对象:
//    现有消费方(详情页/缩略图分页/评论的取页逻辑,见 src/ehOnline.js、
//    src/wnacgOnline.js 的 `if (!html || typeof html !== 'string')` 与 `if (html) break`)
//    都是按「空值 = 没取到」写的。
//    ★真值对象会绕过这个判断★ —— 失败会被当成「取到了一条空页面」,接着白跑几十个分页请求
//    (每个还要等超时),比原来的空文档更糟。null 让既有判断立刻生效、零回归;
//    想要具体原因的调用方走下面新增的 `eh-webpage-last-error` 通道(带 error/url/时间)。
let lastEhWebpageError = null
const setEhWebpageError = (url, e) => {
  lastEhWebpageError = {
    at: Date.now(),
    url: String(url || ''),
    error: String((e && (e.message || e.error)) || e || 'unknown'),
  }
}
// ============================================================================
// get-ex-webpage 的短期缓存 + 同 URL 请求去重
//
// 背景(用户反馈「点多了加载很慢」「打开速度远不如原网页」):
//   以前每次调用都是「裸打一次上游」,没有任何缓存,也没有并发去重 ——
//   于是:① 同一本书点两次(关掉详情再点开)= 抓两次详情页;
//        ② 快速连点同一本 = 同时飞出去好几个一模一样的请求;
//        ③ 用户快速切换 A→B→A = A 被抓两次,而 A 第一次的结果被直接丢掉。
//   原网页之所以快:浏览器 HTTP 缓存直接复用,根本不会重复下载同一页。
//
// 做法:
//   · 成功结果按「URL + 账号」缓存 5 分钟(详情页/列表页的内容在这个尺度上不会变)
//   · 同一个 key 正在飞行时,后来的调用**复用同一个 Promise**,不再发新请求
//   · 失败不缓存(用户重试要能真的重试)
//   · 只缓存 GET 语义的 HTML(本 handler 本来就只抓页面)
// ============================================================================
// ★ 60s → 5 分钟:用户的真实动作是「点开→看几眼→退回→再点开」,
//   60s 的窗口根本兜不住,结果就是每次都重新下载同一个详情页。
const EX_WEBPAGE_TTL = 5 * 60 * 1000
const EX_WEBPAGE_CACHE_MAX = 200
// EH 页面请求的「浏览器头」。为什么必须有:
//   · node-fetch@2 不给 UA 时会自报 "node-fetch/1.0 (+https://github.com/bitinn/node-fetch)",
//     EH 对这种请求直接回限速页/空页;
//   · Referer 是站点校验收图/取页来源的一部分,缺了容易被拒。
// UA 从 ehLogin 复用同一份常量 —— 别在这里抄第二串。
const EH_PAGE_HEADERS = {
  'User-Agent': ehLogin.BROWSER_UA,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9'
}
// Referer 取「目标站点根」而不是写死 e-hentai.org:同一个 handler 也给绅士漫画(wnacg)用,
// 给它发外站 referer 等于自己踩盗链拦截。
const refererOf = (u) => {
  try { return new URL(u).origin + '/' } catch (e) { return 'https://e-hentai.org/' }
}
const exWebpageCache = new Map()   // key -> { html, at }(Map 插入序 = LRU 顺序)
const exWebpageInflight = new Map() // key -> Promise
// ★ 缓存键必须带账号:url 只是裸页面地址,不同账号(A/B)看到的页面不同 ——
//   以前只用 url 做 key,5 分钟内会把 A 账号的页面原样返给 B(串号/串库)。
//   拼上 cookie 的 md5 后各账号一份,同一账号内照样命中;用哈希而不是原文是为了不让
//   会话 Cookie 明文留在内存 Map 的键里(日志/快照更容易被翻出来)。
const exWebpageKey = (url, cookieHeader) =>
  String(url || '') + '|' + createHash('md5').update(String(cookieHeader || '')).digest('hex')
const exWebpageCacheGet = (url) => {
  const hit = exWebpageCache.get(url)
  if (!hit) return null
  if (Date.now() - hit.at > EX_WEBPAGE_TTL) {
    exWebpageCache.delete(url)
    return null
  }
  // 命中即刷新 LRU 位置
  exWebpageCache.delete(url)
  exWebpageCache.set(url, hit)
  return hit.html
}
const exWebpageCachePut = (url, html) => {
  if (!html) return
  exWebpageCache.delete(url)
  exWebpageCache.set(url, { html, at: Date.now() })
  // 超上限:从最老的开始淘汰
  while (exWebpageCache.size > EX_WEBPAGE_CACHE_MAX) {
    const oldest = exWebpageCache.keys().next().value
    if (oldest === undefined) break
    exWebpageCache.delete(oldest)
  }
}

// ============================================================================
// 请求取消(用户反馈的核心:「点了别的漫画,上一个请求根本没停」)
//
// 以前只有前端的 previewToken++ —— 那只是让**回调**不生效,
// 主进程里的 fetch 仍然在跑:继续占着代理连接、继续消耗带宽,
// 用户连点几本就是在后台堆几个没人要的请求,越点越慢。
//
// 现在:前端每次发起「打开详情」时带一个 groupId(比如 'detail' / 'preview' / 'list'),
// 主进程按 groupId 记录所有在飞的 AbortController;
// 前端切书时调 cancel-ex-webpage 把该组全部 abort,连接立刻断,不等超时。
// ============================================================================
const exAbortByGroup = new Map()   // groupId -> Set<AbortController>
const exGroupOfAbort = new WeakMap() // AbortController -> groupId
const trackAbort = (groupId, ac) => {
  if (!groupId) return
  let set = exAbortByGroup.get(groupId)
  if (!set) { set = new Set(); exAbortByGroup.set(groupId, set) }
  set.add(ac)
  exGroupOfAbort.set(ac, groupId)
}
const untrackAbort = (ac) => {
  const groupId = exGroupOfAbort.get(ac)
  if (!groupId) return
  const set = exAbortByGroup.get(groupId)
  if (set) {
    set.delete(ac)
    if (!set.size) exAbortByGroup.delete(groupId)
  }
}
ipcMain.handle('cancel-ex-webpage', async (event, { groupId } = {}) => {
  const g = String(groupId || '')
  if (!g) return 0
  const set = exAbortByGroup.get(g)
  if (!set || !set.size) return 0
  let n = 0
  for (const ac of Array.from(set)) {
    try { ac.abort() ; n += 1 } catch (e) { /* 忽略 */ }
  }
  exAbortByGroup.delete(g)
  return n
})

// ---------- 详情页 HTML:流式消费 + 首图预热 ----------
// 以前是 res.text():整包(90KB 量级)收完才返回,渲染进程才开始解析、才开始发图片请求,
// 首图等于白白多等一整趟页面下载。现在边收边扫缩略图地址,命中就先把地址告诉渲染进程去预热。
// 详情页的特征是缩略图容器 id="gdt";列表页没有它,自然不会命中(也就不发事件)。
const GDT_THUMB_RE = /id=["']gdt["'][\s\S]{0,40000}?url\(\s*['"]?([^'")]+)['"]?\s*\)/i
// gdt → 首图 url 的距离在 40KB 以内,留两倍余量做跨块匹配;
// 只保留尾部是为了不让 acc 无限增长(否则每个块都要全量重扫,退化成 O(n²))。
const GDT_SCAN_WINDOW = 80000

// body: node-fetch v2 的 res.body(Node Readable);onThumb(thumb) 命中首图时回调。
// 返回值与 res.text() 等价(完整 HTML 字符串);中断/出错交给调用方的 catch。
const readHtmlStreaming = async (body, onThumb) => {
  const chunks = []
  const decoder = new TextDecoder('utf-8')
  let acc = ''
  let sent = false
  for await (const chunk of body) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    if (!sent) {
      // stream: true —— 多字节 UTF-8 字符被块边界切开时由 decoder 自己接上
      acc = (acc + decoder.decode(chunk, { stream: true })).slice(-GDT_SCAN_WINDOW)
      const m = GDT_THUMB_RE.exec(acc)
      if (m && onThumb) {
        sent = true
        acc = ''
        try { onThumb(m[1]) } catch (e) { /* 预热失败不影响正文 */ }
      }
    }
  }
  return Buffer.concat(chunks).toString('utf8')
}

ipcMain.handle('get-ex-webpage', async (event, { url, cookie, groupId } = {}) => {
  // ★ Cookie 必须过一遍 ehLogin.ensureEhCookies:
  //   前端传上来的只是「登录那几项」,少了 nw=1 / datatags=1 ——
  //   而 nw=1 正是跳过「成人内容确认」拦截页的关键(照 JHenTai 的做法)。
  //   以前这里直接原样用,于是部分画廊拿到的是确认页,解析不出详情/页列表 →
  //   「有的漫画能看、有的加载和下载都失败」。
  //   已经带了的不会被重复添加(ensure 里做了去重)。
  //   (现在提到最前面:缓存键要用它算 md5)
  const cookieHeader = ehLogin.ensureEhCookies(cookie)
  const cacheKey = exWebpageKey(url, cookieHeader)
  // ① 缓存命中:直接返回,一个字节都不用重新下载
  const cached = exWebpageCacheGet(cacheKey)
  if (cached) return cached
  // ② 同一 key 正在飞:复用同一个 Promise(连点同一本不再重复请求)
  // ★ inflight 必须按「缓存键 + groupId」隔离,不能只按缓存键:
  //   详细界面(eh-detail)和侧边详情(eh-side-detail)可能同时要同一个详情页,
  //   只按缓存键共用时,两边拿到的是**同一次 fetch + 同一个 AbortController**——
  //   任意一边切书调 cancel-ex-webpage 就会把另一边正在等的请求一起 abort 掉,
  //   另一边拿到 null → 显示「获取失败」。分组隔离后,同组内仍然复用(连点同一本),
  //   跨组各发一次;页面级缓存(TTL)照旧兜住「先后打开」的重复。
  const inflightKey = cacheKey + '|' + String(groupId || '')
  const inflight = exWebpageInflight.get(inflightKey)
  if (inflight) return inflight
  const task = (async () => {
    try {
    // ★复用 ehLogin.agentFor(按代理地址缓存 + keep-alive):以前每次调用都 new HttpsProxyAgent,
    //   等于每个 EH 页面(在线列表一屏十几次)都重新跟代理建一次 TCP+TLS,是「EH 在线很慢」的大头。
    const agent = setting.proxy ? ehLogin.agentFor(setting.proxy) : undefined
    // ★ 必须有超时 + 重试。
    //   以前这里是裸 fetch:Node 20 的 fetch **没有总超时**,代理卡住/站点握手不响应时
    //   请求会一直挂着 —— 用户看到的就是「点进去等半天、然后加载失败」。
    //   现在:单次 15s 超时,失败自动重试 1 次(ECONNRESET/超时这类抖动重试基本能救回来)。
    const EX_FETCH_TIMEOUT = 15000
    // 预热事件全局只发一次:重试(第二次 fetchOnce)不该让前端收到同一张图两次
    let earlyThumbSent = false
    const fetchOnce = async () => {
      const ac = new AbortController()
      // ★ 加入分组:前端切书时会通过 cancel-ex-webpage 直接 abort 掉这些请求,
      //   不必等 15 秒超时(那段时间里连接还在跑,越点越慢)
      trackAbort(groupId, ac)
      const timer = setTimeout(() => { try { ac.abort() } catch (e) { /* 忽略 */ } }, EX_FETCH_TIMEOUT)
      try {
        const opts = { headers: { ...EH_PAGE_HEADERS, Referer: refererOf(url), Cookie: cookieHeader }, signal: ac.signal }
        if (agent) opts.agent = agent
        const res = await fetch(url, opts)
        if (!res.body) return await res.text()
        return await readHtmlStreaming(res.body, (thumb) => {
          if (earlyThumbSent) return
          earlyThumbSent = true
          // thumb 原样发(可能是协议相对地址 //ehgt.org/...,前端自己补 https)
          try {
            if (event.sender && !(event.sender.isDestroyed && event.sender.isDestroyed())) {
              event.sender.send('eh-early-thumb', { pageUrl: url, thumb })
            }
          } catch (e) { /* 窗口已关:不影响正文返回 */ }
        })
      } finally {
        clearTimeout(timer)
        untrackAbort(ac)
      }
    }
    let result = ''
    let lastErr = null
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        result = await fetchOnce()
        if (result) break
        lastErr = new Error('Empty response, maybe the cookie is expired')
      } catch (e) {
        lastErr = e
        // ★ 主动取消(get-ex-webpage 被 cancel-ex-webpage abort)必须立刻结束:
        //   以前这里不区分错误类型,AbortError 也被当成「网络抖动」→ 400ms 后再发一次,
        //   于是「切书时已经断掉的请求」会换一条新连接继续跑到 15 秒超时 ——
        //   用户点的另一本明明已经切换,后台仍在为上一本耗带宽/占代理。
        //   判断口径与下面 catch 里的一致(AbortError 或 message 含 aborted)。
        if (e && (e.name === 'AbortError' || /aborted/i.test(String(e.message || '')))) throw e
        // 第一次失败且是网络类错误(超时/被重置/异常):稍等再试一次
        if (attempt === 0) await new Promise(r => setTimeout(r, 400))
      }
    }
    if (!result) throw (lastErr || new Error('Empty response'))
    // ③ 成功才写缓存(失败不缓存:用户重试要能真的重试)
    exWebpageCachePut(cacheKey, result)
    return result
  } catch (e) {
    // ★ 主动取消不算错误:切书时旧请求被 abort 是正常行为,不该刷日志、
    //   也不该记进「最近一次失败原因」(否则用户会看到莫名其妙的上一次错误)。
    const aborted = e && (e.name === 'AbortError' || /aborted/i.test(String(e.message || '')))
    if (!aborted) {
      // 不弹系统提示:在线列表/预览拉不到时由调用方按「有没有已显示内容」决定要不要打扰用户,
      // 这里每条失败都弹一次,就是「EH在线老是弹错误提示」的直接原因。
      console.error('get-ex-webpage failed', e)
      setEhWebpageError(url, e)
    }
    return null
  }
  })()
  exWebpageInflight.set(inflightKey, task)
  try {
    return await task
  } finally {
    // ④ 无论成败都要摘掉 inflight,否则后续请求会永远拿到一个旧 Promise
    exWebpageInflight.delete(inflightKey)
  }
})

// 最近一次 get-ex-webpage 的失败原因(供前端在拿到 null 之后问「为什么」并给出可读提示)。
// 没有失败过就回 null;同一次失败可以被多次读取。
// 通用「表单提交」通道:给站点自己的弹窗表单用(目前只有绅士漫画的「加入書架」)。
// 前端先用 get-ex-webpage 取弹窗页、把 form 的 action/method/字段原样解析出来,再交给这里提交 ——
// 这样站点改字段也不用改主进程代码,也不用手写猜测的接口地址。
ipcMain.handle('post-ex-form', async (event, arg) => {
  const { url, method, fields, cookie, referer } = arg || {}
  try {
    if (!url) return null
    const agent = setting.proxy ? ehLogin.agentFor(setting.proxy) : undefined
    const m = String(method || 'POST').toUpperCase()
    const headers = {
      // 与 get-ex-webpage 同一套浏览器头(Accept/Accept-Language;UA 见 EH_PAGE_HEADERS):
      // 少了 UA 的话 node-fetch 会自报 "node-fetch/1.0",站点直接当爬虫拦。
      ...EH_PAGE_HEADERS,
      // 表单提交的来源页由调用方给(弹窗页地址);没给就用站点根
      Referer: referer || refererOf(url),
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest'
    }
    if (cookie) headers.Cookie = cookie
    const body = new URLSearchParams(fields || {}).toString()
    const opt = { method: m, headers, agent, redirect: 'follow' }
    let target = url
    if (m === 'GET') {
      if (body) target = url + (url.includes('?') ? '&' : '?') + body
    } else {
      opt.body = body
    }
    const res = await fetch(target, opt)
    return await res.text()
  } catch (e) {
    console.error('post-ex-form failed', e)
    setEhWebpageError(url, e)
    return null
  }
})

ipcMain.handle('eh-webpage-last-error', async () => ({ ok: !!lastEhWebpageError, ...(lastEhWebpageError || {}) }))

// ============================================================================
// eh-image-probe:如实回答「这张图现在到底能不能取到,不能的话是为什么」
//
// 为什么需要它(用户反馈:「预览图经常加载失败,但点一下重新加载又瞬间出图」):
//   · 渲染进程里只有 Image() 的 onerror,拿到的是一个没有任何信息的 Event,
//     根本分不清「403 / 509 限流 / 代理断流 / 慢节点还没传完」;
//   · 于是前端只能靠计时器猜:以前 ehSprite.js 里有个 10 秒看门狗,
//     实测 H@H 直连传完一张 210KB 的雪碧图要 30 秒 → 被看门狗中途掐断、清格子标失败,
//     用户点 ↻ 时磁盘缓存已经写好 → 「瞬间出图」。这就是那条用户反馈的根因。
//
// 现在:失败与否**只看真实结果**。本通道走的是和 emm-eh:// 完全一样的取图链路
// (内存缓存 → 磁盘缓存 → 限流熔断 → 并发槽 → 换 H@H 节点 → 魔数嗅探),
// 只把「结论」告诉前端:能不能出图、HTTP 状态码多少、失败原因是什么。
// 没有任何超时判死:慢就等着,等到的结果就是真结果。
// ============================================================================
ipcMain.handle('eh-image-probe', async (event, payload) => {
  const raw = String((payload && payload.url) || '').trim()
  const pageRef = String((payload && payload.referer) || '') || 'https://e-hentai.org/'
  if (!raw) return { ok: false, status: 0, error: 'empty-url' }
  if (!/^https?:\/\//i.test(raw)) return { ok: false, status: 0, error: 'not-http' }
  if (!EH_IMG_HOST_RE.test(raw) && !WNACG_IMG_HOST_RE.test(raw)) {
    return { ok: false, status: 0, error: 'host-not-allowed' }
  }
  // 缓存命中就是「一定能出图」,直接答,不打上游
  const cachedMem = ehImgCacheGet(raw)
  if (cachedMem) return { ok: true, status: 200, cache: 'mem' }
  try {
    const diskHit = await ehImgDiskGet(raw)
    if (diskHit) {
      ehImgCachePut(raw, diskHit.buffer, diskHit.type)
      return { ok: true, status: 200, cache: 'disk' }
    }
  } catch (e) { /* 读盘失败就继续探网络,不算失败 */ }

  // 熔断冷却中:这是「现在不行」而不是「这张图坏了」,标 transient 让前端稍后重试
  const cooldownMs = ehRate.cooldownLeftMs()
  if (cooldownMs > 0) {
    return { ok: false, status: 503, error: 'rate-limited', cooldownMs, transient: true }
  }
  try {
    await ehImgAcquire()
  } catch (e) {
    return { ok: false, status: 503, error: String((e && e.code) || 'busy'), transient: true }
  }
  let released = false
  const release = () => { if (!released) { released = true; try { ehImgRelease() } catch (e) { /* 忽略 */ } } }
  const isHathNode = ehLogin.isEhImageHost(raw)
  let lastStatus = 0
  let lastError = ''
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      let target = raw
      if (attempt >= 1 && isHathNode) {
        try {
          const fresh = await ehLogin.resolvePageImageInfo(pageRef, {
            proxy: setting.proxy, cookie: ehCookieHeader(), reloadKey: '', totalTimeout: 30000
          })
          if (fresh && fresh.url && fresh.url !== raw) target = fresh.url
        } catch (e) { /* 换不到节点就继续用原地址 */ }
      }
      let r = null
      try {
        await ehRate.takeToken()
        r = await ehLogin.request(target, {
          proxy: setting.proxy, raw: true, stream: true,
          referer: pageRef, timeout: 15000, totalTimeout: 75000, retries: 1
        })
      } catch (e) {
        lastStatus = Number((e && (e.status || e.statusCode)) || 0)
        lastError = String((e && (e.code || e.message)) || e || 'request-failed')
        // 网络层全挂 / 没有状态码:到此为止,如实上报
        if (!lastStatus) break
        if (isHathNode && attempt === 0 && (lastStatus === 403 || lastStatus === 429 || lastStatus === 509)) continue
        break
      }
      const st = Number((r && r.status) || 0)
      if (st !== 200) {
        try { if (r && r.stream && r.stream.resume) r.stream.resume() } catch (e) { /* 忽略 */ }
        lastStatus = st
        lastError = 'upstream ' + (st || 'error')
        if (isHathNode && attempt === 0 && (st === 403 || st === 429 || st === 509)) continue
        break
      }
      try {
        const sniffed = await sniffUpstreamHead(r.stream)
        let stream = sniffed.rest || r.stream
        if (!isImageMagic(sniffed.head)) {
          try { stream.resume() } catch (e) { /* 忽略 */ }
          if (isBanPage(sniffed.head)) {
            ehRate.noteBan()
            return { ok: false, status: 503, error: 'banned', cooldownMs: ehRate.cooldownLeftMs(), transient: true }
          }
          lastStatus = 200
          lastError = 'not-image'
          if (isHathNode && attempt === 0) continue
          break
        }
        // ★ 真图:整包收下来并写进和 emm-eh:// 同一份缓存。
        //   为什么不在只读到魔数时就返回 ok —— 那样背景图还会再下载一整遍,
        //   一张雪碧图就是两次上游请求(还有被限流的风险)。
        //   收进来之后,接下来的 background-image 直接命中内存缓存,零额外流量。
        const ctype = String((r.headers && r.headers['content-type']) || 'image/jpeg')
        const buf = await new Promise((resolve, reject) => {
          const parts = []
          let size = 0
          const done = (err) => {
            try { if (stream.destroy) stream.destroy() } catch (e) { /* 忽略 */ }
            if (err) reject(err); else resolve(Buffer.concat(parts))
          }
          stream.on('data', (c) => {
            size += c.length
            if (size > EH_IMG_DISK_MAX_BYTES) { done(new Error('too-large')); return }
            parts.push(c)
          })
          stream.on('end', () => done(null))
          stream.on('error', (e) => done(e))
        })
        try { ehImgCachePut(raw, buf, ctype) } catch (e) { /* 忽略 */ }
        try { await ehImgDiskPut(raw, buf) } catch (e) { /* 忽略 */ }
        ehRate.noteOk()
        return { ok: true, status: 200, cache: 'network' }
      } catch (e) {
        lastStatus = 0
        lastError = String((e && (e.code || e.message)) || 'sniff-failed')
        break
      }
    }
    return { ok: false, status: lastStatus, error: lastError || 'probe-failed' }
  } catch (e) {
    return { ok: false, status: 0, error: String((e && (e.code || e.message)) || e) }
  } finally {
    release()
  }
})
// 元数据库初始化失败原因(数据目录不可达)。前端设置界面据此提示用户换目录。
ipcMain.handle('metadata-init-error', async () => ({
  ok: !metadataInitError,
  error: metadataInitError || '',
  metadataPath: String(metadataSqliteFile || '')
}))

ipcMain.handle('post-data-ex', async (event, { url, data }) => {
  if (setting.proxy) {
    return await fetch(url, {
      method: 'POST',
      body: JSON.stringify(data),
      headers: {
        'Content-Type': 'application/json'
      },
      // 同样复用缓存的 agent(别每次 new,见 get-ex-webpage 的注释)
      agent: ehLogin.agentFor(setting.proxy)
    })
    .then(res => res.text())
    .catch(e => {
      console.error('post-data-ex failed', e)
    })
  } else {
    return await fetch(url, {
      method: 'POST',
      body: JSON.stringify(data),
      headers: {
        'Content-Type': 'application/json'
      }
    })
    .then(res => res.text())
    .catch(e => {
      sendMessageToWebContents(`获取 Ex 数据失败:${e}`)
    })
  }
})

// ---------- EH 登录(设置 → 常用 → EH设置)----------
// 三条路(与 JHenTai 的 LoginType { password, cookie, web } 一一对应):
//   ① 账号密码登录(eh-password-login):纯 HTTP POST 到论坛登录表单,桌面版与网页版都能用
//      (逻辑在 modules/ehLogin.js,可离线单测);
//   ② Cookie 登录(eh-cookie-login):手填/粘贴后线上验证或直接保存;
//   ③ 打开登录窗口(eh-login,仅桌面版)—— **现在默认借系统里的真浏览器**(modules/browserLogin.js)。
//      拿到 ipb_member_id + ipb_pass_hash 后再用 HTTP 补 igneous / star,最后用论坛 showuser 页取用户名,
//      连同四项 Cookie 一起回给前端写进设置。
//
// ★★ 为什么③不再用 Electron 的 BrowserWindow(2026-11 实测根因,别改回去)★★
//   EH 论坛整站挂在 Cloudflare 托管挑战后面,而 Electron 26 带的是 Chromium 116。
//   CF 对「过期内核 + 半自动指纹」会无限重发挑战:同一个代理、同一台机器上实测,
//   Electron 窗口 120 秒里 did-navigate 刷了 6~7 次,永远停在「正在进行安全验证」;
//   还给它 setUserAgent 成 Chrome/120 更糟 —— UA 说 120、navigator.userAgentData 说 116,
//   自相矛盾等于主动自曝。同一时刻用系统里装的 Chrome 打开同一个 URL,首次加载就出登录表单。
//   JHenTai 在 Windows 上走 desktop_webview_window(系统 WebView2,常青 Chromium),
//   所以它一直能登 —— 这就是「同一个网络里 JHenTai 能登、这里卡在验证界面」的全部原因。
//   现在的做法与 JHenTai 相同:不自己造浏览器,借系统里的真浏览器登录,再用 CDP 把 Cookie 取回来。
const EH_LOGIN_PARTITION = 'persist:eh-login'
// 紳士漫畫登录窗口的独立分区(与 EH 分开,互不影响)
const WNACG_LOGIN_PARTITION = 'persist:wnacg-login'
const EH_LOGIN_URL = ehLogin.EH_BASES.forum + '/index.php?act=Login&CODE=00'
const EH_EX_URL = ehLogin.EH_BASES.ex + '/'
let ehLoginInFlight = false

// 纯 HTTP 请求(modules/ehLogin.js)用的 User-Agent。
// 注意:它**只**用于不走浏览器的请求。以前这里还拿去 setUserAgent 登录窗口,那是错的 ——
//   UA 说 Chrome/120 而内核是 Chromium 116(navigator.userAgentData 会诚实报 116),
//   Cloudflare 一眼就能看出是伪装的自动化流量,挑战于是无限重发。
//   现在登录窗口直接借系统里的真浏览器(modules/browserLogin.js),不再需要伪造 UA。
const EMU_BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'

// 系统里可用于过 Cloudflare 挑战的真浏览器(Chrome / Edge / Brave / Chromium / Vivaldi)。
// 登录窗口优先用它;一个都没有时才回退到 Electron 自带窗口(那条路大概率过不去,但至少能用)。
const browserLogin = require('./modules/browserLogin.js')

// 登录窗口分区的 Cookie 全量(短命窗口,分区里只有我们自己的 Cookie)
const ehCookieMapOf = async (ses) => {
  const map = {}
  try {
    for (const c of await ses.cookies.get({})) map[c.name] = c.value
  } catch (e) { /* 分区还没建立等:当作没有 */ }
  return map
}

// 账号密码登录:桌面版与网页版都用这一条(不需要 Electron,所以放在 WEB_MODE 判断之外)
// ============================================================================
// EH 登录 —— 三种方式,与 JHenTai-8.0.16-334 的 LoginPageLogic 一一对应
//   (lib/src/pages/setting/account/login/login_page_state.dart: enum LoginType { password, cookie, web })
//
//   ① password : eh-password-login  —— 纯 HTTP POST 论坛登录表单,不经过浏览器
//   ② cookie   : eh-cookie-login    —— 手填/粘贴 Cookie 后验证(normal / skip 两种)
//   ③ web      : eh-login           —— 真浏览器窗口登录,读 document.cookie
//
// JHenTai 的 Cookie 登录有三个「验证方式」子模式:
//   normal  → _handleCookieLoginNormal     : 请求首页拿 sk,再 requestForum 验证身份
//   webview → _handleCookieLoginViaWebview : 开窗口注入 cookie 验证(仅验证,不填表)
//   skip    → _handleCookieLoginWithoutVerification : 直接存,不验证
// 这里 normal / skip 走 IPC,webview 复用 ③ 的窗口逻辑。
// ============================================================================
ipcMain.handle('eh-password-login', async (event, arg) => {
  const { username, password } = arg || {}
  try {
    const res = await ehLogin.passwordLogin({ username, password, proxy: setting.proxy })
    if (!res.ok) return res
    const user = await ehLogin.fetchUserName(res.cookies.ipb_member_id, res.cookies, { proxy: setting.proxy })
    return { ok: true, cookies: res.cookies, user }
  } catch (e) {
    console.error(e)
    return { ok: false, error: 'network', detail: String((e && e.message) || e) }
  }
})

// ② Cookie 登录(对应 JHenTai 的 _handleCookieLoginNormal / _handleCookieLoginWithoutVerification)
//   verify=true  : normal —— 先请求首页(拿 sk / 让站点建立会话),再拉 showuser 验证;
//                  验证不过就明确回 invalidCookie,而不是假装成功。
//   verify=false : skip   —— 直接落库,不做任何网络请求。
// igneous 只接受非 ''/null/mystery/deleted 的值(JHenTai 同口径),否则按「没有 EX 权限」处理。
ipcMain.handle('eh-cookie-login', async (event, arg) => {
  const ipbMemberId = String((arg && arg.ipbMemberId) || '').trim()
  const ipbPassHash = String((arg && arg.ipbPassHash) || '').trim()
  const rawIgneous = String((arg && arg.igneous) || '').trim()
  const verify = !(arg && arg.verify === false)
  if (!ipbMemberId || !ipbPassHash) return { ok: false, error: 'emptyInput' }
  // JHenTai: igneous 为空 / null / mystery / deleted 都算「没有」
  const igneousUsable = !!rawIgneous && rawIgneous !== 'null' && rawIgneous !== 'mystery' && rawIgneous !== 'deleted'
  const cookies = {
    ipb_member_id: ipbMemberId,
    ipb_pass_hash: ipbPassHash,
    igneous: igneousUsable ? rawIgneous : '',
    star: String((arg && arg.star) || '').trim()
  }
  if (!verify) {
    // skip:不验证,直接把用户填的当登录态
    return { ok: true, cookies, user: '', useExSite: igneousUsable, skipped: true }
  }
  try {
    // 先请求首页:JHenTai 的 _handleCookieLoginNormal 也是先 requestHomePage() 拿 sk
    try {
      await ehLogin.request(ehLogin.EH_BASES.ehome, { cookie: ehLogin.cookieHeaderOf(cookies), proxy: setting.proxy, timeout: 20000, retries: 1 })
    } catch (e) { /* 首页失败不致命:下面 showuser 才是判定依据 */ }
    const user = await ehLogin.fetchUserName(ipbMemberId, cookies, { proxy: setting.proxy })
    if (!user) {
      // showuser 拿不到用户名 = cookie 无效(站点会把游客也渲染出来,所以空值就是失败)
      return { ok: false, error: 'invalidCookie', detail: 'showuser empty' }
    }
    // 如果没填 igneous,顺手让站点下发一次(与 fetchExtraCookies 同口径)
    if (!igneousUsable) {
      try {
        const extra = await ehLogin.fetchExtraCookies(cookies, { proxy: setting.proxy })
        for (const k of ['igneous', 'star']) {
          if (extra && extra[k] && extra[k] !== 'mystery' && extra[k] !== 'deleted') cookies[k] = extra[k]
        }
      } catch (e) { /* 取不到 igneous 不影响 EH 侧登录 */ }
    }
    return { ok: true, cookies, user, useExSite: !!cookies.igneous }
  } catch (e) {
    return { ok: false, error: 'network', detail: String((e && e.message) || e) }
  }
})

// 详情页「预览」:只读地取这本书的前 N 张图,**不占用阅读器的 viewerSession**。
//  - folder:直接 glob(便宜)
//  - 压缩包:先用 7z 只列条目名,再**只解压前 N 张**(绝不为一个预览条解压整包)
//  - epub / txt:没有图片页 → 明确告诉前端不支持
// 压缩包名字列表缓存:同一本书连续翻页时不用每次重新 `7z l`
// (页数不再截断:前端的「加载更多」可以一直翻到最后一页,只是每次只解一小批)
const previewArchiveCache = new Map()

// ---------- 预览图 GIF 首帧(静态 JPEG 缓存) ----------
// 为什么要有:详情页预览条把 GIF 原图直出,一进去几十个 GIF 同时动 —— 又卡又晃眼。
// 前端约定「本批 GIF 超过 5 张就只放静帧」,所以主进程必须给得出「同一张图的静态首帧路径」。
// 实现要点:
//   · sharp(src) 默认只解第一帧(没开 animated),.jpeg() 出来的就是首帧静态图;
//   · 缓存键 = (绝对路径 + 大小 + mtime) 的 md5,文件 gifprev_<hash>.jpg 落在 viewcache 目录,
//     图没变过就一直是命中缓存(第二次打开预览只是多读一个小 JPEG);
//   · 并发 4、整批预算 3 秒:超时先返回(剩下的留空)。
//     预算从 1.5s 提到 3s 是因为现在改成「按需单独取」(preview-thumbs),预览首屏不再等它,
//     多给点时间能把更多 GIF 一次算完(第二次打开直接命中缓存)。
const GIF_PREVIEW_CONCURRENCY = 4
const GIF_THUMBS_BUDGET_MS = 3000
const GIF_PREVIEW_QUALITY = 78
const gifPreviewCache = new Map() // key -> 绝对路径

// 缓存目录:用「当前活动库」的 viewcache(LIBRARY_VIEWCACHE_DIR 是实时值;
// 模块里的 VIEWCACHE_PATH 只是启动那一刻的快照,切库后不会跟着变)
const gifPreviewDir = () => LIBRARY_VIEWCACHE_DIR || VIEWCACHE_PATH || STORE_PATH

// 生成(或复用)一张 GIF 的首帧 JPEG;任何失败都返回 ''(调用方据此退回原图)
const gifStillFrame = async (src) => {
  let st = null
  try { st = await fs.promises.stat(src) } catch (e) { return '' }
  if (!st || !st.isFile() || !st.size) return ''
  const key = createHash('md5').update(String(src) + '|' + st.size + '|' + Math.round(st.mtimeMs || 0)).digest('hex')
  const hit = gifPreviewCache.get(key)
  if (hit && fs.existsSync(hit)) return hit
  const dir = gifPreviewDir()
  const out = path.join(dir, 'gifprev_' + key + '.jpg')
  try {
    if (fs.existsSync(out) && fs.statSync(out).size > 0) {
      gifPreviewCache.set(key, out)
      return out
    }
    fs.mkdirSync(dir, { recursive: true })
    // 只解第一帧:sharp 的 animated 默认是 false,这里显式写出来避免以后被改默认值坑到
    await sharp(src, { animated: false }).jpeg({ quality: GIF_PREVIEW_QUALITY }).toFile(out)
    if (fs.existsSync(out) && fs.statSync(out).size > 0) {
      gifPreviewCache.set(key, out)
      return out
    }
    return ''
  } catch (e) {
    // 半截文件会变成「下次打开又命中一个坏缓存」,失败就删掉
    try { fs.rmSync(out, { force: true }) } catch (e2) { /* 忽略 */ }
    return ''
  }
}

// ---------- 预览用「小图」:把原图压成长边 ≤480px 的 JPEG ----------
// 为什么必须做:预览格显示宽度只有 ~160px(放大后),但以前直接把**原图路径**交给渲染端 ——
//   一张 4000×6000 的 JPEG 解码后约 72MB 内存,一屏几十格就是几个 GB 的解码量,
//   渲染主线程被占满 → 用户看到的「图越大加载越卡,连点别的地方也卡」。
// 现在:主进程用 sharp 压到长边 480px(q78),按 (路径+大小+mtime) 缓存到 viewcache,
//   同一个文件第二次打开直接命中缓存,只读一张几十 KB 的小 JPEG。
//   · .rotate():按 EXIF 方向摆正(<img> 会自动转,sharp 不会,不转的话缩略图方向会反)
//   · animated:false:GIF 只取首帧(动图由前端在悬停时单独换回原图)
//   · withoutEnlargement:本来就小的图不放大,避免糊
const PREVIEW_THUMB_MAX = 480
const PREVIEW_THUMB_QUALITY = 78
const PREVIEW_THUMB_CONCURRENCY = 8
// 一批预览最多等这么久:超时先用已有的(缺的退回原图),别让首屏干等
const PREVIEW_THUMB_BUDGET_MS = 1500
const previewThumbCache = new Map() // key -> 绝对路径

const previewThumbImage = async (src) => {
  let st = null
  try { st = await fs.promises.stat(src) } catch (e) { return '' }
  if (!st || !st.isFile() || !st.size) return ''
  const key = createHash('md5').update(String(src) + '|' + st.size + '|' + Math.round(st.mtimeMs || 0)).digest('hex')
  const hit = previewThumbCache.get(key)
  if (hit && fs.existsSync(hit)) return hit
  const dir = gifPreviewDir()
  const out = path.join(dir, 'pvthumb_' + key + '.jpg')
  try {
    if (fs.existsSync(out) && fs.statSync(out).size > 0) {
      previewThumbCache.set(key, out)
      return out
    }
    fs.mkdirSync(dir, { recursive: true })
    await sharp(src, { animated: false })
      .rotate()
      .resize({ width: PREVIEW_THUMB_MAX, height: PREVIEW_THUMB_MAX, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: PREVIEW_THUMB_QUALITY })
      .toFile(out)
    if (fs.existsSync(out) && fs.statSync(out).size > 0) {
      previewThumbCache.set(key, out)
      return out
    }
    return ''
  } catch (e) {
    // 半截文件会让下次「命中坏缓存」,失败就删掉
    try { fs.rmSync(out, { force: true }) } catch (e2) { /* 忽略 */ }
    return ''
  }
}

// 给一批预览文件算「小图」:与 files 等长同序,失败/超时 → ''(调用方退回原图)
const buildBatchPreviewThumbs = async (files) => {
  const list = Array.isArray(files) ? files : []
  const thumbs = list.map(() => '')
  if (!list.length) return thumbs
  let stopped = false
  const jobs = runConcurrent(list.map((_, i) => i), PREVIEW_THUMB_CONCURRENCY, async (i) => {
    if (stopped) return
    thumbs[i] = await previewThumbImage(list[i])
  }).catch(() => { /* 单张失败已在 previewThumbImage 吃掉 */ })
  const budget = new Promise((resolve) => setTimeout(resolve, PREVIEW_THUMB_BUDGET_MS))
  await Promise.race([jobs, budget])
  stopped = true
  // 复制一份:超时后才完成的会在后台继续写 thumbs,不影响已返回的这份
  return thumbs.slice()
}

// 给一批预览文件算 thumbs:返回与 files **等长、同序**的数组,非 GIF / 失败 / 超时 → ''
// ⚠ 现在只给 `preview-thumbs`(按需单独取)用 —— 不再挂在 book-preview-images 上,
//   否则每批预览都要同步等首帧(预算 1.5s),首屏就被拖慢了。
const buildPreviewThumbs = async (files) => {
  const list = Array.isArray(files) ? files : []
  const thumbs = list.map(() => '')
  const targets = []
  for (let i = 0; i < list.length; i++) {
    if (/\.gif$/i.test(String(list[i] || ''))) targets.push(i)
  }
  if (!targets.length) return thumbs
  let stopped = false
  const jobs = runConcurrent(targets, GIF_PREVIEW_CONCURRENCY, async (i) => {
    if (stopped) return
    thumbs[i] = await gifStillFrame(list[i])
  }).catch(() => { /* 单张失败已在 gifStillFrame 里吃掉 */ })
  // 硬预算:到点就先把这一批返回(后面的任务自己会看到 stopped 直接跳过)
  const budget = new Promise((resolve) => setTimeout(resolve, GIF_THUMBS_BUDGET_MS))
  await Promise.race([jobs, budget])
  stopped = true
  // 复制一份:超时之后才完成的那几张会继续写 thumbs(不影响已经返回的这份)
  return thumbs.slice()
}

// 按需取「GIF 首帧」:前端拿到 book-preview-images 的 files 后,只把 .gif 的那些路径发过来。
// 与 book-preview-images 解耦的原因:预览首屏不该为「有没有 GIF」付 1.5 秒(用户报的首屏变慢)。
// 按批补「预览小图」:前端拿到预览路径后单独调它,不阻塞批次返回。
// 与 preview-thumbs(GIF 首帧)的区别:这里接受**任意图片**,统一压成长边 ≤480px 的 JPEG。
const buildBatchPreviewThumbsSafe = async (files) => {
  const list = Array.isArray(files) ? files : []
  const thumbs = list.map(() => '')
  if (!list.length) return thumbs
  let stopped = false
  const jobs = runConcurrent(list.map((_, i) => i), PREVIEW_THUMB_CONCURRENCY, async (i) => {
    if (stopped) return
    thumbs[i] = await previewThumbImage(list[i])
  }).catch(() => { /* 单张失败已在 previewThumbImage 里吃掉 */ })
  const budget = new Promise((resolve) => setTimeout(resolve, 4000))
  await Promise.race([jobs, budget])
  stopped = true
  return thumbs.slice()
}
ipcMain.handle('preview-thumbs-batch', async (event, paths) => {
  const list = Array.isArray(paths) ? paths : []
  if (!list.length) return { ok: true, thumbs: [] }
  const safe = list.map(p => {
    const s = String(p || '')
    return (s && path.isAbsolute(s)) ? s : ''
  })
  try {
    const thumbs = await buildBatchPreviewThumbsSafe(safe)
    return { ok: true, thumbs }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), thumbs: [] }
  }
})
ipcMain.handle('preview-thumbs', async (event, paths) => {
  const list = Array.isArray(paths) ? paths : []
  if (!list.length) return { ok: true, thumbs: [] }
  // 只处理绝对路径 + .gif(前端本来只传 GIF;这里再挡一道,避免被当成任意文件读取入口)
  const safe = list.map(p => {
    const s = String(p || '')
    return (s && path.isAbsolute(s) && /\.gif$/i.test(s)) ? s : ''
  })
  try {
    const thumbs = await buildPreviewThumbs(safe)
    return { ok: true, thumbs }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), thumbs: safe.map(() => '') }
  }
})

ipcMain.handle('book-preview-images', async (event, book) => {
  // 两种用法:
  //   · 分批(详细界面/侧栏):传 start + count,每次只解压/取这一批,前端取到就显示 ——
  //     以前 limit:0 会把压缩包前 60 页一次解完才返回,表现就是「卡半天然后突然全部冒出来」;
  //   · 老用法(limit):不传 count 时保持原行为。
  const LIMIT = Number(book && book.limit) >= 0 ? Number(book.limit) : 12
  const batchMode = !!(book && book.count !== undefined && book.count !== null)
  const start = Math.max(0, Number(book && book.start) || 0)
  const count = batchMode
    ? Math.max(1, Math.min(Number(book.count) || 12, 24))
    : (LIMIT === 0 ? 60 : LIMIT)
  try {
    const { filepath, type } = book || {}
    if (!filepath || !type) return { ok: false, error: 'no-filepath' }
    if (type === 'epub' || type === 'novel') return { ok: false, error: 'text-only' }
    if (type === 'folder') {
      const list = await getImageListByBook(filepath, type)
      const files = list.slice(start, start + count).map(it => it.absolutePath).filter(Boolean)
      // ★ 这里**不再等小图**:以前在这一批里同步压图,导致每批要等 1.5s 才返回,
      //   界面表现就是「先冒出几排、停一下、再冒出几排」。
      //   现在批次只回文件路径(很快就返回,预览快速铺开),
      //   小图由前端拿完路径后调 preview-thumbs-batch 在后台补,到了再淡入。
      return { ok: true, total: list.length, rawTotal: list.length, start, files, thumbs: [] }
    }
    // 压缩包:名字列表按「路径 + 修改时间」缓存,每次只解压要的这一批
    let mtime = 0
    try { mtime = fs.statSync(filepath).mtimeMs } catch (e) { /* 读不到就按 0 */ }
    const key = filepath + '|' + mtime
    let entry = previewArchiveCache.get(key)
    if (!entry) {
      const names = await listArchiveImages(filepath)
      if (!names.length) return { ok: false, error: 'no-image' }
      entry = { names, rawTotal: names.length, dir: path.join(VIEWER_PATH, 'preview-' + nanoid(8)) }
      fs.mkdirSync(entry.dir, { recursive: true })
      previewArchiveCache.set(key, entry)
      // 只留最近 6 本,避免常驻内存
      if (previewArchiveCache.size > 6) previewArchiveCache.delete(previewArchiveCache.keys().next().value)
    }
    const pick = entry.names.slice(start, start + count)
    if (!pick.length) return { ok: true, total: entry.names.length, rawTotal: entry.rawTotal, start, files: [], thumbs: [] }
    // 已经解压过的页不再重解(重新打开预览时省一大截时间)
    const missing = pick.filter(n => !fs.existsSync(path.join(entry.dir, n)))
    if (missing.length) await extractArchiveFiles(filepath, missing, entry.dir)
    const files = pick.map(n => path.join(entry.dir, n)).filter(f => fs.existsSync(f))
    // 同文件夹书:批次只回路径,小图由前端后台补(见上面的注释)
    return {
      ok: true,
      total: entry.names.length,
      rawTotal: entry.rawTotal,
      start,
      files,
      thumbs: []
    }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
})

// ---------- 标签翻译词库(EhTagTranslation) ----------
// JHenTai 的「标签翻译」用的就是这份词库;以前这里是渲染进程直接 fetch GitHub,
// 在 NAS / 国内网络下经常拿不到(拿不到就永远显示原始英文标签)。现在改由主进程下载:
//   · 跟着「设置 → 代理」走;· 缓存到数据目录,只 7 天更新一次;· 失败时回退旧缓存。
const TAG_TRANSLATION_URL = 'https://github.com/EhTagTranslation/Database/releases/latest/download/db.text.json'
const TAG_TRANSLATION_TTL = 7 * 24 * 3600 * 1000
let tagTranslationMemory = null

const requestFollowRedirect = async (url, opts, depth = 0) => {
  const res = await ehLogin.request(url, opts)
  const loc = res && res.headers && res.headers.location
  if (res && [301, 302, 303, 307, 308].includes(res.status) && loc && depth < 5) {
    return requestFollowRedirect(new URL(loc, url).toString(), opts, depth + 1)
  }
  return res
}

const normalizeTagTranslationDb = (raw) => {
  const list = Array.isArray(raw) ? raw : ((raw && raw.data) || [])
  const out = {}
  for (const ns of list) {
    if (!ns || !ns.namespace) continue
    const rec = {}
    if (ns.frontMatters && ns.frontMatters.name) rec._name = ns.frontMatters.name
    const items = ns.data || {}
    for (const key of Object.keys(items)) {
      const v = items[key] || {}
      rec[key] = { name: v.name || '', intro: v.intro || '' }
    }
    out[ns.namespace] = rec
  }
  return out
}

ipcMain.handle('load-tag-translation', async (event, opts) => {
  const force = !!(opts && opts.force)
  const cacheFile = path.join(STORE_PATH, 'tag-translation.json')
  let cached = tagTranslationMemory
  if (!cached) {
    try {
      const j = JSON.parse(fs.readFileSync(cacheFile, 'utf-8'))
      if (j && j.data) cached = j
    } catch (e) { /* 没有缓存 */ }
  }
  if (cached && !force && (Date.now() - (cached.updatedAt || 0) < TAG_TRANSLATION_TTL)) {
    return { ok: true, cached: true, updatedAt: cached.updatedAt || 0, data: cached.data }
  }
  try {
    const res = await requestFollowRedirect(TAG_TRANSLATION_URL, { proxy: setting.proxy, raw: true, timeout: 180000 })
    if (!res || res.status !== 200 || !res.buffer || !res.buffer.length) throw new Error('http ' + (res && res.status))
    const data = normalizeTagTranslationDb(JSON.parse(res.buffer.toString('utf-8')))
    if (!Object.keys(data).length) throw new Error('empty')
    const payload = { updatedAt: Date.now(), data }
    tagTranslationMemory = payload
    try { fs.writeFileSync(cacheFile, JSON.stringify(payload)) } catch (e) { /* 只放内存也行 */ }
    console.log('[tag-translation] 词库已更新:' + Object.keys(data).length + ' 个类别')
    return { ok: true, cached: false, updatedAt: payload.updatedAt, data }
  } catch (e) {
    if (cached) return { ok: true, cached: true, updatedAt: cached.updatedAt || 0, data: cached.data, error: String((e && e.message) || e) }
    return { ok: false, error: String((e && e.message) || e) }
  }
})

// 在线阅读:解析 EH 画廊各页的真实图片地址(交给内置 ComicRead 显示)。桌面版与网页版都注册。
ipcMain.handle('eh-gallery-pages', async (event, arg) => {
  const { url, limit } = arg || {}
  try {
    return await ehLogin.galleryPageImages({
      url,
      proxy: setting.proxy,
      cookie: ehCookieHeader(),
      limit: Math.max(1, Math.min(Number(limit) || 40, 200))
    })
  } catch (e) {
    console.error(e)
    return { ok: false, error: 'network', detail: String((e && e.message) || e), images: [], items: [], total: 0 }
  }
})

// 在线阅读用:①先把页链接收齐(快,几次请求就有总数)②再逐页解析图片地址。
// 拆成两条是为了「点开就进阅读器」—— 界面先按总数摆好占位,哪一页解析好就填哪一页
// (JHenTai 阅读器就是这么做的:进页面立刻可见,每页各自显示解析/加载状态)。
//
// ★ 首屏不再等全量 sweep:arg.quick=true 时只抓**详情页一次**(拿前 20 条内联页链接 + 真实总页数)
//   就立刻返回。实测 977 页的画廊全量 sweep 要 56 次请求 / 7 秒,而详情页一次请求里就有前 20 条 —— 
//   用户从第 1 页开始读,这 20 条足够开画;剩下的用同一个 handler(quick=false)在后台补全。
ipcMain.handle('eh-gallery-page-links', async (event, arg) => {
  const { url, limit = 3000, quick = false, maxPages = 200 } = arg || {}
  if (!url) return { ok: false, error: 'noUrl', links: [] }
  const cookie = ehCookieHeader()
  try {
    if (quick) {
      const fast = await ehLogin.fetchDetailInlineLinks(url, { proxy: setting.proxy, cookie })
      const links = (fast && fast.links) || []
      return {
        ok: links.length > 0,
        quick: true,
        links,
        total: Number((fast && fast.total) || 0) || links.length,
        error: links.length ? '' : ((fast && fast.error) || 'noInline')
      }
    }
    const links = await ehLogin.listGalleryPageLinks(url, {
      proxy: setting.proxy,
      cookie,
      limit: Math.max(1, Math.min(Number(limit) || 3000, 5000)),
      maxPages: Math.max(1, Math.min(Number(maxPages) || 200, 500)),
      gate: ehGlobalRequestGuard
    })
    return { ok: links.length > 0, quick: false, links, total: links.length, error: links.length ? '' : 'noPages' }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), links: [] }
  }
})

// 后台增量补全页链接:只抓 [from, to) 这一段(不重头再扫整本)。
// 首屏用 quick 拿到前 20 条之后,剩下的按「窗口」一点点补 —— 千页画廊也不会再出现
// 「打开书先卡 7 秒、几十个请求一次打出去」那种观感。
ipcMain.handle('eh-gallery-page-links-fill', async (event, arg) => {
  const { url, from = 0, to = 0, batch = 8, known = null } = arg || {}
  if (!url) return { ok: false, error: 'noUrl', links: [] }
  try {
    const links = await ehLogin.fetchGalleryPageRange(url, {
      from: Math.max(0, Number(from) || 0),
      to: Math.max(0, Number(to) || 0),
      batch: Math.max(1, Math.min(Number(batch) || 8, 12)),
      // known = 前端已经有的页链接:必须过滤掉,否则补回来的「第 21 条」其实是第 1 条
      known: Array.isArray(known) ? known : null,
      proxy: setting.proxy,
      cookie: ehCookieHeader()
    })
    return { ok: links.length > 0, links, error: links.length ? '' : 'noPages' }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), links: [] }
  }
})

// 解析一页的图片地址。失败时给出 kind 分类(network / limit / other),
// 渲染进程据此决定「值不值得换节点重试」—— 断网时换节点救不了,只是白等。
// 走哪条腿由 ehLogin.request() 按目标域名决定(站点页走代理),这里不重复判断。
ipcMain.handle('eh-page-image', async (event, arg) => {
  const { pageUrl, reloadKey = '' } = arg || {}
  if (!pageUrl) return { ok: false, error: 'noUrl', kind: 'other' }
  try {
    const info = await ehLogin.resolvePageImageInfo(pageUrl, {
      proxy: setting.proxy,
      cookie: ehCookieHeader(),
      reloadKey,
      // 快速失败:旧默认是 20s×3 次(单页最坏 60.9s),阅读器重试链会把它放大成 245s
      timeout: 12000,
      retries: 1
    })
    return {
      ok: !!info.url,
      url: info.url,
      originalUrl: info.originalUrl,
      reloadKey: info.reloadKey,
      error: info.url ? '' : 'noImageUrl',
      kind: info.url ? '' : 'other'
    }
  } catch (e) {
    const msg = String((e && e.message) || e)
    const kind = /timeout|ECONN|socket|TLS|ENOTFOUND|EAI_AGAIN/i.test(msg) ? 'network'
      : /403|429|509|limit|bandwidth/i.test(msg) ? 'limit'
        : 'other'
    return { ok: false, error: msg, kind }
  }
})

// ---------- H@H 归档下载(照 JHenTai 的 EHDownloadHHDialog)----------
// EH 的 archiver.php 会列出 6 种分辨率(各带体积与花费),用户选一个再 POST hathdl_xres。
// 这里分两步:①解析出列表交给界面 ②用户选中后发起下载(服务端会打包,完成后在 H@H 页面下载)。
const parseHhInfo = (html) => {
  // 表格:每个 td 里 p1=分辨率描述+onclick('xres'), p3=体积, p5=花费
  const res = []
  const tdRe = /<td[^>]*>([\s\S]*?)<\/td>/gi
  let m
  while ((m = tdRe.exec(html))) {
    const td = m[1]
    if (!/onclick|archive/i.test(td)) continue
    const desc = (/<p[^>]*>([\s\S]*?)<\/p>/i.exec(td) || [])[1] || ''
    const click = /\(['"]([a-z0-9_]+)['"]\)/i.exec(td)
    const cleanDesc = desc.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
    if (!cleanDesc) continue
    const ps = [...td.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)].map(x => x[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim())
    res.push({
      resolutionDesc: cleanDesc,
      resolution: click ? click[1] : '',
      size: ps[2] || '',
      cost: ps[4] || ''
    })
  }
  // 去掉没有 resolution 的(纯表头)
  const archives = res.filter(a => a.resolution)
  // GP / Credits(照 JHenTai:#db > p:nth-child(4))
  const dbm = /([\d,]+)\s*GP/.exec(html)
  const crm = /([\d,]+)\s*Credits/.exec(html)
  return {
    archives,
    gpCount: dbm ? Number(dbm[1].replace(/,/g, '')) : null,
    creditCount: crm ? Number(crm[1].replace(/,/g, '')) : null
  }
}

ipcMain.handle('eh-hh-info', async (event, arg) => {
  const url = String((arg && arg.url) || '')
  if (!url) return { ok: false, error: 'noUrl' }
  try {
    // ⚠ archiver.php 未登录/会话过期会 302 到登录页:必须跟随重定向,
    //   否则拿到的是空 body(以前这里直接 request,结果解析出 0 个归档)。
    const r = await requestFollowRedirect(url, {
      proxy: setting.proxy, cookie: ehCookieHeader(), timeout: 30000, referer: url
    })
    // 未登录/会话过期:EH 会跳到登录页,页面里是 UserName/PassWord 表单
    const html = r.body || ''
    if (/name=["']PassWord["']/i.test(html) || /bounce_login\.php/i.test(String(r.headers && r.headers.location || ''))) {
      return { ok: false, error: 'needLogin', archives: [], gpCount: null, creditCount: null }
    }
    const info = parseHhInfo(html)
    if (!info.archives.length) {
      // 页面里有归档表但没解析出来 / 或该画廊不支持
      const hasTable = /hathdl_xres|Archive Download|\(['"]res\./i.test(html)
      return { ok: false, error: hasTable ? 'parse' : 'noArchives', ...info }
    }
    return { ok: true, ...info }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
})

ipcMain.handle('eh-hh-download', async (event, arg) => {
  const url = String((arg && arg.url) || '')
  const resolution = String((arg && arg.resolution) || '')
  if (!url || !resolution) return { ok: false, error: 'badArgs' }
  try {
    // 照 JHenTai:POST hathdl_xres 到 archiver 页 → 返回一句结果文案
    const body = 'hathdl_xres=' + encodeURIComponent(resolution)
    const r = await ehLogin.request(url, {
      method: 'POST', form: { hathdl_xres: resolution }, proxy: setting.proxy,
      cookie: ehCookieHeader(), referer: url, timeout: 60000
    })
    const text = ((/<p[^>]*>([\s\S]*?)<\/p>/i.exec(r.body || '') || [])[1] || '')
      .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    void body
    return { ok: r.status >= 200 && r.status < 400, status: r.status, message: text.slice(0, 300) }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
})

// 卡片右下角的「种子」按钮要知道这个画廊有没有种子:只回数量,失败就当没有
ipcMain.handle('eh-torrent-count', async (event, arg) => {
  const gt = ehGidToken((arg && arg.url) || '')
  if (!gt) return { ok: false, count: 0 }
  try {
    const r = await ehLogin.galleryTorrents({ ...gt, site: ehSiteName(), proxy: setting.proxy, cookie: ehCookieHeader() })
    return { ok: true, count: (r.torrents || []).length }
  } catch (e) {
    return { ok: false, count: 0, error: String((e && e.message) || e) }
  }
})

// 收藏夹分类(EH 账号的 10 个收藏夹,带数量)
ipcMain.handle('eh-favorite-categories', async () => {
  try {
    const categories = await ehLogin.favoriteCategories({ site: ehSiteName(), proxy: setting.proxy, cookie: ehCookieHeader() })
    return { ok: true, categories }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), categories: [] }
  }
})

// 加入 / 取消收藏(账号侧,不是本地收藏)
ipcMain.handle('eh-set-favorite', async (event, arg) => {
  const { url, favcat = 0, remove = false, note = '' } = arg || {}
  const gt = ehGidToken(url)
  if (!gt) return { ok: false, error: 'badUrl' }
  try {
    return await ehLogin.setFavorite({
      ...gt, favcat, note, remove,
      site: ehSiteName(), proxy: setting.proxy, cookie: ehCookieHeader()
    })
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
})

// 种子列表
ipcMain.handle('eh-torrents', async (event, arg) => {
  const gt = ehGidToken((arg && arg.url) || '')
  if (!gt) return { ok: false, error: 'badUrl', torrents: [] }
  try {
    return await ehLogin.galleryTorrents({ ...gt, site: ehSiteName(), proxy: setting.proxy, cookie: ehCookieHeader() })
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), torrents: [] }
  }
})

// ---------- 下载:任务记录 + 进度 ----------
// 记录落 <数据目录>/downloads.json(重启后还在);status: downloading/paused/done/failed
const downloadStoreFile = () => path.join(STORE_PATH, 'downloads.json')
const DOWNLOAD_RECORD_LIMIT = 200
const downloadTasks = new Map()
// 画廊判重键:同一本在 e-hentai.org / exhentai.org 两个 host、带不同 token 时 URL 全都不同,
// 只有 gid 是同一本;original(原图/普通图)也不进键 —— 两者目标目录同名,同时写就是重复下载。
const ehGalleryGid = (url) => {
  const m = /\/g\/(\d+)\//.exec(String(url || ''))
  return m ? m[1] : ''
}
// 下载记录的封面:建任务时抓一次存成本地文件(<数据目录>/download-covers/<id>.<ext>),
// 之后界面直接读本地图 —— 不再走代理,代理挂了也不会变破图。
const DOWNLOAD_COVER_DIR = path.join(STORE_PATH, 'download-covers')

// ---------- 下载根目录的解析规则(唯一入口) ----------
// 以前 `path.resolve(相对路径)` 的基准是**进程 cwd** —— 桌面版那就是安装目录(常常不可写 → EPERM),
// Docker 里 cwd 也不是用户以为的地方;而跨端同步来的 POSIX 绝对路径 `/vol1/...` 在 Windows 上
// 还会被静默拼成 `C:\vol1\...`(文件飞到 C 盘根,用户根本找不到)。
// 现在统一三条:
//   ① 本端可识别的绝对路径 → 原样使用;
//   ② 相对路径 → 以**用户数据目录 STORE_PATH** 为基准(稳定、可写、语义就是「用户数据」);
//   ③ 另一端形式的绝对路径(POSIX 的 /vol1/x 在 Windows、Windows 的 C:\x 在 Linux)→ 明确报错,
//      由调用方提示用户重新设置下载目录,绝不静默改写成本地假路径。
const isForeignAbsPath = (p) => {
  const s = String(p == null ? '' : p)
  if (process.platform === 'win32') {
    // `/foo` 在 Windows 上不是本地路径写法的常态(UNC 是 `\\server\share`),按另一端的 POSIX 绝对路径处理
    return /^\/(?!\/)/.test(s)
  }
  return /^[A-Za-z]:[\\/]/.test(s) || /^\\\\/.test(s)
}
// 「child 是否在 base 之下(含等于)」。Windows 上大小写不敏感、分隔符可能混用,统一按 resolve 后的形式比。
const isUnder = (child, base) => {
  if (!child || !base) return false
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p)
  const c = norm(path.resolve(String(child)))
  const b = norm(path.resolve(String(base)))
  if (c === b) return true
  // base 是盘符根(C:\ 或 /)时本身已带分隔符,别再拼一层
  const prefix = b.endsWith(path.sep) ? b : b + path.sep
  return c.startsWith(prefix)
}
// 调用者角色来源:
//   · 桌面版:渲染进程直接 invoke,event 上没有角色字段 → 视为管理员(本地单用户,行为不变);
//   · 网页版:web-server 在 /api/ipc 分发时把会话角色写进 fakeEvent._emmRole(见 web-server.js)。
// 这里只用来「收紧」权限,拿不到角色时绝不收紧,避免把桌面版功能误杀。
const callerRoleOf = (event) => String((event && event._emmRole) || '')
const isRestrictedCaller = (event) => {
  const role = callerRoleOf(event)
  return !!role && role !== 'admin'
}
// 返回 { dir, error }:error === '' 表示成功;'noPath' = 空;'foreignPath' = 另一端的绝对路径;
// 'outsideDownloadPath' = 落在 opts.mustUnder(下载根目录)之外(只读账户专用闸门)
const resolveDownloadRoot = (raw, opts = {}) => {
  const mustUnder = String((opts && opts.mustUnder) || '').trim()
  const check = (dir) => {
    if (mustUnder && dir && !isUnder(dir, mustUnder)) return { dir: '', error: 'outsideDownloadPath' }
    return { dir, error: '' }
  }
  const s = String(raw == null ? '' : raw).trim()
  if (!s) return { dir: '', error: 'noPath' }
  if (isForeignAbsPath(s)) return { dir: '', error: 'foreignPath' }
  if (path.isAbsolute(s)) return check(path.resolve(s))
  return check(path.resolve(STORE_PATH, s))
}
// 下载目录不可用时给前端的「可操作」错误。
// 文案里带「设置 → 下载目录」以及要定位的设置项(settingKey),前端可以直接把它显示出来,
// 并按 action 打开设置面板、跳到 downloadPath 那一项。
// ⚠ 说明:这里不硬写「设置」下的具体分页名(常用/高级/AI功能)—— 设置界面的分页正在被重排,
//   写死了反而会指错地方;准确的分页由前端用 settingKey 去定位。
const downloadRootError = (error) => {
  if (error === 'outsideDownloadPath') {
    // 只读账户越界:这不是「用户没设置」,而是「不允许多账户往别处写」,所以不给「去设置」的动作
    return {
      ok: false,
      error: 'outsideDownloadPath',
      hint: '只读账户只能下载到管理员设置的下载目录。',
    }
  }
  const foreign = error === 'foreignPath'
  return {
    ok: false,
    error: foreign ? 'foreignPath' : 'noPath',
    hint: foreign
      ? '下载目录是另一台设备的路径,本机不存在。请打开「设置 → 下载目录」重新选一个本机目录。'
      : '还没有设置下载目录。请打开「设置 → 下载目录」选一个本机可写的文件夹,再重新下载。',
    action: 'open-setting',
    settingKey: 'downloadPath'
  }
}
// 记录里存的 cover 可能是原始 EH 地址,也可能是网页版的 /api/ex-image?url=... 代理地址
const rawCoverUrl = (c) => {
  const s = String(c || '')
  if (!s) return ''
  if (s.startsWith('/api/ex-image')) {
    const m = /[?&]url=([^&]+)/.exec(s)
    if (m) { try { return decodeURIComponent(m[1]) } catch (e) { return '' } }
    return ''
  }
  return /^https?:\/\//i.test(s) ? s : ''
}
const coverExtOf = (contentType, url) => {
  const ct = String(contentType || '').toLowerCase()
  if (ct.includes('webp')) return 'webp'
  if (ct.includes('png')) return 'png'
  if (ct.includes('gif')) return 'gif'
  if (ct.includes('avif')) return 'avif'
  const m = /\.([a-z0-9]{2,5})(?:\?|$)/i.exec(String(url || ''))
  return m ? m[1].toLowerCase() : 'jpg'
}
// 一页/一张图「是不是真图片」:体积够 + 魔数对。
// ★ 封面链路必须用它:EH 限速时回的是 **200 + 一句纯文本**,H@H 半死时回的是**半张图**。
//   以前只要 2xx 有字节就把两张都当封面写进 download-covers —— 界面上那张「空白封面」
//   其实就是这段纯文本 / 半张图。现在过不了魔数就一律不落盘,让下面回退到「第一页」。
const MIN_COVER_BYTES = 1024
const coverBufferOk = (buf, contentType) => {
  if (!buf || buf.length < MIN_COVER_BYTES) return false
  const ct = String(contentType || '').toLowerCase()
  if (ct.includes('text/') || ct.includes('html') || ct.includes('json')) return false
  try { return isImageMagic(buf) } catch (e) { return false }
}

// 「已完成但没封面」的兜底:直接拿下载目录里的第一页当封面(纯本地,不联网)。
// 用户要求:封面不该依赖代理 —— 漫画都下到本地了,第一页本来就是现成的图。
// ★ 必须跳过「还没下好的页 / 半截文件」:001.jpg 只写了两三 KB 时,以前照样被拿去当封面,
//   界面上就是一块空白(README: 用户报的「下载完成的封面缺失是空白」)。
const firstImageInDir = (dir) => {
  const IMG_RE = /\.(jpe?g|png|webp|gif|bmp|avif|jxl|tiff?)$/i
  try {
    if (!dir) return ''
    const files = fs.readdirSync(dir).filter(f => IMG_RE.test(f)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    for (const f of files) {
      const full = path.join(dir, f)
      try {
        const st = fs.statSync(full)
        // 体积太小 → 半截/空壳;魔数不对 → 错误页被存成了 .jpg。两种都跳过。
        if (st.size < MIN_COVER_BYTES) continue
        const fd = fs.openSync(full, 'r')
        let head = null
        try {
          head = Buffer.alloc(12)
          fs.readSync(fd, head, 0, 12, 0)
        } finally { fs.closeSync(fd) }
        if (!isImageMagic(head)) continue
        return full
      } catch (e) { /* 单张读不了就试下一张 */ }
    }
    return ''
  } catch (e) { return '' }
}

// 数「下载目录里真正算数的页」:序号文件名 + 体积过下限 + 图片魔数对。
// 与 firstImageInDir / ehDownload.pageFileOk 同一套判据 —— 半截文件、错误页都不算。
const countDownloadPages = (dir) => {
  const MIN = 512
  let n = 0
  try {
    if (!dir) return 0
    for (const f of fs.readdirSync(dir)) {
      if (!/^\d+\.[a-z0-9]+$/i.test(f)) continue
      const full = path.join(dir, f)
      try {
        const st = fs.statSync(full)
        if (st.size < MIN) continue
        const fd = fs.openSync(full, 'r')
        let head = null
        try {
          head = Buffer.alloc(12)
          fs.readSync(fd, head, 0, 12, 0)
        } finally { fs.closeSync(fd) }
        if (!isImageMagic(head)) continue
        n += 1
      } catch (e) { /* 单张读不了就不算 */ }
    }
  } catch (e) { return n }
  return n
}

const cacheDownloadCover = async (rec) => {
  try {
    if (!rec || !rec.id) return ''
    const url = rawCoverUrl(rec.cover)
    if (!url) return ''
    // ★ 已经有了**可用的**本地封面就别再抓:以前只要调用就会被覆盖写一次,
    //   一次网络抖动(200 + 纯文本)就能把本来好好的封面换成一张空白图。
    if (rec.coverPath && fs.existsSync(rec.coverPath)) {
      try { if (coverBufferOk(fs.readFileSync(rec.coverPath), '')) return rec.coverPath } catch (e) { /* 读不了就重抓 */ }
    }
    fs.mkdirSync(DOWNLOAD_COVER_DIR, { recursive: true })
    const r = await ehLogin.request(url, {
      proxy: setting.proxy, cookie: ehCookieHeader(), raw: true,
      referer: 'https://e-hentai.org/', timeout: 30000
    })
    // 2xx 都算成功:H@H / CDN 一跳转(302)以前直接 return '' → 封面永远空白。
    // (request() 现在会跟随重定向,这里再放宽状态码判定做双保险)
    const st = Number(r && r.status) || 0
    if (!r || st < 200 || st >= 300 || !r.buffer || !r.buffer.length) return ''
    // ★ 200 + 纯文本(限速页)/ 半张图:绝不写进 download-covers,否则封面永远是一块空白
    if (!coverBufferOk(r.buffer, r.headers && r.headers['content-type'])) return ''
    // ★关键:await 期间用户可能已经把这条记录删了。以前这里无条件写回 rec.coverPath + 广播
    //   「eh-download-progress」——前端 upsertDownloadRecord 一看 id 不在就 unshift 回去,
    //   表现就是「任务记录删掉了,过几秒又自己冒出来」。
    //   已经在 downloadTasks 里找不到(或已被同名新任务顶替)就整段放弃,连文件都不落盘。
    if (downloadTasks.get(rec.id) !== rec) return ''
    const file = path.join(DOWNLOAD_COVER_DIR, rec.id + '.' + coverExtOf(r.headers && r.headers['content-type'], url))
    fs.writeFileSync(file, r.buffer)
    rec.coverPath = file
    persistDownloads()
    // 再确认一次:写文件和 persist 也要花时间,这期间同样可能被删
    if (downloadTasks.get(rec.id) !== rec) return ''
    emitToRenderer('eh-download-progress', publicDownload(rec))
    return file
  } catch (e) { return '' }
}

const publicDownload = (t) => ({
  id: t.id, url: t.url, title: t.title, cover: t.cover, original: !!t.original,
  // 画廊标签 / 分类 / 日文标题 / 评分:下载记录显示标签、移动到本地库写元数据都用它
  tags: (t.tags && typeof t.tags === 'object') ? t.tags : {},
  category: t.category || '', titleJpn: t.titleJpn || '', rating: Number(t.rating) || 0,
  // 封面本地文件(绝对路径;前端用 toAssetUrl 转成可访问 URL);空 = 还没抓到,前端退回远端 cover
  coverPath: t.coverPath || '',
  saveDir: t.saveDir, dir: t.dir || '', total: t.total | 0, done: t.done | 0, failed: t.failed | 0,
  bytes: t.bytes | 0, status: t.status, error: t.error || '', fallback: t.fallback | 0, gpBlocked: t.gpBlocked | 0,
  // 站点级拦截(ban / 配额):前端据此显示「等待中(IP 被限速)」而不是「失败」
  siteBlocked: t.siteBlocked || '',
  // 缺口页数(收尾对账得出):>0 时界面要显示「还缺 N 页」,不能显示「已完成」
  missing: t.missing | 0,
  missingRanges: t.missingRanges || '',
  phase: t.phase || '', linkCount: t.linkCount | 0,
  // 移动到本地库之后的目标路径(空 = 还在下载目录)
  movedTo: t.movedTo || '',
  // 自动重试:已经试过几次 / 下次什么时候试
  retryCount: t.retryCount | 0,
  nextRetryAt: t.nextRetryAt || 0,
  createdAt: t.createdAt, finishedAt: t.finishedAt || 0
})
const downloadList = () => Array.from(downloadTasks.values()).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).map(publicDownload)
// 老记录(还没有本地封面)后台补一次:进程内每本只试一次,失败就算了
const coverBackfillTried = new Set()
const backfillDownloadCovers = () => {
  let changed = false
  for (const t of downloadTasks.values()) {
    // ★ 不能只看「文件在不在」:占位文件 / 纯文本 / 半张图都在,但界面上就是一块空白。
    //   验一次魔数,坏的就当没有,走下面的本地第一页兜底(并把那个坏文件删掉)。
    if (t.coverPath && fs.existsSync(t.coverPath)) {
      let ok = false
      try { ok = coverBufferOk(fs.readFileSync(t.coverPath), '') } catch (e) { ok = false }
      if (ok) continue
      try { if (path.resolve(t.coverPath).startsWith(path.resolve(DOWNLOAD_COVER_DIR) + path.sep)) fs.rmSync(t.coverPath, { force: true }) } catch (e) { /* 忽略 */ }
      t.coverPath = ''
      changed = true
    }
    // ① 先看下载目录里的第一页(本地现成的,秒出,不依赖网络)
    if (t.dir) {
      const local = firstImageInDir(t.dir)
      if (local) { t.coverPath = local; changed = true; continue }
    }
    // ② 目录里没有图(还在下 / 没下完)再去抓 EH 封面
    if (coverBackfillTried.has(t.id)) continue
    coverBackfillTried.add(t.id)
    cacheDownloadCover(t).catch(() => {})
  }
  if (changed) persistDownloads()
}
const persistDownloads = () => {
  try {
    fs.writeFileSync(downloadStoreFile(), JSON.stringify(downloadList().slice(0, DOWNLOAD_RECORD_LIMIT), null, 1))
  } catch (e) { /* 写不了就只留内存里 */ }
}
const restoreDownloads = () => {
  try {
    const raw = JSON.parse(fs.readFileSync(downloadStoreFile(), 'utf-8'))
    if (!Array.isArray(raw)) return
    for (const t of raw) {
      if (!t || !t.id) continue
      // 旧记录里的 saveDir / dir 可能是相对路径(取决于当时的设置):统一补成绝对路径,
      // 否则重启后「继续下载」会写到一个不存在的地方、预览也读不到文件。
      // 基准是「用户数据目录」而不是进程 cwd(见 resolveDownloadRoot 的注释)
      const fix = (p) => {
        const r = resolveDownloadRoot(p)
        // 解析不出来(空 / 另一端的绝对路径)就原样保留,至少不把它改写成一个错误的本地路径
        return r.dir || String(p || '')
      }
      // 上次没跑完的:重启后一律当「已暂停」,由用户点继续(继续时会跳过已下好的文件)
      downloadTasks.set(t.id, {
        ...t,
        saveDir: fix(t.saveDir),
        dir: fix(t.dir),
        status: t.status === 'downloading' ? 'paused' : t.status,
        // 上次退出时如果停在「收页链接」阶段,phase 会被存成 links:重启后卡片会一直显示「0页」。
        // 恢复时统一清掉,让卡片显示真实的 done/total。
        phase: '',
        linkCount: 0,
        // total 兜底:links 收集不全的老记录会出现 done+failed > total(235/218,实际 236 页)。
        // 任务已经停了不会再走 onProgress,所以在恢复时按 done+failed 修正一次。
        total: Math.max(Number(t.total) || 0, (Number(t.done) || 0) + (Number(t.failed) || 0), Number(t.pageCount) || 0),
        // 缺口页数兜底:老记录没有 missing 字段。这里**不臆造**,
        // 交给下次「继续」时由下载器对账得出真实缺口(见 ehDownload 收尾对账)。
        missing: Number(t.missing) || 0,
        missingRanges: String(t.missingRanges || ''),
        // 运行锁相关字段一律复位:重启后不可能有 worker 在跑
        running: false,
        pendingResume: false,
        jobPromise: null,
        state: { stopped: false }
      })
    }
    console.log('[download] 已恢复下载记录', downloadTasks.size, '条')
  } catch (e) { /* 没有记录文件 */ }
}
// 清理历史遗留的重复 EH 记录:同一本画廊(gid)只留一条,其余删掉(还各自往同一目录写文件)。
// 保留规则:已完成 > 进度最大 > 最早创建;movedTo 非空(已移入本地库)的不参与,与绅士漫画一致。
const dedupeEhDownloads = () => {
  try {
    const groups = new Map()
    for (const t of downloadTasks.values()) {
      if (!t || !t.id || t.movedTo) continue
      const gid = ehGalleryGid(t.url)
      // 认不出 gid 的记录不分组(等于永不删),避免把无关记录当成重复
      if (!gid) continue
      if (!groups.has(gid)) groups.set(gid, [])
      groups.get(gid).push(t)
    }
    let removed = 0
    for (const list of groups.values()) {
      if (list.length <= 1) continue
      list.sort((a, b) => {
        const rank = (x) => (x.status === 'done' ? 0 : (x.status === 'downloading' ? 1 : 2))
        return (rank(a) - rank(b)) || ((Number(b.done) || 0) - (Number(a.done) || 0)) || ((a.createdAt || 0) - (b.createdAt || 0))
      })
      for (const t of list.slice(1)) { downloadTasks.delete(t.id); removed += 1 }
    }
    if (removed) {
      persistDownloads()
      console.log('[download] 已清理重复下载记录', removed, '条')
    }
  } catch (e) { /* downloads.json 损坏/不可写时跳过,不阻塞启动 */ }
}
restoreDownloads()
// 必须紧跟 restoreDownloads:早于它调用时内存里还没有旧记录,清理是空操作
dedupeEhDownloads()

// ---------- 紳士漫畫下载任务 ----------
// 和 EH 共用「下载记录」右栏:同一条 eh-download-progress 广播 + eh-download-records 拉取,
// 前端的圆环 / 细进度条 / 状态文案全部复用,不再往界面弹百分比消息。
// 记录单独存一份,不能塞进 downloads.json —— 否则 EH 的暂停/续传/移动/重下会误操作
// 这些任务(紳士漫畫是逐页图或整本 zip,没有 EH 那种任务队列)。
const wnacgDownloadTasks = new Map()
// 作业表:rec.id → { state: { stopped }, promise }。
// 记录(rec)是**数据**,作业(job)是**谁在跑** —— 暂停/继续只在这张表上打标记,
// 所以不需要跨进程保持一个活着的 Promise,后端重启也不会留下幽灵任务。
const wnacgJobs = new Map()
// ---------- Server 1 / Server 2 的串行闸门 ----------
// 站点对「同时拉整本压缩包」限得很死:同时开 2 个以上 Server 下载,后面的基本都会失败
// (503 / 连接被重置)。所以 zip 线路做成**全局一次只跑一个**:
// 前一个跑完(成功或失败)才放行下一个,按入队顺序排。
// 阅读线路不走这里 —— 它是逐页图,不占这条通道(用户明确要求「阅读不做限制」)。
let wnacgZipBusy = false
const wnacgZipWaiters = []
const acquireWnacgZipSlot = (label) => new Promise((resolve) => {
  const who = String(label || '').slice(0, 24)
  const tryRun = () => {
    if (wnacgZipBusy) return false
    wnacgZipBusy = true
    console.log('[wnacg-zip] 开始:' + who)
    resolve(() => {
      wnacgZipBusy = false
      console.log('[wnacg-zip] 结束:' + who)
      const next = wnacgZipWaiters.shift()
      if (next) next()
    })
    return true
  }
  if (tryRun()) return
  // 排在别人后面:先把「排队中」告诉界面,用户在任务记录里看得出来在等
  console.log('[wnacg-zip] 排队等待:' + who)
  const waiter = () => {
    if (tryRun()) return
    wnacgZipWaiters.push(waiter)
  }
  wnacgZipWaiters.push(waiter)
  // ★ 不再往界面上弹「等待前一个 Server 下载完成」。
  //   批量下载时每一条排队都弹一次,一屏全是这种提示,把真正有用的信息淹没了;
  //   排队状态在右侧「任务记录」里本来就能看出来(status/进度)。
  //   这里只保留服务端日志,方便排查问题。
})

// ============================================================================
// 下载记录表(download-history.json)—— 借鉴 aria2 的 .aria2 控制文件思路
//
// 目的(用户要求 4):记住「这个地址已经下过」,新下载时对比一下,
// 重复就给提示 / 直接跳过。以前只有「当前任务列表」,任务被清掉就忘了,
// 于是同一个作品会被反复下载。
//
// 表结构:一条 = 一次成功的下载
//   { key, url, aid, title, source, savedPath, bytes, createdAt }
//   key = 归一化后的地址(去掉 query / 锚点),用它做去重主键
// 上限:setting.downloadHistoryLimit(默认 500,0 = 不限;超出按时间淘汰最旧的)
// ============================================================================
const DOWNLOAD_HISTORY_FILE = () => path.join(STORE_PATH, 'download-history.json')
let downloadHistory = []
let downloadHistoryLoaded = false

// 地址归一化:去 query / hash / 尾斜杠,统一小写 host。
// 站点同一条目常带一次性 token(verify=…),不归一化就永远「不重复」。
const normalizeDownloadUrl = (u) => {
  let s = String(u || '').trim()
  if (!s) return ''
  try {
    const x = new URL(s)
    const host = String(x.hostname || '').toLowerCase()
    const p = String(x.pathname || '').replace(/\/+$/, '')
    return (x.protocol + '//' + host + p).toLowerCase()
  } catch (e) {
    return s.split('?')[0].split('#')[0].replace(/\/+$/, '').toLowerCase()
  }
}

const loadDownloadHistory = () => {
  if (downloadHistoryLoaded) return downloadHistory
  downloadHistoryLoaded = true
  try {
    const raw = JSON.parse(fs.readFileSync(DOWNLOAD_HISTORY_FILE(), 'utf-8'))
    downloadHistory = Array.isArray(raw) ? raw.filter(x => x && x.key) : []
  } catch (e) { downloadHistory = [] }
  return downloadHistory
}

const persistDownloadHistory = () => {
  try {
    const limit = Math.max(0, Number(setting.downloadHistoryLimit) || 0)
    const list = limit > 0 ? downloadHistory.slice(0, limit) : downloadHistory
    fs.writeFileSync(DOWNLOAD_HISTORY_FILE(), JSON.stringify(list, null, 1))
  } catch (e) { /* 写不了只影响去重,不影响下载 */ }
}

// 记一条(同 key 覆盖成最新,并顶到最前)
const addDownloadHistory = (entry) => {
  if (!entry) return
  loadDownloadHistory()
  const key = normalizeDownloadUrl(entry.url)
  if (!key) return
  const item = {
    key,
    url: String(entry.url || ''),
    aid: String(entry.aid || ''),
    title: String(entry.title || ''),
    source: String(entry.source || ''),
    savedPath: String(entry.savedPath || ''),
    bytes: Number(entry.bytes) || 0,
    createdAt: Date.now()
  }
  downloadHistory = [item, ...downloadHistory.filter(x => x.key !== key)]
  const limit = Math.max(0, Number(setting.downloadHistoryLimit) || 0)
  if (limit > 0 && downloadHistory.length > limit) downloadHistory.length = limit
  persistDownloadHistory()
}

// 查重:返回命中的那条(没有就 null)
const findDownloadHistory = (url) => {
  const key = normalizeDownloadUrl(url)
  if (!key) return null
  loadDownloadHistory()
  return downloadHistory.find(x => x.key === key) || null
}

// EH 画廊按 gid 查:normalizeDownloadUrl 保留 host + 完整 path(含 token),
// 同一本换了 host / 换了 token 的 URL 永远匹配不上,会漏掉「两个 host 判同一本」。
const findHistoryByGid = (gid) => {
  const g = String(gid || '')
  if (!g) return null
  loadDownloadHistory()
  return downloadHistory.find(x => ehGalleryGid(x.url) === g) || null
}

// 清空 / 删除单条
const clearDownloadHistory = (url) => {
  loadDownloadHistory()
  if (url) {
    const key = normalizeDownloadUrl(url)
    downloadHistory = downloadHistory.filter(x => x.key !== key)
  } else {
    downloadHistory = []
  }
  persistDownloadHistory()
  return { ok: true, count: downloadHistory.length }
}

const wnacgDownloadStoreFile = () => path.join(STORE_PATH, 'wnacg-downloads.json')
const wnacgTagsObj = (t) => ((t && t.tags && typeof t.tags === 'object' && !Array.isArray(t.tags)) ? t.tags : {})
const publicWnacgTask = (t) => ({
  id: t.id, url: t.url, title: t.title,
  cover: t.cover || '', coverPath: t.coverPath || '',
  source: 'wnacg', mode: t.mode || 'read', modeLabel: t.modeLabel || '',
  original: false,
  // 站点标签随任务一起带上:下载记录里直接显示,移到本地库时写进书库
  tags: wnacgTagsObj(t), category: t.category || '', titleJpn: t.titleJpn || '', rating: Number(t.rating) || 0,
  // saveDir 是设置里的下载根目录;dirTo 是用户这次真正放文件的那一层(相对路径解析以此为准)
  saveDir: t.saveDir || '', dirTo: t.dirTo || '', dir: t.dir || '', filePath: t.filePath || '',
  total: Number(t.total) || 0, done: Number(t.done) || 0, failed: Number(t.failed) || 0,
  bytes: Number(t.bytes) || 0, status: t.status || 'downloading',
  error: t.error || '', percent: Number(t.percent) || 0,
  // phase:下载阶段标记(预留给分阶段的海报)—— 目前站点下载不会写它
  phase: t.phase || '', linkCount: 0, movedTo: t.movedTo || '', retryCount: 0, nextRetryAt: 0,
  createdAt: t.createdAt || Date.now(), finishedAt: t.finishedAt || 0
})
const wnacgDownloadList = () => Array.from(wnacgDownloadTasks.values())
  .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).map(publicWnacgTask)
const persistWnacgDownloads = () => {
  try {
    fs.writeFileSync(wnacgDownloadStoreFile(), JSON.stringify(wnacgDownloadList().slice(0, DOWNLOAD_RECORD_LIMIT), null, 1))
  } catch (e) { /* 写不了就只留内存里 */ }
}
const restoreWnacgDownloads = () => {
  try {
    const raw = JSON.parse(fs.readFileSync(wnacgDownloadStoreFile(), 'utf-8'))
    if (!Array.isArray(raw)) return
    for (const t of raw) {
      if (!t || !t.id) continue
      // 老记录没有 dirTo:用旧的 dir / filePath 推回来,保持字段齐全(旧记录的反向兼容)
      const legacyDir = t.dirTo || t.dir || ''
      const legacyFile = t.filePath || ''
      const dirTo = legacyDir || (legacyFile ? path.dirname(legacyFile) : '')
      wnacgDownloadTasks.set(t.id, {
        ...t,
        source: 'wnacg',
        dirTo,
        tags: wnacgTagsObj(t),
        // 后端重启时还挂在「下载中」的任务不可能还在跑
        status: t.status === 'downloading' ? 'failed' : t.status,
        error: t.status === 'downloading' ? '下载中断(程序已重启)' : (t.error || '')
      })
    }
  } catch (e) { /* 没有记录文件 */ }
}
restoreWnacgDownloads()
// 清理历史遗留的重复任务:同一个作品 + 同一条线路只留一条。
// 以前 id 带时间戳,连点几次下载就会攒下好几条一模一样的记录(还各自往同一目录写文件)。
// 保留规则:优先「已完成」> 「下载中/暂停/失败」> 最早创建的那条,其余删掉。
const dedupeWnacgDownloads = () => {
  try {
    const groups = new Map()
    for (const t of wnacgDownloadTasks.values()) {
      const m = /photos-index-aid-(\d+)\.html/i.exec(String(t.url || ''))
      const key = (m ? m[1] : String(t.url || t.id)) + '|' + String(t.mode || '')
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(t)
    }
    let removed = 0
    for (const list of groups.values()) {
      if (list.length <= 1) continue
      list.sort((a, b) => {
        const rank = (x) => (x.status === 'done' ? 0 : (x.status === 'downloading' ? 1 : 2))
        return (rank(a) - rank(b)) || ((a.createdAt || 0) - (b.createdAt || 0))
      })
      for (const t of list.slice(1)) { wnacgDownloadTasks.delete(t.id); removed += 1 }
    }
    if (removed) {
      persistWnacgDownloads()
      console.log('[wnacg] 已清理重复下载记录', removed, '条')
    }
  } catch (e) { /* 清理失败不影响启动 */ }
}
dedupeWnacgDownloads()
// 每推一次进度都广播;落盘节流(逐页下载会推几百条事件,不能每页都写一次 JSON)。
// 状态一变(下载中 → 完成/失败)立即写,保证刷新页面 / 重启后端看到的都是最终状态。
let lastWnacgPersist = 0
const emitWnacgTask = (t) => {
  if (!t) return
  // 记录可能已经被删(仅删除记录 / 删除记录和文件):删了就别再推,
  // 否则前端一 upsert 就把它塞回右栏,表现就是「删了又自己出现」。
  if (wnacgDownloadTasks.get(t.id) !== t) return
  emitToRenderer('eh-download-progress', publicWnacgTask(t))
  const now = Date.now()
  if (t.status !== 'downloading' || now - lastWnacgPersist > 500) {
    lastWnacgPersist = now
    persistWnacgDownloads()
  }
}
// 右栏 X「仅删除记录」:紳士漫畫记录走自己的 Map,不动 EH 的 downloads.json
ipcMain.handle('wnacg-download-remove', async (event, arg) => {
  const id = String((arg && arg.id) || '')
  const t = id ? wnacgDownloadTasks.get(id) : null
  // 先让正在跑的作业停手,再摘记录 —— 否则它收尾时会把这条记录又推回右栏
  const job = id ? wnacgJobs.get(id) : null
  if (job && job.state) job.state.stopped = true
  if (id && wnacgDownloadTasks.delete(id)) {
    persistWnacgDownloads()
    emitToRenderer('eh-download-removed', { id })
  }
  if (t) removeWnacgCoverFile(t)
  return { ok: true }
})

// 一张任务真正下出来的东西在哪(要删/要移的都只是它,绝不动用户选的目录本身):
//   · 阅读线路:整本文件夹,记在 dir(succeed 里从 folder 填进来)
//   · Server1/2:单个 zip,记在 filePath
// ⚠ 千万不能拿 dirTo 当目标:dirTo 是「用户选的保存位置」那一层,
//   拿它去 move/rm 等于把整个下载文件夹搬走或删掉。
const wnacgArtifactOf = (t) => {
  if (!t) return ''
  const p = t.mode === 'read'
    ? String(t.dir || t.filePath || '').trim()
    : String(t.filePath || t.dir || '').trim()
  if (!p) return ''
  // 只有真正落在保存目录**之内**的路径才认(下载目录本身不算)
  const base = String(t.saveDir || '').trim()
  if (!base) return ''
  const abs = path.resolve(p)
  const b = path.resolve(base)
  if (abs === b) return ''
  if (!abs.startsWith(b + path.sep)) return ''
  return abs
}

// 清掉这张本地封面缓存(逐页图任务会把第一页当封面;第一页在下载目录里,这里只删缓存副本)
const removeWnacgCoverFile = (t) => {
  try {
    const cover = String((t && t.coverPath) || '').trim()
    if (!cover) return
    const abs = path.resolve(cover)
    const base = String((t && t.saveDir) || '').trim()
    const b = base ? path.resolve(base) : ''
    // 封面可能就是下载目录里的第一页:那是用户要留的图,不能删
    if (b && (abs === b || abs.startsWith(b + path.sep))) return
    fs.rmSync(abs, { force: true })
  } catch (e) { /* 忽略 */ }
}

// 右栏垃圾桶「删除记录和文件」+ 暂停 / 继续 / 重下:都走这一个通道
ipcMain.handle('wnacg-download-action', async (event, arg) => {
  const id = String((arg && arg.id) || '')
  const action = String((arg && arg.action) || '')
  const t = id ? wnacgDownloadTasks.get(id) : null
  if (!t) return { ok: false, error: 'notFound' }

  if (action === 'pause') {
    const job = wnacgJobs.get(id)
    if (job && job.state) job.state.stopped = true
    // 作业可能还没开始跑(刚建记录)、或者已经跑完:直接落成 paused
    if (!job) {
      t.status = 'paused'
      t.error = ''
      emitWnacgTask(t)
    }
    return { ok: true, task: publicWnacgTask(t) }
  }

  if (action === 'resume') {
    if (t.status === 'done') return { ok: true, task: publicWnacgTask(t) }
    if (t.movedTo) return { ok: false, error: 'alreadyMoved' }
    // 已经在跑:只清掉停止标记,循环会自己接着走
    const job = wnacgJobs.get(id)
    if (job) {
      job.state.stopped = false
      t.status = 'downloading'
      t.error = ''
      emitWnacgTask(t)
      return { ok: true, task: publicWnacgTask(t) }
    }
    // 没在跑(暂停 / 失败 / 后端重启):重新起一个作业,已下好的页按文件名跳过
    t.status = 'downloading'
    t.error = ''
    t.finishedAt = 0
    emitWnacgTask(t)
    runWnacgJob(t, { resume: true }).catch(() => {})
    return { ok: true, task: publicWnacgTask(t) }
  }

  if (action === 'restart') {
    const job = wnacgJobs.get(id)
    if (job && job.state) job.state.stopped = true
    const artifact = wnacgArtifactOf(t)
    if (artifact) {
      try { fs.rmSync(artifact, { recursive: true, force: true }) } catch (e) { /* 忽略 */ }
    }
    // 「切换源重新下载」:绅士漫画的源就是三条线路(阅读=逐页图 / Server1、Server2=单个 zip)。
    // 旧产物已经在上面按 dir/filePath 删掉了(两种形态都覆盖),这里只换线路标记,
    // runWnacgJob 会按新的 rec.mode 走对应流程。
    const wantMode = String((arg && arg.mode) || '')
    if (['read', 'server1', 'server2'].includes(wantMode) && wantMode !== t.mode) {
      t.mode = wantMode
      // 记录上的 modeLabel 是建任务时写死的,一起更新,别让老界面读到旧线路
      t.modeLabel = { read: '阅读', server1: 'Server 1', server2: 'Server 2' }[wantMode] || wantMode
    }
    t.done = 0
    t.failed = 0
    t.bytes = 0
    t.total = 0
    t.percent = 0
    t.error = ''
    t.dir = ''
    t.filePath = ''
    t.coverPath = ''
    t.finishedAt = 0
    t.status = 'downloading'
    emitWnacgTask(t)
    // 等旧作业真的退出再起新的,否则两个循环会同时往一个目录写
    const start = () => runWnacgJob(t).catch(() => {})
    if (job) job.promise.then(start, start)
    else setTimeout(start, 0)
    return { ok: true, task: publicWnacgTask(t) }
  }

  if (action === 'delete' || action === 'deleteWithFiles') {
    const job = wnacgJobs.get(id)
    if (job && job.state) job.state.stopped = true
    wnacgDownloadTasks.delete(id)
    persistWnacgDownloads()
    emitToRenderer('eh-download-removed', { id })
    removeWnacgCoverFile(t)
    if (action === 'deleteWithFiles') {
      if (t.movedTo) return { ok: false, error: 'alreadyMoved' } // 已进书库:删文件请走书架
      const artifact = wnacgArtifactOf(t)
      if (artifact) {
        try { fs.rmSync(artifact, { recursive: true, force: true }) } catch (e) { /* 文件被占用/已不存在:忽略 */ }
      }
    }
    return { ok: true }
  }

  return { ok: false, error: 'badAction' }
})

// 文件系统异常 → 稳定错误码(界面再翻成人话)。
// 直接把 node 的 message 透给用户会是
// "EPERM: operation not permitted, rename '/vol1/…' -> '/vol3/…'" 这种中英混杂的长串。
const moveFailCode = (e) => {
  const code = String((e && e.code) || '')
  if (code === 'EACCES' || code === 'EPERM') return 'permissionDenied'
  if (code === 'ENOSPC') return 'noSpace'
  if (code === 'ENOENT') return 'srcMissing'
  if (code === 'EBUSY') return 'fileBusy'
  if (code === 'ENOTDIR' || code === 'EISDIR') return 'badDest'
  return 'moveFailed:' + String((e && e.message) || e).slice(0, 160)
}

// 主进程这边没有 i18n(vue-i18n 只在渲染进程),自动移动的通知是用中文直接发的,
// 错误码也在这里翻一次,别把 noDir / srcMissing 这种码甩进「通知」里。
const moveErrorZh = (code) => {
  const c = String(code || '')
  if (c.startsWith('moveFailed:')) return '移动时出错:' + c.slice(11).trim()
  return ({
    srcMissing: '找不到要移动的文件(可能已被移走或删除)',
    noRecordDir: '记录里没有文件路径',
    noDir: '找不到要移动的文件',
    notFound: '记录不存在',
    downloading: '还在下载中',
    alreadyMoved: '已经移动过了',
    libraryOffline: '漫画库不可用(磁盘未挂载)',
    noTarget: '没有目标文件夹',
    permissionDenied: '目标文件夹没有写入权限',
    noSpace: '目标磁盘空间不足',
    fileBusy: '文件被占用',
    badDest: '目标路径不合法'
  }[c] || c)
}

// 把一条已完成的紳士漫畫任务移进本地库 / 任意文件夹。
// 与 EH 的 runMoveDownloads 分开写:那边只认 downloadTasks,而且只搬目录;
// 这里还要支持「Server1/2 下回来的单个 zip」,搬完同样要在库里登记 + 生成封面。
const wnacgMoveTasks = async (ids, targetRoot, opts = {}) => {
  if (rejectIfLibraryOffline('移动下载到漫画库')) {
    return { ok: false, error: 'libraryOffline', results: (ids || []).map(id => ({ id, ok: false, error: 'libraryOffline' })) }
  }
  const removeAfterMove = opts.removeAfterMove !== false && !!setting.downloadRemoveAfterMove
  targetRoot = path.resolve(String(targetRoot || '').trim())
  try { fs.mkdirSync(targetRoot, { recursive: true }) } catch (e) { /* 已存在或建不了,后面逐个报错 */ }
  const results = []
  for (const id of ids) {
    const rec = wnacgDownloadTasks.get(id)
    if (!rec) { results.push({ id, ok: false, error: 'notFound' }); continue }
    if (rec.status === 'downloading') {
      results.push({ id, ok: false, error: 'downloading', title: rec.title || '' })
      continue
    }
    if (rec.movedTo) { results.push({ id, ok: false, error: 'alreadyMoved', title: rec.title || '' }); continue }
    // 源路径 = 这条任务真正下出来的那一件(整本文件夹 / 单个 zip),不是用户选的目录本身
    const src = wnacgArtifactOf(rec)
    // 和 EH 那边同一口径:没记路径 / 记了但磁盘上没了,分开报(界面才能说清该怎么办)
    if (!src) { results.push({ id, ok: false, error: 'noRecordDir', title: rec.title || '' }); continue }
    if (!fs.existsSync(src)) {
      results.push({ id, ok: false, error: 'srcMissing', title: rec.title || '', path: src })
      continue
    }
    try {
      // ★压缩包解压后移动:站点 Server1/2 下回来的是单个 zip,勾上后解压成文件夹再搬
      let dest = ''
      if (sniffArchiveExt(src) && setting.archiveExtractOnMove) {
        const re = await moveArchiveExtracted(src, targetRoot, { removeSource: !setting.archiveExtractKeepSource })
        dest = re.dest
      } else {
        const baseName = path.basename(src)
        dest = path.join(targetRoot, baseName)
        for (let i = 2; fs.existsSync(dest); i++) dest = path.join(targetRoot, baseName + ' (' + i + ')')
        try {
          await fs.promises.rename(src, dest)
        } catch (e) {
          // 跨盘(下载目录和库不在同一个卷)走复制+删除
          if (e.code === 'EXDEV' || e.code === 'EPERM') {
            await fs.promises.cp(src, dest, { recursive: true })
            await fs.promises.rm(src, { recursive: true, force: true })
          } else throw e
        }
      }
      // 迁移数据:目标在某个本地库内 → 在库里登记(标签/分类一并写进去)+ 生成封面
      let bookId = null
      const lib = libraryForPath(dest)
      if (lib) {
        try {
          const model = await modelForLibrary(lib.id)
          const isDir = fs.statSync(dest).isDirectory()
          const type = isDir ? 'folder' : (archiveTypeOf(dest) || 'zip')
          bookId = nanoid()
          const tags = wnacgTagsObj(rec)
          const pageCount = isDir ? (rec.total || countFolderImages(dest) || null) : (rec.total || null)
          await model.create({
            id: bookId,
            title: rec.title || path.basename(dest),
            title_jpn: rec.titleJpn || '',
            coverPath: null,
            hash: null,
            filepath: toExternalPath(dest, 'filepath', lib),
            type,
            pageCount,
            filecount: pageCount,
            bundleSize: null,
            mtime: new Date().toJSON(),
            coverHash: null,
            status: Object.keys(tags).length ? 'tagged' : 'non-tag',
            exist: true,
            date: Date.now(),
            category: rec.category || '',
            url: rec.url || '',
            rating: Number(rec.rating) || 0,
            tags
          })
          bookLibraryById.set(bookId, lib.id)
          try {
            const coverDir = coverDirOf(lib)
            fs.mkdirSync(coverDir, { recursive: true })
            const cover = await generateCoverByName({ id: bookId, filepath: dest, type, libraryId: lib.id }, coverDir)
            if (cover) {
              const extCover = toExternalPath(cover.coverPath, 'coverPath', null, coverDir)
              await model.update({ coverPath: extCover }, { where: { id: bookId } })
            }
          } catch (e2) { /* 封面生成失败不影响移动 */ }
        } catch (e3) {
          sendMessageToWebContents('移动到库内登记失败:' + ((e3 && e3.message) || e3))
        }
      }
      rec.movedTo = dest
      // ⚠ 这里**不能**再写 rec.dirTo:dirTo 是「下载根目录那一层」的基准,
      //   移动之后改写它,下次续传就会在目标路径下再拼一次书名(书名/书名 套娃)。
      //   移动后的真实位置记在 movedTo + dir 里,足够预览/阅读用了。
      rec.dir = dest
      if (removeAfterMove) {
        wnacgDownloadTasks.delete(id)
        persistWnacgDownloads()
        emitToRenderer('eh-download-removed', { id })
      } else {
        persistWnacgDownloads()
        emitToRenderer('eh-download-progress', publicWnacgTask(rec))
      }
      results.push({ id, ok: true, dest, bookId, inLibrary: !!lib, removed: removeAfterMove })
    } catch (e) {
      results.push({ id, ok: false, error: moveFailCode(e), title: rec.title || '' })
    }
  }
  return { ok: true, results }
}

// 老记录补标签:早期版本的站点任务只存了空 tags(用户看到的就是「没有显示标签」)。
// 这里在「读记录」时顺手补一次,每进程每本只试一次;失败就算了下回再说。
const wnacgTagBackfillTried = new Set()
const backfillWnacgTags = (t) => {
  try {
    if (!t || t.source !== 'wnacg') return
    if (wnacgTagsObj(t) && Object.keys(wnacgTagsObj(t)).length) return
    if (wnacgTagBackfillTried.has(t.id)) return
    wnacgTagBackfillTried.add(t.id)
    const m = /photos-index-aid-(\d+)\.html/i.exec(String(t.url || ''))
    if (!m) return
    const host = String(setting.wnacgHost || 'www.wnacg.com').replace(/^https?:\/\//i, '').replace(/\/+$/, '')
    const base = 'https://' + host
    ehLogin.request(base + '/photos-index-aid-' + m[1] + '.html', {
      proxy: setting.proxy, cookie: String(setting.wnacgCookie || ''), referer: base + '/', raw: true, timeout: 20000, retries: 1
    }).then(r => parseWnacgDetailBrief(String((r && r.buffer) || '')))
      .then(async detail => {
        if (!detail || !detail.ok) return
        if (wnacgDownloadTasks.get(t.id) !== t) return
        if (detail.category && !t.category) t.category = detail.category
        if (detail.pageCount && !t.total) t.total = detail.pageCount
        if (!detail.tags.length) return
        const index = await wnacgBuildTagIndex()
        const classified = wnacgClassifyTags({ tag: detail.tags }, index)
        if (!Object.keys(classified).length) return
        if (wnacgDownloadTasks.get(t.id) !== t) return
        t.tags = classified
        registerGlobalTags(classified)
        persistWnacgDownloads()
        emitToRenderer('eh-download-progress', publicWnacgTask(t))
      })
      .catch(() => { /* 代理/网络不通就下次再说 */ })
  } catch (e) { /* 忽略 */ }
}

// 绅士漫画任务的「移动」入口:与 EH 的 move-downloads 分开注册,免得两套 Map 混在一起判断
ipcMain.handle('wnacg-download-move', async (event, arg) => {
  const ids = Array.isArray(arg && arg.ids) ? arg.ids.map(String) : []
  if (!ids.length) return { ok: false, error: 'noIds' }
  if (!(arg && arg.target)) return { ok: false, error: 'noTarget' }
  return wnacgMoveTasks(ids, arg.target, { removeAfterMove: arg.removeAfterMove })
})

// ---------- 紳士漫畫标签归类 ----------
// 站点详情页的标签**没有命名空间**(只有一串 a.tagshow),而本应用的书库是按类别分组的。
// 用户的规矩:已经在库里出现过的标签 → 原样写进它**已有的类别**;从没见过的新标签 → 写进「标签」这个类别。
// 这样不会把「泳裝」这类老标签复制到新类别里,也不会让新标签散落到 character/female 之类猜出来的分组。
const WNACG_NEW_TAG_CAT = '标签'
// 内置类别键 + 中文显示名(与渲染端 utils.js 的 DEFAULT_CAT_NAMES 同口径),
// 用来判断「站点标签里括号中的那一截」是不是一个类别提示,而不是作品名。
const WNACG_CAT_HINTS = {
  language: ['language', '语言', '語言'],
  parody: ['parody', '作品', '原作'],
  character: ['character', '角色'],
  group: ['group', '社团', '社團', '团队', '團隊'],
  artist: ['artist', '作者', '艺术家', '藝術家'],
  male: ['male', '男性'],
  female: ['female', '女性'],
  mixed: ['mixed', '混合'],
  other: ['other', '其他', '其它'],
  cosplayer: ['cosplayer', 'cosplay'],
  location: ['location', '地点', '地點'],
}
// 一个类别的全部写法(自身 + 同组别名),一律小写。
// ⚠ 只用来「认得出这是同一个类别」,**绝不改写类别的写法** ——
//   书库里存的可能是「角色」也可能是 character,改写会把同一个类别劈成两组。
const wnacgCatAliasList = (cat) => {
  const raw = String(cat == null ? '' : cat).trim()
  if (!raw) return []
  const out = new Set([raw.toLowerCase()])
  for (const aliases of Object.values(WNACG_CAT_HINTS)) {
    if (!aliases.some(a => a.toLowerCase() === raw.toLowerCase())) continue
    for (const a of aliases) out.add(a.toLowerCase())
  }
  return [...out]
}
// 在两份「已有标签」里找同名标签(忽略大小写):
//   ① [分类::标签] → 标签 的索引来自 metadata.sqlite 的全量标签(书库里真实出现过的)
//   ② plain 索引额外含 setting.globalTags(「新增标签」建出来、还没挂到任何书上的)
const wnacgBuildTagIndex = () => {
  // byKey: 「类别写法##标签」→ { cat, tag }(任何同义写法都登记一遍,便于按站点命名空间查)
  // plain: 标签名 → { cat, tag }(用户要的「写入已有标签」就看这一张)
  const byKey = new Map()
  const plain = new Map()
  const add = (cat, name) => {
    const rawCat = String(cat == null ? '' : cat).trim()
    const tag = String(name == null ? '' : name).trim()
    if (!rawCat || !tag) return
    for (const alias of wnacgCatAliasList(rawCat)) {
      const lk = alias + '##' + tag.toLowerCase()
      // 已经登记过别的写法就保留先到的(书库优先、后到的全局标签不覆盖)
      if (!byKey.has(lk)) byKey.set(lk, { cat: rawCat, tag })
    }
    const lt = tag.toLowerCase()
    if (!plain.has(lt)) plain.set(lt, { cat: rawCat, tag })
  }
  // ① 先放书库里真实出现过的标签(优先级最高:用户要「写入已有标签中」)
  return Metadata.findAll({ attributes: ['tags'] }).then(rows => {
    for (const row of rows) {
      const tags = row && row.tags
      if (!tags || typeof tags !== 'object') continue
      for (const [cat, arr] of Object.entries(tags)) {
        if (!Array.isArray(arr)) continue
        for (const name of arr) add(cat, name)
      }
    }
    // ② 再用「全局标签」补齐还没挂到任何书上的(新增标签先登记在设置里)
    const gs = (setting && setting.globalTags && typeof setting.globalTags === 'object') ? setting.globalTags : {}
    for (const [cat, arr] of Object.entries(gs)) {
      if (Array.isArray(arr)) for (const name of arr) add(cat, name)
    }
    return { byKey, plain }
  }).catch(() => {
    const gs = (setting && setting.globalTags && typeof setting.globalTags === 'object') ? setting.globalTags : {}
    for (const [cat, arr] of Object.entries(gs)) {
      if (Array.isArray(arr)) for (const name of arr) add(cat, name)
    }
    return { byKey, plain }
  })
}
// 把站点标签表整理成本应用的书库标签表:{ 类别: [标签] }
const wnacgClassifyTags = (rawTags, index) => {
  const byKey = (index && index.byKey) || new Map()
  const plain = (index && index.plain) || new Map()
  const out = {}
  // 写入时用**书库里原本的写法**(上面查到的 cat 原样带回),没有才用「标签」
  const push = (cat, name) => {
    const rawCat = String(cat == null ? '' : cat).trim() || WNACG_NEW_TAG_CAT
    const tag = String(name == null ? '' : name).trim()
    if (!tag) return
    if (!out[rawCat]) out[rawCat] = []
    // 去重忽略大小写(与标签列表口径一致:Glasses 与 glasses 是同一个标签)
    if (!out[rawCat].some(x => x.toLowerCase() === tag.toLowerCase())) out[rawCat].push(tag)
  }
  const seen = new Set()
  const visit = (cat, value) => {
    if (Array.isArray(value)) {
      for (const name of value) visit(cat, name)
      return
    }
    if (value && typeof value === 'object') return
    const tag = String(value == null ? '' : value).trim()
    if (!tag) return
    const lt = tag.toLowerCase()
    // 同一个标签只归一次(站点 tag 表里可能重复)
    if (seen.has(lt)) return
    seen.add(lt)
    const rawCat = String(cat == null ? '' : cat).trim()
    // ① 站点自己给了命名空间(EH 风格)且这个标签确实在该类别里 → 用站点给的
    if (rawCat && rawCat.toLowerCase() !== WNACG_NEW_TAG_CAT.toLowerCase()) {
      for (const alias of wnacgCatAliasList(rawCat)) {
        const hitKey = byKey.get(alias + '##' + lt)
        if (hitKey) { push(hitKey.cat, hitKey.tag); return }
      }
    }
    // ② 库里出现过同名标签 → 写进它**已有的类别**(保持原来的写法,不新建同义分组)
    const hit = plain.get(lt)
    if (hit) { push(hit.cat, hit.tag); return }
    // ③ 从没见过的新标签 → 「标签」类别
    push(WNACG_NEW_TAG_CAT, tag)
  }
  for (const [cat, arr] of Object.entries(rawTags || {})) visit(cat, arr)
  return out
}

// 把新出现的标签登记成「全局标签」:不挂在任何书上也能在标签设置里看到(与 add-global-tag 同一份数据)
const registerGlobalTags = (tags) => {
  try {
    if (!tags || typeof tags !== 'object') return 0
    let changed = 0
    if (!setting.globalTags || typeof setting.globalTags !== 'object') setting.globalTags = {}
    for (const [cat, arr] of Object.entries(tags)) {
      if (!Array.isArray(arr) || !arr.length) continue
      const cur = Array.isArray(setting.globalTags[cat]) ? setting.globalTags[cat].slice() : []
      const lower = new Set(cur.map(v => String(v).toLowerCase()))
      let dirty = false
      for (const name of arr) {
        const tag = String(name == null ? '' : name).trim()
        if (!tag) continue
        if (lower.has(tag.toLowerCase())) continue
        cur.push(tag)
        lower.add(tag.toLowerCase())
        // 登记「前端还没确认这个新增」,防止它随后整份保存时把它冲掉
        notePendingGlobalTag(cat, tag)
        dirty = true
        changed += 1
      }
      if (dirty && (cur.length || setting.globalTags[cat])) setting.globalTags[cat] = cur
    }
    if (changed) persistSettingNow()
    return changed
  } catch (e) { return 0 }
}

const runDownloadJob = (rec) => {
  // ★ 运行锁:同一条记录同一时刻只允许一个 worker。
  //   以前「暂停 → 立刻继续」会同时跑两个 worker —— 旧 worker 只在页边界检查 state.stopped,
  //   而这里一进来就把 state.stopped 重置成 false,等于把「暂停」撤销了:
  //   两个 worker 同时写同一批文件,进度来回跳、文件互相覆盖。
  if (rec.running) {
    // 已经在跑、而且没被要求停:直接什么也不做(连点两次「继续」不该起第二个 worker)
    if (!(rec.state && rec.state.stopped)) return rec.jobPromise || Promise.resolve()
    // 已经被要求停(刚点过暂停):把「用户还想继续」记在记录上,等这个 worker 真的退出后由 finally 接着跑,
    // 不用用户再点一次,也不会两个 worker 并行。
    rec.pendingResume = true
    return rec.jobPromise || Promise.resolve()
  }
  rec.running = true
  rec.pendingResume = false
  const state = rec.state || (rec.state = { stopped: false })
  state.stopped = false
  rec.status = 'downloading'
  rec.error = ''
  persistDownloads()
  emitToRenderer('eh-download-progress', publicDownload(rec))
  let lastEmit = 0
  const job = ehDownload.runGalleryDownload({
    galleryUrl: rec.url,
    title: rec.title,
    saveDir: rec.saveDir,
    // 续传必须沿用**第一次**解析出来的目录:以前每次重新推断,
    // 推断不一致(老目录名 / 带 gid 前缀)就会新建一个空目录从头下,
    // 用户看到的就是「点继续,已经下好的全部重下」
    dir: rec.dir || '',
    // EH 标注的页数:links 收集不全时(反爬/限速会少收十几条)用它兜底,
    // 不然封面会显示 235/218 这种 done 比 total 还大的计数
    pageCount: Number(rec.pageCount) || 0,
    // 速度限制(页数/时间):0 = 不限
    pageRate: Number(setting.downloadPageRate) || 0,
    pageRateSec: Number(setting.downloadPageRateSec) || 0,
    original: !!rec.original,
    proxy: setting.proxy,
    cookie: ehCookieHeader(),
    // 并发:默认 6(与 JHenTai downloadTaskConcurrency 的默认值一致;原来是 4,偏保守)
    concurrency: Math.max(1, Math.min(Number(setting.downloadConcurrency) || 6, 12)),
    // 速度限制(KB/s → 字节/秒);0 / 空 = 不限制
    speedLimit: Math.max(0, Number(setting.downloadSpeedLimit) || 0) * 1024,
    // 请求频率限制(照 JHenTai 的 Rate(maximum, period)):每 periodSec 秒最多 maxPerPeriod 个请求。
    // 这是「别被 EH 限速」最有效的一档;0 = 不限。
    maxPerPeriod: Math.max(0, Number(setting.downloadMaxPerPeriod) || 2),
    periodSec: Math.max(0.1, Number(setting.downloadPeriodSec) || 1),
    // ★进程级闸门(照 JHenTai 单一 executor):多本同时下也不会各开一份并发 ×N
    gate: ehGlobalRequestGuard,
    state,
    onProgress: (u) => {
      // ★存活判断:这条记录可能已经被用户删掉(删除时从 downloadTasks 里摘掉)。
      //   worker 只在页边界检查 state.stopped,收尾前还会推进好几次进度 ——
      //   以前每次都会广播 eh-download-progress,前端一看 id 不在就 unshift 回去,
      //   于是「删掉的记录又回来了」。这里一刀切:记录不在 Map 里就完全不推进、不广播。
      if (downloadTasks.get(rec.id) !== rec) return
      // 收页链接阶段(phase=links):只更新链接数,**不动 done/failed**。
      // 以前这里无条件 rec.done = u.done|0,而 links 阶段的 update 里 done 恒为 0 ——
      // 点「继续任务」后进度条先掉到 0、再把已下好的页数一遍爬回来,就是用户说的「短暂失灵」。
      if (u.phase === 'links') {
        rec.total = u.total || rec.total
        rec.phase = 'links'
        rec.linkCount = u.linkCount | 0
        if (u.dir) rec.dir = u.dir
        const now0 = Date.now()
        if (now0 - lastEmit > 400) {
          lastEmit = now0
          emitToRenderer('eh-download-progress', publicDownload(rec))
        }
        return
      }
      // total 取各路最大:links 数 / 上一次的值 / 已下+失败 / EH 标注页数。
      // links 收集可能少收(EH 限速时静默丢页),只用它会让 done 超过 total(235/218 这种)
      rec.total = Math.max(
        Number(u.total) || 0, Number(rec.total) || 0,
        (Number(u.done) || 0) + (Number(u.failed) || 0),
        (Number(rec.done) || 0) + (Number(rec.failed) || 0),
        Number(rec.pageCount) || 0
      )
      rec.done = u.done | 0
      rec.failed = u.failed | 0
      rec.bytes = u.bytes | 0
      rec.fallback = u.fallback | 0
      rec.gpBlocked = u.gpBlocked | 0
      // 站点级封禁:记到记录上,收尾时按 waiting 处理(见下面的 siteBlocked 分支)
      if (u.siteBlocked) rec.siteBlocked = String(u.siteBlocked)
      if (u.phase) rec.phase = u.phase
      if (u.linkCount) rec.linkCount = u.linkCount | 0
      if (u.total) { rec.phase = ''; rec.linkCount = 0 }
      if (u.lastError) rec.lastError = u.lastError
      // ★EH 真实页数(.gpc 里的 "of N images"):记下来,续传时当 knownPageCount 用。
      //   以前 pageCount 只在「从书架卡片发起下载」时由前端传,续传走记录没有这个值,
      //   下载器内 total 就缩成 links.length —— 少收几页时永远发现不了缺口。
      if (u.imageCount) rec.pageCount = Math.max(Number(rec.pageCount) || 0, Number(u.imageCount) || 0)
      // ★缺口页数:收尾对账算出来的「磁盘上还差几页」,判定能不能算「已完成」必须看它
      if (u.missing !== undefined) rec.missing = u.missing | 0
      if (u.missingRanges !== undefined) rec.missingRanges = String(u.missingRanges || '')
      if (u.dir) rec.dir = u.dir
      const now = Date.now()
      if (u.finished || now - lastEmit > 400) {
        lastEmit = now
        emitToRenderer('eh-download-progress', publicDownload(rec))
      }
    }
  }).then((r) => {
    // 下载器返回值里也带一份:onProgress 的最后一帧可能落在 stop 之前,不能只靠它
    if (r && r.siteBlocked) rec.siteBlocked = String(r.siteBlocked)
    // 自动重试的时间点:failed / waiting 都要在**这里**就算好。
    // 以前只给 failed 设,waiting 靠 autoRetryTick(每 30 秒扫一遍)「发现 nextRetryAt 是 0 就补上」——
    // 结果是等 GP 的任务要先白白多等一个 30 秒周期才开始倒计时,而且第一次扫描前 nextRetryAt=0
    // 会让界面上的「下次重试」显示不出来。
    const retryDelayMs = Math.max(1, Number(setting.retryIntervalMin) || 10) * 60000
    // ★站点级封禁/IP 限速:照 JHenTai 的 pause 语义 —— 停成「等待中」,按重试间隔自动再来,
    //   而不是标 failed 让用户看到一堆 ✗(旧实现把 ban 当逐页失败,结果每页砸 8 次重试)。
    if (rec.siteBlocked) {
      // ⚠ 必须放在「stopped → paused」之前:封禁时下载器也置了 state.stopped,
      //   若先判 paused,用户看到的就是「已暂停」而不是「等待中(等解封)」。
      rec.status = 'waiting'
      rec.error = rec.siteBlocked
      rec.nextRetryAt = Date.now() + retryDelayMs
      rec.siteBlocked = ''
    } else if ((rec.gpBlocked | 0) > 0) {
      // 原图被 EH 以「需要 GP」挡下:任务停在「等待中」——额度恢复后点「继续」接着下
      rec.status = 'waiting'
      rec.error = 'gp'
      rec.nextRetryAt = Date.now() + retryDelayMs
    } else {
      // 有页失败就标成 failed(可「继续」补:继续时会跳过已下好的文件),不是 done ——
      // 否则用户看到 ✗ 却没有任何按钮能补齐(JHenTai 的 downloadFailed 也是可重下的状态)
      // ★判「已完成」必须同时满足:没被停 + 没有失败页 + **磁盘上没有缺页**。
      //   以前只看 failed === 0,而续传时已有文件的页既不记 done 也不记 failed,
      //   于是 187/190 这种明显没下完的也被判成 done(用户报的「未下载完却完成了」)。
      // ★★再补一道「落地对账」(这次用户报的就是它):下载器给的 missing 只覆盖
      //   「它自己认为的 total」。total 的来源有三路(links / pageCount / EH 的 of N images),
      //   任何一路偏小 —— 比如 links 少收、pageCount 传 0、续传时记录里 total 被写小 ——
      //   missing 就是 0,任务照样被判 done。这里直接按 **磁盘上真实存在的页** 再数一遍:
      //     · 有总数(wantDisk > 0):缺一页就不算完成;
      //     · 没有总数(老记录):至少不能一页都没有。
      const missing = rec.missing | 0
      const onDisk = rec.dir ? countDownloadPages(rec.dir) : 0
      const wantDisk = Math.max(Number(rec.total) || 0, Number(rec.pageCount) || 0)
      const diskShort = wantDisk > 0 ? Math.max(0, wantDisk - onDisk) : (onDisk <= 0 ? 1 : 0)
      if (diskShort > 0 && missing === 0 && !rec.missingRanges) rec.missing = diskShort
      rec.status = state.stopped
        ? 'paused'
        : ((rec.failed | 0) === 0 && missing === 0 && diskShort <= 0 ? 'done' : 'failed')
      // ★ error 这一格是「失败原因」,只能放真实原因。
      //   以前这里把缺口叙述写进 error(「还缺 2 页(21-22),点「继续」补齐」),
      //   结果是界面上的失败原因被替换成一句统计 —— 用户要的是「为什么失败」。
      //   缺口信息本来就记在 missing / missingRanges 上,完成判定照用,不必占文案。
      if (rec.status === 'failed' && !rec.error) {
        rec.error = rec.lastError || '部分页面下载失败'
      }
      // ⚠ 这里 status 只可能是 done / failed / paused,不可能是 waiting(gpBlocked 已在上面的分支分流),
      //   以前写成 `status === 'failed' || status === 'waiting'`,后半句是永远不成立的死代码。
      rec.nextRetryAt = rec.status === 'failed' ? Date.now() + retryDelayMs : 0
    }
    // ★★封面收口(用户报的「下载完成的封面缺失是空白」的真因在这里)。
    //   以前只有「!rec.coverPath」才走本地兜底 —— 而 coverPath 往往**已经被 cacheDownloadCover
    //   写成了一张坏图**(EH 限速时回的 200 + 纯文本 / 半张图),于是永远兜不到本地第一页,
    //   界面上就是一块空白。现在改成:先验封面文件本身(体积 + 魔数),
    //   验不过就丢掉,再回退到下载目录里第一张**真正完好的图**。
    if (rec.coverPath) {
      let ok = false
      try {
        if (fs.existsSync(rec.coverPath)) ok = coverBufferOk(fs.readFileSync(rec.coverPath), '')
      } catch (e) { ok = false }
      if (!ok) rec.coverPath = ''
    }
    if (!rec.coverPath && rec.dir) {
      const local = firstImageInDir(rec.dir)
      if (local) rec.coverPath = local
    }
  }).catch((e) => {
    // ★收页阶段就撞上封禁:下载器抛的是带 siteError 的错误 —— 走「等待中 + 自动重试」,
    //   不能标 failed(否则解封后不会自己继续,用户得手动点)。
    if (e && e.siteError) {
      rec.status = 'waiting'
      rec.error = e.siteError
      rec.nextRetryAt = Date.now() + Math.max(1, Number(setting.retryIntervalMin) || 10) * 60000
      return
    }
    rec.status = state.stopped ? 'paused' : 'failed'
    rec.error = String((e && e.message) || e)
  }).finally(() => {
    rec.running = false
    // 「暂停之后立刻点了继续」:这次 worker 是被要求退出的,绝不能走下面的收尾流程
    // (会被标成 paused/failed、还可能在 onDownloadFinished 里被自动移动),直接接着起新 worker。
    if (rec.pendingResume && downloadTasks.get(rec.id) === rec) {
      rec.pendingResume = false
      rec.phase = ''
      rec.linkCount = 0
      runDownloadJob(rec)
      return
    }
    rec.pendingResume = false
    // ★关键:这条记录可能已经在下载过程中被用户删掉了(删除时把它从 downloadTasks 里摘掉)。
    //   以前这里无条件 persist + emit —— worker 在几秒后收尾,又把「已删除的记录」推回前端,
    //   前端 upsertDownloadRecord 一看 id 不在就 unshift 回去,于是「删掉的记录自己又回来了」。
    //   已经被删(或已被换成新的同名任务)就什么都不做。
    if (downloadTasks.get(rec.id) !== rec) return
    // 收尾时一定要退出 links 阶段:否则「继续」如果失败,phase 还停在 links、linkCount 还是 0,
    // 任务卡封面就会一直显示「0页」,把真实的 done/total 藏起来(用户反馈的「继续后变成 0 页」)
    if (rec.status === 'downloading') rec.status = 'failed'
    rec.phase = ''
    rec.linkCount = 0
    rec.finishedAt = Date.now()
    persistDownloads()
    emitToRenderer('eh-download-progress', publicDownload(rec))
    emitToRenderer('eh-download-done', publicDownload(rec))
    // 「完成」之后按设置处理:自动移动 / 移动后移除记录
    onDownloadFinished(rec)
  })
  // 留住这次跑的 promise:「重新下载」要等旧 worker 退出后再清文件重下
  // (worker 循环只在页边界检查 state.stopped,不能这边刚删文件它还在写)
  rec.jobPromise = job
  return job
}

// ---------- 下载的「全局闸门」(照 JHenTai:一个 executor 管所有下载)----------
// JHenTai 只有一个 EHExecutor:所有画廊、所有图片任务排在同一个队列里,共享
//   · concurrency(downloadTaskConcurrency,默认 6)= 同时最多几个请求在飞
//   · rate(maximum / period,默认 2 个 / 1 秒)= 每秒最多发几个请求
// 本项目的 runGalleryDownload 是「一本一个 worker 池」,每本各自持有 concurrency 与请求节流,
// 互相不知道对方的存在 —— 同时开 3 本 = 3×6=18 个请求在飞、18 个/秒,正好触发 EH 的
// 「This IP address has been temporarily banned due to an excessive request rate」。
// 这也正是「同一网络下 JHenTai 快得多」的另一面:JHenTai 从不越限,所以它从来不吃封禁,
// 而越限的这边会被限速/封禁拖成「最后几张永远下不完」。
// 这里补两个**进程级**的闸门,把并发与请求速率真正全局化。
let ehActiveRequests = 0
const ehWaitQueue = []
const ehMaxConcurrent = () => Math.max(1, Math.min(Number(setting.downloadConcurrency) || 6, 12))
const ehPump = () => {
  while (ehWaitQueue.length && ehActiveRequests < ehMaxConcurrent()) {
    const next = ehWaitQueue.shift()
    ehActiveRequests++
    next()
  }
}
// 全局槽:拿不到就排队(不是丢弃)
const ehSlot = (fn) => new Promise((resolve, reject) => {
  ehWaitQueue.push(() => {
    Promise.resolve()
      .then(fn)
      .then(resolve, reject)
      .finally(() => { ehActiveRequests = Math.max(0, ehActiveRequests - 1); ehPump() })
  })
  ehPump()
})
// 全局请求节流:照 JHenTai 的 Rate(maximum, period) 滑动窗口。
// ⚠ 不能只在模块加载时建一次:用户在设置里改了「每秒请求数」就得立刻生效,
//   否则改完还得重启才管用(和 JHenTai 的 executor.rate 是 setter 一个道理)。
let ehGlobalTick = null
let ehGlobalTickKey = ''
const ehTickFor = () => {
  const max = Math.max(1, Number(setting.downloadMaxPerPeriod) || 2)
  const sec = Math.max(0.1, Number(setting.downloadPeriodSec) || 1)
  const key = max + '/' + sec
  if (key !== ehGlobalTickKey) {
    ehGlobalTickKey = key
    ehGlobalTick = ehDownload.createRequestTicker(max, sec)
  }
  return ehGlobalTick
}
// 下载器用的「全局 acquire」:先过速率窗口,再抢并发槽
const ehGlobalAcquire = async () => {
  const tick = ehTickFor()
  if (tick) await tick.acquire()
}
// 用同一个滑窗把「取图片页 + 下图片」这两步都串起来 —— 由 modules/ehDownload 通过 options 注入
const ehGlobalRequestGuard = { acquire: ehGlobalAcquire, slot: ehSlot }

ipcMain.handle('eh-download-gallery', async (event, arg) => {
  const { url, title = '', cover = '', original = false, tags = null, category = '', titleJpn = '', rating = 0 } = arg || {}
  // 统一成绝对路径:记录里的 dir 会一直用到「重启后继续下载」和「预览找文件」,
  // 存相对路径的话换个工作目录就全找不到(预览空白、续传失效)。
  // 下载窗口里可以指定位置(saveDir):不传就用设置里的下载目录。
  // ★解析规则见 resolveDownloadRoot:相对路径以**用户数据目录**为基准(不是进程 cwd),
  //   另一端形式的绝对路径(/vol1/... 在 Windows 上)直接报错,不再静默拼成 C:\vol1。
  // ★★只读账户(viewer)不允许自定义 saveDir:eh-download-* 已经对只读账户开放,
  //   如果再让它传任意绝对路径,等于把「往本机任意可写目录写文件」的能力给了只读账户
  //   (实测传 saveDir:"C:\\Users\\x\\Desktop" 就能落地)。所以 viewer 一律用设置里的
  //   downloadPath,并再叠一道 mustUnder 双向校验(即使 downloadPath 自身被写成怪路径也出不去)。
  const restricted = isRestrictedCaller(event)
  const downloadBase = resolveDownloadRoot(String(setting.downloadPath || '').trim()).dir
  const wantDir = restricted
    ? String(setting.downloadPath || '').trim()
    : (String((arg && arg.saveDir) || '').trim() || String(setting.downloadPath || '').trim())
  const root = resolveDownloadRoot(wantDir, restricted ? { mustUnder: downloadBase } : {})
  const saveDir = root.dir
  if (!url) return { ok: false, error: 'badUrl' }
  // 下载目录不可用:回一个「可操作」的错误(带 hint 与 action),而不是只丢一句 noPath
  if (!saveDir) return downloadRootError(root.error)
  // ★去重(与绅士漫画 wnacg-download 同一套三态):同一本画廊同一时刻只允许一条任务。
  //   以前拿到入参就直接 id: nanoid() 建记录 → 连点三次就是三条任务同时往同一目录写同一批文件。
  const gid = ehGalleryGid(url)
  if (gid) {
    const dup = Array.from(downloadTasks.values()).find(t =>
      t && !t.movedTo && ehGalleryGid(t.url) === gid)
    if (dup) {
      // 已经下完:只把这条记录再广播一次(前端按 id 覆盖,不会多一条)
      if (dup.status === 'done') {
        emitToRenderer('eh-download-progress', publicDownload(dup))
        return { ok: true, duplicate: true, duplicateReason: 'done', task: publicDownload(dup) }
      }
      // 真的在跑:直接返回,不新建
      if (dup.running === true && !(dup.state && dup.state.stopped)) {
        emitToRenderer('eh-download-progress', publicDownload(dup))
        return { ok: true, duplicate: true, duplicateReason: 'running', task: publicDownload(dup) }
      }
      // 暂停 / 失败 / 没在跑:就地续传(运行锁由 runDownloadJob 自己处理,这里不手动设 running)
      dup.error = ''
      dup.finishedAt = 0
      emitToRenderer('eh-download-progress', publicDownload(dup))
      runDownloadJob(dup)
      return { ok: true, duplicate: true, duplicateReason: 'paused', task: publicDownload(dup) }
    }
  }
  // ★持久层兜底:内存里没有活着的任务,但下载记录表(download-history.json)可能记过一本。
  //   两个开关与绅士漫画同义:重复时不下载 / 重复时提示(由前端弹确认)。
  if (!(arg && arg.ignoreHistory)) {
    const hitHist = findHistoryByGid(gid)
    if (hitHist) {
      if (setting.downloadHistorySkipDup) {
        return { ok: true, skippedDuplicate: true, history: hitHist }
      }
      if (setting.downloadHistoryWarnOnDup) {
        return { ok: false, duplicateInHistory: true, history: hitHist }
      }
    }
  }
  const rec = {
    id: nanoid(), url, title, cover, original: !!original, saveDir,
    // EH 标注的页数(卡片/详情里带的):links 收集不全时用它兜底总数
    pageCount: Number(arg && arg.pageCount) || 0,
    // 画廊标签随下载一起记下来(下载记录里显示 / 移动到本地库时写进书库,不用再连 EH 去取)
    tags: (tags && typeof tags === 'object') ? tags : {},
    category: String(category || ''), titleJpn: String(titleJpn || ''), rating: Number(rating) || 0,
    total: 0, done: 0, failed: 0, bytes: 0, status: 'downloading', error: '',
    createdAt: Date.now(), finishedAt: 0, state: { stopped: false }
  }
  downloadTasks.set(rec.id, rec)
  runDownloadJob(rec)
  // 封面存本地(后台做,不阻塞任务开始):成功后面板直接读本地图
  cacheDownloadCover(rec).catch(() => {})
  return { ok: true, task: publicDownload(rec) }
})

// 单页下载:直接存到下载目录(不建画廊子目录)
ipcMain.handle('eh-download-page', async (event, arg) => {
  const { url, originalUrl = '', pageUrl = '', original = false, name = '' } = arg || {}
  // 与整本下载同一套解析规则(相对路径按用户数据目录;另一端的绝对路径明确报错)
  const root = resolveDownloadRoot(String(setting.downloadPath || '').trim())
  const saveDir = root.dir
  if (!saveDir) return downloadRootError(root.error)
  try {
    const r = await ehDownload.downloadOnePage({
      url, originalUrl, pageUrl, original, name, saveDir,
      proxy: setting.proxy, cookie: ehCookieHeader()
    })
    return { ok: true, ...r }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
})

ipcMain.handle('eh-download-records', async () => {
  // 顺手把老记录的封面补成本地文件(后台,不阻塞返回)
  backfillDownloadCovers()
  // total 兜底:links 收集不全的记录会是 done+failed > total(如 235/218,实际 236 页),
  // 这里每次读记录都按 done+failed 修正一次,封面上的计数不会再出现「已下数比总数还大」
  for (const t of downloadTasks.values()) {
    const fixed = Math.max(Number(t.total) || 0, (Number(t.done) || 0) + (Number(t.failed) || 0), Number(t.pageCount) || 0)
    if (fixed !== t.total) { t.total = fixed }
  }
  // 老记录(当时还没做「标签随下载一起抓」)顺手补一次标签,右栏才显示得出来
  for (const t of wnacgDownloadTasks.values()) backfillWnacgTags(t)
  // 逐页图记录:dir 可能指向套娃目录的外层(历史 bug),那一层没图 → 阅读器打开是空白。
  // 这里在返回记录前自愈一次,面板/预览/阅读器拿到的都是「真正有图片的那一层」。
  let healed = false
  for (const t of wnacgDownloadTasks.values()) {
    if (!t || t.mode !== 'read' || t.movedTo) continue
    if (!fs.existsSync(String(t.dir || ''))) {
      // 记录里的目录已经不在了(被移动/被整理掉):按 saveDir + 书名 重新算一遍
      const guess = wnacgFolderOf(t)
      if (guess && fs.existsSync(guess)) { t.dir = guess; healed = true }
    } else {
      const best = wnacgBestImageDir(t.dir)
      if (best && best !== t.dir) { t.dir = best; healed = true }
    }
  }
  if (healed) persistWnacgDownloads()
  // 紳士漫畫的记录一起回:前端打开/刷新右栏时也能看到(进度事件之外的一条兜底路径)
  return { ok: true, tasks: downloadList().concat(wnacgDownloadList()) }
})

// 诊断用:完整跑一次下载(到临时目录),把过程与错误原样带出来
ipcMain.handle('eh-debug-download', async (event, arg) => {
  const url = String((arg && arg.url) || '')
  const saveDir = String((arg && arg.dir) || '/tmp/debug-dl')
  if (!url) return { ok: false, error: 'noUrl' }
  const linkStats = {}
  const seen = []
  try {
    const r = await ehDownload.runGalleryDownload({
      galleryUrl: url, title: 'debug', saveDir, original: false,
      proxy: setting.proxy, cookie: ehCookieHeader(), concurrency: 4, state: {},
      gate: ehGlobalRequestGuard,
      onProgress: (u) => { seen.push({ total: u.total | 0, done: u.done | 0, dir: u.dir || '', phase: u.phase || '', linkCount: u.linkCount | 0 }) }
    })
    return { ok: true, result: { dir: r.dir, total: r.total, done: r.done, failed: r.failed, bytes: r.bytes }, first: seen.slice(0, 3), last: seen.slice(-2) }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), first: seen.slice(0, 3) }
  }
})

// 诊断用:在应用进程里跑一次「收页链接」,把过程信息带出来(排查「一条链接都收不到」)
ipcMain.handle('eh-debug-links', async (event, arg) => {
  const url = String((arg && arg.url) || '')
  if (!url) return { ok: false, error: 'noUrl' }
  const stats = {}
  try {
    const t0 = Date.now()
    const links = await ehLogin.listGalleryPageLinks(url, {
      proxy: setting.proxy, cookie: ehCookieHeader(), limit: 5000, maxPages: 200, stats,
      gate: ehGlobalRequestGuard
    })
    return { ok: true, ms: Date.now() - t0, count: links.length, first: links.slice(0, 2), stats }
  } catch (e) {
    return { ok: false, ms: 0, error: String((e && e.message) || e), stats }
  }
})

// 下载预览用:这个任务目录里每一页到底下了没有(按 1.webp / 02.jpg 这种序号文件名对应页码)。
// 返回定长数组,没下到的位置是 null —— 前端用「空白 + 进度圈」补上。
ipcMain.handle('eh-download-files', async (event, arg) => {
  // 目录可能是相对路径(下载设置里填的是相对路径时),一律按「用户数据目录」基准转绝对路径:
  // 否则 fs.readdirSync 会按进程 cwd 去找,读不到就返回空,前端表现为「预览什么都没有」;
  // 而且拼出来的图片路径也得是绝对的,file:// 才能加载。
  const rawDir = String((arg && arg.dir) || '')
  const dir = rawDir ? resolveDownloadRoot(rawDir).dir : ''
  const total = Math.max(0, Number((arg && arg.total) || 0))
  // ★只读账户:只能看 downloadPath 里的文件。
  //   以前 arg.dir 直接 path.resolve + readdirSync,等于给了「枚举本机任意目录 + 拿到绝对路径和体积」
  //   的能力(网页版 viewer 传 C:\Users\x 就能列出来)。这里在解析后加一道 mustUnder 闸门,
  //   越界直接回空(前端只会显示「没有可预览的页」,不会拿到任何目录信息)。
  const restricted = isRestrictedCaller(event)
  if (restricted && dir) {
    const downloadBase = resolveDownloadRoot(String(setting.downloadPath || '').trim()).dir
    if (!downloadBase || !isUnder(dir, downloadBase)) {
      return { ok: false, error: 'outsideDownloadPath', files: [], total: 0, task: null }
    }
  }
  // 任务状态:用来区分「这一页还没轮到」和「这一页试过但失败了」,
  // 预览里前者显示等待,后者显示失败(用户要的「没好的就显示进度」)。
  const taskId = String((arg && arg.id) || '')
  // 绅士漫画记录在另一个 Map 里:不认这一条的话,它的预览永远是「没有可预览的页」
  const wnacgTask = taskId ? wnacgDownloadTasks.get(taskId) : null
  const task = taskId ? (downloadTasks.get(taskId) || wnacgTask) : null
  // 全程按「任务已知的总页数」出定长数组:目录里只有前 7 张时也要有 8、9 两格占位,
  // 这样预览永远是「整本的样子」,不会因为还没下到而缺一块(用户反馈的问题)。
  const count = total
  const skeleton = Array.from({ length: count }, () => null)
  const taskJson = () => (wnacgTask ? publicWnacgTask(wnacgTask) : (task ? publicDownload(task) : null))
  if (!dir) return { ok: true, files: skeleton, total: count, task: taskJson() }
  let names = []
  try {
    names = fs.readdirSync(dir)
  } catch (e) {
    return { ok: true, files: skeleton, total: count, task: taskJson() }
  }
  const byIndex = new Map()
  for (const name of names) {
    const m = /^(\d+)\.[a-z0-9]+$/i.exec(name)
    if (!m) continue
    const index = Number(m[1]) - 1
    const full = path.join(dir, name)
    let size = 0
    try { size = fs.statSync(full).size } catch (e) { size = 0 }
    if (size > 0) byIndex.set(index, { index, path: full, size, name })
  }
  // 目录里出现了超出记录总数的文件(记录里的 total 偏小):按实际文件数补长,
  // 否则多下的页会被截掉、用户以为没下全。
  const maxIndex = byIndex.size ? Math.max(...byIndex.keys()) + 1 : 0
  const finalCount = Math.max(count, maxIndex)
  const files = Array.from({ length: finalCount }, (_, i) => byIndex.get(i) || null)
  return { ok: true, files, total: finalCount, task: taskJson() }
})

// 删掉某条下载记录留下的封面缓存文件。
// 下载封面存在 <数据目录>/download-covers/<任务id>.<ext>,按 id 前缀 + 记录里的 coverPath 两路清,
// 两条路径都失败也无所谓(force:true 忽略异常):残留文件只是占几 KB 盘,不会再复活记录。
const removeDownloadCoverFiles = (rec) => {
  if (!rec) return
  const coverDir = path.resolve(DOWNLOAD_COVER_DIR)
  const inCoverDir = (p) => {
    const s = String(p || '')
    if (!s) return false
    return path.resolve(s).startsWith(coverDir + path.sep)
  }
  try {
    if (rec.coverPath && inCoverDir(rec.coverPath)) fs.rmSync(rec.coverPath, { force: true })
  } catch (e) { /* 忽略 */ }
  const id = String(rec.id || '')
  if (!id) return
  try {
    if (!fs.existsSync(coverDir)) return
    for (const name of fs.readdirSync(coverDir)) {
      if (!name.startsWith(id + '.')) continue
      try { fs.rmSync(path.join(coverDir, name), { force: true }) } catch (e) { /* 忽略 */ }
    }
  } catch (e) { /* 目录读不了:忽略 */ }
}

ipcMain.handle('eh-download-action', async (event, arg) => {
  const { id, action } = arg || {}
  const t = downloadTasks.get(id)
  if (!t) return { ok: false, error: 'notFound' }
  // ★只读账户只能操作「落在下载目录内」的记录:resume 会往 rec.saveDir 继续写,
  //   restart 更狠 —— 先 rmSync(t.dir) 再重下。记录里的 saveDir 是建任务时定下来的,
  //   管理员以前用「自定义目录」下过的老记录(比如 D:\other)如果被 viewer 重下,
  //   就等于绕开了 eh-download-gallery 的那道闸门(还带删除)。
  //   桌面版/管理员:isRestrictedCaller 为 false,直接放行(行为不变)。
  const ensureInsideDownloadPath = () => {
    if (!isRestrictedCaller(event)) return ''
    const downloadBase = resolveDownloadRoot(String(setting.downloadPath || '').trim()).dir
    const recBase = resolveDownloadRoot(String(t.saveDir || '').trim()).dir
    if (!downloadBase || !recBase || !isUnder(recBase, downloadBase)) return 'outsideDownloadPath'
    if (t.dir && !isUnder(t.dir, downloadBase)) return 'outsideDownloadPath'
    return ''
  }
  if (action === 'pause') {
    if (t.state) t.state.stopped = true
    t.status = 'paused'
    persistDownloads()
    emitToRenderer('eh-download-progress', publicDownload(t))
    return { ok: true }
  }
  if (action === 'resume') {
    // ★已经「移动」过的记录不能再续传:移动把 rec.dir 指到了本地库里的书目录,
    //   继续下载会往库里继续写文件、多余页还按序号塞进去 —— 用户看到的就是
    //   「移动完的漫画又在重新下载」。真要补页请用「重新下载」(会清干净再下到下载目录)。
    if (t.movedTo) return { ok: false, error: 'alreadyMoved' }
    // 只读账户:记录必须落在下载目录内(否则就是在往别处写)
    const denied = ensureInsideDownloadPath()
    if (denied) return { ok: false, error: denied }
    // 手动继续 = 重新开始计数(自动重试的次数归零)
    t.retryCount = 0
    t.nextRetryAt = 0
    // ★运行锁在 runDownloadJob 里:旧 worker 还没退出时,这里只会把「要继续」记成 pendingResume,
    //   由那个 worker 收尾时自动接着跑 —— 不会再出现「两个 worker 同时写同一批文件」。
    runDownloadJob(t)
    return { ok: true, pending: !!t.pendingResume }
  }
  if (action === 'restart') {
    // 重新下载(下载记录预览页右键):停掉正在跑的 worker → 等它退出 → 清掉已下好的文件
    // → 计数归零 → 重新入队。断点续传会跳过已存在的文件,所以「重下」必须显式删文件。
    // 只读账户:这一步会 rmSync(t.dir),必须先过「记录在下载目录内」的闸门
    const denied = ensureInsideDownloadPath()
    if (denied) return { ok: false, error: denied }
    // 「切换源重新下载」:EH 的源就是「原图 / 普通图」。
    // 传了 original 就先改记录的取图口径,再照 restart 的流程从头下 ——
    // 文件名/目录不变,改的只是每页取哪个 URL(原图链接要 GP,拿不到自动退回普通图)。
    if (arg && typeof arg.original === 'boolean' && !!t.original !== arg.original) {
      t.original = arg.original
      emitToRenderer('eh-download-progress', publicDownload(t))
    }
    if (t.state) t.state.stopped = true
    // 已经移到库里的记录:重新下载要回到**下载目录**、按原来的目录名重建,
    // 绝不能把库里的那本书当成下载目录(会写坏用户已入库的漫画)。
    if (t.movedTo) {
      t.movedTo = ''
      t.dir = ''
      if (t.saveDir) {
        const gidMatch = /\/g\/(\d+)\//.exec(String(t.url || ''))
        const plain = ehDownload.sanitizeName(t.title || '')
        const gid = gidMatch ? gidMatch[1] : ''
        // saveDir 也走同一个解析入口:相对路径按用户数据目录算,另一端的绝对路径就当没有(留空由下载时重算),
        // 绝不拿 path.resolve 把 /vol1/... 拼成 C:\vol1\...
        const base = resolveDownloadRoot(String(t.saveDir)).dir
        t.dir = base ? path.join(base, plain ? (gid ? gid + ' - ' + plain : plain) : '') : ''
      }
    }
    const doRestart = () => {
      try {
        if (t.dir) fs.rmSync(t.dir, { recursive: true, force: true })
      } catch (e) { /* 目录本来就不存在:忽略 */ }
      t.done = 0
      t.failed = 0
      t.bytes = 0
      t.total = 0
      t.error = ''
      t.lastError = ''
      t.phase = ''
      t.linkCount = 0
      t.finishedAt = 0
      persistDownloads()
      runDownloadJob(t)
    }
    const prev = t.jobPromise
    if (prev && typeof prev.then === 'function') {
      // 任务正在跑:等这次 worker 收尾(它看到 stopped 会在页边界退出)再重下
      prev.then(doRestart, doRestart)
    } else {
      // 暂停/失败/等待中的任务没有在跑的 worker,直接重下
      setTimeout(doRestart, 0)
    }
    return { ok: true }
  }
  if (action === 'delete' || action === 'deleteWithFiles') {
    // ★先让正在跑的 worker 停下,再删记录 —— 这是「删不掉 / 删了又回来」的另一半原因:
    //   以前只删 Map 里的记录,worker 还在往下写文件、还在推进度,几秒后记录就被推回来了。
    if (t.state) t.state.stopped = true
    // ⚠ 已移到本地库的记录:t.dir 指向的是**库里的漫画**了,这里只删记录、绝不删文件
    //   (要删书请去书架那边删,那边才会同时清理数据库/封面)
    const dirToRemove = (action === 'deleteWithFiles' && t.dir && !t.movedTo) ? path.resolve(t.dir) : ''
    // 先把记录摘掉(立刻生效,前端马上看不到),
    // 文件放到 worker 完全退出之后再删 —— 否则 worker 正在写的文件会让 rmSync 报 EBUSY/EPERM,
    // 残留的半截文件下次又会被当成「已下载」跳过。
    downloadTasks.delete(id)
    persistDownloads()
    emitToRenderer('eh-download-removed', { id })
    // 封面缓存也一并清掉:否则「删了又回来」还有第三条路 ——
    // 后台补封面(backfillDownloadCovers / cacheDownloadCover)拿着旧 id 继续回写。
    // 放在摘记录之后(已是最后一步),删文件失败也不影响记录本身已经消失。
    removeDownloadCoverFiles(t)
    const cleanup = () => {
      if (!dirToRemove) return
      // 只删「下载目录」里的东西:绝不能因为路径被改过而删到库里的书(双保险)
      const stillInDownloadPath = (() => {
        const base = String(t.saveDir || '').trim()
        if (!base) return false
        const b = path.resolve(base)
        return dirToRemove === b || dirToRemove.startsWith(b + path.sep)
      })()
      if (!stillInDownloadPath) return
      try { fs.rmSync(dirToRemove, { recursive: true, force: true }) } catch (e) { /* 忽略 */ }
    }
    const prev = t.jobPromise
    if (prev && typeof prev.then === 'function') prev.then(cleanup, cleanup)
    else setTimeout(cleanup, 0)
    return { ok: true }
  }
  return { ok: false, error: 'badAction' }
})

// 清空记录(只删记录,不动已下载的文件)
ipcMain.handle('eh-download-clear', async () => {
  // 先停掉所有在跑的 worker:否则它们收尾时又把记录推回前端(「清空后记录又冒出来」)
  const cleared = Array.from(downloadTasks.values())
  for (const t of cleared) {
    if (t && t.state) t.state.stopped = true
  }
  downloadTasks.clear()
  persistDownloads()
  // 紳士漫畫记录也在同一个右栏里:「清空记录」必须一起清,否则重启后端又冒出来
  wnacgDownloadTasks.clear()
  persistWnacgDownloads()
  // 封面缓存跟着清掉(不然以后按旧 id 补封面还能把图写回来)
  for (const t of cleared) removeDownloadCoverFiles(t)
  // 广播一次「已整体清空」:前端据此清空列表 + 记时间戳,
  // 免得它自己手上那份旧列表 / 迟到的进度事件又把记录塞回来。
  emitToRenderer('eh-download-cleared', { at: Date.now() })
  return { ok: true, tasks: [] }
})

// 数一个目录里的图片数(移动到本地库时要写 pageCount)
const countFolderImages = (dir) => {
  const IMG_RE = /\.(jpe?g|png|webp|gif|bmp|avif|jxl|tiff?)$/i
  try {
    return fs.readdirSync(dir).filter(f => IMG_RE.test(f)).length
  } catch (e) { return 0 }
}

// 补写某条下载记录的画廊标签(老记录没有标签:前端现拉一次详情,拉到了存回来)
ipcMain.handle('eh-download-set-tags', async (event, arg) => {
  const { id, tags, category = '', titleJpn = '', rating = 0 } = arg || {}
  const t = downloadTasks.get(id)
  if (!t) return { ok: false, error: 'notFound' }
  if (tags && typeof tags === 'object' && Object.keys(tags).length) t.tags = tags
  if (category) t.category = String(category)
  if (titleJpn) t.titleJpn = String(titleJpn)
  if (Number(rating)) t.rating = Number(rating)
  persistDownloads()
  emitToRenderer('eh-download-progress', publicDownload(t))
  return { ok: true, task: publicDownload(t) }
})

// 失败任务定时重试:主进程里每 30 秒扫一遍(NAS 常驻,关掉网页照样重试)。
// 设置:retryEnabled 开关 / retryIntervalMin 间隔分钟 / retryTimes 最多重试几次。
const autoRetryTick = () => {
  try {
    const cfg = setting || {}
    if (!cfg.retryEnabled) return
    const max = Math.max(0, Number(cfg.retryTimes) || 0)
    if (!max) return
    const mins = Math.max(1, Number(cfg.retryIntervalMin) || 10)
    const now = Date.now()
    for (const rec of downloadTasks.values()) {
      if (rec.status !== 'failed' && rec.status !== 'waiting') continue
      if ((rec.retryCount | 0) >= max) continue
      // 兜底:`nextRetryAt` 正常由 runDownloadJob 收尾时设好(failed/waiting 都会设),
      // 只有「老版本存下来的记录」或别的路径漏设时才会是 0 —— 这时补一个间隔,等下一轮再真正重试。
      if (!rec.nextRetryAt) { rec.nextRetryAt = now + mins * 60000; continue }
      if (now < rec.nextRetryAt) continue
      rec.retryCount = (rec.retryCount | 0) + 1
      rec.nextRetryAt = 0
      sendMessageToWebContents(`自动重试(${rec.retryCount}/${max}):${rec.title || rec.url}`)
      runDownloadJob(rec)
    }
  } catch (e) { /* 定时器里别抛 */ }
}
setInterval(autoRetryTick, 30000)

// ---------- 单页重新下载(预览页右键)----------
// ★2026-11-29 重做。旧实现是「同步 await 一整轮 listGalleryPageLinks」:
//   limit 5000 / maxPages 200 —— 一本 584 页的画廊要并发翻 30 个分页,每个分页重试 5 次 × 20s,
//   站点限速/代理抽风时一次点击就能挂好几分钟。前端那条 fetch 一直不结束,浏览器**同源只有 6 条连接**,
//   点几次「重新下载」就把连接池占满 —— 图片、SSE 推送、其它按钮全部发不出去。
//   用户报的「多次操作后点击无效 / 浏览器重新打开一直转圈」就是这么来的。
// 现在:
//   ① 只解析「这一页所在的那个缩略图分页」(resolvePageHrefByIndex),请求数与整本页数无关;
//   ② 立刻回包 {ok:true, queued:true},前端马上能显示「正在重下第 N 页」,不再占着连接;
//   ③ 同一任务同一页只跑一个,连点不会叠加成 6 个并发;
//   ④ 结果走 SSE(eh-download-page-result),并把记录按磁盘重数后推一次进度,
//     任务记录上的 ✗ / 进度跟着变 —— 不再是「点完两边都没反应」。
const pageRedownloadJobs = new Map() // `${id}:${index}` -> Promise

// 把某个页号名下的旧文件清掉(只清同号、不同扩展名的):换了扩展名时不能让目录里留两页。
const removeSiblingPageFiles = (dir, idx, keepName) => {
  try {
    const want = idx + 1
    for (const f of fs.readdirSync(dir)) {
      if (f === keepName) continue
      const m = /^(\d+)\.[a-z0-9]+$/i.exec(f)
      if (!m || Number(m[1]) !== want) continue
      try { fs.unlinkSync(path.join(dir, f)) } catch (e) { /* 删不掉就留着,不影响新文件 */ }
    }
  } catch (e) { /* 目录读不了:交给上层报错 */ }
}

const runSinglePageRedownload = async (rec, idx) => {
  const found = await ehDownload.resolvePageHrefByIndex(rec.url, idx, {
    proxy: setting.proxy, cookie: ehCookieHeader(), gate: ehGlobalRequestGuard, maxAttempts: 2
  })
  if (!found || !found.href) throw new Error('noPage')
  const info = await ehDownload.resolveImagePage(found.href, { proxy: setting.proxy, cookie: ehCookieHeader() })
  // 原图任务下原图;拿不到原图链接才用普通图(与整本下载的口径一致)
  const target = rec.original ? (info.originalUrl || info.url) : info.url
  if (!target) throw new Error('noImageUrl')
  // 与整本下载同一套位数规则(至少 4 位,且优先沿用目录里已有文件的位数),
  // 否则「单页重下」会存成另一个文件名 —— 整本续传永远认为这一页没下好。
  const total = Math.max(Number(rec.total) || 0, Number(rec.pageCount) || 0, Number(found.total) || 0, idx + 1)
  const pad = ehDownload.indexPad(rec.dir, total)
  const name = String(idx + 1).padStart(pad, '0') + '.' + ehDownload.extOf(target)
  const file = path.join(rec.dir, name)
  const bytes = await ehDownload.downloadFile(target, file, {
    proxy: setting.proxy, cookie: ehCookieHeader(), referer: found.href,
    // 单页总预算:死节点「连上但一个字节不给」时不要无限等
    deadline: Date.now() + 90000
  })
  // 换扩展名(旧 .jpg → 新 .webp)时把同号的旧文件清掉
  removeSiblingPageFiles(rec.dir, idx, name)
  return { path: file, bytes: bytes | 0, total }
}

// 单页重下之后按磁盘重数页数(和整本收尾的「落地对账」同一把尺子),
// 只动 done / failed / missing,不把正在跑的任务状态改成 done。
const syncDownloadRecordPages = (rec, pageOk, errText) => {
  if (!rec || !rec.dir) return
  let onDisk = 0
  try { onDisk = countDownloadPages(rec.dir) } catch (e) { return }
  rec.done = onDisk
  const total = Math.max(Number(rec.total) || 0, Number(rec.pageCount) || 0, onDisk)
  if (total) {
    rec.total = total
    rec.missing = Math.max(0, total - onDisk)
  }
  const prevFailed = Number(rec.failed) || 0
  // 重下成功 = 这一页从「缺」变成「有」,失败数跟着-1;失败则+1,别让 ✗ 永远停在旧值
  rec.failed = pageOk ? Math.max(0, prevFailed - 1) : Math.min(total || prevFailed + 1, prevFailed + 1)
  // 失败数不能超过「磁盘上真实缺的页数」:否则界面上 ✗ 比「还缺 N 页」还大,自相矛盾
  if (total) rec.failed = Math.min(rec.failed, rec.missing | 0)
  if (!pageOk && errText) {
    rec.lastError = String(errText)
    // 只在没有更具体原因时补位:真实原因永远优先(与 downloadHintText 的口径一致)
    if (!rec.error) rec.error = rec.lastError
  }
  if (rec.status === 'done' && ((rec.missing | 0) > 0 || rec.failed > 0)) rec.status = 'failed'
  if (rec.status === 'failed' && (rec.missing | 0) === 0 && rec.failed === 0) rec.status = 'done'
}

ipcMain.handle('eh-download-page-by-index', async (event, arg) => {
  const { id, index } = arg || {}
  const rec = downloadTasks.get(id)
  if (!rec) return { ok: false, error: 'notFound' }
  if (!rec.dir) return { ok: false, error: 'noDir' }
  // 已移到本地库的记录:rec.dir 指向库里的书,单页重下会往书里写文件
  if (rec.movedTo) return { ok: false, error: 'alreadyMoved' }
  // 整本还在下:worker 正在写同一批序号文件,此时单页重下会和它抢同一个文件名。
  // 与其写坏,不如明确告诉用户「先暂停」(errBusy:正在处理中)。
  if (rec.running) return { ok: false, error: 'downloading' }
  // 只读账户:记录必须落在下载目录内(与 eh-download-action 的闸门同一口径)
  if (isRestrictedCaller(event)) {
    const downloadBase = resolveDownloadRoot(String(setting.downloadPath || '').trim()).dir
    const recBase = resolveDownloadRoot(String(rec.saveDir || '').trim()).dir
    if (!downloadBase || !recBase || !isUnder(recBase, downloadBase)) return { ok: false, error: 'outsideDownloadPath' }
    if (!isUnder(rec.dir, downloadBase)) return { ok: false, error: 'outsideDownloadPath' }
  }
  const idx = Math.max(0, Number(index) | 0)
  const key = String(id) + ':' + idx
  if (pageRedownloadJobs.has(key)) return { ok: true, queued: true, deduped: true }
  const job = (async () => {
    let result = null
    try {
      const r = await runSinglePageRedownload(rec, idx)
      result = { ok: true, id, index: idx, path: r.path, bytes: r.bytes }
    } catch (e) {
      const siteError = (e && e.siteError) ? String(e.siteError) : ''
      // 错误文案会直接进界面/记录:把 HTML 片段剥掉并截断,别让用户看到一坨标签
      const raw = siteError || String((e && e.message) || e)
      const clean = raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120)
      result = {
        ok: false, id, index: idx,
        error: clean || 'failed'
      }
    }
    // 记录可能已经在下载过程中被删掉/被同名新任务顶掉(与 runDownloadJob 的收尾同一个判据)
    if (downloadTasks.get(rec.id) === rec) {
      syncDownloadRecordPages(rec, !!result.ok, result.ok ? '' : result.error)
      persistDownloads()
      emitToRenderer('eh-download-progress', publicDownload(rec))
    }
    emitToRenderer('eh-download-page-result', result)
    return result
  })()
  pageRedownloadJobs.set(key, job)
  job.catch(() => {}).then(() => {
    if (pageRedownloadJobs.get(key) === job) pageRedownloadJobs.delete(key)
  })
  return { ok: true, queued: true }
})

// 把下载好的漫画移动到本地库文件夹(或任意文件夹)。
// 除了搬文件,还要「迁移数据」:在目标所属的库里登记这本书(标题/标签/页数),
// 并用库自己的封面目录生成封面 —— 这样移过去就在书架里直接能看到,不用再全库扫描。
// 只列子目录(给「本地库文件夹选择器」按需加载用)
ipcMain.handle('list-subfolders', async (event, dir) => {
  try {
    const p = path.resolve(String(dir || ''))
    const entries = fs.readdirSync(p, { withFileTypes: true })
    return {
      ok: true,
      dirs: entries.filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => e.name).sort((a, b) => a.localeCompare(b))
    }
  } catch (e) { return { ok: false, dirs: [], error: String((e && e.message) || e) } }
})

// 真正执行移动(供 IPC 与「下载完成后自动移动」复用)
const runMoveDownloads = async (ids, targetRoot, opts = {}) => {
  // 「移动到本地库」会建库记录 + 生成封面(写库),离线模式必须拒绝:
  // 否则会在不可达的库路径上登记书、把封面写进 .offline 假库,盘回来后就变成脏数据。
  if (rejectIfLibraryOffline('移动下载到漫画库')) {
    return { ok: false, error: '漫画库暂不可用(磁盘未挂载)', results: (ids || []).map(id => ({ id, ok: false, error: 'libraryOffline' })) }
  }
  const removeAfterMove = opts.removeAfterMove !== false && !!setting.downloadRemoveAfterMove
  targetRoot = path.resolve(String(targetRoot || '').trim())
  try { fs.mkdirSync(targetRoot, { recursive: true }) } catch (e) { /* 已存在或建不了,后面逐个报错 */ }
  const results = []
  for (const id of ids) {
    const rec = downloadTasks.get(id)
    if (!rec) { results.push({ id, ok: false, error: 'notFound' }); continue }
    // 正在下的不给动(会写坏文件)
    if (rec.status === 'downloading') {
      results.push({ id, ok: false, error: 'downloading', title: rec.title || '' })
      continue
    }
    // ★ 源路径 = 这条任务真正下出来的那一件,不是「一定有 dir」。
    //   逐页图线路(wnacg read)才写 dir;Server1/2 下回来的是**单个 zip**,记在 filePath 里,
    //   dir 是空串 —— 以前这里只认 rec.dir,于是「压缩包解压后移动」对 zip 直接走 noDir,
    //   勾了设置也完全没反应(用户报的问题 2)。
    const src = rec.dir
      ? path.resolve(rec.dir)
      : (rec.filePath ? path.resolve(rec.filePath) : '')
    // ★ 两种「找不到」必须分开报,不然界面上只会得到一串 noDir:
    //   · noRecordDir —— 记录里根本没有路径(从没下完 / 记录被清过),得重新下载;
    //   · srcMissing  —— 记录里有路径,但磁盘上没了(被手动挪走/删掉),得先把文件放回去。
    if (!src) { results.push({ id, ok: false, error: 'noRecordDir', title: rec.title || '' }); continue }
    if (!fs.existsSync(src)) {
      results.push({ id, ok: false, error: 'srcMissing', title: rec.title || '', path: src })
      continue
    }
    try {
      // ★压缩包解压后移动(设置 → 功能 → 文件移动):勾上后先解压成文件夹,再搬文件夹
      let dest = ''
      let extracted = false
      if (sniffArchiveExt(src) && setting.archiveExtractOnMove) {
        const r2 = await moveArchiveExtracted(src, targetRoot, { removeSource: !setting.archiveExtractKeepSource })
        dest = r2.dest
        extracted = true
      } else {
        // 目标同名就加 (2)(3)…
        const baseName = path.basename(src)
        dest = path.join(targetRoot, baseName)
        for (let i = 2; fs.existsSync(dest); i++) dest = path.join(targetRoot, baseName + ' (' + i + ')')
        try {
          await fs.promises.rename(src, dest)
        } catch (e) {
          // 跨盘(下载目录和库不在同一个卷)走复制+删除
          if (e.code === 'EXDEV' || e.code === 'EPERM') {
            await fs.promises.cp(src, dest, { recursive: true })
            await fs.promises.rm(src, { recursive: true, force: true })
          } else throw e
        }
      }
      // 迁移数据:目标在某个本地库内 → 在库里登记(标签/分类/日文标题/评分一并写进去)+ 生成封面
      let bookId = null
      let coverPath = null
      const lib = libraryForPath(dest)
      if (lib) {
        try {
          const model = await modelForLibrary(lib.id)
          bookId = nanoid()
          const tags = (rec.tags && typeof rec.tags === 'object' && Object.keys(rec.tags).length) ? rec.tags : {}
          const pageCount = rec.total || countFolderImages(dest) || null
          await model.create({
            id: bookId,
            title: rec.title || path.basename(dest),
            title_jpn: rec.titleJpn || '',
            coverPath: null,
            hash: null,
            filepath: toExternalPath(dest, 'filepath', lib),
            // 解压后一律是目录;没解压时保持原来的 folder 行为(EH 下载本来就是目录)
            type: 'folder',
            pageCount,
            filecount: pageCount,
            bundleSize: null,
            mtime: new Date().toJSON(),
            coverHash: null,
            status: tags && Object.keys(tags).length ? 'tagged' : 'non-tag',
            exist: true,
            date: Date.now(),
            category: rec.category || '',
            url: rec.url || '',
            rating: Number(rec.rating) || 0,
            tags
          })
          // 记住这本书属于哪个库:后续「按 id 找模型」才不会落到活动库头上
          bookLibraryById.set(bookId, lib.id)
          try {
            const coverDir = coverDirOf(lib)
            fs.mkdirSync(coverDir, { recursive: true })
            const cover = await generateCoverByName({ id: bookId, filepath: dest, type: 'folder', libraryId: lib.id }, coverDir)
            if (cover) {
              // ⚠ 直接写回**目标库的 model**:updateBookCoverPath 走的是 modelForBookId,
              //   它靠内存里的 bookLibraryById 找库,新书还没登记过就可能写错库
              const extCover = toExternalPath(cover, 'coverPath', null, coverDir)
              await model.update({ coverPath: extCover }, { where: { id: bookId } })
              coverPath = extCover
            }
          } catch (e2) { /* 封面生成失败不影响移动 */ }
        } catch (e3) {
          sendMessageToWebContents('移动到库内登记失败:' + ((e3 && e3.message) || e3))
        }
      }
      // 记录:标记已移走,dir 指到新位置(预览还能用)
      rec.movedTo = dest
      rec.dir = dest
      // 「移动完成后移除记录」(设置项):移进本地库了,下载记录就没必要再留着
      if (removeAfterMove) {
        downloadTasks.delete(id)
        persistDownloads()
        emitToRenderer('eh-download-removed', { id })
      } else {
        persistDownloads()
        emitToRenderer('eh-download-progress', publicDownload(rec))
      }
      results.push({ id, ok: true, dest, bookId, coverPath, inLibrary: !!lib, removed: removeAfterMove })
    } catch (e) {
      // 同 wnacg:文件系统错误翻成稳定代码,别把英文原文透给用户
      results.push({ id, ok: false, error: moveFailCode(e), title: rec.title || '' })
    }
  }
  return { ok: true, results }
}

ipcMain.handle('move-downloads', async (event, arg) => {
  const ids = Array.isArray(arg && arg.ids) ? arg.ids : []
  if (!ids.length) return { ok: false, error: 'noIds' }
  if (!(arg && arg.target)) return { ok: false, error: 'noTarget' }
  return runMoveDownloads(ids, arg.target, { removeAfterMove: arg.removeAfterMove })
})

// 下载收尾后的自动动作(设置 → 下载设置):
//   downloadAutoMoveEnabled + downloadAutoMovePath   → 下完自动移到这个文件夹
//   downloadRemoveAfterMove                          → 移动成功后顺手把记录也删掉
// 只在「真正下完」时动;失败/暂停的任务不动,免得把一个缺页的目录移进书库。
const onDownloadFinished = (rec) => {
  try {
    if (!rec || rec.status !== 'done') return
    if (!rec.dir || rec.movedTo) return
    if (!setting.downloadAutoMoveEnabled) return
    const target = String(setting.downloadAutoMovePath || '').trim()
    if (!target) return
    // 异步执行,不阻塞下载任务收尾
    setTimeout(() => {
      runMoveDownloads([rec.id], target, { removeAfterMove: false })
        .then(r => {
          const one = (r.results || [])[0]
          if (one && one.ok) sendMessageToWebContents('已自动移动到:' + one.dest)
          else if (one && !one.ok) sendMessageToWebContents('自动移动失败:' + moveErrorZh(one.error))
        })
        .catch(e => sendMessageToWebContents('自动移动失败:' + ((e && e.message) || e)))
    }, 500)
  } catch (e) { /* 定时器里别抛 */ }
}

// 紳士漫畫登录(纯 HTTP)与下载:桌面版 / 网页版都要用,必须顶层注册,
// 不能放进下面那个只在桌面版执行的 if (!WEB_MODE) 块里(否则网页版报「未知的 IPC 通道」)。
// arg = { username, password }(可选):给了就自动填表提交,不给就等用户在窗口里自己登录。
// 为什么要走窗口而不是直接 POST 账号密码:EH 论坛现在有两层 Cloudflare ——
// ①整页的人机挑战(裸 HTTP 请求一律 403 "Just a moment...");②登录表单上的 Turnstile 验证码。
// 真浏览器窗口两样都能自动过(实测:窗口里提交后 Cloudflare 自己出 token,登录成功),
// 所以桌面端一律用窗口;纯 HTTP 那条(eh-password-login)只在网页版兜底。
// 账号密码直登(桌面版与网页版都能用):POST 站点的 /users-check_login.html。
// ⚠ 站点对「新会话」会强制滑块验证(返回 ret:false + 「請先完成滑塊驗證」),
//   那种情况只能走「开窗口手动登录 / 粘贴 Cookie」,这里把原因如实抛给前端。
ipcMain.handle('wnacg-password-login', async (event, arg) => {
  const host = String((arg && arg.host) || setting.wnacgHost || 'www.wnacg.com')
    .replace(/^https?:\/\//i, '').replace(/\/+$/, '')
  const username = String((arg && arg.username) || '').trim()
  const password = String((arg && arg.password) || '')
  if (!username || !password) return { ok: false, error: 'empty' }
  const base = 'https://' + host
  const agent = setting.proxy ? ehLogin.agentFor(setting.proxy) : undefined
  const ua = EMU_BROWSER_UA
  // 简易 cookie 罐:站点在取登录页时下发 PHPSESSID,不带它 POST 一定失败
  const jar = {}
  const absorb = (res) => {
    for (const c of (res.headers.raw()['set-cookie'] || [])) {
      const kv = String(c).split(';')[0]
      const i = kv.indexOf('=')
      if (i > 0) jar[kv.slice(0, i).trim()] = kv.slice(i + 1).trim()
    }
  }
  const cookieHeader = () => Object.entries(jar).map(([k, v]) => k + '=' + v).join('; ')
  try {
    const page = await fetch(base + '/users-login.html', { headers: { 'User-Agent': ua }, agent })
    absorb(page)
    await page.text().catch(() => '')
    const body = new URLSearchParams({
      login_name: username,
      login_pass: password,
      normal: '1',
      remember_pass: '1'
    }).toString()
    const res = await fetch(base + '/users-check_login.html', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
        Referer: base + '/users-login.html',
        'User-Agent': ua,
        Cookie: cookieHeader()
      },
      body,
      agent
    })
    absorb(res)
    const text = await res.text().catch(() => '')
    let json = null
    try { json = JSON.parse(text) } catch (e) { /* 不是 JSON 就按文本判断 */ }
    if (json && json.ret) {
      // 真的要验一下:书架页不再是登录框才算登进去
      const check = await fetch(base + '/users-users_fav.html', {
        headers: { Cookie: cookieHeader(), 'User-Agent': ua },
        agent
      })
      absorb(check)
      const html = await check.text().catch(() => '')
      if (html && !/users-check_login/.test(html)) {
        return { ok: true, cookie: cookieHeader(), user: username }
      }
      return { ok: false, error: 'verify' }
    }
    const why = (json && json.html) ? String(json.html) : String(text || '').slice(0, 120)
    if (/滑塊|滑块|captcha|驗證|验证/i.test(why)) return { ok: false, error: 'captcha', message: why }
    return { ok: false, error: why || 'failed' }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
})

// ---------- 紳士漫畫下載:阅读(整页图) / Server1(worker 签发) / Server2(备用直链) ----------
// · 阅读    = 下拉阅读的图片源:/photos-item-aid-<aid>.html 一次给全,逐页存图
// · Server1 = 下载页「點擊下載 (Server 1)」:POST https://d1.wcdn.date/api/generate-link 签发直链
// · Server2 = 下载页「備用線路 (Server 2)」:页面里现成的 //dl1.wn01.download/…zip 直链
// 文件名清理。★ 必须先分离扩展名再截断主名:
//   以前是整串 slice(0,120) —— 站点给的长标题(日文名很容易超 120 字)
//   会把结尾的 .zip 一起截掉,下出来就是一个没有后缀的文件(用户报的问题)。
//   现在:扩展名单独保留,只截主干,并保证总长不超过 120。
const WNACG_DL_SANITIZE = (s) => {
  const raw = String(s || '').replace(/[\\/:*?"<>|\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!raw) return ''
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(raw)
  const ext = m ? '.' + m[1] : ''
  const stem = ext ? raw.slice(0, -ext.length) : raw
  const room = Math.max(1, 120 - ext.length)
  return stem.slice(0, room).trim() + ext
}
// 落盘前兜底补扩展名:Server2 的 ?n= 参数经常**不带** .zip(实测),
// 直接拿来当文件名就会得到无后缀文件。按响应里的实际类型补。
const WNACG_DEFAULT_ARCHIVE_EXT = '.zip'
const ensureArchiveExt = (name, ext = WNACG_DEFAULT_ARCHIVE_EXT) => {
  const s = String(name || '').trim()
  if (!s) return ''
  if (/\.[A-Za-z0-9]{1,8}$/.test(s)) return s
  return s + (ext || WNACG_DEFAULT_ARCHIVE_EXT)
}

// ---------- 站点详情页解析(主进程用正则,没有 DOMParser) ----------
// 只取下载真正需要的四项:标题 / 分类 / 页数 / 标签。标签是用户这次要求的重点:
// 站点详情页的 a.tagshow 没有命名空间,归类交给 wnacgClassifyTags。
const decodeHtmlEntities = (s) => {
  const src = String(s == null ? '' : s)
  if (!src) return ''
  return src
    .replace(/&#x([0-9a-fA-F]+);/g, (m, h) => { try { return String.fromCodePoint(parseInt(h, 16)) } catch (e) { return m } })
    .replace(/&#(\d+);/g, (m, d) => { try { return String.fromCodePoint(Number(d)) } catch (e) { return m } })
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
}
const stripTags = (s) => decodeHtmlEntities(String(s || '').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim()
// ============================================================================
// 绅士漫画分类拆分(与 src/wnacgOnline.js 的 WNACG_CATEGORY_SPLIT 保持同一套规则)
//
// 站点把主分类和语言拼成一个角标:「同人誌／漢化」「單行本／日語」「同人誌／CG画集」。
// 用户要求拆成两个字段:
//   类别(category)  → 同人志 / 单行本 / 韩漫 / CG画集 / 写真 / 3D漫画 / AI图集
//   语言(language)  → chinese / japanese / english
// 特殊规则(用户确认):
//   · 同人志／汉化   → 同人志 + chinese
//   · 同人志／CG画集 → CG画集(丢弃「同人志」)
//   · 写真 & Cosplay → 写真
//   · 杂志&短篇 整类**不保留**(类别为空)
//   · AI&图集 → AI图集 ; 3D&漫画 → 3D漫画
// ============================================================================
const wnacgSplitCategoryText = (name) => {
  const raw = String(name || '').trim()
  if (!raw) return { category: '', language: '' }
  const parts = raw.split(/[／/]/).map(s => s.trim()).filter(Boolean)
  if (!parts.length) return { category: '', language: '' }
  const head = parts[0]
  const rest = parts.slice(1)
  // ★「生肉」= 未翻译的原文,语言取决于主分类:韩漫／生肉 → korean,其余 → japanese
  const isKoreanHead = /^韩漫$|^韓漫$/.test(head)
  let language = ''
  for (const p of rest) {
    if (/^(汉化|漢化|中文|中譯|中译)$/i.test(p)) language = 'chinese'
    else if (/^生肉$/i.test(p)) language = isKoreanHead ? 'korean' : 'japanese'
    else if (/^(日语|日語|日文)$/i.test(p)) language = 'japanese'
    else if (/^english$/i.test(p)) language = 'english'
  }
  let category = head
  if (/^同人志$|^同人誌$/.test(head)) {
    const cg = rest.find(p => /CG/i.test(p))
    category = cg ? 'CG画集' : '同人志'
  } else if (/^写真/.test(head)) {
    category = '写真'
  } else if (/^杂志|^雜誌/.test(head)) {
    category = ''                 // 用户要求:杂志&短篇不保留
  } else if (/^AI/.test(head)) {
    category = 'AI图集'
  } else if (/^3D/i.test(head)) {
    category = '3D漫画'
  } else if (/^单行本$|^單行本$/.test(head)) {
    category = '单行本'
  } else if (/^韩漫$|^韓漫$/.test(head)) {
    category = '韩漫'
  }
  return { category, language }
}

const parseWnacgDetailBrief = (html) => {
  const out = { ok: false, title: '', category: '', language: '', pageCount: 0, tags: [] }
  const src = String(html || '')
  if (!src || !/photos-index-aid-|addtags|uwconn/i.test(src)) return out
  out.ok = true
  const h2 = /<h2[^>]*>([\s\S]*?)<\/h2>/i.exec(src)
  if (h2) out.title = stripTags(h2[1])
  for (const m of src.matchAll(/<label[^>]*>([\s\S]*?)<\/label>/gi)) {
    const text = stripTags(m[1])
    const mm = /^(分類|分类|頁數|页数)[:：]\s*(.*)$/.exec(text)
    if (!mm) continue
    if (/^(分類|分类)$/.test(mm[1])) {
      // 站点原文(如「同人誌／漢化」)按规则拆成 类别 + 语言
      const split = wnacgSplitCategoryText(mm[2])
      out.category = split.category
      out.language = split.language
      out.fullCategory = mm[2].trim()
    }
    else out.pageCount = Number((/(\d+)/.exec(mm[2]) || [])[1]) || 0
  }
  // 标签:站点把整段放在 <div class="addtags">…</div>,每个标签是一个 a.tagshow
  const block = /<div[^>]*class="[^"]*addtags[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(src)
  const scope = block ? block[1] : ''
  const tags = []
  for (const m of scope.matchAll(/<a[^>]*class="[^"]*tagshow[^"]*"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const name = stripTags(m[1])
    if (name) tags.push(name)
  }
  out.tags = [...new Set(tags)]
  return out
}

// 保存目录:绅士漫画下载只认设置里「下载文件夹」这一个来源。
// 没填就直接拒绝(前端提示去设置里填),**绝不回退**到 EH 下载目录 / 第一个库目录 ——
// 网页版库盘常离线,自动回退会把文件写到一个根本不存在的 Y:\ 之类,还下到了用户没指定的地方。
// ① 预检:设置里的下载文件夹必须填、且能建出来。这一步**不弹任何窗**,
//   所以可以先建任务记录(用户要求:一点下载,右栏立刻出现一条),再来选目录。
const wnacgPreflightDir = (cfg) => {
  const root = String(cfg.path || '').trim()
  if (!root) return { error: 'needPath' }
  try { fs.mkdirSync(root, { recursive: true }) } catch (e) {
    return { error: 'badPath', message: String((e && e.message) || e) }
  }
  return { dir: root }
}
// ② 落到哪一层:**永远**是设置里的「下载文件夹」。
// ★用户要求:右键下载 = 直接开始,不要弹「选择保存位置」。
//   以前桌面版只要没勾「使用默认下载地址和名称」,每次下载都先弹一个系统目录选择框,
//   点一下下载要先关一个窗口才能开始 —— 现在这个分支整个删掉了。
//   想换目录就去 设置 → 功能 → 下载设置 → 绅士漫画下载设置 改一次,之后一直用它。
const wnacgPickDir = async (cfg) => {
  const root = String(cfg.path || '').trim()
  if (!root) return { error: 'needPath' }
  return { dir: root }
}

// ---------- 紳士漫畫下载的「作业」层 ----------
// 作业表本身在文件上方的「下载任务」那一节声明(wnacgJobs),这里只放跑作业的函数。

// 读设置里那一组绅士漫画下载参数(与 EH 下载器完全分开)
const wnacgDownloadCfg = () => {
  const s = currentSettingObj()
  return {
    path: String(s.wnacgDownloadPath || '').trim(),
    // useDefault 已废弃:下载永远直接用上面这个目录(见 wnacgPickDir)
    useDefault: true,
    concurrency: Math.max(1, Math.min(Number(s.wnacgDownloadConcurrency) || 4, 10)),
    pageRate: Math.max(0, Number(s.wnacgDownloadPageRate) || 0),
    pageRateSec: Math.max(0, Number(s.wnacgDownloadPageRateSec) || 0),
    maxPerPeriod: s.wnacgDownloadMaxPerPeriod === undefined ? 2 : Math.max(0, Number(s.wnacgDownloadMaxPerPeriod) || 0),
    periodSec: Math.max(0.1, Number(s.wnacgDownloadPeriodSec) || 1)
  }
}

// 逐页图任务的目标文件夹:**永远**用「下载根目录 + 书名」算出来。
// ⚠ 不能用 rec.dirTo:它在「移动 / 上次选过目录」之后会被改写成别的层,
//   再拿它去 path.join(title) 就会变成 书名/书名 这种套娃目录
//   (实际踩过:图片全在内层,阅读器打开外层看到空白)。
//   saveDir 是下载根目录,只会跟着设置变,是这条链路上唯一稳定的基准。
const wnacgFolderOf = (rec, title) => {
  const base = String((rec && rec.saveDir) || '').trim()
  const name = WNACG_DL_SANITIZE(title || (rec && rec.title) || '')
  if (!base) return ''
  // 没有书名就退回记录里已经定好的那一层(至少能继续跑,不会写到根目录下)
  if (!name) return String((rec && rec.dirTo) || base)
  return path.join(base, name)
}

// 目录自愈:记录里的 dir 可能指向「套娃目录的外层」(历史 bug 留下的),
// 那一层可能只有零星几页、甚至一张图都没有 —— 阅读器打开就是空白。
// 这里从记录的那个目录往下找一层:哪一层的图片最多就用哪一层。
//   只往下看一层:再深就是用户自己的目录结构了,不该乱猜。
const wnacgBestImageDir = (dir) => {
  const IMG_RE = /\.(jpe?g|png|webp|gif|bmp|avif|jxl|tiff?)$/i
  const countIn = (p) => {
    try { return fs.readdirSync(p).filter(f => IMG_RE.test(f)).length } catch (e) { return 0 }
  }
  const root = String(dir || '').trim()
  if (!root) return ''
  const own = countIn(root)
  let best = { dir: root, n: own }
  try {
    for (const name of fs.readdirSync(root, { withFileTypes: true })) {
      if (!name.isDirectory()) continue
      const child = path.join(root, name.name)
      const n = countIn(child)
      if (n > best.n) best = { dir: child, n }
    }
  } catch (e) { /* 目录读不了就用原值 */ }
  return best.n > 0 ? best.dir : root
}

// 一个 zip 是不是**结构完整**(下完没下完,看它的中央目录)。
// 断流留下的半截包同样有几十 MB,光比 content-length 在 chunked 响应上又比不出来;
// 而 zip 的 End of Central Directory 记在包尾,截断的包一定读不到 / 数目对不上。
// 返回 true / false;读不了文件时按 true(宁可放过,别把正常包判死)。
const zipLooksComplete = async (filePath) => {
  let fd = null
  try {
    const st = await fs.promises.stat(filePath)
    if (!st.size || st.size < 22) return false
    // EOCD 最小 22 字节,后面最多跟 65535 字节注释
    const tailLen = Math.min(st.size, 22 + 65535)
    const buf = Buffer.alloc(tailLen)
    fd = await fs.promises.open(filePath, 'r')
    await fd.read(buf, 0, tailLen, st.size - tailLen)
    // 从尾部往前找 EOCD 签名 PK\x05\x06
    for (let i = buf.length - 22; i >= 0; i--) {
      if (buf[i] !== 0x50 || buf[i + 1] !== 0x4b || buf[i + 2] !== 0x05 || buf[i + 3] !== 0x06) continue
      const entries = buf.readUInt16LE(i + 10)
      const cdSize = buf.readUInt32LE(i + 12)
      const cdOffset = buf.readUInt32LE(i + 16)
      // 有条目就必须有目录;目录声称的区间必须落在文件里
      if (entries > 0 && cdSize > 0 && cdOffset + cdSize <= st.size) return true
      if (entries === 0) return cdSize === 0
      return false
    }
    return false
  } catch (e) {
    return true
  } finally {
    try { if (fd) await fd.close() } catch (e) { /* 忽略 */ }
  }
}

// 从 zip 里取第一张图当封面(Server1/2 下回来的是单个压缩包,没有「目录里的第一页」)。
// 只读第一个图片条目的**头部一部分**就够:封面只要一小块(jpg 头 + 扫描数据)。
const firstImageInArchive = (archivePath) => {
  try {
    const AdmZip = require('adm-zip')
    const zip = new AdmZip(archivePath)
    const IMG_RE = /\.(jpe?g|png|webp|gif|bmp|avif|jxl|tiff?)$/i
    const entries = zip.getEntries()
      .filter(e => !e.isDirectory && IMG_RE.test(e.entryName || ''))
      // 按文件名「数值序」排:001.jpg < 002.jpg,别让 10.jpg 排到 2.jpg 前面
      .sort((a, b) => String(a.entryName).localeCompare(String(b.entryName), undefined, { numeric: true }))
    for (const e of entries) {
      let data = null
      try { data = e.getData() } catch (err) { data = null }
      if (data && coverBufferOk(data, '')) return data
    }
    return null
  } catch (e) { return null }
}

// 一页图「真的下好了吗」:体积过下限 + 图片魔数对。
// ★ 以前只判 size > 0,于是中途断流留下的半截图 / 站点错误页(存成 .webp 的 HTML)
//   全被当成「已下好」—— 续传跳过它、完成判定也算它,最后就是「显示已完成,打开缺页/空白」。
const wnacgPageOk = (full) => {
  try {
    const st = fs.statSync(full)
    if (!st.size || st.size < 512) return false
    const fd = fs.openSync(full, 'r')
    let head = null
    try {
      head = Buffer.alloc(12)
      fs.readSync(fd, head, 0, 12, 0)
    } finally { fs.closeSync(fd) }
    return isImageMagic(head)
  } catch (e) { return false }
}

// 目录里「真正算数的页」有几张(序号文件名 + 完好)
const wnacgCountPages = (folder) => {
  try {
    let n = 0
    for (const name of fs.readdirSync(folder)) {
      if (!/^(\d+)\.[a-z0-9]+$/i.test(name)) continue
      if (wnacgPageOk(path.join(folder, name))) n += 1
    }
    return n
  } catch (e) { return 0 }
}

// 这条任务已经下好了哪些页(按 001.jpg 这种序号文件名判断)—— 断点续传的依据
const wnacgExistingPages = (folder) => {
  const out = new Set()
  try {
    for (const name of fs.readdirSync(folder)) {
      const m = /^(\d+)\.[a-z0-9]+$/i.exec(name)
      if (!m) continue
      try { if (wnacgPageOk(path.join(folder, name))) out.add(Number(m[1]) - 1) } catch (e) { /* 忽略 */ }
    }
  } catch (e) { /* 目录还不存在 */ }
  return out
}

// 真正的下载循环。rec 必须是已经放进 wnacgDownloadTasks 的那条记录。
// opts.resume:继续下载(跳过已存在的页);不传就是从头下一遍(但同样不会重下已完成的页)。
const runWnacgJob = (rec, opts = {}) => {
  if (wnacgJobs.has(rec.id)) return wnacgJobs.get(rec.id).promise
  const state = { stopped: false }
  const runMode = rec.mode
  const cfg = wnacgDownloadCfg()
  const host = String(setting.wnacgHost || 'www.wnacg.com').replace(/^https?:\/\//i, '').replace(/\/+$/, '')
  const base = 'https://' + host
  const m = /photos-index-aid-(\d+)\.html/i.exec(String(rec.url || ''))
  const aid = m ? m[1] : ''
  const proxy = setting.proxy
  const cookie = String(setting.wnacgCookie || '')

  // 「这条记录还算数吗」:被删 / 被重新下过(同 id 换了对象)就立刻收手
  const alive = () => wnacgDownloadTasks.get(rec.id) === rec
  const stopRequested = () => state.stopped || !alive()

  const fail = (error, extra) => {
    if (alive()) {
      rec.status = 'failed'
      rec.error = String(error || '')
      rec.finishedAt = Date.now()
      if (extra && extra.saved !== undefined) rec.done = Number(extra.saved) || 0
      if (extra && extra.folder) rec.filePath = extra.folder
      emitWnacgTask(rec)
    }
    return { ok: false, error: String(error || ''), ...(extra || {}) }
  }
  const succeed = (extra) => {
    if (alive()) {
      rec.status = 'done'
      rec.done = rec.total || 0
      rec.percent = 100
      rec.finishedAt = Date.now()
      if (extra && extra.folder) {
        rec.filePath = extra.folder
        // 逐页图是目录,可以点封面预览;zip 是单文件,不要把文件路径当目录给预览器
        if (runMode === 'read') rec.dir = extra.folder
      }
      emitWnacgTask(rec)
      // ★ 成功落库到「下载记录表」:下次下同一个作品就能查重提示(用户要求 4)。
      //   只记**成功**的 —— 失败/暂停的不算「已下过」,否则用户会被误挡。
      try {
        addDownloadHistory({
          url: rec.url,
          aid: String(rec.aid || ''),
          title: rec.title || '',
          source: 'wnacg',
          savedPath: extra && extra.folder ? extra.folder : (rec.filePath || ''),
          bytes: Number(rec.bytes) || 0
        })
      } catch (e) { /* 记录失败不影响下载 */ }
    }
    return { ok: true, ...(extra || {}), task: alive() ? publicWnacgTask(rec) : null }
  }
  // 暂停:循环在页边界看到 stopped 就收尾,状态落成 paused(不是 failed)
  const paused = (extra) => {
    if (alive()) {
      rec.status = 'paused'
      rec.error = ''
      rec.finishedAt = 0
      if (extra && extra.saved !== undefined) rec.done = Number(extra.saved) || 0
      emitWnacgTask(rec)
    }
    return { ok: true, paused: true, ...(extra || {}), task: alive() ? publicWnacgTask(rec) : null }
  }

  const report = (done, total, extra) => {
    if (!alive()) return
    rec.total = Number(total) || 0
    rec.done = Number(done) || 0
    if (extra && extra.percent !== undefined) rec.percent = Math.min(100, Math.max(0, Math.round(extra.percent)))
    else rec.percent = rec.total ? Math.round((rec.done / rec.total) * 100) : 0
    if (extra && extra.bytes) rec.bytes = extra.bytes
    if (extra && extra.coverPath) rec.coverPath = extra.coverPath
    if (extra && extra.dir) rec.dir = extra.dir
    rec.status = 'downloading'
    rec.error = ''
    emitWnacgTask(rec)
  }

  const job = (async () => {
    if (!aid) return fail('badUrl')
    try {
      // 滑动窗口请求节流(与 EH 下载器同一套算法):取图片列表 / 下载页 / 签发直链 / 每张图都算一次
      const reqTick = ehDownload.createRequestTicker(cfg.maxPerPeriod, cfg.periodSec)
      const tick = async () => { if (reqTick) await reqTick.acquire() }
      // 页数限速:每 N 页至少间隔 M 秒;两个 0 = 不限
      const pageLimiter = (cfg.pageRate > 0 && cfg.pageRateSec > 0) ? { n: 0, until: 0 } : null
      const pageTick = async () => {
        if (!pageLimiter) return
        pageLimiter.n += 1
        if (pageLimiter.n >= cfg.pageRate) {
          const wait = pageLimiter.until - Date.now()
          if (wait > 0) await new Promise(r => setTimeout(r, Math.min(wait, 60000)))
          pageLimiter.n = 0
          pageLimiter.until = Date.now() + cfg.pageRateSec * 1000
        }
      }

      if (runMode === 'read') {
        // 下拉阅读的图片列表(一次给全,带防盗链 token)
        await tick()
        const r = await ehLogin.request(base + '/photos-item-aid-' + aid + '.html', { proxy, cookie, referer: base + '/', raw: true, timeout: 20000, retries: 1 })
        const js = (r.buffer || Buffer.from('')).toString('utf8')
        const mu = /"page_url"\s*:\s*\[([\s\S]*?)\]/.exec(js)
        const urls = mu ? (mu[1].match(/"((?:[^"\\]|\\.)*)"/g) || []).map(s => s.slice(1, -1)).filter(u => /^https?:\/\//i.test(u)) : []
        if (!urls.length) return fail('noImages')
        const folder = wnacgFolderOf(rec) || path.join(rec.saveDir, rec.title)
        fs.mkdirSync(folder, { recursive: true })
        // 记录里的 dir 一定要指向**真正放图片的那一层**,阅读器/预览都按它找文件
        rec.dir = folder
        // 断点续传:目录里已经存在的页直接跳过(继续下载不会把 36 页重下一遍)。
        // ⚠ 已存在的页里可能有超出本次图片列表的多余页,只统计「这一本确实有效的页」,
        //   否则会出现 done 比 total 还大、或者数着数着往回掉。
        const haveRaw = wnacgExistingPages(folder)
        const have = new Set([...haveRaw].filter(i => i >= 0 && i < urls.length))
        let done = have.size
        report(done, urls.length, { dir: folder })
        // 按设置里的「同时下载数」并发抓图;文件名按原顺序编号,并发不影响页序。
        let next = 0
        let failed = null
        const worker = async () => {
          for (;;) {
            if (failed) return
            if (stopRequested()) return
            const i = next++
            if (i >= urls.length) return
            if (have.has(i)) continue
            const ext = (/\.(\w{3,5})(?:\?|$)/.exec(urls[i]) || [, 'webp'])[1]
            const fp = path.join(folder, String(i + 1).padStart(3, '0') + '.' + ext)
            let lastErr = null
            for (let t = 0; t < 2; t++) {
              if (stopRequested()) return
              try {
                await tick()
                await ehDownload.downloadFile(urls[i], fp, { proxy, cookie, referer: base + '/' })
                lastErr = null
                break
              } catch (e) { lastErr = e }
            }
            // 用户在下载途中点了暂停:这一页的结果不再计入(下次继续会重下它)
            if (stopRequested()) return
            if (lastErr) {
              if (!failed) failed = { i, err: lastErr }
              return
            }
            done += 1
            // 第一页落盘就拿来当封面,不用再联网抓
            report(done, urls.length, done === 1 ? { coverPath: fp } : undefined)
            await pageTick()
          }
        }
        const workers = Math.min(cfg.concurrency, urls.length)
        await Promise.all(Array.from({ length: workers }, () => worker()))
        // 暂停优先于失败:用户主动停的,不该被标成「失败」
        if (state.stopped) return paused({ saved: done })
        if (!alive()) return { ok: false, error: 'removed' }
        if (failed) return fail('第 ' + (failed.i + 1) + ' 页: ' + String((failed.err && failed.err.message) || failed.err), { saved: done, folder })
        // ★★收尾对账(用户报的「绅士漫画没下完却显示已完成」):done 是**循环里自增的计数器**,
        //   它完全可能和磁盘对不上 —— 写盘失败但仍增了数、页被别的东西删掉、
        //   启动时 wnacgExistingPages 把半截文件也算成了「已下好」。
        //   判定完成必须按「目录里真正完好的页」重数一遍,缺一页就不算完成。
        const onDisk = wnacgCountPages(folder)
        done = onDisk
        if (onDisk < urls.length) {
          return fail('还缺 ' + (urls.length - onDisk) + ' 页(目录里 ' + onDisk + '/' + urls.length + '),点「继续」补齐', { saved: onDisk, folder })
        }
        return succeed({ folder, saved: done, total: urls.length })
      }

      // ★Server 1 / Server 2 串行闸门:同一时刻只允许一个整本压缩包在下载。
      //   站点限得很死,并发两个以上后面的必然失败(503 / 连接重置)。
      //   排队期间状态仍是 downloading,界面能看到「等前一个完成」。
      //   阅读线路不走这里(用户要求不做限制)。
      const releaseZipSlot = await acquireWnacgZipSlot(rec.title)
      try {
        // server1 / server2:先抓站点下载页
        await tick()
        const r = await ehLogin.request(base + '/download-index-aid-' + aid + '.html', { proxy, cookie, referer: base + '/', raw: true, timeout: 20000, retries: 1 })
        const html = (r.buffer || Buffer.from('')).toString('utf8')
        // ★ 先认「下载配额用完」页 —— 站点对每个 IP 限制 24 小时内 100 个文件。
        //   配额用完时下载页里**没有** FILE_KEY / 下载直链,而是回一段配额提示;
        //   以前不认这个页,于是往下找不到 fk 就报 noServer1 / noServer2,
        //   前端再把它翻译成「请求被 EH 限速:等一会儿再点继续」—— 完全误导用户
        //   (其实是站点配额,不是 EH 限速,也不是等一会儿就好,得等满 24 小时或换 IP)。
        //   rec.error 存的是**错误码**(wnacgQuota),前端按码翻文案;不能把中文塞进这里,
        //   否则历史记录/日志里会出现无法翻译的混合串。
        const quotaHit = /下載配額已用完|下载配额已用完|每個\s*IP\s*24\s*小時|每个\s*IP\s*24\s*小时|只能下載\s*100\s*個|只能下载\s*100\s*个|download\s*quota/i.test(html)
        if (quotaHit) return fail('wnacgQuota')
        const fk = /FILE_KEY:\s*"([^"]+)"/.exec(html)
        const fn = /FILE_NAME:\s*"([^"]+)"/.exec(html)
        const s2 = /href="(\/\/dl[^"]+\.zip[^"]*)"/.exec(html)
        let dlUrl = ''
        let fileName = rec.title + '.zip'
        if (runMode === 'server2') {
          if (!s2) return fail('noServer2')
          dlUrl = 'https:' + s2[1]
          const nm = /[?&]n=([^&]*)/.exec(dlUrl)
          if (nm && nm[1]) fileName = decodeURIComponent(nm[1])
        } else {
          if (!fk) return fail('noServer1')
          const api = /WORKER_API:\s*"([^"]+)"/.exec(html)
          if (!api) return fail('noWorkerApi')
          try {
            await tick()
            const res = await fetch(api[1], {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ file_key: fk[1], file_name: (fn && fn[1]) || fileName }),
              agent: proxy ? ehLogin.agentFor(proxy) : undefined,
              // ★ 必须带超时:node-fetch 默认永不超时。这条请求挂住的话,
              //   作业永远不结束 → 全局 zip 闸门(wancgZipSlot)永远不释放 →
              //   后面排队的下载全部永久等待,只能重启容器。120s = 空闲超时,不是总时长。
              timeout: 120000
            })
            const data = await res.json()
            if (!data || !data.url) return fail('worker: ' + JSON.stringify(data).slice(0, 140))
            dlUrl = data.url
          } catch (e) {
            return fail('worker: ' + String((e && e.message) || e))
          }
          if (fn && fn[1]) fileName = fn[1]
        }
        // zip 落到「下载根目录」下(saveDir 才是稳定基准,dirTo 可能已被移动改写)
        const zipBase = String(rec.saveDir || rec.dirTo || '').trim()
        // ★ 兜底补 .zip:站点给的 FILE_NAME 通常带扩展名,但 Server2 的 ?n= 经常不带
        //   (实测 //dl1.wn01.download/…zip?n=[circle]%20title),直接当文件名会得到无后缀文件。
        const safeName = WNACG_DL_SANITIZE(fileName) || WNACG_DL_SANITIZE(rec.title) || ('wnacg-' + aid)
        const filePath = path.join(zipBase, ensureArchiveExt(safeName))
        // zip 是单文件:已经下完过(大小和上次一致)就别重下
        if (opts.resume) {
          try {
            const st = fs.statSync(filePath)
            if (st.size > 0 && rec.bytes && st.size === rec.bytes) return succeed({ folder: filePath, saved: 1, total: 1 })
          } catch (e) { /* 没下完过 */ }
        }
        // ★ 断点续传(照 aria2 的 .aria2 控制文件 + HTTP Range 做法):
        //   zip 是单文件、站点支持 Range(实测返回 206),所以失败/暂停后**不必从头再下**。
        //   以前这里固定 `fs.createWriteStream(filePath)` —— 每次都 truncate 到 0,
        //   于是「压缩包下载失败后重试进度归零」(用户报的问题 3)。
        //   现在:
        //     · 已存在且小于远端大小 → 用 Range: bytes=<已有>- 续传,append 模式写入
        //     · 远端不认识 Range(回 200 而不是 206)→ 退回从头下(先清空文件)
        //     · 新旧文件不匹配(远端大小变了 / 站点换了包)→ 从头下
        let startBytes = 0
        if (opts.resume) {
          try {
            const st = fs.statSync(filePath)
            if (st.size > 0) startBytes = st.size
          } catch (e) { startBytes = 0 }
        }
        await tick()
        if (stopRequested()) return paused()
        const reqHeaders = { Referer: base + '/' }
        if (startBytes > 0) reqHeaders.Range = 'bytes=' + startBytes + '-'
        let res2 = await fetch(dlUrl, {
          agent: proxy ? ehLogin.agentFor(proxy) : undefined,
          headers: reqHeaders,
          // ★ 同上:node-fetch 默认永不超时。zip 下到一半连接半死(不 FIN、不再给数据)时,
          //   没有这个超时作业会一直挂着,把全局 zip 闸门占死,后面的任务永远排不到。
          //   120s 是**空闲**超时:只要还在出数据就不会触发,正常慢速下载不受影响。
          timeout: 120000
        })
        let resumed = false
        if (startBytes > 0) {
          if (res2.status === 206) {
            resumed = true
          } else if (res2.ok) {
            // 服务器不认 Range:整包重下,先把残片清掉
            startBytes = 0
          } else if (res2.status === 416) {
            // 416 = 请求区间超出文件大小:本地文件可能已完整(或已损坏),从头再来
            startBytes = 0
            try { fs.rmSync(filePath, { force: true }) } catch (e) { /* 忽略 */ }
            res2 = await fetch(dlUrl, {
              agent: proxy ? ehLogin.agentFor(proxy) : undefined,
              headers: { Referer: base + '/' },
              timeout: 120000
            })
          }
        }
        // ★ 配额页会以 **429** 出现在 zip 直链这一跳(实测 dl1.wn01.download 直接回
        //   <h1>下載配額已用完</h1><p>每個IP 24小時內只能下載 100 個文件。</p>)。
        //   以前这里只报 'http 429',前端再翻成「EH 限速」—— 完全不沾边。
        //   现在先读一小段 body 认配额,认出就报专门的 wnacgQuota。
        if (!res2.ok) {
          let peek = ''
          try {
            const ab = await res2.arrayBuffer()
            peek = Buffer.from(ab).toString('utf8').slice(0, 800)
          } catch (e) { /* 读不到就算了 */ }
          if (/下載配額已用完|下载配额已用完|每個\s*IP\s*24\s*小時|每个\s*IP\s*24\s*小时|100\s*個文件|100\s*个文件/i.test(peek)) {
            return fail('wnacgQuota')
          }
          return fail('http ' + res2.status)
        }
        // 「远端整包大小」:续传时 content-length 是**剩余**字节,要加回已下载的部分
        const partLen = Number(res2.headers && res2.headers.get('content-length')) || 0
        const contentLen = resumed ? startBytes + partLen : partLen
        let received = startBytes
        let lastPct = -1
        if (contentLen > 0) {
          const p0 = Math.floor((received / contentLen) * 100)
          if (p0 > 0) report(0, 1, { percent: p0, bytes: received })
        }
        await new Promise((resolve, reject) => {
          const out = fs.createWriteStream(filePath, { flags: resumed ? 'a' : 'w' })
          if (res2.body && typeof res2.body.on === 'function') {
            res2.body.on('data', (chunk) => {
              // 暂停:停止收流,已写入的部分**保留**,下次从这里续
              if (stopRequested()) { try { res2.body.destroy() } catch (e) { /* 忽略 */ } return }
              received += chunk.length
              const pct = contentLen ? Math.floor((received / contentLen) * 100) : 0
              // 每 1% 推一次,不会像逐页事件那样刷屏;没有 content-length 就只记字节数
              if (pct >= lastPct + 1) { lastPct = pct; report(0, 1, { percent: pct, bytes: received }) }
            })
          }
          res2.body.pipe(out)
          res2.body.on('error', reject)
          out.on('error', reject)
          out.on('finish', resolve)
        })
        if (state.stopped) return paused()
        // 完整性校验:下完的字节数要和「远端整包」一致,否则算失败(下次会从断点续)
        // ★ 只有 contentLen > 0 时才比得出来。站点换成 chunked(没有 content-length)时
        //   contentLen 恒为 0,这一步整段跳过 —— 断流形成的**半截 zip** 于是被判成 done,
        //   界面上就是「已完成」但打开是坏包、封面也取不出来(用户报的第一种现象)。
        if (contentLen > 0 && received < contentLen) {
          rec.bytes = received
          return fail('incomplete: ' + received + '/' + contentLen)
        }
        if (contentLen <= 0) {
          // 没有 content-length:用 zip 自己的目录(End of Central Directory)验一次。
          // 半截包一定过不了;过不了就报失败(下次 Range 续传或整包重下)。
          const okZip = await zipLooksComplete(filePath)
          if (!okZip) {
            rec.bytes = received
            return fail('incomplete: ' + received + ' (zip 结构不完整)')
          }
        }
        rec.bytes = received
        // ★ Server1/2 下回来的是单个 zip,没有「下载目录里的第一页」可以当封面 ——
        //   以前这类任务的封面永远是**空白**(用户报的第二种现象)。
        //   这里直接从包里取第一张图,写成 download-covers/<id>.<ext>,面板立刻能出图。
        try {
          const coverBuf = firstImageInArchive(filePath)
          if (coverBuf) {
            fs.mkdirSync(DOWNLOAD_COVER_DIR, { recursive: true })
            const cf = path.join(DOWNLOAD_COVER_DIR, rec.id + '.' + coverExtOf('', 'x.jpg'))
            fs.writeFileSync(cf, coverBuf)
            rec.coverPath = cf
          }
        } catch (e) { /* 封面取不出来不影响下载本身 */ }
        return succeed({ folder: filePath, saved: 1, total: 1 })

      } finally {
        releaseZipSlot()
      }
    } catch (e) {
      if (state.stopped) return paused()
      return fail(String((e && e.message) || e))
    } finally {
      // 只删「自己注册的那一条」:同 id 可能已被新作业顶替(重下),别把新的登记抹掉。
      const cur = wnacgJobs.get(rec.id)
      if (cur && cur.promise === job) wnacgJobs.delete(rec.id)
    }
  })()
  wnacgJobs.set(rec.id, { state, promise: job })
  return job
}


// ---------- 下载记录表 IPC ----------
// 列表(给「打开下载记录表」按钮用)
ipcMain.handle('download-history-list', async () => {
  loadDownloadHistory()
  return { ok: true, list: downloadHistory.slice(0, 500), total: downloadHistory.length }
})
// 查重:前端在发起下载前问一次
ipcMain.handle('download-history-check', async (event, arg) => {
  const gid = ehGalleryGid(arg && arg.url)
  const hit = gid ? findHistoryByGid(gid) : findDownloadHistory(arg && arg.url)
  return { ok: true, hit: hit || null }
})
// 删除单条 / 清空
ipcMain.handle('download-history-clear', async (event, arg) => {
  return clearDownloadHistory(arg && arg.url)
})
// 记录表上限(设置项改动后立即生效并裁剪)
ipcMain.handle('download-history-set-limit', async (event, arg) => {
  const n = Math.max(0, Number(arg && arg.limit) || 0)
  setting.downloadHistoryLimit = n
  loadDownloadHistory()
  if (n > 0 && downloadHistory.length > n) downloadHistory.length = n
  persistDownloadHistory()
  return { ok: true, limit: n, total: downloadHistory.length }
})

ipcMain.handle('wnacg-download', async (event, arg) => {
  const { book } = arg || {}
  let rec = null
  try {
    const cfg = wnacgDownloadCfg()
    // 线路只能由右键菜单明确指定;兼容旧前端传来的 'default',兜底为逐页图那条
    const mode = ['read', 'server1', 'server2'].includes(arg && arg.mode) ? arg.mode : 'read'
    // 目录必填:放在最前面拦,没填就一个请求都不发,也不碰站点
    const pre = wnacgPreflightDir(cfg)
    if (pre.error === 'needPath') return { ok: false, error: 'needPath' }
    if (pre.error === 'badPath') {
      return { ok: false, error: '下载目录不可用: ' + cfg.path + ' (' + pre.message + ');请到 设置 → 功能 → 下载设置 → 绅士漫画下载设置 换一个可写目录' }
    }
    const host = String(setting.wnacgHost || 'www.wnacg.com').replace(/^https?:\/\//i, '').replace(/\/+$/, '')
    const base = 'https://' + host
    const m = /photos-index-aid-(\d+)\.html/i.exec(String((book && book.url) || ''))
    if (!m) return { ok: false, error: 'badUrl' }
    const aid = m[1]
    const title = WNACG_DL_SANITIZE((book && book.title) || ('wnacg-' + aid))
    const modeLabel = { read: '阅读', server1: 'Server 1', server2: 'Server 2' }[mode] || mode

    // ★去重:同一个作品 + 同一条线路,同一时刻只允许一条任务。
    //   以前 id 里带 Date.now(),每点一次下载就是新记录 —— 连着点几下(或没注意到已经在下)
    //   就会冒出好几条一模一样的任务,同时往同一个目录写同一批文件。
    //   现在先找「还活着」的同 aid 同线路记录:
    //     · 正在下载 → 直接复用(不再新建,也不会重复写盘)
    //     · 已暂停/失败 → 把它重新跑起来(等于「继续」)
    //     · 已完成    → 已经下过了,不再重复创建
    const dupId = Array.from(wnacgDownloadTasks.values()).find(t =>
      t && t.mode === mode && !t.movedTo &&
      /photos-index-aid-(\d+)\.html/i.exec(String(t.url || ''))?.[1] === aid
    )
    if (dupId) {
      // 已经下完:什么都不做,只把这条记录再广播一次(前端会按 id 覆盖,不会多一条)
      if (dupId.status === 'done') {
        emitWnacgTask(dupId)
        return { ok: true, duplicate: true, task: publicWnacgTask(dupId) }
      }
      // 正在跑:同样直接返回,提示「已在下」
      if (dupId.status === 'downloading' && wnacgJobs.has(dupId.id)) {
        emitWnacgTask(dupId)
        return { ok: true, duplicate: true, running: true, task: publicWnacgTask(dupId) }
      }
      // 暂停 / 失败 / 没在跑:就地续传,不新建记录
      dupId.status = 'downloading'
      dupId.error = ''
      dupId.finishedAt = 0
      emitWnacgTask(dupId)
      runWnacgJob(dupId, { resume: true }).catch(() => {})
      return { ok: true, duplicate: true, resumed: true, task: publicWnacgTask(dupId) }
    }

    // ★ 下载记录表查重(用户要求 4):
    //   内存里的 dupId 只覆盖「当前任务列表还活着」的情况;任务被清掉/重启程序后就忘了。
    //   记录表(download-history.json)是持久的,这里查它。
    //   两个开关:
    //     · downloadHistoryWarnOnDup  → 命中就回 duplicateInHistory(前端弹提示,由用户决定)
    //     · downloadHistorySkipDup    → 命中就直接不下载(frontend 不会弹,提示「已跳过」)
    if (!(arg && arg.ignoreHistory)) {
      const hitHist = findDownloadHistory(book && book.url)
      if (hitHist) {
        if (setting.downloadHistorySkipDup) {
          return { ok: true, skippedDuplicate: true, history: hitHist }
        }
        if (setting.downloadHistoryWarnOnDup) {
          return { ok: false, duplicateInHistory: true, history: hitHist }
        }
      }
    }

    // 建任务记录并立刻广播:右键点下去,右栏「下载记录」马上出现一条「下载中」
    // ★用户要求:任务记录里要**立刻**出现 —— 所以这一步放在抓标签之前,
    //   连「选择保存位置」的弹窗也在它前面,点下去就能看到这张卡。
    rec = {
      id: 'wnacg-' + aid + '-' + mode + '-' + Date.now(),
      url: String((book && book.url) || ''),
      title, cover: String((book && book.cover) || ''),
      mode, modeLabel,
      // saveDir / dirTo 都是设置里那个下载文件夹(写文件、删除边界都以它为准)。
      // 转绝对路径:记录会活到重启之后,相对路径换了工作目录就找不到了。
      saveDir: cfg.path ? path.resolve(cfg.path) : '', dirTo: path.resolve(pre.dir), dir: '', filePath: '',
      total: 0, done: 0, failed: 0, bytes: 0, percent: 0,
      // 先把前端手上有的标签收下(在线列表/详情页已经解析过),抓不到详情也不至于一条标签都没有
      tags: wnacgTagsObj(book),
      category: String((book && (book.categoryName || book.category)) || ''),
      titleJpn: '', rating: 0,
      status: 'downloading', error: '',
      createdAt: Date.now(), finishedAt: 0
    }
    wnacgDownloadTasks.set(rec.id, rec)
    emitWnacgTask(rec)

    // 目录已经在上面 wnacgPreflightDir 里定好了(就是设置里的下载文件夹),
    // **不再弹「选择保存位置」** —— 右键点下载就立刻开始,进度全部进右栏「任务记录」。
    const picked = await wnacgPickDir(cfg)
    if (picked.error) {
      wnacgDownloadTasks.delete(rec.id)
      persistWnacgDownloads()
      emitToRenderer('eh-download-removed', { id: rec.id })
      return { ok: false, error: 'needPath' }
    }
    rec.dirTo = path.resolve(picked.dir)

    const proxy = setting.proxy
    const cookie = String(setting.wnacgCookie || '')
    // 标签随任务一起下载(用户要求):抓一次详情页,把 a.tagshow 那一串取回来。
    //   · 已经在库里出现过的标签 → 写进它**已有的类别**
    //   · 从未出现过的新标签      → 写进「标签」这个类别
    // 归类结果同时登记成「全局标签」,标签设置里立刻能看到。
    // 这一步失败不影响下载本身(拿不到就保留前端带上来的那份)。
    //
    // ★ 为什么要包成一个函数:网页版必须「点完立刻返回」(见下面的 WEB_MODE 分支)。
    //   抓详情页(20s×2 次)+ 跑整本作业原本都在这一个 HTTP 处理函数里同步等,
    //   于是一次下载就占住浏览器一条连接好几分钟;浏览器对同一站点只有 6 条连接,
    //   连着点几个下载就把整个界面堵死(按钮点不动、新开页面一直加载)。
    const enrichAndRun = async () => {
      try {
        const detail = await ehLogin.request(base + '/photos-index-aid-' + aid + '.html', {
          proxy, cookie, referer: base + '/', raw: true, timeout: 20000, retries: 1
        }).then(r2 => parseWnacgDetailBrief(String((r2 && r2.buffer) || ''))).catch(() => null)
        if (detail && detail.ok) {
          if (detail.title && !String((book && book.title) || '').trim()) rec.title = WNACG_DL_SANITIZE(detail.title)
          // 类别 + 语言:站点原文已按规则拆好(见 wnacgSplitCategoryText)
          if (detail.category && !rec.category) rec.category = detail.category
          if (detail.language && !rec.language) rec.language = detail.language
          if (detail.pageCount && !rec.total) rec.total = detail.pageCount
          if (detail.tags.length) {
            const index = await wnacgBuildTagIndex()
            const classified = wnacgClassifyTags({ tag: detail.tags }, index)
            if (Object.keys(classified).length) {
              rec.tags = classified
              registerGlobalTags(classified)
            }
          }
          // ★ 语言标签:分类拆分出来的语言要以「语言」类别写进标签,
          //   这样下载记录和本地书库都能按语言筛选(用户要求:汉化→语言)。
          if (detail.language) {
            const langLabel = ({ chinese: 'chinese', japanese: 'japanese', english: 'english', korean: 'korean' })[detail.language] || ''
            if (langLabel) {
              const merged = { ...(rec.tags || {}) }
              const key = '语言'
              const arr = Array.isArray(merged[key]) ? merged[key].slice() : []
              if (!arr.includes(langLabel)) arr.push(langLabel)
              merged[key] = arr
              rec.tags = merged
            }
          }
          emitWnacgTask(rec)
        }
      } catch (e) { /* 标签拿到多少算多少,绝不影响下载 */ }
      return runWnacgJob(rec)
    }

    // ★ 网页版:建好任务就立刻返回,进度/成败全部走 SSE 广播(eh-download-progress)。
    //   以前这里是 `return await runWnacgJob(rec)` —— 要等整本 zip 下完才 resolve,
    //   浏览器那条 POST 连接就一直举着不还;6 条同源连接被几个下载占满之后,
    //   点按钮发的请求根本出不去、新开标签页连 index.html 都拿不到,
    //   表现就是「界面卡死、一直加载」。现在只回一句「已入队」,连接几毫秒就还回去。
    //   桌面版维持原行为(等整本跑完再返回),不影响既有调用方。
    if (WEB_MODE) {
      enrichAndRun().catch(() => {})
      return { ok: true, queued: true, task: publicWnacgTask(rec) }
    }
    return await enrichAndRun()
  } catch (e) {
    if (rec) {
      rec.status = 'failed'
      rec.error = String((e && e.message) || e)
      rec.finishedAt = Date.now()
      emitWnacgTask(rec)
    }
    return { ok: false, error: String((e && e.message) || e) }
  }
})

// ↓ 以下 handler 要开 Electron BrowserWindow / 用真实 session,网页版没有,只在桌面版注册
if (!WEB_MODE) {
  // ---------- 紳士漫畫(wnacg)登录窗口 ----------
  // 站点登录带滑块验证码,没法像 EH 那样直接 POST 表单;这里开一个独立分区的窗口让用户自己登,
  // 登录成功后把该分区的 Cookie 拼成请求头写进设置(之后取列表/详情都带上)。
  ipcMain.handle('wnacg-login', async (event, arg) => {
    // 网页版没有 BrowserWindow:交给前端提示"在浏览器登录后粘贴 Cookie"
    if (WEB_MODE) return { ok: false, error: 'webMode' }
    const host = String((arg && arg.host) || setting.wnacgHost || 'www.wnacg.com')
      .replace(/^https?:\/\//i, '').replace(/\/+$/, '')
    const base = 'https://' + host
    let win = null
    try {
      const ses = session.fromPartition(WNACG_LOGIN_PARTITION)
      // 每次登录都从干净分区开始:否则上次的登录态会让窗口直接跳过登录页
      try { await ses.clearStorageData() } catch (e) { /* 忽略 */ }
      win = new BrowserWindow({
        width: 980,
        height: 800,
        title: '登录 紳士漫畫',
        parent: BrowserWindow.getAllWindows()[0] || undefined,
        autoHideMenuBar: true,
        webPreferences: {
          partition: WNACG_LOGIN_PARTITION,
          nodeIntegration: false,
          contextIsolation: true
        }
      })
      const winRef = win
      let closed = false
      win.on('closed', () => { closed = true })
      const cookieHeader = async () => {
        const list = await ses.cookies.get({ url: base + '/' })
        return list.map(c => c.name + '=' + c.value).join('; ')
      }
      const username = String((arg && arg.username) || '')
      const password = String((arg && arg.password) || '')
      // 填表并点一次「登錄」:站点登录带滑块验证码,点了之后验证码会自己弹在窗口里,
      // 用户拖一下滑块就能过 —— 我们不模拟滑块,只负责把账号密码填好、把按钮点下去。
      const autoFillAndSubmit = async () => {
        for (let i = 0; i < 60 && !closed; i++) {
          await new Promise(r => setTimeout(r, 1000))
          let state = null
          try {
            state = await winRef.webContents.executeJavaScript(`(() => {
              const u = document.querySelector('input[name=login_name]')
              const p = document.querySelector('input[name=login_pass]')
              return { form: !!(u && p), filled: !!(u && u.value) }
            })()`)
          } catch (e) { continue }
          if (!state || !state.form) continue
          if (state.filled) return   // 用户自己已经在填了,别插手
          let done = false
          try {
            done = await winRef.webContents.executeJavaScript(`(() => {
              // 表单在 HTML 里,但 Mui.form 要等 common.js 加载完:没就绪就再等一轮,
              // 否则点了按钮也不会发请求(用户看到的就是「点了登录没反应」)。
              if (typeof Mui === 'undefined' || !Mui.form) return false
              const u = document.querySelector('input[name=login_name]')
              const p = document.querySelector('input[name=login_pass]')
              if (!u || !p) return false
              u.value = ${JSON.stringify(username)}
              p.value = ${JSON.stringify(password)}
              const btn = document.querySelector('#login_form input[type=submit]')
              if (btn) btn.click()
              return true
            })()`)
          } catch (e) { /* 页面可能正在跳转 */ }
          if (done) return
        }
      }
      return await new Promise((resolve) => {
        const deadline = Date.now() + 5 * 60 * 1000
        let done = false
        const finish = (payload) => { if (!done) { done = true; resolve(payload) } }
        const tick = async () => {
          if (done) return
          // 用户自己关掉窗口:有 Cookie 就当成功(他们可能已经登过了)
          if (closed) {
            const c = await cookieHeader().catch(() => '')
            return finish(c ? { ok: true, cookie: c } : { ok: false, error: 'canceled' })
          }
          if (Date.now() > deadline) return finish({ ok: false, error: 'timeout' })
          let state = null
          try {
            state = await winRef.webContents.executeJavaScript(`(() => {
              const body = document.body ? document.body.innerText : ''
              const p = document.querySelector('#settings_person')
              const box = p ? p.innerText.trim() : ''
              // 未登录时这一块是「註冊 | 登錄」;登录后换成了用户名/退出等入口
              const guest = /登錄|登录|註冊|注册/.test(box)
              const member = /退出|登出|用戶中心|用户中心|我的書架|我的书架/.test(body)
              // 用户名:优先用户中心那条链接,没有就取「xxx | 退出」的前半段(只用于界面显示)
              const link = p ? (p.querySelector('a[href*="users-index"]') || p.querySelector('a[href*="users-"]')) : null
              const user = link ? (link.textContent || '').trim() : box.split(/[|｜]/)[0].trim()
              return { guest, member, box: box.slice(0, 40), user: user.slice(0, 40) }
            })()`)
          } catch (e) { /* 页面还在加载 */ }
          if (state && (state.member || (state.box && !state.guest))) {
            const c = await cookieHeader().catch(() => '')
            if (c) {
              try { winRef.close() } catch (e) { /* 忽略 */ }
              return finish({ ok: true, cookie: c, user: (state && state.user) || '' })
            }
          }
          setTimeout(tick, 1500)
        }
        winRef.loadURL(base + '/users-login.html').catch(() => { /* 网络失败交给超时 */ })
        if (username && password) autoFillAndSubmit()
        setTimeout(tick, 2000)
      })
    } catch (e) {
      try { if (win) win.close() } catch (_) { /* 忽略 */ }
      return { ok: false, error: String((e && e.message) || e) }
    }
  })

  // 系统真浏览器登录(默认路径)。抽出成独立函数,是为了让 'eh-login' 保持
  // 「只有一条对外返回值口径」—— 浏览器路径和 Electron 回退路径必须回同样的结构,
  // 前端 applyEhLoginResult 才不用分情况。
  const ehLoginViaBrowser = async ({ username, password }) => {
    const res = await browserLogin.launchBrowserLogin({
      username,
      password,
      proxy: String(setting.proxy || '').trim(),
      browserPath: String(setting.ehLoginBrowserPath || '').trim(),
      timeoutMs: 5 * 60 * 1000
    })
    if (!res || !res.ok) return res
    // 与 Electron 路径同一口径:igneous / star 用独立 HTTP 请求补(窗口里那一跳会打断 CF 挑战)
    const picked = Object.assign({ igneous: '', star: '' }, res.cookies || {})
    try {
      const extra = await ehLogin.fetchExtraCookies(picked, { proxy: setting.proxy })
      for (const k of ['igneous', 'star']) {
        if (extra && extra[k] && extra[k] !== 'mystery' && extra[k] !== 'deleted') picked[k] = extra[k]
      }
    } catch (e) { /* 取不到 igneous 不影响登录成功 */ }
    const user = res.user || await ehLogin.fetchUserName(picked.ipb_member_id, picked, { proxy: setting.proxy })
    return { ok: true, cookies: picked, user }
  }

  ipcMain.handle('eh-login', async (event, arg) => {
    const { username, password } = arg || {}
    if (ehLoginInFlight) return { ok: false, error: 'busy' }
    ehLoginInFlight = true
    let win = null
    try {
      // ★ 优先借系统里的真浏览器:这是唯一能稳定过 Cloudflare 托管挑战的路
      //   (它与 JHenTai 用的 WebView2 同为常青 Chromium,见文件顶部那段实测说明)。
      //   只有「一台现代浏览器都没装」时才回退到下面的 Electron 窗口 —— 回退路径留着,
      //   是因为它至少还能让用户看到页面、手动登录并复制 Cookie。
      if (browserLogin.listBrowsers().length) {
        const viaBrowser = await ehLoginViaBrowser({ username, password })
        if (viaBrowser && viaBrowser.ok) return viaBrowser
        // 浏览器路径失败:只有「用户关掉了窗口」直接返回,其它错误也先如实报,
        // 不再悄悄换成 Electron 窗口重来一遍(那会让用户莫名多等 5 分钟)。
        if (viaBrowser && viaBrowser.error === 'canceled') return viaBrowser
        return viaBrowser || { ok: false, error: 'launchFailed' }
      }
      const ses = session.fromPartition(EH_LOGIN_PARTITION)
      // ★ 登录窗口是**独立分区**(persist:eh-login),不会继承 defaultSession 的代理设置。
      //   以前这里漏了 —— 主界面走代理、登录窗口却直连,论坛挂在 Cloudflare 后面,
      //   直连会被判定成可疑流量,于是页面卡在「正在进行安全验证」反复刷新,永远登不上。
      //   这里显式把同一个代理装到登录分区上。
      if (setting.proxy) {
        try {
          await ses.setProxy({ mode: 'fixed_servers', proxyRules: setting.proxy })
        } catch (e) { console.error('eh-login setProxy failed', e) }
      } else {
        try { await ses.setProxy({ mode: 'system' }) } catch (e) { /* 忽略 */ }
      }
      // 每次登录都从干净分区开始,避免上一次的登录态让"重新登录"直接跳过
      try { await ses.clearStorageData() } catch (e) { /* 忽略 */ }
      const parent = BrowserWindow.getAllWindows()[0]
      win = new BrowserWindow({
        width: 920,
        height: 780,
        title: '登录 E-Hentai / ExHentai',
        parent: parent || undefined,
        autoHideMenuBar: true,
        webPreferences: {
          partition: EH_LOGIN_PARTITION,
          nodeIntegration: false,
          contextIsolation: true
        }
      })
      // ★ 回退窗口(只在没装任何现代浏览器时才会走到):这里**不能**再伪造 Chrome/120。
      //   伪造的后果是 UA 说 120、navigator.userAgentData 说 116(内核真实版本),
      //   Cloudflare 一眼看穿 —— 挑战无限重发,正是用户报的「一直卡在人机验证界面」。
      //   这里只做「最小清理」:去掉 Electron/xx 与自家应用名这类明摆着的自动化标记,
      //   保留真实的 Chromium 版本号,让 UA 与内核版本自洽。
      try {
        const selfName = String(pkgJson.name || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const cleanUa = String(app.userAgentFallback || '')
          .replace(/\s*Electron\/[\w.]+/i, '')
          .replace(selfName ? new RegExp('\\s*' + selfName + '\\/[\\w.]+', 'i') : /$^/, '')
          .replace(/\s{2,}/g, ' ')
          .trim()
        if (cleanUa) win.webContents.setUserAgent(cleanUa)
      } catch (e) { /* 忽略 */ }
      // ★ 已有登录态就直接种进窗口(照 JHenTai 的
      //   addScriptToExecuteOnDocumentCreated('document.cookie = "ipb_..."') 做法)。
      //   好处:用户之前登录过、只是 igneous 失效时,不用再走一遍 Cloudflare 挑战 ——
      //   窗口一打开就是已登录状态,轮询立刻就能收工。
      try {
        const seed = []
        if (String(setting.ipb_member_id || '').trim()) seed.push('ipb_member_id=' + setting.ipb_member_id)
        if (String(setting.ipb_pass_hash || '').trim()) seed.push('ipb_pass_hash=' + setting.ipb_pass_hash)
        if (seed.length) {
          const js = seed.map(kv => "document.cookie = " + JSON.stringify(kv + '; path=/; domain=.e-hentai.org') + ';').join(' ')
          win.webContents.on('dom-ready', () => { try { win.webContents.executeJavaScript(js) } catch (e) { /* 忽略 */ } })
        }
      } catch (e) { /* 忽略 */ }
      let closed = false
      win.on('closed', () => { closed = true })
      const winRef = win
      // 登录后先从窗口页面里读用户名:论坛页会显示「Logged in as: xxx」。
      // 不能只靠 showuser 接口 —— 论坛挂在 Cloudflare 后面,接口请求会被 403 挑战挡掉(实测)。
      const readUserNameFromWindow = async () => {
        try {
          return await winRef.webContents.executeJavaScript(`(() => {
            const el = document.querySelector('.home > b > a')
            const text = document.body ? document.body.innerText : ''
            const m = /Logged in as[:\\s]*([^\\n(]+)/i.exec(text)
            return ((el && el.textContent) ? el.textContent.trim() : '') || (m ? m[1].trim() : '')
          })()`)
        } catch (e) {
          return ''
        }
      }
      const result = await new Promise((resolve) => {
        const deadline = Date.now() + 5 * 60 * 1000
        let exRequestedAt = 0
        let windowUserName = ''
        let done = false
        const finish = (payload) => { if (done) return; done = true; resolve(payload) }
        // ★ 轮询只「看 Cookie」,**不再主动导航**。
        //   照 JHenTai 的口径(lib/src/pages/setting/account/login/login_page_logic.dart:319-333):
        //   窗口只 launch 一次,之后靠 addScriptToExecuteOnDocumentCreated 注入 / 读取页面状态,
        //   全程不 reload。以前这里一拿到 Cookie 就 loadURL(EH_EX_URL),
        //   而那一刻 EX 正在跑 Cloudflare 挑战 —— 直接把它打断,页面又回到「请稍候…」,
        //   Cloudflare 于是重新发起挑战 → 用户看到的就是「一直转圈、反复刷新」。
        //
        //   现在:拿到 Cookie 后**原地**等页面自己稳定(EX 的 igneous 由下面的独立请求补,
        //   不再依赖窗口导航),窗口一关或超时才结束。
        let loginSeenAt = 0
        const tick = async () => {
          if (done) return
          if (closed) {
            // 用户自己关了窗口:有 Cookie 就当成功(他可能已经登完了)
            const c = await ehCookieMapOf(ses)
            if (c.ipb_member_id && c.ipb_pass_hash) {
              const picked = {}
              for (const name of ehLogin.EH_COOKIE_NAMES) picked[name] = c[name] || ''
              const user = windowUserName || await ehLogin.fetchUserName(picked.ipb_member_id, picked, { proxy: setting.proxy })
              return finish({ ok: true, cookies: picked, user })
            }
            return finish({ ok: false, error: 'canceled' })
          }
          if (Date.now() > deadline) return finish({ ok: false, error: 'timeout' })
          const cookies = await ehCookieMapOf(ses)
          if (cookies.ipb_member_id && cookies.ipb_pass_hash) {
            if (!loginSeenAt) {
              // 刚拿到登录态:先记一次用户名(此刻还在论坛页,别等页面跳走)
              loginSeenAt = Date.now()
              windowUserName = await readUserNameFromWindow()
            } else if (Date.now() - loginSeenAt > 3000) {
              // 稳定 3 秒:收工。igneous 用独立 HTTP 请求补,不再让窗口跳去 EX
              const picked = {}
              for (const name of ehLogin.EH_COOKIE_NAMES) picked[name] = cookies[name] || ''
              try {
                const extra = await ehLogin.fetchExtraCookies(picked, { proxy: setting.proxy })
                for (const k of ['igneous', 'star']) {
                  if (extra && extra[k]) picked[k] = extra[k]
                }
              } catch (e) { /* 取不到 igneous 不影响登录成功 */ }
              const user = windowUserName || await ehLogin.fetchUserName(picked.ipb_member_id, picked, { proxy: setting.proxy })
              return finish({ ok: true, cookies: picked, user })
            }
          }
          setTimeout(tick, 1200)
        }
        winRef.loadURL(EH_LOGIN_URL).catch(() => { /* 网络失败:交给轮询/超时 */ })
        // 自动填表(给了账号密码时):等 Cloudflare 整页挑战过去、**并且 Turnstile 出了 token** 之后再提交。
        // 时序是实测跑通的时序:表单已出现但 Turnstile 还没出 token 就提交,会被回一句
        // 「The captcha was not entered correctly」。
        const autoFill = async () => {
          if (!username || !password) return
          for (let i = 0; i < 60 && !done && !closed; i++) {
            await new Promise(r => setTimeout(r, 1500))
            let state = null
            try {
              state = await winRef.webContents.executeJavaScript(`(() => {
                const u = document.querySelector('#UserName') || document.querySelector('input[name=UserName]')
                const p = document.querySelector('#PassWord') || document.querySelector('input[name=PassWord]')
                const t = document.querySelector('[name="cf-turnstile-response"]')
                return { form: !!(u && p), token: t ? String(t.value || '').length : -1, filled: !!(u && u.value) }
              })()`)
            } catch (e) { continue }
            if (!state || !state.form) continue
            if (state.filled) return          // 用户自己已经在填了,别插手
            if (state.token === 0) continue   // 还没出 Turnstile token:再等
            try {
              await winRef.webContents.executeJavaScript(`(() => {
                const u = document.querySelector('#UserName') || document.querySelector('input[name=UserName]')
                const p = document.querySelector('#PassWord') || document.querySelector('input[name=PassWord]')
                u.value = ${JSON.stringify(username)}
                p.value = ${JSON.stringify(password)}
                u.dispatchEvent(new Event('input', { bubbles: true }))
                p.dispatchEvent(new Event('input', { bubbles: true }))
                const f = Array.from(document.forms).find(f => f.querySelector('[name=UserName]'))
                if (!f) return 'no-form'
                const btn = f.querySelector('input[type=submit], button[type=submit], #ipb_login_submit')
                if (btn) { btn.click(); return 'clicked' }
                f.submit(); return 'submitted'
              })()`)
            } catch (e) { /* 忽略:填不进去就交给用户手动登录 */ }
            return
          }
        }
        autoFill()
        setTimeout(tick, 1500)
      })
      try { if (!win.isDestroyed()) win.destroy() } catch (e) { /* 忽略 */ }
      win = null
      return result
    } catch (e) {
      try { if (win && !win.isDestroyed()) win.destroy() } catch (err) { /* 忽略 */ }
      return { ok: false, error: String((e && e.message) || e) }
    } finally {
      ehLoginInFlight = false
    }
  })

  // 诊断:告诉设置界面「这台机器上有哪些可用浏览器」。
  // 登录卡在 Cloudflare 验证时,用户第一眼就能看到「借的是哪个浏览器」,
  // 而不是对着一个转圈的窗口猜(实测根因就是 Electron 26 的 Chromium 116 过不了挑战)。
  ipcMain.handle('eh-login-diagnose', async () => {
    const browsers = browserLogin.listBrowsers()
    let electronUa = ''
    try { electronUa = app.userAgentFallback || '' } catch (e) { /* 忽略 */ }
    return {
      ok: true,
      browsers,
      using: browsers[0] || null,
      fallbackToElectron: browsers.length === 0,
      electronUa,
      // 用户手动指定了某个浏览器路径(设置里可填,给「装在奇葩位置」的情况留口子)
      customPath: String(setting.ehLoginBrowserPath || '').trim(),
      // profile 路径:cf_clearance 就存在这里,必须持久。用户排查「一直人机验证」时第一个看它。
      profileDir: browserLogin.resolveProfileDir(),
      profileExists: (() => { try { return fs.existsSync(browserLogin.resolveProfileDir()) } catch (e) { return false } })(),
      proxy: String(setting.proxy || '').trim()
    }
  })

  // 退出登录:清掉登录窗口分区里的 Cookie(设置里的四项由前端清空并保存)
  // ★ 同时清掉真浏览器的持久 profile —— 与 JHenTai 的 requestLogout 对齐
  //   (那边是删掉 EBWebView 目录)。不清的话 cf_clearance / 站点 Cookie 会一直留着,
  //   「退出登录」就成了假动作,换账号登录还会带着上一个人的会话。
  ipcMain.handle('eh-logout', async () => {
    let ok = true
    const errs = []
    try {
      const ses = session.fromPartition(EH_LOGIN_PARTITION)
      await ses.clearStorageData()
    } catch (e) { ok = false; errs.push(String((e && e.message) || e)) }
    try {
      const r = await browserLogin.clearLoginProfile()
      if (r && r.ok === false) { ok = false; errs.push(r.error || 'clearProfile') }
    } catch (e) { ok = false; errs.push(String((e && e.message) || e)) }
    return ok ? { ok: true } : { ok: false, error: errs.join('; ') }
  })
}

ipcMain.handle('save-book', async (event, book) => {
  return await saveBookToDatabase(book)
})

// home
// 库根统一成「不带尾分隔符的绝对路径」(前端也会兜一次,但干净点更好)。
// ⚠ 'C:\' / '/' 这种是根本身,剥完会变成 'C:' / '',那就保留原样。
const normLibraryRoot = (p) => {
  const s = String(p || '').trim()
  if (!s) return ''
  const cut = s.replace(/[\\/]+$/, '')
  if (!cut || /^[A-Za-z]:$/.test(cut)) return s
  return cut
}
ipcMain.handle('get-folder-tree', async (event, filePathList) => {
  // 每个路径按「它所属的那个库」的根目录来切 —— 合并显示不同库时根深度可能不一样。
  // ★并且要把「这个节点可能属于哪些库根」一起带出去(rootPaths):
  //   以前只给 folderPath(相对**某个**库根的路径),前端只能拿 setting.library(当前活动库)去拼,
  //   多库时非活动库的节点永远拼不出正确路径 —— 点「03-小说」下任何目录都是 0 条(用户报的 bug)。
  const folderList = [...new Set((Array.isArray(filePathList) ? filePathList : [])
    .map(filepath => path.dirname(String(filepath || '')))
    .filter(Boolean))]
  const treeRoot = {}
  for (const fp of folderList.sort()) {
    // 只认「这本书所属的库」:libraryForPath 找不到就**不**退回 setting.library 硬切 ——
    // 那正是造出「看着合法、点不出结果」节点的原因。
    const lib = libraryForPath(fp) || libraryForPath(path.dirname(fp))
    const ownerRoot = lib ? normLibraryRoot(lib.path) : ''
    // 切段用的基准:优先所属库根;配置缺失时退回当前活动库,**只为保持树的形状不变**(不给 rootPaths)
    const splitBase = ownerRoot || normLibraryRoot(setting.library)
    if (!splitBase) continue
    const rootDepth = splitBase.split(path.sep).length - 1
    const segments = fp.split(path.sep).slice(rootDepth).filter(Boolean)
    let node = treeRoot
    for (const seg of segments) {
      const key = '_' + seg
      if (!node[key]) node[key] = { __roots: new Set() }
      node = node[key]
      // 每一层都记上:父节点可能横跨多个库(同名目录会被合并成一棵子树)
      if (ownerRoot) node.__roots.add(ownerRoot)
    }
  }
  const childKeysOf = (node) => Object.keys(node || {}).filter(k => k !== '__roots')
  const resolveTree = (tree, initFolder) => {
    const out = []
    for (const label of childKeysOf(tree)) {
      const node = tree[label] || {}
      const trueLabel = label.slice(1)
      // folderPath:相对**库根**的路径;树的第一层就是库根目录本身,所以顶层恒为 ''
      const folderPath = [...initFolder, trueLabel].slice(1).join(path.sep)
      // rootPaths:该节点涉及的**所有**库根绝对路径(同名目录合并时会多于一个)。
      // 排序后再给,保证同一棵树多次生成时顺序稳定(uid 才能稳定)。
      // 不属于任何库 → [] (绝不 undefined,前端用它区分「旧后端没这字段」和「明确不属于任何库」)
      const rootPaths = [...(node.__roots || [])].sort()
      // uid:唯一且稳定 —— el-tree 的 node-key 用它。
      // 为什么不能用 folderPath 当 key:跨库同名目录合并后,(rootA,R18) 与 (rootB,R18)
      // 是两个节点但 folderPath 都是 'R18' → key 撞车,展开/收起/setCurrentKey 只能命中一个。
      const uid = (rootPaths.length ? rootPaths.join('|') : '__noroot__') + '::' + folderPath
      const item = {
        label: trueLabel,
        value: trueLabel,
        folderPath,
        rootPaths,
        uid,
      }
      if (childKeysOf(node).length) item.children = resolveTree(node, [...initFolder, trueLabel])
      out.push(item)
    }
    return out
  }
  return resolveTree(treeRoot, [])
})

ipcMain.handle('load-collection-list', async (event, arg) => {
  // 合集里装的就是「书名 + 书 id」:未登录同样不许出(与 load-book-list 同一道闸门)
  if (!isDesktopAuthed()) return []
  return collectionList
})

ipcMain.handle('save-collection-list', async (event, list) => {
  collectionList = list
  const targetPath = path.join(STORE_PATH, 'collectionList.json')
  const tempPath = path.join(STORE_PATH, 'collectionList.json.tmp')
  await fs.promises.writeFile(tempPath, JSON.stringify(list, null, '  '), { encoding: 'utf-8' })
  return await fs.promises.rename(tempPath, targetPath)
})

// ---------- 合集自动识别(按名字与文件夹结构归组) ----------
// 算法本体在 modules/collectionAuto.js(纯函数、零磁盘 IO、可单测)。
// 这里只做 IPC 包装。要点(两位评审方案的合并结论):
//   · 结构信号(同容器目录 / 标题主干 / 卷号连续)权重最高
//   · parody 是强语义信号;artist 单列「作者专辑」
//   · 一卷一个文件夹与系列一个文件夹都要能认(取父目录做容器)
//   · libraryId 硬隔离,绝不跨库合并
ipcMain.handle('suggest-collections', async (event, books) => {
  try {
    // 防御:算法要的是纯数据。渲染进程若误传了 Vue 响应式 Proxy,
    // 结构化克隆在 IPC 层就报 "An object could not be cloned" 了(前端已改为先 JSON 脱代理)。
    // 这里再兜一道:不是数组就当空处理,免得算法内部抛奇怪的错。
    if (!Array.isArray(books)) {
      return { ok: false, error: 'badArgs: books 必须是数组', suggestions: [] }
    }
    const suggestions = collectionAuto.buildPlan(books, { threshold: 0.55 })
    return { ok: true, suggestions }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), suggestions: [] }
  }
})

// detail
ipcMain.handle('open-url', async (event, url) => {
  const target = String(url || '').trim()
  if (!target) return { ok: false, error: 'noUrl' }
  // magnet:?xt=urn:btih:... 交给系统注册的 BT/下载工具。
  // ⚠ 网页版(容器)里没有桌面壳:shell.openExternal 不可用,
  //   所以直接返回失败,由前端改成「在浏览器里打开」兜底(浏览器自己会弹交给 BT 客户端)。
  if (!/^magnet:/i.test(target) && WEB_MODE) return { ok: false, error: 'webMode' }
  if (WEB_MODE) return { ok: false, error: 'webMode' }
  try {
    await shell.openExternal(target)
    return { ok: true }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
})

ipcMain.handle('show-file', async (event, filepath) => {
  if (WEB_MODE) return
  shell.showItemInFolder(filepath)
})

// 打开一个目录(下载文件夹等)。网页版跑在服务器上,打开服务器目录对用户没意义 → 返回失败
ipcMain.handle('open-path', async (event, target) => {
  if (WEB_MODE) return { ok: false, error: 'webMode' }
  try {
    const err = await shell.openPath(String(target || ''))
    return err ? { ok: false, error: err } : { ok: true }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
})

// 用户「设为封面」:把选中的图片压成 500×707 写进【这本书所属库】的封面目录。
// 以前固定写 CURRENT_COVER_DIR + 纯 nanoid 文件名:
//   ① 合并书架下会把封面写进活动库的目录(别的库根本看不到);
//   ② 旧封面文件从不删除,目录里越堆越多;
//   ③ 纯 nanoid 名字既认不出是人工封面,也可能和懒加载的「书名.webp」抢名。
// 现在:文件名 = 书名-<nanoid(6)>.webp,并把旧的本地封面删掉。
ipcMain.handle('use-new-cover', async (event, filepath, bookId) => {
  const copyTempCoverPath = path.join(TEMP_PATH, nanoid(8) + path.extname(filepath || '.img'))
  // dir 在下面一定会被重新赋值(要么是这本书所属库的封面目录,要么直接拒绝返回);
  // 留一个 null 初值是为了让「忘了赋值」变成明显的错误而不是静默写进活动库
  let dir = null
  let book = null
  try {
    if (bookId) {
      const found = await findBookAcrossLibraries({ id: bookId })
      book = found.row || null
      // ★必须把「这本书属于哪个库」带回 book:findBookAcrossLibraries 返回的是裸数据库行,
      //   没有 libraryId。缺了它就无法判断封面该存哪个库 ——
      //   切库后到达的旧请求就会把封面写进新库目录(串库)。
      if (book) {
        book.libraryId = found.libraryId || bookLibraryById.get(bookId)
        if (book.libraryId) rememberBookLibrary(book)
      }
    }
    // ★写路径:必须知道这本书属于哪个库才落盘。
    //   以前「找不到书就退回 CURRENT_COVER_DIR」= 往「此刻正在看的那个库」里写一张别人的封面,
    //   切库后再来看就变成「A 库的书显示 B 库的封面」。
    //   现在:归属不明 → 拒绝并说明原因(前端会把这个 error 提示给用户)。
    dir = book ? bookCoverDirOrNull(book) : null
    if (!dir) {
      const reason = book ? '无法确定这本书属于哪个漫画库' : '没有拿到书籍 id,无法判断封面该存到哪个库'
      libForBookStrict(book || { id: bookId }, '设为封面')
      return { ok: false, error: reason + ',已取消(请刷新书架后重试)' }
    }
    try { fs.mkdirSync(dir, { recursive: true }) } catch (e) { /* 稍后写文件时再报错 */ }
    // 书名去掉书籍扩展名再清洗:title 存的是「xxx.zip」这种完整文件名
    const rawTitle = (book && (book.title_jpn || book.title)) || path.basename(String(filepath || ''), path.extname(String(filepath || '')))
    const stem = sanitizeFileName(String(rawTitle).replace(/\.(zip|rar|7z|cbr|cbz|cb7|epub|txt|pdf)$/i, ''))
    const newPath = path.join(dir, `${stem}-${nanoid(6)}.webp`)
    await fs.promises.copyFile(filepath, copyTempCoverPath)
    // 与主链路(geneCover)保持一致:cover 居中裁切,不再 contain 留 #303133 边
    await sharp(copyTempCoverPath, { failOnError: false })
      .resize(500, 707, { fit: 'cover' })
      .toFile(newPath)
    // 删掉这本书原来的封面文件(同一文件就跳过)
    if (book && book.coverPath) {
      const oldLocal = translateBookPath(book.coverPath, 'coverPath', null, dir)
      if (oldLocal && path.basename(oldLocal) !== path.basename(newPath)) {
        try { fs.rmSync(oldLocal, { force: true }) } catch (e) { /* 删不掉就留着,不影响新封面 */ }
      }
    }
    if (book && book.id) await updateBookCoverPath(book.id, newPath, dir, book.libraryId)
    // 人工封面的文件名是随机的,不影响「书名.webp」的复用;但目录内容变了,索引仍要失效
    invalidateCoverDirIndex(dir)
    // 返回对象而不是字符串:网页版 web-ipc 的 rewriteResponse 只改写 coverPath 这个键,
    // 直接返回字符串时浏览器拿到的是裸本地路径(图片 404)
    return { coverPath: newPath }
  } catch (e) {
    sendMessageToWebContents(`从 ${filepath} 生成封面失败:${e}`)
    return null
  } finally {
    try { fs.rmSync(copyTempCoverPath, { force: true }) } catch (e) { /* 临时文件删不掉无所谓 */ }
  }
})

ipcMain.handle('open-local-book', async (event, filepath) => {
  if (WEB_MODE) return
  if (setting.imageExplorer) {
    exec(`${setting.imageExplorer} "${filepath}"`)
  } else {
    shell.openPath(filepath)
  }
})

ipcMain.handle('get-default-manga-reader', async (event, arg) => {
  return _mange_reader
})

// ---------- 回收站(软删除) ----------
// 历史问题:delete-local-book 在 Linux 上 shell.trashItem 必然失败(容器里没有 gio trash),
// 于是逐张图退化成 fs.rm -rf —— 永久删除、不留日志、无法恢复(用户已因此误删过漫画)。
// 现在统一改为「移动到 <数据目录>/.trash/<时间戳>--<名字>」:
//   · 同一磁盘内 rename,瞬间完成、不额外占空间;跨盘(Windows 库在 Y: 而数据在 C:)自动降级为复制后删除;
//   · 每次删除都写 delete-log.jsonl 与 .trash/index.json,事后可查可还原;
//   · 整本目录/压缩包与**单张图片**都走这里(单张图片曾用 shell.trashItem,Linux 上同样必然失败);
//   · database.sqlite 的行会被移除,但 metadata.sqlite / 封面 / 缩略图 / 扫描快照一律保留,
//     只有「清空回收站」才真正清理它们 —— 这样恢复时元数据还在。
const TRASH_DIR = path.join(STORE_PATH, '.trash')
const TRASH_INDEX = path.join(TRASH_DIR, 'index.json')
// 旧版的全局删除记录:仍然读它(兼容),但新记录按库写进各自的数据目录
const LEGACY_DELETE_LOG = path.join(STORE_PATH, 'delete-log.jsonl')
// 按路径判断它属于哪个库(路径前缀最长匹配)——「每个操作都对应相应的库」的基础
const libraryForPath = (p) => {
  // 只在本端路径上做前缀匹配(投影后 path 就是本端值)
  const list = runtimeLibs().filter(l => isLibraryActive(l, IS_WEB_ENV))
  const s = String(p || '')
  if (!s) return null
  return list.filter(l => s.startsWith(l.path)).sort((a, b) => b.path.length - a.path.length)[0] || null
}

const readTrashIndex = async () => {
  try {
    const raw = await fs.promises.readFile(TRASH_INDEX, 'utf8')
    const arr = JSON.parse(raw)
    return Array.isArray(arr) ? arr : []
  } catch (e) {
    return []
  }
}
const writeTrashIndex = async (list) => {
  await fs.promises.mkdir(TRASH_DIR, { recursive: true })
  await fs.promises.writeFile(TRASH_INDEX, JSON.stringify(list, null, 2), 'utf8')
}
// 追加一条删除日志(JSON Lines,不会被运行日志轮转清掉)
const appendDeleteLog = async (entry) => {
  try {
    // 写到「这条记录所属库」的目录里,并带上库名(回收站界面要显示属于哪个库)
    const lib = (entry && entry.libraryId ? (setting.libraries || []).find(l => l.id === entry.libraryId) : null)
      || libraryForPath(entry && (entry.src || entry.from))
    const line = { ...entry, libraryId: lib ? lib.id : undefined, libraryName: lib ? lib.name : undefined }
    const file = lib ? libraryRuntimePaths(STORE_PATH, lib).deleteLogFile : LEGACY_DELETE_LOG
    await fs.promises.mkdir(path.dirname(file), { recursive: true })
    await fs.promises.appendFile(file, JSON.stringify(line) + '\n', 'utf8')
  } catch (e) { /* 日志失败不影响删除本身 */ }
}
// 把路径移入回收站:同盘 rename,跨盘复制后删除
const movePathToTrash = async (srcPath, meta = {}, options = {}) => {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const name = path.basename(srcPath)
  let dest
  if (options.inPlace) {
    // 原地改名:文件不动地方(不跨盘、不占额外空间),只换成一个不会被扫描的名字 ——
    // 数据库/扫描快照里没有它、界面上也看不到;从回收站恢复就是改回原名
    dest = path.join(path.dirname(srcPath), '.' + name + '.deleted-' + stamp)
    let k = 1
    while (fs.existsSync(dest)) dest = path.join(path.dirname(srcPath), '.' + name + '.deleted-' + stamp + '(' + (++k) + ')')
  } else {
    await fs.promises.mkdir(TRASH_DIR, { recursive: true })
    dest = path.join(TRASH_DIR, stamp + '--' + name)
    let n = 1
    while (fs.existsSync(dest)) dest = path.join(TRASH_DIR, stamp + '--' + name + '(' + (++n) + ')')
  }
  let mode = options.inPlace ? 'rename-in-place' : 'move'
  if (options.keepOriginal) {
    // 压缩包这类「原地重写」的文件:只能留一份备份,原件必须留在原处
    mode = 'copy'
    await fs.promises.cp(srcPath, dest, { recursive: true, force: true })
  } else {
    // Windows 上文件常被缩略图缓存 / 杀毒 / 索引服务短暂占用:rename 会抛 EBUSY / EPERM / EACCES。
    // 以前直接失败 → 用户看到「被占用？无法删除」。这里退避重试几次,大多数情况第二次就过了。
    const retryCodes = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'])
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.promises.rename(srcPath, dest)
        break
      } catch (e) {
        if (e && e.code === 'EXDEV') {
          mode = 'copy'
          await fs.promises.cp(srcPath, dest, { recursive: true, force: true })
          await fs.promises.rm(srcPath, { recursive: true, force: true })
          break
        }
        if (attempt < 6 && e && retryCodes.has(e.code)) {
          await new Promise(r => setTimeout(r, 120 * (attempt + 1)))
          continue
        }
        throw e
      }
    }
  }
  const entry = {
    id: stamp + '--' + name,
    deletedAt: Date.now(),
    deletedAtText: new Date().toLocaleString(),
    src: srcPath,
    dest,
    mode,
    ok: true,
    ...meta,
  }
  const list = await readTrashIndex()
  list.unshift(entry)
  await writeTrashIndex(list)
  await appendDeleteLog(entry)
  return entry
}

ipcMain.handle('delete-local-book', async (event, filepath) => {
  const result = { ok: false, trashed: false, src: filepath }
  const ownerLibrary = libraryForPath(filepath)
  if (!filepath || !ownerLibrary) {
    result.error = '路径不在任何已生效的漫画库内,已拒绝'
    await appendDeleteLog({ deletedAt: Date.now(), deletedAtText: new Date().toLocaleString(), src: filepath, ok: false, error: result.error })
    return result
  }
  let info = {}
  // 库里存的是「相对库根的相对路径」,按本端路径查库要先换算成库里那种形式
  const dbPath = toExternalPath(filepath, 'filepath', ownerLibrary)
  // ★查/删一律用「路径所属的库」自己的模型,不经过 findBookAcrossLibraries。
  //   后者只搜当前框,找不到时会退回全局 Manga(切库后 = 新库) ——
  //   旧库的一本书被删,顺带把新库里同路径的记录也 destroy 掉,就是典型的串库。
  let ownerModel = null
  try {
    ownerModel = await modelForLibrary(ownerLibrary.id)
    const row = await ownerModel.findOne({ where: { filepath: dbPath }, raw: true })
    if (row) info = { id: row.id, title: row.title, title_jpn: row.title_jpn, tags: row.tags, libraryId: ownerLibrary.id, libraryName: ownerLibrary.name }
    else info = { libraryId: ownerLibrary.id, libraryName: ownerLibrary.name }
  } catch (e) { /* 拿不到不影响删除 */ }
  try {
    const stats = await fs.promises.stat(filepath)
    if (stats.isDirectory() || stats.isFile()) {
      // 整本(或压缩包)一次性移入回收站:不再逐张图操作,既快又不会删一半留一半
      await movePathToTrash(filepath, info, { inPlace: true })
      result.trashed = true
    } else {
      result.error = '不支持的路径类型'
    }
  } catch (e) {
    result.error = String((e && e.message) || e)
    await appendDeleteLog({ deletedAt: Date.now(), deletedAtText: new Date().toLocaleString(), src: filepath, ok: false, error: result.error, ...info })
    sendMessageToWebContents('删除 ' + filepath + ' 失败:' + result.error)
    return result
  }
  // 只从它自己所属库里删记录;拿不到该库模型就明确拒绝(绝不落到当前活动库)
  try {
    if (ownerModel) await ownerModel.destroy({ where: { filepath: dbPath } })
    else console.warn('[libraries] 无法定位所属库模型,跳过数据库记录删除:' + String(filepath))
  } catch (e) { /* 忽略 */ }
  result.ok = true
  // 成功提示由渲染端播报(可本地化、带对象名);主进程只播报失败,因为渲染端拿不到结构化失败原因
  return result
})

// 列出回收站
// 封面像素化:主进程用 nativeImage 直接降采样
// (渲染端 canvas 处理 file:// 图片会被跨域拦成「污染的画布」,toDataURL 会抛错)
ipcMain.handle('pixelate-cover', async (event, target, width) => {
  try {
    let p = String(target || '')
    if (!p) return null
    if (/^file:\/\//i.test(p)) {
      try { p = decodeURIComponent(p.replace(/^file:\/\//i, '')) } catch (e) { p = p.replace(/^file:\/\//i, '') }
    }
    if (/^https?:/i.test(p)) return null // 远程 URL 交回渲染端处理
    const w = Math.max(8, Math.min(512, Math.round(Number(width) || 56)))
    const img = nativeImage.createFromPath(p)
    if (img.isEmpty()) return null
    const size = img.getSize()
    if (!size.width || !size.height) return null
    const h = Math.max(8, Math.round((size.height / size.width) * w))
    return img.resize({ width: w, height: h, quality: 'good' }).toDataURL()
  } catch (e) { return null }
})

ipcMain.handle('trash-list', async () => {
  const list = await readTrashIndex()
  const out = []
  for (const item of list) {
    let exists = false
    let fileCount = 0
    try {
      const st = await fs.promises.stat(item.dest)
      exists = true
      if (st.isDirectory()) fileCount = (await fs.promises.readdir(item.dest)).length
      else if (st.isFile()) fileCount = 1
    } catch (e) { exists = false }
    out.push({ ...item, exists, fileCount })
  }
  return { ok: true, list: out, trashDir: TRASH_DIR, logFile: LEGACY_DELETE_LOG }
})

// 从回收站还原(优先还原回原路径;原路径已被占用则报错,不覆盖)
// 回收站恢复 → 直接把这本书写回库(不用再整库重扫)。
// 只做「探测页数/体积/hash + 入库」,封面按懒加载(null)不生成,打开书架时按需生成。
const addRestoredBook = async (filepath) => {
  try {
    const lib = libraryForPath(filepath)
    if (!lib) return { error: 'notInLibrary' }
    const libId = String(lib.id || '')
    const Db = await modelForLibrary(libId)
    const coverDir = coverDirOf(lib)
    const extPath = toExternalPath(filepath, 'filepath', lib)
    const exist = await Db.findOne({ where: { filepath: extPath } })
    if (exist) return { id: exist.id, existed: true }
    const stat = await fs.promises.stat(filepath)
    let type = 'folder'
    if (!stat.isDirectory()) {
      const ext = path.extname(filepath).toLowerCase()
      if (ext === '.epub') type = 'epub'
      else if (ext === '.txt') type = 'novel'
      else if (ext === '.zip' || ext === '.cbz') type = 'zip'
      else type = 'archive'
    }
    const r = await geneCover(filepath, type, null, coverDir)
    if (!r || !r.targetFilePath) return { error: 'parseFailed' }
    const id = nanoid()
    await Db.create({
      title: path.basename(filepath),
      coverPath: r.coverPath ? toExternalPath(r.coverPath, 'coverPath', null, coverDir) : null,
      hash: r.hash || null,
      filepath: extPath,
      type,
      id,
      pageCount: r.pageCount || null,
      bundleSize: r.bundleSize || null,
      mtime: r.mtime ? (r.mtime.toJSON ? r.mtime.toJSON() : r.mtime) : new Date().toJSON(),
      coverHash: r.coverHash || null,
      status: 'non-tag',
      date: Date.now()
    })
    return { id }
  } catch (e) {
    return { error: String((e && e.message) || e) }
  }
}

// 恢复用的移动:rename 在 Windows 上会因为「目标已存在 / 文件被占用 / 只读属性」报 EPERM。
// 依次尝试:删除已存在的目标 → rename(重试 3 次) → 复制后删除源(最慢但最能成功)。
const moveFileRobust = async (src, dest) => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms))
  try { await fs.promises.rm(dest, { recursive: true, force: true }) } catch (e) { /* 目标不存在或删不掉,交给后面重试 */ }
  for (let i = 0; i < 3; i++) {
    try {
      await fs.promises.rename(src, dest)
      return 'rename'
    } catch (e) {
      const code = e && e.code
      if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY' && code !== 'EEXIST' && code !== 'EXDEV') throw e
      await sleep(300 * (i + 1))
    }
  }
  // 兜底:复制(逐文件,能覆盖已存在的目标)再删源
  await fs.promises.cp(src, dest, { recursive: true, force: true })
  await fs.promises.rm(src, { recursive: true, force: true })
  return 'copy'
}

ipcMain.handle('trash-restore', async (event, id) => {
  const list = await readTrashIndex()
  const item = list.find(x => x.id === id)
  if (!item) return { ok: false, error: '回收站里没有这条记录' }
  try {
    if (fs.existsSync(item.src)) {
      if (!item.overwriteOnRestore) return { ok: false, error: '原路径已存在同名文件,请先改名或移动:' + item.src }
      // 压缩包备份:原文件必然还在(只是被 7z 改写过),按用户确认覆盖还原
      await fs.promises.rm(item.src, { recursive: true, force: true })
    }
    await fs.promises.mkdir(path.dirname(item.src), { recursive: true })
    // ★ 以前直接 rename:Windows 上目标已存在 / 文件被占用(阅读器还开着、缩略图进程在读)
    //   就报 EPERM,用户看到「恢复失败」。现在走带重试的 moveFileRobust。
    const mode = await moveFileRobust(item.dest, item.src)
    await writeTrashIndex(list.filter(x => x.id !== id))
    await appendDeleteLog({ restoredAt: Date.now(), restoredAtText: new Date().toLocaleString(), src: item.src, from: item.dest, mode, ok: true, action: 'restore' })
    // ★ 恢复后直接把这本书加回书架(以前要用户再点一次重新扫描)
    const added = await addRestoredBook(item.src)
    return { ok: true, path: item.src, mode, added }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
})

// 清空回收站(传 id 只清一条;不传则全清)
ipcMain.handle('trash-purge', async (event, id) => {
  const list = await readTrashIndex()
  const targets = id ? list.filter(x => x.id === id) : list.slice()
  let removed = 0
  const failed = []
  for (const item of targets) {
    try {
      await fs.promises.rm(item.dest, { recursive: true, force: true })
      removed++
      await appendDeleteLog({ purgedAt: Date.now(), purgedAtText: new Date().toLocaleString(), src: item.src, from: item.dest, ok: true, action: 'purge' })
    } catch (e) {
      failed.push({ id: item.id, error: String((e && e.message) || e) })
    }
  }
  const keep = id ? list.filter(x => !targets.includes(x)) : []
  await writeTrashIndex(keep)
  return { ok: true, removed, failed }
})

// 读取删除记录(最多最近 200 条,倒序)—— 用户抱怨过「删了没日志」,这里把 delete-log.jsonl 直接摆到界面上
ipcMain.handle('trash-log', async () => {
  // 每个库各有一份删除记录:全部读出来合并,按时间倒序,界面上标出属于哪个库
  const files = (setting.libraries || []).filter(isLibraryActive).map(l => libraryRuntimePaths(STORE_PATH, l).deleteLogFile)
  files.push(LEGACY_DELETE_LOG)
  const out = []
  for (const file of files) {
    try {
      const st = await fs.promises.stat(file)
      const start = Math.max(0, st.size - 2 * 1024 * 1024) // 单份日志最多只读最后 2MB
      const fh = await fs.promises.open(file, 'r')
      const buf = Buffer.alloc(st.size - start)
      await fh.read(buf, 0, buf.length, start)
      await fh.close()
      for (const line of buf.toString('utf8').split('\n').filter(Boolean).slice(-200)) {
        try { out.push(JSON.parse(line)) } catch (e) { /* 跳过坏行 */ }
      }
    } catch (e) { /* 还没有日志文件 */ }
  }
  out.sort((a, b) => Number(b.deletedAt || b.restoredAt || b.purgedAt || 0) - Number(a.deletedAt || a.restoredAt || a.purgedAt || 0))
  return { ok: true, list: out.slice(0, 200), logFile: LEGACY_DELETE_LOG }
})

// ---------- 压缩包解压后移动(设置 → 功能 → 文件移动) ----------
// 用户要的语义:把一个压缩包漫画(zip / rar / 7z)移到目标位置时,
// 不是搬那个包,而是**先解压成同名文件夹,把文件夹搬过去**。
// 这样搬完就能当普通目录漫画读(目录模式比压缩包模式快很多,也能改文件名/单页删除)。
// 图片扩展名(判断压缩包条目是不是漫画页)
const IMAGE_NAME_RE = /\.(jpe?g|png|webp|gif|bmp|avif|jxl|tiff?)$/i
const ARCHIVE_EXTS = ['.zip', '.rar', '.7z', '.cbz', '.cbr', '.cb7']
const ARCHIVE_EXT_OF = (p) => {
  const ext = path.extname(String(p || '')).toLowerCase()
  return ARCHIVE_EXTS.includes(ext) ? ext : ''
}
// 没有扩展名时按**文件头**判断(用于兼容旧版本下出来的无后缀 zip)。
//   以前 WNACG_DL_SANITIZE 会截掉 .zip,那些文件现在还在盘上 ——
//   光靠扩展名判断会一直报「不是压缩包 / 搬不动」。
const sniffArchiveExt = (p) => {
  const byExt = ARCHIVE_EXT_OF(p)
  if (byExt) return byExt
  try {
    const fd = fs.openSync(p, 'r')
    try {
      const buf = Buffer.alloc(8)
      const n = fs.readSync(fd, buf, 0, 8, 0)
      if (n >= 4) {
        // PK\x03\x04 / PK\x05\x06(zip) / PK\x07\x08(分卷)
        if (buf[0] === 0x50 && buf[1] === 0x4b) return '.zip'
        // Rar! \x1a\x07
        if (buf[0] === 0x52 && buf[1] === 0x61 && buf[2] === 0x72 && buf[3] === 0x21) return '.rar'
        // 7z\xbc\xaf\x27\x1c
        if (buf[0] === 0x37 && buf[1] === 0x7a && buf[2] === 0xbc && buf[3] === 0xaf) return '.7z'
      }
    } finally { fs.closeSync(fd) }
  } catch (e) { /* 读不到就按非压缩包处理 */ }
  return ''
}
// 把压缩包解到 destDir(不存在就建)。返回解出来的图片数。
// zip 优先用 adm-zip(纯 JS,不依赖外部 7z);rar / 7z 走随包的 7z.exe。
// ⚠ 随包的 resources/extraResources/7z.exe 在某些发行包里是坏的(PE 头不是有效 Machine),
//   这时 7z 会抛 spawn UNKNOWN —— 所以 zip 这条最常见的情况必须有纯 JS 兜底,
//   否则「解压后移动」对 zip 直接不可用。
const extractArchiveInto = async (archivePath, destDir) => {
  await fs.promises.mkdir(destDir, { recursive: true })
  // ★ 用 sniffArchiveExt 而不是 ARCHIVE_EXT_OF:旧版本下出来的无后缀 zip
  //   也要能走 adm-zip 这条纯 JS 分支(否则会掉进 7z,而随包的 7z.exe 常是坏的)。
  const ext = sniffArchiveExt(archivePath)
  if (ext === '.zip' || ext === '.cbz') {
    try {
      const AdmZip = require('adm-zip')
      const zip = new AdmZip(archivePath)
      const entries = zip.getEntries().filter(e => !e.isDirectory && IMAGE_NAME_RE.test(e.entryName))
      if (!entries.length) throw new Error('压缩包里没有图片')
      zip.extractAllTo(destDir, true)
      return entries.length
    } catch (e) {
      // adm-zip 读不了(加密 zip / 非标准包)再退回 7z
    }
  }
  // 先列一份清单:压缩包里可能带一层顶级目录,或者是散图 —— 两种都要处理
  const names = await listArchiveImages(archivePath)
  if (!names.length) throw new Error('压缩包里没有图片')
  await extractArchiveFiles(archivePath, names, destDir)
  return names.length
}
// 解压 → 搬走 → (可选)删源。
// 返回 { ok, dest, toExtracted } ;失败抛异常由调用方转成用户提示。
const moveArchiveExtracted = async (archivePath, targetDir, opts = {}) => {
  const baseName = path.basename(archivePath, path.extname(archivePath))
  // 解压到「压缩包所在目录」下的临时文件夹,搬完再删 —— 直接解到目标盘上会跨盘写两遍
  const tmpDir = path.join(path.dirname(archivePath), '.emm-extract-' + nanoid(8))
  try {
    const count = await extractArchiveInto(archivePath, tmpDir)
    // 压缩包内若自带一层顶级目录(常见:包名/图片),去掉这一层,别让合集里多套一级
    let srcDir = tmpDir
    try {
      const entries = await fs.promises.readdir(tmpDir, { withFileTypes: true })
      const dirs = entries.filter(e => e.isDirectory())
      const files = entries.filter(e => e.isFile())
      if (dirs.length === 1 && files.length === 0) srcDir = path.join(tmpDir, dirs[0].name)
    } catch (e) { /* 读不了就用堆目录 */ }
    // ★目标目录必须先建出来:rename 的**目标父目录**不存在会报 ENOENT
    //   (以前只在 move-local-book 里建过,直接复用 moveArchiveExtracted 的调用方就没有)
    await fs.promises.mkdir(targetDir, { recursive: true })
    let dest = path.join(targetDir, baseName)
    for (let i = 2; fs.existsSync(dest); i++) dest = path.join(targetDir, baseName + ' (' + i + ')')
    try {
      await fs.promises.rename(srcDir, dest)
    } catch (e) {
      if (e.code === 'EXDEV' || e.code === 'EPERM') {
        await fs.promises.cp(srcDir, dest, { recursive: true })
        await fs.promises.rm(srcDir, { recursive: true, force: true })
      } else throw e
    }
    // 默认保留原压缩包(不替用户删东西);显式要求删除才删
    if (opts.removeSource) {
      try { await fs.promises.rm(archivePath, { force: true }) } catch (e) { /* 删不掉不算失败 */ }
    }
    return { ok: true, dest, count, toExtracted: true }
  } finally {
    try { await fs.promises.rm(tmpDir, { recursive: true, force: true }) } catch (e) { /* 忽略 */ }
  }
}

// 正在执行 AI 任务(超分/翻译/上色/提取文字)的书籍集合。
// ★ 为什么必须在主进程拦:任务拿的是**绝对路径快照**(见 aiTasks.js 的 listBookImages),
//   文件一旦被搬走,后续每一张都会 stat 失败("找不到原图"),任务表面还报完成。
//   渲染进程那边的按钮禁用只是提示,真正的闸门放在这里,任何入口都绕不过去。
const taskBusyBookIds = new Set()
const taskBusyBookPaths = new Map()   // id -> 任务开始时的 filepath(移动后仍能对上)
ipcMain.handle('book-task-begin', async (event, { id, filepath } = {}) => {
  const key = String(id || '')
  if (!key) return { ok: false }
  taskBusyBookIds.add(key)
  if (filepath) taskBusyBookPaths.set(key, String(filepath))
  else taskBusyBookPaths.delete(key)
  return { ok: true }
})
ipcMain.handle('book-task-end', async (event, { id } = {}) => {
  const key = String(id || '')
  taskBusyBookIds.delete(key)
  taskBusyBookPaths.delete(key)
  return { ok: true }
})
// 这本书(按 id 或按当前路径)是否有任务在跑
// ⚠ 路径比较要同时兼容「」和「/」:Windows 上主进程给的通常是「」,
//   但网页版/远程模式、以及用户手填的库路径可能是「/」—— 只认 path.sep 会漏判。
const normPath = (s) => String(s || '').replace(/\\/g, '/').replace(/\/+$/, '')
const isSameOrChild = (parent, child) => {
  const a = normPath(parent)
  const b = normPath(child)
  if (!a || !b) return false
  if (a === b) return true
  return b.startsWith(a + '/')
}
const isBookTaskBusy = (id, filepath) => {
  const key = String(id || '')
  if (key && taskBusyBookIds.has(key)) return true
  const p = String(filepath || '')
  if (!p) return false
  for (const [bid, bpath] of taskBusyBookPaths) {
    if (!taskBusyBookIds.has(bid)) continue
    if (!bpath) continue
    // 双向:移动目标是任务书本身,或落在任务书目录里,都算冲突
    if (isSameOrChild(bpath, p) || isSameOrChild(p, bpath)) return true
  }
  return false
}

ipcMain.handle('move-local-book', async (event, oldPath, folderArr, bookId) => {
  try {
    // ★ 有任务在跑 → 拒绝移动并说明原因。
    //   以前允许移动:任务里剩下的每一张图都会失败,而完成提示还显示"完成 N 张"。
    if (isBookTaskBusy(bookId, oldPath)) {
      const msg = '「移动」被拒绝:这本书正在执行任务(超分/翻译/上色/提取文字),请等它结束或先在封面上右键「中止任务」。'
      sendMessageToWebContents(msg)
      return { ok: false, error: 'task-busy', message: msg }
    }
    const pathSep = require('path').sep
    const folderPath = Array.isArray(folderArr) && folderArr.length > 0 ? folderArr.join(pathSep) : ''
    const ownerRoot = (libraryForPath(oldPath) || { path: setting.library }).path
    const newFilePath = path.join(path.dirname(ownerRoot), folderPath, path.basename(oldPath))
    if (oldPath !== newFilePath) {
      // ★压缩包解压后移动(设置 → 功能 → 文件移动 → 压缩包解压后移动):
      //   勾上后不是搬这个包,而是解压成同名文件夹再搬过去。
      const ext = ARCHIVE_EXT_OF(oldPath)
      if (ext && setting.archiveExtractOnMove) {
        const targetDir = path.dirname(newFilePath)
        await fs.promises.mkdir(targetDir, { recursive: true })
        const r = await moveArchiveExtracted(oldPath, targetDir, { removeSource: !setting.archiveExtractKeepSource })
        sendMessageToWebContents(`已解压并移动 ${oldPath} 到 ${r.dest} (${r.count} 张)`)
        return r.dest
      }
      await fs.promises.rename(oldPath, newFilePath)
      sendMessageToWebContents(`已将 ${oldPath} 移动到 ${newFilePath}`)
      return newFilePath
    } else {
      sendMessageToWebContents(`移动 ${oldPath} 失败:新路径与旧路径相同`)
      return false
    }
  } catch (e) {
    sendMessageToWebContents(`移动 ${oldPath} 失败:${e}`)
    return false
  }
})

// ---------- 阅读器图片准备(viewer) ----------
// 1.11.0 性能重构要点:
//  ① 原图优先:主循环只做 metadata 与必要的宽度缩放,缩略图**不在循环里发射** ——
//     旧写法 `(async () => {...})()` 会把几百个缩略图任务瞬间压进 libvips 线程池,
//     使循环里 0.4ms 的 metadata() 排队到 22ms(实测慢 53.8 倍);
//  ② 缩略图改为「前端按需请求 + 后台限流 + 持久缓存」:不开侧栏就不生成,重复打开直接命中缓存;
//  ③ token 取消:切书/关阅读器后旧循环立即 break,不再空转,也不再多写无用文件;
//  ④ 临时目录改惰性清理(只删 24h 前的文件),不再每次打开全量删除几千个小文件。
const VIEWCACHE_PATH = LIBRARY_VIEWCACHE_DIR
// 临时文件保留窗口:超过这个时间的 viewer/ 产物会在下次打开阅读器时被清掉。
// 30 分钟足够长(不会误删正在阅读的图),又不会像原来的「每次全量删除」那样引发磁盘风暴,
// 也不会像 24 小时那样让临时目录持续膨胀。
const VIEW_TMP_MAX_AGE = 30 * 60 * 1000

// 并发限制器(不引入新依赖)
const pLimit = (max) => {
  let active = 0
  const queue = []
  const pump = () => {
    if (active >= max || !queue.length) return
    active++
    const job = queue.shift()
    job.fn().then(job.resolve, job.reject).finally(() => { active--; pump() })
  }
  return (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); pump() })
}

// 缓存文件名:源路径 + 源文件大小/mtime + 目标宽度 决定内容 —— 内容没变就直接复用
const cacheFileOf = (tag, src, width) => {
  let sig = '0'
  try {
    const st = fs.statSync(src)
    sig = st.size + '_' + Math.floor(st.mtimeMs)
  } catch (e) { /* 读不到就退化为无签名 */ }
  const hash = createHash('md5').update(tag + '|' + src + '|' + sig + '|' + width).digest('hex').slice(0, 20)
  return path.join(VIEWCACHE_PATH, tag + '_' + hash + '.jpg')
}

// 惰性清理 viewer 临时目录(替代原来的全量 clearFolder)
const cleanupViewerTemp = async () => {
  try {
    const names = await fs.promises.readdir(VIEWER_PATH)
    const now = Date.now()
    let removed = 0
    for (const name of names) {
      const p = path.join(VIEWER_PATH, name)
      try {
        const st = await fs.promises.stat(p)
        if (now - st.mtimeMs < VIEW_TMP_MAX_AGE) continue
        if (st.isDirectory()) await fs.promises.rm(p, { recursive: true, force: true })
        else await fs.promises.rm(p, { force: true })
        removed++
      } catch (e) { /* 单个失败不影响其它 */ }
    }
    if (removed) console.log(`[viewer] 清理过期临时文件 ${removed} 个`)
  } catch (e) { /* 目录不存在等:忽略 */ }
}

// 缓存体积控制:文件数超上限时按 mtime 删掉最旧的 20%
const trimViewCache = async (maxFiles = 8000) => {
  try {
    const names = await fs.promises.readdir(VIEWCACHE_PATH)
    if (names.length <= maxFiles) return
    const stats = []
    for (const name of names) {
      const p = path.join(VIEWCACHE_PATH, name)
      try { stats.push({ p, mtime: (await fs.promises.stat(p)).mtimeMs }) } catch (e) {}
    }
    stats.sort((a, b) => a.mtime - b.mtime)
    const drop = stats.slice(0, Math.max(1, Math.floor(stats.length * 0.2)))
    for (const item of drop) await fs.promises.rm(item.p, { force: true }).catch(() => {})
    console.log(`[viewer] 缩略图缓存瘦身:删除 ${drop.length} 个旧文件`)
  } catch (e) { /* 目录不存在等:忽略 */ }
}

// 宽度上限:用户显式设置就尊重(0=不限制);未设置时 ——
//   本地直读默认不缩放(浏览器显示时本来就会缩,主进程重编码纯属浪费:
//   实测 3000 宽页缩到 2560 要 199ms/张,300 页就是 60 秒);
//   仅网页版/远程桌面模式按屏幕宽度限制 —— 那里省的是网络传输。
const resolveWidthLimit = () => {
  if (_.isNumber(setting.widthLimit)) return Math.ceil(setting.widthLimit)
  return (WEB_MODE || !!setting.remoteServer) ? screenWidth : 0
}

// 当前阅读会话 + 缩略图后台队列
let viewerToken = 0
let viewerSession = null
let thumbQueueRunning = false
const thumbLimit = pLimit(3)

const runThumbnailQueue = async (token) => {
  const session = viewerSession
  if (!session || session.token !== token || thumbQueueRunning) return
  thumbQueueRunning = true
  try {
    while (session.thumbCursor < session.thumbTodo.length) {
      if (session.token !== viewerToken) return
      const job = session.thumbTodo[session.thumbCursor++]
      await thumbLimit(async () => {
        if (session.token !== viewerToken) return
        let thumbnailPath = job.src
        if (path.extname(job.src).toLowerCase() !== '.gif') {
          thumbnailPath = cacheFileOf('thumb', job.src, job.width)
          if (!fs.existsSync(thumbnailPath)) {
            try {
              await fs.promises.mkdir(VIEWCACHE_PATH, { recursive: true })
              await sharp(job.src, { failOnError: false })
                .resize({ width: job.width })
                .jpeg({ quality: 80 })
                .toFile(thumbnailPath)
            } catch (e) { return }
          }
        }
        if (session.token !== viewerToken) return
        const sendToRenderer = (channel, arg) => {
          if (WEB_MODE) require('./web-electron-shim.js').broadcast(channel, arg)
          else mainWindow.webContents.send(channel, arg)
        }
        sendToRenderer('manga-thumbnail-image', {
          id: job.id,
          thumbId: `thumb_${job.id}`,
          index: job.index,
          relativePath: job.relativePath,
          filepath: job.src,
          thumbnailPath,
          total: job.total,
        })
      })
    }
  } finally {
    thumbQueueRunning = false
  }
}

// 前端在「打开缩略图侧栏 / 切到缩略图视图」时请求生成缩略图;
// 不请求就完全不生成 —— 不开侧栏的用户零额外开销。
ipcMain.handle('request-thumbnails', async (event, bookId) => {
  const session = viewerSession
  if (!session || session.bookId !== bookId) return { ok: false, error: '当前阅读的不是这本书' }
  session.thumbWanted = true
  if (!session.loading) runThumbnailQueue(session.token)
  return { ok: true, total: session.thumbTodo.length }
})

// viewer
// 取小说正文(txt / 纯文字 epub 的「文字模式」阅读用)
// 有图的内容依然走 load-manga-image-list,这里只负责纯文字
// 取小说内容(文字阅读模式用):返回「内容块」序列,插图留在它原本的位置上
//   { kind:'chapter', title } / { kind:'text', text } / { kind:'image', absolutePath }
ipcMain.handle('load-novel-content', async (event, book) => {
  try {
    const filepath = translateBookPath(book && book.filepath, 'filepath', libForBook(book))
    if (!filepath) return { ok: false, error: '没有文件路径' }
    // 只读账户也在调用本通道 → 必须限定「只能读漫画库内的小说文件」。
    // 以前这里零校验,实测可以直接把 /etc/hostname、users.json 当"正文"读出来。
    if (!insideServeRoots(filepath)) return { ok: false, error: '路径不在漫画库内' }
    if (!/\.(txt|epub)$/i.test(String(filepath))) return { ok: false, error: '只允许读取 .txt / .epub' }
    if (book.type === 'novel') {
      const { blocks, chapters } = await parseTxtStructured(filepath)
      const charCount = blocks.reduce((n, b) => n + (b.kind === 'text' ? String(b.text).replace(/\s/g, '').length : 0), 0)
      return { ok: true, blocks, chapters, charCount, kind: 'novel' }
    }
    if (book.type === 'epub') {
      // 插图解压到本次阅读的临时目录(和图片阅读器一样的 viewer 目录,前端用 /api/file 取)
      const dumpDir = path.join(VIEWER_PATH, 'novel_' + nanoid(8))
      const { blocks, chapters } = await parseEpubStructured(filepath, dumpDir)
      // 插图给前端一个能直接用的地址:网页版走 /api/file(带鉴权),桌面版直接用本地路径
      const toImgUrl = (p) => WEB_MODE ? ('/api/file?path=' + encodeURIComponent(String(p)) + '&id=' + nanoid(6)) : String(p)
      for (const b of blocks) if (b.kind === 'image' && b.absolutePath) b.url = toImgUrl(b.absolutePath)
      const charCount = blocks.reduce((n, b) => n + (b.kind === 'text' ? String(b.text).replace(/\s/g, '').length : 0), 0)
      return { ok: true, blocks, chapters, charCount, kind: 'epub' }
    }
    return { ok: false, error: '这本书不是文字类型' }
  } catch (e) {
    console.error('读取小说失败:', e)
    return { ok: false, error: String((e && e.message) || e) }
  }
})
ipcMain.handle('load-manga-image-list', async (event, book) => {
  // 后台清理(不 await):清掉上一本书遗留的临时文件,同时不拖慢本次打开
  cleanupViewerTemp()
  trimViewCache()

  const { filepath, type, id: bookId } = book
  const list = await getImageListByBook(filepath, type)
  // 纯文字内容(txt / 没有图片的 epub):没有"图片页"可读,
  // 直接告诉前端「走文字模式」,不要让它空等一串永远不会来的图片消息。
  if (!list.length && (type === 'epub' || type === 'novel')) {
    sendImageLock = false
    return { ok: true, textOnly: true, total: 0 }
  }

  const token = ++viewerToken
  sendImageLock = true
  const session = viewerSession = {
    token,
    bookId,
    list,
    thumbTodo: [],
    thumbCursor: 0,
    loading: true,
    thumbWanted: false,
  }
  ;(async () => {
    // 384 is the default 4K screen width divided by the default number of thumbnail columns
    const thumbnailWidth = _.isFinite(screenWidth / setting.thumbnailColumn) ? Math.floor(screenWidth / setting.thumbnailColumn) : 384
    const widthLimit = resolveWidthLimit()
    // 缩略图只在非 comicread 模式登记(ComicRead 自带网格视图,不需要这批缩略图)
    const wantThumb = setting.viewerType !== 'comicread'
    const sendToRenderer = (channel, arg) => {
      if (WEB_MODE) {
        require('./web-electron-shim.js').broadcast(channel, arg)
      } else {
        mainWindow.webContents.send(channel, arg)
      }
    }
    // 单张图片的准备(改名副本 → 读尺寸 → 超宽缩放);任何一步失败都退回原图信息,
    // 保证前端一定能收到这一张,不会因为一张坏图中断整条流水线。
    const prepareOne = async (index) => {
      const item = list[index - 1]
      const srcFilepath = item.absolutePath
      let imageFilepath = srcFilepath
      const extname = path.extname(imageFilepath)
      try {
        // 仅当路径含 %/#(URL 解析风险)时才复制改名;folder 型直接读源文件,避免每次阅读复制几百 MB
        if (imageFilepath.search(/[%#]/) >= 0) {
          const newFilepath = path.join(VIEWER_PATH, `rename_${nanoid(8)}${extname}`)
          await fs.promises.copyFile(imageFilepath, newFilepath)
          imageFilepath = newFilepath
        }
        const meta = await sharp(imageFilepath, { failOnError: false }).metadata()
        let width = meta.width || 1000
        let height = meta.height || 1400
        if (widthLimit !== 0 && width > widthLimit && extname.toLowerCase() !== '.gif') {
          height = Math.floor(height * (widthLimit / width))
          width = widthLimit
          // 缩放结果走持久缓存:同一张图 + 同一目标宽度只算一次(缓存键用原始文件,不受改名副本影响)
          const resizedFilepath = cacheFileOf('rsz', srcFilepath, widthLimit)
          if (!fs.existsSync(resizedFilepath)) {
            try {
              await fs.promises.mkdir(VIEWCACHE_PATH, { recursive: true })
              await sharp(imageFilepath, { failOnError: false })
                .resize({ width })
                .jpeg({ quality: 92, chromaSubsampling: '4:4:4' })
                .toFile(resizedFilepath)
            } catch (e) {
              // 缩放失败就退回原图,不影响阅读
              return { srcFilepath, filepath: imageFilepath, width, height, relativePath: item.relativePath }
            }
          }
          imageFilepath = resizedFilepath
        }
        return { srcFilepath, filepath: imageFilepath, width, height, relativePath: item.relativePath }
      } catch (e) {
        // 损坏文件等:用兜底尺寸推原图
        return { srcFilepath, filepath: srcFilepath, width: 1000, height: 1400, relativePath: item.relativePath }
      }
    }
    // 预读窗口:未来 3 张并行准备,但**严格按 index 顺序推送**,保证前端列表顺序稳定。
    // (实测 metadata 只要 0.36ms,收益主要来自超宽页的重编码 199ms/张。)
    const PREPARE_AHEAD = 3
    const prepared = new Map()
    for (let index = 1; index <= list.length; index++) {
      if (token !== viewerToken || !sendImageLock) break
      for (let k = 1; k <= PREPARE_AHEAD; k++) {
        const ahead = index + k
        if (ahead <= list.length && !prepared.has(ahead)) prepared.set(ahead, prepareOne(ahead))
      }
      const info = await (prepared.get(index) || prepareOne(index))
      prepared.delete(index)
      if (token !== viewerToken || !sendImageLock) break
      sendToRenderer('manga-image', {
        id: `${bookId}_${index}`,
        index,
        relativePath: info.relativePath,
        filepath: info.filepath,
        width: info.width,
        height: info.height,
        total: list.length
      })
      if (wantThumb) {
        // 只登记,不在循环里生成:等前端请求(打开侧栏)或原图推完后,由后台限流队列处理。
        // 旧实现在这里用 `(async () => {...})()` 发射任务,会把 libvips 线程池占满。
        session.thumbTodo.push({
          id: `${bookId}_${index}`,
          index,
          src: info.srcFilepath,
          width: thumbnailWidth,
          relativePath: info.relativePath,
          total: list.length,
        })
      }
    }
    session.loading = false
    // 原图全部推完后,后台限流生成缩略图(3 并发 + 持久缓存)。
    // 说明:曾经改成「前端按需请求」,但实测出现过侧栏空白,这里回退为总是生成 ——
    // 关键收益(不阻塞原图推送)依然保留。
    if (wantThumb) runThumbnailQueue(token)
  })()

  return list
})

ipcMain.handle('release-sendimagelock', () => {
  sendImageLock = false
})

// 单张图片删除:同样进回收站(用户要求「整本和单张都不能直接消失」)
//  · 文件夹漫画:那一张图直接 move 进 .trash(瞬间、可还原到原位)
//  · 压缩包漫画:7z 是原地重写,没法只搬一张出来 —— 于是先把整个压缩包「复制」一份进回收站
//    (同一本只留最早的那一份),再删包内那张图;还原时用备份覆盖回去,等于撤销这次删除。
ipcMain.handle('delete-image', async (event, filename, filepath, type) => {
  const result = { ok: false, trashed: false, src: filepath }
  const bookPath = String(filepath || '')
  const rel = String(filename || '')
  if (!bookPath || !rel) {
    result.error = '参数不完整'
    return result
  }
  let info = {}
  const ownerLibrary = libraryForPath(bookPath)
  const dbPath = toExternalPath(bookPath, 'filepath', ownerLibrary)
  try {
    const row = (await findBookAcrossLibraries({ filepath: dbPath })).row
    if (row) info = { bookId: row.id, title: row.title, title_jpn: row.title_jpn }
  } catch (e) { /* 拿不到元数据不影响删除 */ }
  const meta = { kind: 'image', bookPath, bookType: type, image: rel, ...info }
  if (type === 'folder') {
    const abs = path.isAbsolute(rel) ? rel : path.join(bookPath, rel)
    if (!libraryForPath(abs)) {
      result.error = '路径不在漫画库内,已拒绝'
      await appendDeleteLog({ deletedAt: Date.now(), deletedAtText: new Date().toLocaleString(), src: abs, ok: false, error: result.error, ...meta })
      return result
    }
    try {
      await fs.promises.stat(abs)
    } catch (e) {
      // ★ 文件已经不在了:最常见的是「这张图刚才已经删过一次」(原地改名成 .xxx.deleted-<时间戳>),
      //   但阅读器/预览里的列表还没刷新,用户又点了一次删除 —— 以前会把 ENOENT 当成失败报错
      //   (用户看到的就是「发生错误:ENOENT … stat 'Y:\…\img01_1.jpg'」)。
      //   这里先查回收站索引:确认是「我们删过」就当成功收掉;真找不到文件才报错。
      if (e && e.code === 'ENOENT') {
        let already = null
        try {
          const idx = await readTrashIndex()
          already = idx.find(x => x && x.src === abs) || null
        } catch (_) { /* 索引读不到就按未删过处理 */ }
        if (already) {
          result.ok = true
          result.trashed = true
          result.alreadyGone = true
          sendMessageToWebContents('这张图已经不在了(之前已删除):' + rel)
          return result
        }
      }
      result.error = String((e && e.message) || e)
      await appendDeleteLog({ deletedAt: Date.now(), deletedAtText: new Date().toLocaleString(), src: abs, ok: false, error: result.error, ...meta })
      sendMessageToWebContents('删除 ' + abs + ' 失败:' + result.error)
      return result
    }
    try {
      await movePathToTrash(abs, meta, { inPlace: true })
      result.ok = true
      result.trashed = true
      // 成功提示由渲染端播报(可本地化、带对象名);主进程只播报失败,因为渲染端拿不到结构化失败原因
    } catch (e) {
      result.error = String((e && e.message) || e)
      await appendDeleteLog({ deletedAt: Date.now(), deletedAtText: new Date().toLocaleString(), src: abs, ok: false, error: result.error, ...meta })
      sendMessageToWebContents('删除 ' + abs + ' 失败:' + result.error)
    }
    return result
  }
  try {
    const list = await readTrashIndex()
    let backup = list.find(x => x.kind === 'archive-backup' && x.src === bookPath && fs.existsSync(x.dest))
    if (!backup) {
      backup = await movePathToTrash(bookPath, { kind: 'archive-backup', bookPath, bookType: type, overwriteOnRestore: true, ...info }, { keepOriginal: true })
    }
    result.backupId = backup.id
    const deleted = await deleteImageFromBook(rel, bookPath, type)
    if (!deleted) {
      result.error = '删除压缩包内的图片失败'
      await appendDeleteLog({ deletedAt: Date.now(), deletedAtText: new Date().toLocaleString(), src: bookPath, ok: false, error: result.error, ...meta })
      sendMessageToWebContents('删除 ' + bookPath + ' 里的 ' + rel + ' 失败')
      return result
    }
    result.ok = true
    result.trashed = true
    // 成功提示统一由渲染端播报(压缩包内图片走 c.imageDeletedWithBackup);
    // 主进程再推一条就会和渲染端叠加成两条提示
  } catch (e) {
    result.error = String((e && e.message) || e)
    await appendDeleteLog({ deletedAt: Date.now(), deletedAtText: new Date().toLocaleString(), src: bookPath, ok: false, error: result.error, ...meta })
  }
  return result
})

// ---------- .bak 备份清理 ----------
// 超分「替换原文件」时会把旧文件备份成 <原名>.bak。这里提供两个清理入口:
//  · delete-all-bak-files  :设置 → 功能 → 图片超分 →「删除全部 .bak 备份」(遍历整个漫画库)
//  · delete-book-bak-files :封面右键 →「删除本书的 .bak 备份」(只处理这一本)
// 均为写操作,不加入网页版只读账户的白名单。
const walkRemoveBak = async (dir, depth = 0) => {
  let count = 0
  let bytes = 0
  if (depth > 12) return { count, bytes }
  let entries = []
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true })
  } catch (e) {
    return { count, bytes }
  }
  for (const entry of entries) {
    const p = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      const sub = await walkRemoveBak(p, depth + 1)
      count += sub.count
      bytes += sub.bytes
      continue
    }
    if (!entry.isFile() || !/\.bak$/i.test(entry.name)) continue
    try {
      const st = await fs.promises.stat(p)
      await fs.promises.rm(p, { force: true })
      count++
      bytes += st.size
    } catch (e) { /* 单个失败不影响其它 */ }
  }
  return { count, bytes }
}

ipcMain.handle('delete-all-bak-files', async () => {
  const root = String(setting.library || '')
  if (!root) return { ok: false, error: '未设置漫画库路径' }
  try {
    const res = await walkRemoveBak(root)
    return { ok: true, count: res.count, bytes: res.bytes }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
})

ipcMain.handle('delete-book-bak-files', async (event, book) => {
  const target = String((book && book.filepath) || '')
  if (!target) return { ok: false, error: '未指定漫画' }
  try {
    const st = await fs.promises.stat(target).catch(() => null)
    if (!st) return { ok: false, error: '找不到漫画: ' + target }
    if (st.isDirectory()) {
      const res = await walkRemoveBak(target)
      return { ok: true, count: res.count, bytes: res.bytes }
    }
    // 压缩包型:超分替换会退化为另存,一般没有 .bak,这里保险检查同名备份
    let count = 0
    let bytes = 0
    const bakStat = await fs.promises.stat(target + '.bak').catch(() => null)
    if (bakStat && bakStat.isFile()) {
      await fs.promises.rm(target + '.bak', { force: true })
      count++
      bytes += bakStat.size
    }
    return { ok: true, count, bytes }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
})

// setting
// ---------- .bak 备份恢复(超分出问题时的回滚) ----------
// 超分「替换原文件」会把旧文件备份成 <原名>.bak;这里做反向操作。
// 规则:**只处理确实存在 .bak 的文件**,目录里没有备份的图片一律不碰。
const restoreOneBakFile = async (filepath) => {
  const bak = filepath + '.bak'
  const st = await fs.promises.stat(bak).catch(() => null)
  if (!st || !st.isFile()) return { done: false, reason: 'no-bak' }
  try {
    await fs.promises.rm(filepath, { force: true })
    await fs.promises.rename(bak, filepath)
    return { done: true }
  } catch (e) {
    return { done: false, reason: String((e && e.message) || e) }
  }
}

const walkRestoreBak = async (dir, depth = 0) => {
  let restored = 0
  let failed = 0
  if (depth > 12) return { restored, failed }
  let entries = []
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true })
  } catch (e) {
    return { restored, failed }
  }
  for (const entry of entries) {
    const p = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      const sub = await walkRestoreBak(p, depth + 1)
      restored += sub.restored
      failed += sub.failed
      continue
    }
    // 只认 .bak 结尾的文件:没有备份的图片不会被扫到,更不会被改动
    if (!entry.isFile() || !/\.bak$/i.test(entry.name)) continue
    const res = await restoreOneBakFile(p.slice(0, -4))
    if (res.done) restored++
    else failed++
  }
  return { restored, failed }
}

ipcMain.handle('restore-image-bak', async (event, filepath) => {
  if (!filepath) return { ok: false, error: '未指定图片' }
  try {
    const res = await restoreOneBakFile(String(filepath))
    if (!res.done) {
      return {
        ok: false,
        noBak: res.reason === 'no-bak',
        error: res.reason === 'no-bak' ? '这张图没有 .bak 备份' : res.reason,
      }
    }
    return { ok: true }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
})

ipcMain.handle('restore-book-bak-files', async (event, book) => {
  const target = String((book && book.filepath) || '')
  if (!target) return { ok: false, error: '未指定漫画' }
  try {
    const st = await fs.promises.stat(target).catch(() => null)
    if (!st) return { ok: false, error: '找不到漫画: ' + target }
    if (st.isDirectory()) {
      const res = await walkRestoreBak(target)
      return { ok: true, restored: res.restored, failed: res.failed }
    }
    // 压缩包型:只检查同名的单个 .bak
    const res = await restoreOneBakFile(target)
    return { ok: true, restored: res.done ? 1 : 0, failed: 0 }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
})

ipcMain.handle('select-folder', async (event, title, presetPath) => {
  if (WEB_MODE) {
    // 网页版由前端文件夹选择器给出路径
    return presetPath || undefined
  }
  const result = await dialog.showOpenDialog(mainWindow, {
    title,
    properties: ['openDirectory']
  })
  if (!result.canceled) {
    return result.filePaths[0]
  } else {
    return undefined
  }
})

ipcMain.handle('select-file', async (event, title, filters, presetPath) => {
  if (WEB_MODE) {
    // 网页版由前端文件选择器给出路径
    return presetPath || undefined
  }
  const result = await dialog.showOpenDialog(mainWindow, {
    title,
    properties: ['openFile'],
    filters
  })
  if (!result.canceled) {
    return result.filePaths[0]
  } else {
    return undefined
  }
})

ipcMain.handle('load-setting', async (event, arg) => {
  // ⚠️ 必须返回「普通对象」:setting 是 Proxy(按账户隔离用的),
  //    Electron 的结构化克隆无法克隆 Proxy,会抛 "An object could not be cloned",
  //    于是渲染进程的 load-setting 直接失败 ——
  //    表现:设置界面读不到任何值(开关全变默认关闭)、本地模型等依赖它的区块不加载。
  //    (网页版走 JSON 序列化,所以那边看不出问题。)
  return { ...setting }
})

// 「全局标签」的并发保护。
//
// 背景:add-global-tag 由后端单独写 setting.globalTags 并落盘,紧接着前端会整份回传 setting
// 做保存 —— 回传里往往还没有刚加的那个标签,直接覆盖就等于「加完立刻消失」。
// 但**不能**无脑取并集:那样用户主动删除的标签会被内存里的旧值再并回来,删不掉。
//
// 所以用「未确认新增」小本子:add-global-tag 写盘时登记一笔,保存时把这些笔补回内存值;
// 前端把新标签带回(说明它已经看到了)就销账。删除走显式 removeGlobalTag,不受影响。
// ⚠ 按「账户 profile」分桶:setting 是按 profile 隔离的(见 198-213 的 Proxy),
//   但这个未确认小本子以前是模块级单例 —— 网页版多账户并发时,
//   A 账户「还没被前端确认的新增」会被补进 B 账户的 save-setting,造成跨账户污染。
const pendingGlobalTags = new Map() // '<profile>\u0000<cat>\u0000<name>' -> true
const currentProfileTag = () => String(getActiveProfile() || '')
const pendingKey = (cat, name) => currentProfileTag() + '\u0000' + String(cat) + '\u0000' + String(name)

const notePendingGlobalTag = (cat, name) => {
  if (!cat || name == null) return
  pendingGlobalTags.set(pendingKey(cat, name), true)
}
const clearPendingGlobalTag = (cat, name) => {
  pendingGlobalTags.delete(pendingKey(cat, name))
}
// 只处理「当前账户」的待确认项:别的账户的笔绝不能补进这个账户
const applyPendingGlobalTagsForProfile = (incoming) => {
  const prof = currentProfileTag()
  const prefix = prof + '\u0000'
  if (![...pendingGlobalTags.keys()].some(k => k.startsWith(prefix))) return incoming
  if (!incoming || typeof incoming !== 'object') incoming = {}
  const out = {}
  for (const [cat, arr] of Object.entries(incoming)) out[cat] = Array.isArray(arr) ? arr.slice() : []
  const seen = new Set()
  for (const [cat, arr] of Object.entries(out)) {
    for (const name of arr) seen.add(String(cat) + '\u0000' + String(name))
  }
  for (const key of [...pendingGlobalTags.keys()]) {
    if (!key.startsWith(prefix)) continue
    const rest = key.slice(prefix.length)
    if (seen.has(rest)) { pendingGlobalTags.delete(key); continue }
    const [cat, name] = rest.split('\u0000')
    if (!cat || name == null) { pendingGlobalTags.delete(key); continue }
    if (!out[cat]) out[cat] = []
    if (!out[cat].includes(name)) out[cat].push(name)
  }
  return out
}
// 把还没被前端确认的新增标签补进 incoming,避免被整份回传冲掉

// 显式删除一个全局标签(不碰书里的标签,只从登记表里去掉)
const removeGlobalTag = (cat, name) => {
  if (!setting.globalTags || typeof setting.globalTags !== 'object') return false
  const arr = Array.isArray(setting.globalTags[cat]) ? setting.globalTags[cat] : null
  if (!arr) return false
  const kept = arr.filter(v => String(v) !== String(name))
  if (kept.length === arr.length) return false
  if (kept.length) setting.globalTags[cat] = kept
  else delete setting.globalTags[cat]
  clearPendingGlobalTag(cat, name)
  return true
}
const persistSettingNow = () => {
  const p = getSettingFilePath()
  // 临时文件名必须唯一(以前固定 .tmp:和异步写并发时会互相抢走临时文件 → ENOENT)
  const tmp = settingTmpPath()
  fs.writeFileSync(tmp, JSON.stringify(setting, null, '  '), { encoding: 'utf-8' })
  renameSyncWithRetry(tmp, p)
}

// 应用设置变更并写入本地 setting.json(本地模式 IPC 与远程模式本地代理共用)
const applySetting = async (receiveSetting) => {
  // 落盘序号:在**进入时**领取,代表这次写入的「到达顺序」。
  // 后面排队时用它丢弃「排队期间已被更新设置覆盖」的陈旧写入(否则连点切库时
  // 先点的设置可能最后落盘,把后点的库覆盖回去)。
  const writeSeq = ++settingApplySeq
  // 防丢配置(关键):前端启动时可能只回传了部分键(例如 App.vue 只回传 contextMenuOptions),
  // 绝不能把它当成完整配置整份替换 —— 先与内存中的现有设置合并,前端没传的键一律保留原值。
  receiveSetting = { ...setting, ...(receiveSetting || {}) }
  // 保存时就把代理补成完整 URL:字段里显示什么,下游(Electron setProxy / 模型下载 / 页面请求)就用什么
  receiveSetting.proxy = ehLogin.normalizeProxyUrl(receiveSetting.proxy)
  // 「全局标签」并发保护:把 add-global-tag 刚写入、前端还没带回来的新增标签补上,
  // 否则前端整份回传会把它覆盖掉(表现正是「加完立刻消失」)。
  // 只补「未确认的新增」,不做无脑并集 —— 否则用户主动删除的标签会被旧值并回来。
  receiveSetting.globalTags = applyPendingGlobalTagsForProfile(receiveSetting.globalTags)
  if (receiveSetting.proxy) {
    // ⚠ 不能 await:代理不可达时 Electron 的 setProxy 会挂住,后面整条保存链全卡住
    //   (表现为「切库没反应 / 设置保存转圈」)。改成后台设置 + 吞掉异常。
    session.defaultSession.setProxy({
      mode: 'fixed_servers',
      proxyRules: receiveSetting.proxy,
      // 与启动时同一份 bypass(现在为空):有代理就全部走代理,含 H@H 图片节点
      proxyBypassRules: PROXY_BYPASS_RULES
    }).catch((e) => console.error('setProxy failed', e))
  }
  // 本地模型下载同步使用代理 / 镜像前缀
  localModels.setProxy(receiveSetting.proxy || process.env.HTTPS_PROXY || process.env.https_proxy || '')
  localModels.setMirror(receiveSetting.localModelMirror || '')
  if (receiveSetting.metadataPath !== setting.metadataPath) {
    // metadataPath 可能为 undefined/null/空(前端缺键或用户清空):回退默认数据目录
    const target = receiveSetting.metadataPath || STORE_PATH
    metadataSqliteFile = path.join(target, './metadata.sqlite')
    rebuildMetadataModel(metadataSqliteFile)
    // ★ 必须兜住:用户可能把「元数据目录」选到一个离线盘/被拔掉的移动硬盘上,
    //   sequelize 会在 mkdir 阶段抛 ENOENT。以前这里直接 await,异常冒到 save-setting
    //   的调用方 → 整个设置保存链中断(用户看到的是「设置保存失败」且不知原因)。
    //   现在只记错误、不中断保存:设置照样落盘,下次盘回来了重启即可恢复。
    try {
      await Metadata.sync()
      metadataInitError = ''
    } catch (e) {
      metadataInitError = String((e && e.message) || e)
      console.error('[meta] 切换元数据目录失败(目录不可达?):' + metadataInitError)
    }
  }
  // 网页版(Docker)不需要局域网浏览 API:本身就是通过网页/网络访问的
  if (!WEB_MODE && receiveSetting.enabledLANBrowsing !== setting.enabledLANBrowsing) {
    if (receiveSetting.enabledLANBrowsing) {
      enableLANBrowsing()
    } else {
      if (LANBrowsingInstance?.listening) {
        LANBrowsingInstance.close(() => {
          sendMessageToWebContents('局域网浏览已关闭')
        })
      }
    }
  }
  if (receiveSetting.startOnLogin !== setting.startOnLogin) {
    setStartOnLogin(receiveSetting.startOnLogin)
  }
  if (!WEB_MODE) {
    // 窗口置顶 / 全局快捷键变更即时生效
    if (receiveSetting.alwaysOnTop !== setting.alwaysOnTop) {
      applyAlwaysOnTop(receiveSetting.alwaysOnTop)
      sendWindowState()
    }
    if (receiveSetting.globalHotkey !== setting.globalHotkey) {
      registerGlobalHotkey()
    }
  }
  // 容器模式:只对 Windows 盘符路径做跨平台映射;容器内合法路径尊重用户设置。
  // 此时 receiveSetting 已是「现有设置 + 本次提交」的完整对象,落盘内容默认就是它。
  let fileSetting = { ...receiveSetting }
  if (WEB_LIBRARY_ENV) {
    const forcedLibrary = path.resolve(WEB_LIBRARY_ENV)
    const lib = String(receiveSetting.library || '')
    const meta = String(receiveSetting.metadataPath || '')
    if (/^[A-Za-z]:[\\/]/.test(lib)) {
      // 桌面端写来的 Windows 库路径:内存用容器挂载路径,落盘写 Windows 侧
      if (!receiveSetting.externalLibraryRoot) receiveSetting.externalLibraryRoot = lib
      receiveSetting.library = forcedLibrary
      fileSetting = { ...receiveSetting, library: receiveSetting.externalLibraryRoot }
    } else {
      // 容器内合法路径(以 / 开头)尊重用户设置;空/根目录才回退默认挂载路径
      if (!lib || lib === '/') receiveSetting.library = forcedLibrary
      fileSetting = { ...receiveSetting }
    }
    if (/^[A-Za-z]:[\\/]/.test(meta)) {
      // Windows 元数据路径:落盘写 Windows 侧,内存置空回退默认
      if (!receiveSetting.externalMetadataPath) receiveSetting.externalMetadataPath = meta
      if (!receiveSetting.externalCoverRoot) receiveSetting.externalCoverRoot = path.join(meta, 'cover').replace(/\//g, '\\')
      fileSetting = { ...fileSetting, metadataPath: receiveSetting.externalMetadataPath }
      receiveSetting.metadataPath = null
    }
    if (receiveSetting.externalLibraryRoot) fileSetting.windowsLibraryRoot = receiveSetting.externalLibraryRoot
  }
  replaceCurrentSetting(receiveSetting)
  if (tray && !setting.minimizeToTray && !setting.closeToTray) {
    tray.destroy()
    tray = null
  }
  // 刷新托盘菜单(置顶/开机启动勾选状态与设置同步)
  if (tray) buildTrayMenu()
  // 降级模式(用户设置的数据目录打不开):只改内存,不落盘,避免污染默认目录里的旧数据
  if (dataPathFallback) return
  // 库配置单独落盘(与账户无关):账户设置文件里不再保存 libraries/library/switchBoxes
  writeLibrariesFile(extractLibraryConfig(setting))
  const forFile = { ...fileSetting }
  for (const k of LIBRARY_CONFIG_KEYS) delete forFile[k]
  const targetPath = getSettingFilePath()
  // 序列化一次,排队期间内容不再变化(排队时间可能跨好几次 await)
  const payload = JSON.stringify(forFile, null, '  ')
  // ★串行落盘 + rename 重试:
  //   并发写同一份 setting.json 在 Windows 上会 EPERM/EBUSY;串行后的顺序就是到达顺序,
  //   再配合 settingWriteAppliedSeq 丢掉「排队期间已被更新设置覆盖」的陈旧写入。
  return await queueSettingWrite(async () => {
    if (writeSeq < settingWriteAppliedSeq) {
      console.log(`[setting] 跳过陈旧落盘(#${writeSeq} < 已落盘 #${settingWriteAppliedSeq})`)
      return false
    }
    const tempPath = settingTmpPath()
    await fs.promises.writeFile(tempPath, payload, { encoding: 'utf-8' })
    const ok = await renameAsyncWithRetry(tempPath, targetPath)
    settingWriteAppliedSeq = Math.max(settingWriteAppliedSeq, writeSeq)
    return ok
  })
}

ipcMain.handle('save-setting', async (event, receiveSetting) => {
  return applySetting(receiveSetting)
})

// ---------- 多库管理(第二十九轮) ----------
// 返回给设置页的库列表:额外带上解析后的「库数据目录」,方便 UI 显示
const librariesSnapshot = () => ({
  // 两组原始路径都给 UI(桌面端编辑 path/dataPath,网页端编辑 pathWeb/dataPathWeb),
  // 另附 localPath/localDataPath = 本端实际使用的值
  libraries: (setting.libraries || []).map(l => ({
    id: l.id,
    name: l.name,
    path: l.path || '',
    dataPath: l.dataPath || '',
    pathWeb: l.pathWeb || '',
    dataPathWeb: l.dataPathWeb || '',
    localPath: localLibraryPath(l, IS_WEB_ENV),
    localDataPath: localLibraryDataPath(l, IS_WEB_ENV),
    dataDir: libraryDataDir(STORE_PATH, l, IS_WEB_ENV),
    // 第 3 条 C:没填「库数据存放位置」的库不生效(按本端那一组判断)
    active: isLibraryActive(l, IS_WEB_ENV)
  })),
  activeLibraryId: setting.activeLibraryId || '',
  library: setting.library || '',
  switchBoxes: (Array.isArray(setting.switchBoxes) ? setting.switchBoxes : []).map(b => ({
    id: b.id,
    libraryIds: Array.isArray(b.libraryIds) ? [...b.libraryIds] : []
  })),
  activeBoxIndex: Number.isInteger(setting.activeBoxIndex) ? setting.activeBoxIndex : 0,
  boxLibraryIds: boxLibraries().map(l => l.id),
  // 纯诊断字段(向后兼容:前端忽略即可)。切库响应带它,前端能识别是不是过期响应。
  libraryEpoch
})

ipcMain.handle('get-libraries', async () => librariesSnapshot())

// 设置页提交整份库列表 + 活动库:先规范化,再落盘;活动库变了才重建运行时(切库)
// 校验库路径:必须是绝对路径、在容器里真实存在、而且是个目录。
// 用户反馈「新库扫不到内容(小说/xiaoshuo)」,绝大多数是路径不对:
//   · 填了相对路径(容器里会解析到 /app 下面)
//   · 目录没挂进容器(docker-compose 里没有对应 volume)
// 以前这两种情况都能保存,扫描只是「一本都没找到」,很难查 —— 现在保存时就报错。
const validateLibraryPaths = (libs) => {
  for (const lib of (libs || [])) {
    const p = String((lib && lib.path) || '').trim()
    if (!p) continue
    if (!path.isAbsolute(p)) {
      return `库「${lib.name || p}」的路径必须是绝对路径(以 / 开头),现在填的是「${p}」。
如果这个文件夹在漫画库里,请填 /library/${p.replace(/^[./\\]+/, '')}`
    }
    let st = null
    try { st = fs.statSync(p) } catch (e) { st = null }
    if (!st) {
      return `库「${lib.name || p}」的路径在容器里不存在:${p}
可能是没挂载进容器 —— 请确认 docker-compose 的 volumes 里有这个文件夹,或把漫画放到已挂载的库目录下面。`
    }
    if (!st.isDirectory()) return `库「${lib.name || p}」的路径不是文件夹:${p}`
  }
  return ''
}

ipcMain.handle('apply-libraries', async (event, arg) => {
  try {
    const payload = arg || {}
    const pathErr = validateLibraryPaths(Array.isArray(payload.libraries) ? payload.libraries : [])
    if (pathErr) return { ok: false, error: pathErr }
    const draft = {
      ...setting,
      libraries: Array.isArray(payload.libraries) ? payload.libraries : [],
      activeLibraryId: payload.activeLibraryId || '',
      switchBoxes: Array.isArray(payload.switchBoxes) ? payload.switchBoxes : (setting.switchBoxes || []),
      activeBoxIndex: Number.isInteger(payload.activeBoxIndex) ? payload.activeBoxIndex : (setting.activeBoxIndex || 0)
    }
    // 记录「用户显式删空库」的意图(写进 libraries.json):
    // 只有「原来确实有库、这次提交成空列表」才算删空 —— 前端在还没拿到库列表时误提交空数组
    // 不会被误判成删除(否则下次启动再也不会从旧版设置迁移,库就永远回不来了)。
    {
      const prevCount = (Array.isArray(setting.libraries) ? setting.libraries : []).length
      const nextCount = draft.libraries.length
      if (nextCount > 0) draft.librariesCleared = false
      else if (prevCount > 0) draft.librariesCleared = true
      else if (setting.librariesCleared === true) draft.librariesCleared = true
      else draft.librariesCleared = false
    }
    // preferList:以 UI 提交的库列表为准,否则旧的 setting.library 会把刚选中的库路径覆盖掉
    ensureLibraries(draft, { preferList: true, nameHint: setting.externalLibraryRoot, storePath: STORE_PATH })
    const prev = activeLibraryOf(setting)
    const next = activeLibraryOf(draft)
    const activeChanged = !prev || !next || prev.id !== next.id || prev.path !== next.path || (prev.dataPath || '') !== (next.dataPath || '')
    // ★扫描期间也能切库(用户明确要求:不中断、点了就切,扫描转后台继续跑)。
    //   前提:扫描全程只读 ctx(模型/封面目录/快照/缓存目录都跟着 ctx 走),
    //   所以这里换库只是换「用户正在看的运行时」,不会把扫描的库改掉。
    if (activeChanged && isScanning) sendMessageToWebContents('扫描在后台继续,已切换库')
    // 库改名或改「库数据存放位置」:把该库的数据从旧目录搬到新目录(同名同目录不搬)
    // 库改名 → 默认目录按新库名变 → 数据要跟着搬,否则书架会「看起来空了」
    for (const nextLib of draft.libraries) {
      const prevLib = (setting.libraries || []).find(l => l.id === nextLib.id)
      if (!prevLib) continue
      const prevDir = libraryDataDir(STORE_PATH, prevLib)
      const nextDir = libraryDataDir(STORE_PATH, nextLib)
      if (shouldMoveLibraryData(prevLib, nextLib, prevDir, nextDir)) {
        const moved = migrateLibraryData(prevDir, nextDir)
        if (moved.moved.length) console.log(`[libraries] 库「${nextLib.name}」改名/改目录,已搬进新目录:${moved.moved.join('、')}`)
        // 数据被搬到新目录了,旧连接还指着老文件 → 丢弃,后面按需重开
        closeLibraryModel(nextLib.id)
      }
    }
    // 已经不在列表里的库:把它的连接关掉,别让残留实例锁着文件
    {
      const nextIds = new Set(draft.libraries.map(l => l.id))
      for (const id of [...mangaModels.keys()]) {
        if (!nextIds.has(id)) {
          console.log(`[libraries] 库已从列表移除,关闭其数据库连接: ${id}`)
          closeLibraryModel(id)
        }
      }
    }
    const prevDataDir = LIBRARY_DATA_DIR
    replaceCurrentSetting(draft)
    // ★先原子切运行时,再落盘设置:applySetting 里有 await(写文件),
    //   放在前面会留下「setting 已是新库、全局 Manga/路径还是旧库」的窗口。
    if (activeChanged) await switchActiveLibraryRuntime(prev, prevDataDir)
    // 复用 applySetting 的落盘规则(容器模式下 library 会写回 Windows 侧)
    await applySetting({})
    return { ok: true, activeChanged, ...librariesSnapshot() }
  } catch (e) {
    console.error(e)
    return { ok: false, error: String(e && e.message ? e.message : e) }
  }
})

// 切换当前漫画库(工具栏「切换库」):只改活动库并重建运行时,不要求提交整份列表
ipcMain.handle('set-active-library', async (event, id) => {
  try {
    const lib = (setting.libraries || []).find(l => l.id === id)
    if (!lib) return { ok: false, error: '找不到该漫画库' }
    if (!isLibraryActive(lib, IS_WEB_ENV)) return { ok: false, error: `库「${lib.name}」还没填「库数据存放位置」,填完才会生效` }
    const prev = activeLibraryOf(setting)
    if (prev && prev.id === lib.id) return { ok: true, activeChanged: false, ...librariesSnapshot() }
    // ★扫描期间也能切:扫描转后台继续跑(它只用 ctx),这里只换用户正在看的运行时。
    //   注意 prevDataDir 必须**在**切换前抓,否则 switchActiveLibraryRuntime 判不出要不要搬数据。
    const prevDataDir = LIBRARY_DATA_DIR
    if (isScanning) sendMessageToWebContents('扫描在后台继续,已切换库')
    setting.activeLibraryId = lib.id
    // ★必须写「本端投影后」的路径。lib 来自未投影的 setting.libraries,
    //   网页/容器端 lib.path 是 Windows 盘符路径,直接写会让 currentLibrary()
    //   (按本端路径匹配)认不出活动库,增量扫描等入口就会挑错库。
    setting.library = localLibraryPath(lib, IS_WEB_ENV)
    // 同上:先原子切运行时,再落盘,避免中间态
    await switchActiveLibraryRuntime(prev, prevDataDir)
    await applySetting({})
    return { ok: true, activeChanged: true, ...librariesSnapshot() }
  } catch (e) {
    console.error(e)
    return { ok: false, error: String(e && e.message ? e.message : e) }
  }
})

// 库切换框:点工具栏按钮 = 切到下一个框(循环);书架显示该框内所有库合并的漫画。
// ⚠ 切框同时也切换活动库运行时:保证 setting.library 与 Manga / CURRENT_COVER_DIR 同源
//   (历史上两者不一致时,切完框点「重建库」会「枚举新框的书、写进旧库 DB、清旧库封面目录」)。
ipcMain.handle('set-active-box', async (event, arg) => {
  try {
    // ★扫描期间也能切框:扫描转后台继续跑(它全程只用 ctx),切框只换「用户正在看的运行时」。
    if (isScanning) sendMessageToWebContents('扫描在后台继续,已切换库')
    const boxes = Array.isArray(setting.switchBoxes) ? setting.switchBoxes : []
    if (!boxes.length) return { ok: false, error: '还没有配置「库切换」框(设置 → 常用)' }
    const n = boxes.length
    let idx = Number.isInteger(setting.activeBoxIndex) ? setting.activeBoxIndex : 0
    if (arg && Number.isInteger(arg.index)) idx = arg.index
    else idx += 1
    idx = ((idx % n) + n) % n
    // 先记下切之前的活动库与库数据目录,供 switchActiveLibraryRuntime 判断要不要搬数据。
    const prevLib = activeLibraryOf(setting)
    const prevDataDir = LIBRARY_DATA_DIR
    setting.activeBoxIndex = idx
    // 兼容:还有几处(移动文件/文件夹树/局域网根目录)仍读 setting.library,同步成框里第一个库
    const firstLib = boxLibraries()[0]
    if (firstLib) {
      // 活动库 id 与 library 路径必须一起改,否则 Manga / CURRENT_COVER_DIR 还指着旧库
      setting.activeLibraryId = firstLib.id
      setting.library = firstLib.path
    }
    // 先切运行时(allowMove:false —— 切框绝不能把库数据从 A 搬到 B),再落盘设置:
    // 反过来的话 applySetting 期间就有窗口让扫描拿到「新 setting + 旧运行时」的混合状态
    try {
      await switchActiveLibraryRuntime(prevLib, prevDataDir, { allowMove: false })
    } catch (e) { console.error('switchActiveLibraryRuntime after box switch failed', e) }
    // ⚠ applySetting 失败不能连带把切库回滚:设置保存问题(代理/主题之类)应该各自报错,
    //   库切换本身已经成功,回滚会让用户「点好几次都切不过去」
    try { await applySetting({}) } catch (e) { console.error('applySetting after switch failed', e) }
    return { ok: true, activeChanged: true, ...librariesSnapshot() }
  } catch (e) {
    console.error(e)
    return { ok: false, error: String(e && e.message ? e.message : e) }
  }
})

// 全局标签列表(来自 metadata.sqlite,和当前库/切换框无关)—— 设置 → 标签 用它
ipcMain.handle('get-all-tags', async () => {
  // 标签表会暴露「这个库里有什么内容」:未登录只回空表(返回结构不变,前端不会崩)
  if (!isDesktopAuthed()) return { ok: true, tags: [] }
  try {
    // ★ 把「类别」(category)也作为一组标签返回。
    //   用户要求:设置→标签→类别标签、主界面标签栏、本地筛选的分类按钮/语言下拉
    //   都应该能用「类别」这一组。而 category 是书的独立字段,不在 tags 里,
    //   所以以前这些界面完全看不到它。
    //   这里一并查 category(和 tags 同一批行,不多查一次数据库)。
    const rows = await Metadata.findAll({ attributes: ['tags', 'category'] })
    const seen = new Set()
    const out = []
    const push = (cat, tag) => {
      if (!tag) return
      const key = cat + '##' + tag
      if (seen.has(key)) return
      seen.add(key)
      out.push({ cat, tag })
    }
    for (const row of rows) {
      // ① 普通标签
      //   ⚠ 实测:sequelize 的 DataTypes.JSON 在这个查询路径上**不会自动反序列化**,
      //      row.tags 拿到的是字符串 '{"character":["xx"]}'。
      //      以前写的是 `typeof tags === 'object'` —— 字符串直接不满足,
      //      于是整个标签表被跳过,get-all-tags 返回空(界面标签全靠 globalTags 撑着)。
      //      这里必须兼容「字符串 / 已解析对象」两种形态。
      let tags = row.tags
      if (typeof tags === 'string') {
        try { tags = JSON.parse(tags) } catch (e) { tags = null }
      }
      if (tags && typeof tags === 'object' && !Array.isArray(tags)) {
        for (const [cat, arr] of Object.entries(tags)) {
          if (!Array.isArray(arr)) continue
          for (const tag of arr) push(cat, tag)
        }
      }
      // ② 类别:归到 category 这一组
      const cat = String((row.category || '')).trim()
      if (cat) push('category', cat)
    }
    return { ok: true, tags: out }
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e), tags: [] }
  }
})

// 标题分析:把标题按括号/分隔符切开,和库里已有的 团队/作者/原作/角色 标签做精确对比,
// 命中就写入对应标签。纯本地规则,不调用 AI(设置 → 标签设置里的「标题分析」)。
ipcMain.handle('analyze-titles-by-tags', async (event, opts = {}) => {
  try {
    const dryRun = !!opts.dryRun
    const cats = Array.isArray(opts.cats) && opts.cats.length
      ? opts.cats
      : ['group', 'artist', 'parody', 'character']
    const ALIASES = {
      group: ['group', '团队', '社團', '社团'],
      artist: ['artist', '作者', '艺术家', '藝術家'],
      parody: ['parody', '原作', '作品'],
      character: ['character', '角色'],
    }
    const normCat = (c) => {
      const raw = String(c || '').trim()
      for (const [k, list] of Object.entries(ALIASES)) if (list.includes(raw)) return k
      return raw
    }
    const nameIndex = new Map()
    const addName = (name, cat, tag) => {
      const n = String(name || '').trim()
      if (!n) return
      const key = n.toLowerCase()
      if (!nameIndex.has(key)) nameIndex.set(key, { cat, tag })
    }
    const rows = await Metadata.findAll()
    const seen = new Set()
    for (const row of rows) {
      const tags = row.tags
      if (!tags || typeof tags !== 'object') continue
      for (const [rawCat, arr] of Object.entries(tags)) {
        if (!Array.isArray(arr)) continue
        const cat = normCat(rawCat)
        if (!cats.includes(cat)) continue
        for (const tag of arr) {
          if (!tag) continue
          const k = cat + '##' + tag
          if (seen.has(k)) continue
          seen.add(k)
          addName(tag, cat, tag)
          const rec = (setting.tagNameLangs || {})[rawCat + '::' + tag] || (setting.tagNameLangs || {})[cat + '::' + tag]
          if (rec) for (const v of Object.values(rec)) for (const n of String(v || '').split('/')) addName(n, cat, tag)
        }
      }
    }
    const books = await loadBookListFromDatabase()
    const targets = books.filter(b => !b.isCollection && (b.title_jpn || b.title))
    const total = targets.length
    if (!total) return { ok: true, total: 0, changed: 0, added: 0 }
    sendMessageToWebContents('标题分析:开始处理 ' + total + ' 本')
    let changed = 0
    let added = 0
    let done = 0
    const SPLIT_RE = /[\[\]()（）【】{}<>《》\/|｜、,，;；:：\s]+/
    const cleanSeg = (s0) => String(s0 || '').replace(/^[\s\-–—_·]+|[\s\-–—_·]+$/g, '')
    await Metadata.sequelize.transaction(async (tx) => {
      for (const book of targets) {
        const title = String(book.title_jpn || book.title || '')
        const segs = title.split(SPLIT_RE).map(cleanSeg).filter(s0 => s0 && s0.length >= 2 && s0.length <= 40)
        if (!segs.length) { done++; continue }
        const hits = new Map()
        for (const seg of segs) {
          const hit = nameIndex.get(seg.toLowerCase())
          if (!hit) continue
          if (!hits.has(hit.cat)) hits.set(hit.cat, new Set())
          hits.get(hit.cat).add(hit.tag)
        }
        if (!hits.size) { done++; continue }
        const tags = book.tags && typeof book.tags === 'object' ? { ...book.tags } : {}
        let localAdded = 0
        for (const [cat, set] of hits) {
          const existKey = Object.keys(tags).find(k => normCat(k) === cat) || cat
          const arr = Array.isArray(tags[existKey]) ? tags[existKey].slice() : []
          for (const tag of set) {
            if (arr.includes(tag)) continue
            arr.push(tag)
            localAdded++
          }
          tags[existKey] = arr
        }
        if (localAdded) {
          if (!dryRun) await Metadata.update({ tags }, { where: { hash: book.id || book.hash }, transaction: tx })
          changed++
          added += localAdded
        }
        done++
        if (done % 300 === 0) sendMessageToWebContents('标题分析:已处理 ' + done + '/' + total + ',新增 ' + added + ' 个标签')
      }
    })
    sendMessageToWebContents('标题分析完成:处理 ' + total + ' 本,更新 ' + changed + ' 本,新增 ' + added + ' 个标签')
    return { ok: true, total, changed, added, dryRun }
  } catch (e) {
    return { ok: false, error: String(e.message || e) }
  }
})

ipcMain.handle('export-database', async (event, folder) => {
  if (folder !== STORE_PATH && folder !== setting.metadataPath) {
    await fs.promises.copyFile(path.join(STORE_PATH, 'collectionList.json'), path.join(folder, 'collectionList.json'))
    await fs.promises.copyFile(metadataSqliteFile, path.join(folder, 'metadata.sqlite'))
    return true
  } else {
    sendMessageToWebContents('导出失败:目标文件夹与源文件夹相同')
    return false
  }
})

ipcMain.handle('import-database', async (event, arg) => {
  const { collectionListPath, metadataSqlitePath } = arg
  if (collectionListPath && metadataSqlitePath) {
    await Metadata.sequelize.close()
    await fs.promises.copyFile(collectionListPath, path.join(STORE_PATH, 'collectionList.json'))
    await fs.promises.copyFile(metadataSqlitePath, metadataSqliteFile)
    if (WEB_MODE) {
      // 网页版无法重启进程:重新加载模型并提示前端刷新即可
      rebuildMetadataModel(metadataSqliteFile)
      await Metadata.sync()
      sendMessageToWebContents('导入完成,请刷新页面查看')
    } else {
      app.relaunch()
      app.exit(0)
    }
  } else {
    sendMessageToWebContents('导入失败:源文件夹为空')
  }
})

ipcMain.handle('import-sqlite', async (event, arg) => {
  let bookList = arg
  let sqliteFilePath
  if (WEB_MODE) {
    // 网页版通过前端文件选择器把路径作为参数传入
    bookList = arg?.bookList
    sqliteFilePath = arg?.sqliteFilePath
  } else {
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile'],
      filters: [{ name: 'SQLite', extensions: ['sqlite'] }]
    })
    if (!result.canceled) sqliteFilePath = result.filePaths[0]
  }
  if (!sqliteFilePath) {
    return { success: false }
  }
  const db = await open({
    filename: sqliteFilePath,
    driver: sqlite3.Database
  })
  try {
    const re = /'/g
    const bookListLength = bookList.length
    for (let i = 0; i < bookListLength; i++) {
      const book = bookList[i]
      if (book.status !== 'tagged') {
        let metadata
        // 当book type为folder时，尝试获取.ehviewer数据
        if (book.type === 'folder') {
          const dirname = book.filepath
          const ehviewerData = getEhviewerDataManually(dirname)
          const { gid, token } = ehviewerData || {}
          if (gid && token) {
            metadata = await db.get('SELECT * FROM gallery WHERE gid = ? AND token = ?', [gid, token])
          }
        }
        if (metadata === undefined) {
          // remove file extension
          const filename = path.parse(book.title).name
          metadata = await db.get(`SELECT * FROM gallery WHERE torrents LIKE ?
                                                          OR title LIKE ?
                                                          OR title_jpn LIKE ?
                                                          OR thumb LIKE ?`,
            `%${filename}%`,
            `%${filename}%`,
            `%${filename}%`,
            `%${book.coverHash}%`
          )
        }

        if (metadata) {
          metadata.tags = {
            language: metadata.language ? JSON.parse(metadata.language.replace(re, '\"')) : undefined,
            parody: metadata.parody ? JSON.parse(metadata.parody.replace(re, '\"')) : undefined,
            character: metadata.character ? JSON.parse(metadata.character.replace(re, '\"')) : undefined,
            group: metadata.group ? JSON.parse(metadata.group.replace(re, '\"')) : undefined,
            artist: metadata.artist ? JSON.parse(metadata.artist.replace(re, '\"')) : undefined,
            male: metadata.male ? JSON.parse(metadata.male.replace(re, '\"')) : undefined,
            female: metadata.female ? JSON.parse(metadata.female.replace(re, '\"')) : undefined,
            mixed: metadata.mixed ? JSON.parse(metadata.mixed.replace(re, '\"')) : undefined,
            other: metadata.other ? JSON.parse(metadata.other.replace(re, '\"')) : undefined,
            cosplayer: metadata.cosplayer ? JSON.parse(metadata.cosplayer.replace(re, '\"')) : undefined,
            rest: metadata.rest ? JSON.parse(metadata.rest.replace(re, '\"')) : undefined,
          }
          metadata.filecount = +metadata.filecount
          metadata.rating = +metadata.rating
          metadata.posted = +metadata.posted
          metadata.filesize = +metadata.filesize
          metadata.url = `https://exhentai.org/g/${metadata.gid}/${metadata.token}/`
          _.assign(book, _.pick(metadata, ['tags', 'title', 'title_jpn', 'filecount', 'rating', 'posted', 'filesize', 'category', 'url']), { status: 'tagged' })
          await saveBookToDatabase(book)
        }
        setProgressBar(i / bookListLength)
      }
    }
    await db.close()
    setProgressBar(-1)
  } catch (e) {
    console.log(e)
    await db.close()
  }
  return {
    success: true,
    bookList
  }
})


// tools

ipcMain.handle('set-progress-bar', async (event, progress) => {
  setProgressBar(progress)
})

ipcMain.handle('get-locale', async (event, arg) => {
  return app.getLocale()
})

ipcMain.handle('copy-image-to-clipboard', async (event, filepath) => {
  clipboard.writeImage(nativeImage.createFromPath(filepath))
})

// 只返回图片文件的 mtime(毫秒):阅读器切回窗口时用它判断磁盘上的图有没有被换过。
// 「恢复 .bak」「超分替换原文件」「用户在资源管理器里手动覆盖」都不会通知界面,
// 只能靠 mtime 发现;这里只 stat 不解码,代价可以忽略。
ipcMain.handle('image-file-mtime', async (event, filepath) => {
  try {
    let p = String(filepath || '')
    if (!p) return 0
    p = p.replace(/[?#].*$/, '')
    if (/^file:\/\//i.test(p)) {
      p = decodeURIComponent(p.replace(/^file:\/\//i, ''))
      if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1)
    }
    const st = await fs.promises.stat(p).catch(() => null)
    return st && st.isFile() ? Math.round(st.mtimeMs) : 0
  } catch (e) { return 0 }
})

// 图片属性(阅读器右键「属性」):名称 / 大小 / 编码格式 / 分辨率 / 修改时间。
// 只读操作,网页版的只读账户(viewer)也允许调用 —— 需同步加进 web-server.js 的 VIEWER_ALLOWED_CHANNELS。
ipcMain.handle('image-file-info', async (event, filepath) => {
  try {
    if (!filepath) return { ok: false, error: '未指定图片' }
    const st = await fs.promises.stat(filepath).catch(() => null)
    if (!st || !st.isFile()) return { ok: false, error: '找不到图片: ' + filepath }
    let width = 0, height = 0, format = '', channels = 0, depth = '', pages = 1, space = ''
    try {
      const m = await sharp(filepath, { failOnError: false }).metadata()
      width = m.width || 0
      height = m.height || 0
      format = String(m.format || '')
      channels = m.channels || 0
      // sharp 的 depth 返回的是 'uchar' / 'ushort' 这类类型名,换算成位深更好读
      const depthRep = String(m.depth || '')
      depth = ({ uchar: 8, char: 8, ushort: 16, short: 16, uint: 32, int: 32, float: 32, double: 64 })[depthRep]
        || (Number(depthRep) || '')
      pages = m.pages || 1
      space = m.space || ''
    } catch (e) { /* 非图片或 sharp 不支持:仍返回文件层面的信息 */ }
    return {
      ok: true,
      name: path.basename(filepath),
      filePath: filepath,
      ext: path.extname(filepath).replace('.', '').toLowerCase(),
      size: st.size,
      width,
      height,
      format,
      channels,
      depth,
      pages,
      space,
      mtime: st.mtimeMs,
    }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
})

ipcMain.handle('copy-text-to-clipboard', async (event, text) => {
  clipboard.writeText(text)
})

ipcMain.handle('read-text-from-clipboard', async () => {
  return clipboard.readText()
})

ipcMain.handle('update-window-title', async (event, title) => {
  if (WEB_MODE) return
  const name = require('./package.json').name
  const version = appVersion
  if (title) {
    mainWindow.setTitle(name + ' ' + version + ' | ' + title)
  } else {
    mainWindow.setTitle(name + ' ' + version)
  }
})

// 窗口最小宽度:渲染进程按「当前卡片尺寸 × 2」算好后传过来。
// 用户要求「限制缩放窗口大小为至少两张卡片的大小」——锁住下限,卡片就不会被挤到缩水。
ipcMain.handle('set-window-min-width', async (event, width) => {
  if (WEB_MODE || !mainWindow) return false
  try {
    // 不能超过屏幕可用宽度(卡片调到 800 时「两张卡」会超过小屏,锁死会让窗口拖不回来)
    const work = screen.getPrimaryDisplay().workAreaSize
    const cap = Math.max(560, Math.floor(work.width * 0.96))
    const w = Math.min(cap, Math.max(0, Math.round(Number(width) || 0)))
    const [, h] = mainWindow.getMinimumSize()
    mainWindow.setMinimumSize(w, h)
    const [cw, ch] = mainWindow.getSize()
    if (w && cw < w) mainWindow.setSize(w, ch)
    return true
  } catch (e) {
    return false
  }
})

ipcMain.handle('switch-fullscreen', async (event, arg) => {
  if (WEB_MODE) return
  mainWindow.setFullScreen(!mainWindow.isFullScreen())
})

// ---------- Windows 窗口控制 ----------
ipcMain.handle('get-window-state', async () => getWindowState())

ipcMain.handle('window-minimize', async () => {
  if (mainWindow) mainWindow.minimize()
  return getWindowState()
})

ipcMain.handle('window-toggle-maximize', async () => {
  if (mainWindow) {
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize()
    } else {
      mainWindow.maximize()
    }
  }
  return getWindowState()
})

ipcMain.handle('window-set-always-on-top', async (event, flag) => {
  if (!WEB_MODE && mainWindow) {
    setting.alwaysOnTop = !!flag
    applyAlwaysOnTop(setting.alwaysOnTop)
    persistSetting()
    if (tray) buildTrayMenu()
    sendWindowState()
  }
  return getWindowState()
})

ipcMain.handle('window-toggle-always-on-top', async () => {
  if (!WEB_MODE && mainWindow) {
    setting.alwaysOnTop = !mainWindow.isAlwaysOnTop()
    applyAlwaysOnTop(setting.alwaysOnTop)
    persistSetting()
    if (tray) buildTrayMenu()
    sendWindowState()
  }
  return getWindowState()
})

// ---------- NAS 远程漫画库 ----------
ipcMain.handle('test-remote-server', async (event, url) => {
  if (WEB_MODE) return { ok: false, error: '网页版无需测试' }
  const target = normalizeServerUrl(url)
  if (!target) return { ok: false, error: 'empty' }
  try {
    const res = await fetch(target + '/api/info', { timeout: 5000 })
    const info = await res.json()
    if (!res.ok || !info.webMode) {
      return { ok: false, error: `该地址不是 exhentai-manga-manager 网页版服务 (HTTP ${res.status})` }
    }
    return {
      ok: true,
      version: info.version,
      port: info.port,
      webMode: !!info.webMode,
      auth: !!info.auth
    }
  } catch (e) {
    return { ok: false, error: String(e.message || e) }
  }
})

ipcMain.handle('relaunch-app', async () => {
  if (WEB_MODE) return
  app.relaunch()
  app.exit(0)
})

// 切回本地模式(登录框「使用本地模式」按钮):清空服务器地址并重启
ipcMain.handle('switch-to-local-mode', async () => {
  if (WEB_MODE) return { ok: false, error: '网页版无需切换' }
  setting.remoteServer = ''
  setting.webUsername = ''
  setting.webPassword = ''
  setting.remoteUsername = ''
  setting.remotePassword = ''
  persistSetting()
  app.relaunch()
  app.exit(0)
  return { ok: true }
})

// ---------- 本地模式:数据文件位置 ----------
ipcMain.handle('get-data-path', async () => {
  if (WEB_MODE) return null
  return {
    dataPath: STORE_PATH,
    defaultDataPath: DEFAULT_DATA_PATH,
    isPortable
  }
})

// 本地模式:打开漫画库文件夹(工具栏按钮)
ipcMain.handle('open-library-folder', async () => {
  if (WEB_MODE) return { ok: false }
  try {
    const result = await shell.openPath(setting.library || app.getPath('downloads'))
    return { ok: !result, error: result }
  } catch (e) {
    return { ok: false, error: String(e.message || e) }
  }
})

ipcMain.handle('set-data-path', async (event, dataPath) => {
  if (WEB_MODE) return { ok: false, error: '网页版无需设置数据目录' }
  const target = String(dataPath || '').trim()
  if (!target) return { ok: false, error: 'empty' }
  try {
    setBootstrapDataPath(target)
  } catch (e) {
    return { ok: false, error: String(e.message || e) }
  }
  app.relaunch()
  app.exit(0)
  return { ok: true }
})

// ---------- 账户系统:桌面版与网页版共用 ----------
// 网页版的登录走 HTTP(web-server.js 的 /api/auth/*);桌面版没有 HTTP 服务,走这里的 IPC。
// 默认账户 admin / admin(见 modules/auth.js:没有任何账户时自动创建)。
const auth = require('./modules/auth.js')
auth.loadUsers(STORE_PATH)
// 桌面版当前登录用户(渲染进程刷新页面也不丢)
let currentAuth = null
// 桌面版「保持登录」:重启后自动恢复上次的有效会话,直到用户主动退出登录
if (!WEB_MODE) {
  const restored = auth.restoreLastSession()
  if (restored) {
    currentAuth = restored
    console.log('[auth] 已恢复上次登录:', restored.username, '(' + restored.role + ')')
  }
}
const authStatus = () => {
  // 以「会话是否仍然有效」为准:改密码、删账户都会作废会话,
  // 桌面版内存里的 currentAuth 也要跟着失效,否则界面还显示已登录。
  if (currentAuth && currentAuth.token && !auth.getSession(currentAuth.token)) currentAuth = null
  return {
    enabled: auth.isEnabled(),
    role: currentAuth ? currentAuth.role : null,
    username: currentAuth ? currentAuth.username : null
  }
}
// 账户管理类 IPC 的权限闸门:只有管理员能列/增/删账户、改密码
// (网页版由 web-server 的 VIEWER_ALLOWED_CHANNELS 拦截,桌面版本地 IPC 原先没有任何校验)
const requireAdmin = () => {
  // 网页版(Docker)的登录走 web-server 的 HTTP 层,不经过这里的 auth-login,
  // 所以 currentAuth 在网页版永远是空的 —— 不能拿它做判断,否则管理员自己也会被拒。
  // 网页版的角色校验由 web-server 的 /api/ipc 完成(auth-* 通道不在 viewer 白名单里)。
  if (WEB_MODE) return null
  return (!currentAuth || currentAuth.role !== 'admin')
    ? { ok: false, error: '需要管理员权限(请用管理员账户登录)' }
    : null
}
// 同步通道:渲染进程必须在加载界面之前就知道"要不要弹登录框"
ipcMain.on('auth-status', (event) => { event.returnValue = authStatus() })
ipcMain.handle('auth-current', async () => authStatus())
ipcMain.handle('auth-login', async (event, { username, password } = {}) => {
  const user = auth.verify(String(username || '').trim(), String(password || ''))
  if (!user) {
    // 账户是跟着「数据目录」走的:换了数据目录(例如指向 NAS 共享)后,
    // 本机原来的账户就不存在了 —— 直接把该目录里的账户列出来,免得用户猜。
    const names = auth.listUsers().map(u => u.username)
    const hint = names.length ? `(当前数据目录里的账户:${names.join('、')})` : ''
    return { ok: false, error: '用户名或密码不正确' + hint }
  }
  currentAuth = { username: user.username, role: user.role, token: auth.createSession(user) }
  // 需求:配置文件以账户命名 —— 把登录名记成「配置名」,下次启动就加载该账户的 setting.<账户>.json。
  // 这里不重启(避免打断当前使用),下次启动自然生效。
  if (!WEB_MODE) {
    try {
      const bf = path.join(app.getPath('userData'), 'bootstrap.json')
      let cfg = {}
      try { cfg = JSON.parse(fs.readFileSync(bf, 'utf-8')) || {} } catch (e) { cfg = {} }
      if (cfg.profile !== user.username) {
        fs.mkdirSync(path.dirname(bf), { recursive: true })
        fs.writeFileSync(bf, JSON.stringify({ ...cfg, profile: user.username }, null, '  '), 'utf-8')
        console.log('[auth] 配置名已设为账户:', user.username, '(下次启动生效)')
      }
    } catch (e) { console.log('[auth] 写入配置名失败:', String((e && e.message) || e)) }
    // 桌面版也立即切到该账户的设置文件(不重启;文件不存在时自动回退 setting.json 平滑迁移)
    try { await switchProfile(user.username) } catch (e) { console.log('[auth] 切换账户配置失败:', String((e && e.message) || e)) }
  }
  return { ok: true, role: user.role, username: user.username }
})
ipcMain.handle('auth-logout', async () => {
  if (currentAuth && currentAuth.token) auth.destroySession(currentAuth.token)
  currentAuth = null
  return { ok: true }
})
ipcMain.handle('auth-list-users', async () => {
  const denied = requireAdmin()
  return denied || auth.listUsers()
})
ipcMain.handle('auth-add-user', async (event, { username, password, role } = {}) => {
  const denied = requireAdmin()
  return denied || auth.addUser(username, password, role)
})
ipcMain.handle('auth-remove-user', async (event, username) => {
  const denied = requireAdmin()
  if (denied) return denied
  const res = auth.removeUser(username)
  // 删掉的正是当前登录的账户 → 立刻退出登录状态
  if (res.ok && currentAuth && currentAuth.username === username) {
    currentAuth = null
  }
  return res
})
ipcMain.handle('auth-change-password', async (event, { username, newPassword } = {}) => {
  const denied = requireAdmin()
  if (denied) return denied
  const res = auth.changePassword(username, newPassword)
  // 改的是自己的密码 → 会话已被作废,这里同步退出登录(让用户用新密码重新登录)
  if (res.ok && currentAuth && currentAuth.username === username) {
    currentAuth = null
  }
  return res
})
// 网页版专属:IP 访问控制(白名单免登录 / 黑名单拒绝连接)
if (WEB_MODE) {
  const iprules = require('./modules/iprules.js')
  ipcMain.handle('auth-get-ip-rules', async () => iprules.getRules())
  ipcMain.handle('auth-set-ip-rules', async (event, { whitelist, blacklist } = {}) => {
    return iprules.setRules(whitelist, blacklist)
  })
}

// title translation
ipcMain.handle('translate-book-title', async (event, book) => {
  try {
    if (!book || book.isCollection) return book
    const translated = await translateBookTitle(book, setting)
    if (!translated) {
      sendMessageToWebContents(`翻译 ${book.title_jpn || book.title} 失败:没有可翻译的标题`)
      return book
    }
    book.title_cn = translated
    await saveBookToDatabase(book)
    sendMessageToWebContents(`已将「${book.title_jpn || book.title}」翻译为「${translated}」`)
    return book
  } catch (e) {
    sendMessageToWebContents(`翻译「${book?.title_jpn || book?.title || ''}」失败:${e.message || e}`)
    throw e
  }
})

ipcMain.handle('translate-book-titles-batch', async (event, force = false) => {
  if (setting.titleTranslationMode === 'off' || !setting.titleTranslationMode) {
    const msg = '标题翻译未启用,请先在 设置 → 标题翻译 中选择翻译模式(本地AI或在线API)'
    sendMessageToWebContents(msg)
    return { total: 0, success: 0, failed: 0, error: msg }
  }
  const bookList = await loadBookListFromDatabase()
  const targets = bookList.filter(b => !b.isCollection && (force || !b.title_cn) && (b.title_jpn || b.title))
  const total = targets.length
  if (total === 0) {
    sendMessageToWebContents('标题翻译:没有需要翻译的标题')
    return { total: 0, success: 0, failed: 0 }
  }
  sendMessageToWebContents(`开始批量翻译标题,共 ${total} 本(模式:${setting.titleTranslationMode})`)
  let success = 0
  let failed = 0
  await runConcurrent(targets, 2, async (book, i) => {
    await waitIfAiPaused()
    try {
      const translated = await translateBookTitle(book, setting)
      if (translated) {
        book.title_cn = translated
        await saveBookToDatabase(book)
        success++
      } else {
        failed++
      }
    } catch (e) {
      failed++
      console.error(`翻译「${book.title_jpn || book.title}」失败:`, e.message || e)
    }
    if ((i + 1) % 10 === 0 || i + 1 === total) {
      sendMessageToWebContents(`标题翻译进度: ${i + 1}/${total}(成功 ${success},失败 ${failed})`)
    }
  })
  sendMessageToWebContents(`标题翻译完成:共 ${total} 本,成功 ${success},失败 ${failed}`)
  return { total, success, failed }
})

ipcMain.handle('test-title-translation', async (event, cfg) => {
  try {
    const testConfig = cfg && typeof cfg === 'object' ? cfg : setting
    const result = await translateTitle('Test Title [Sample Circle]', testConfig)
    return { ok: true, result }
  } catch (e) {
    return { ok: false, error: String(e.message || e) }
  }
})

ipcMain.handle('list-title-translation-models', async (event, cfg) => {
  try {
    const testConfig = cfg && typeof cfg === 'object' ? cfg : setting
    const models = await listTitleTranslationModels(testConfig)
    return { ok: true, models }
  } catch (e) {
    return { ok: false, error: String(e.message || e) }
  }
})

// 查询角色出处:传入漫画对象(取 character 标签)或角色名字符串/数组
ipcMain.handle('query-character-origins', async (event, arg) => {
  try {
    let names = []
    if (Array.isArray(arg)) {
      names = arg
    } else if (typeof arg === 'string') {
      names = arg.split(/[,，、\n]/)
    } else if (arg && typeof arg === 'object') {
      const characterTags = arg.tags?.character
      if (Array.isArray(characterTags)) names = characterTags
    }
    names = names.map(n => String(n).trim()).filter(Boolean)
    if (names.length === 0) {
      return { ok: false, error: '没有可查询的角色(该漫画没有角色标签)' }
    }
    const result = await queryCharacterOrigins(names, setting)
    return { ok: true, result }
  } catch (e) {
    return { ok: false, error: String(e.message || e) }
  }
})

// 导入自定义资源(主题背景图/网站图标):复制到数据目录下,网页版可经 /api/file 访问
ipcMain.handle('import-custom-asset', async (event, filepath) => {
  if (!filepath) return { ok: false, error: '未选择文件' }
  try {
    const ext = path.extname(filepath) || '.png'
    const targetPath = path.join(STORE_PATH, 'custom-assets', `${nanoid(8)}${ext}`)
    await fs.promises.mkdir(path.dirname(targetPath), { recursive: true })
    await fs.promises.copyFile(filepath, targetPath)
    return { ok: true, path: targetPath }
  } catch (e) {
    return { ok: false, error: String(e.message || e) }
  }
})

// AI 综合信息处理(单本):翻译标题 + 角色 + 出处 + 作者 + 类型,写入元数据
ipcMain.handle('ai-process-book', async (event, book) => {
  try {
    if (!book || book.isCollection) return { ok: false, error: '无效的漫画' }
    const title = book.title_jpn || book.title
    if (!title) return { ok: false, error: '该漫画没有标题' }
    const info = await extractBookInfo(title, setting)
    const changes = mergeBookInfo(book, info)
    if (changes.length) await saveBookToDatabase(book)
    return { ok: true, book, changes }
  } catch (e) {
    return { ok: false, error: String(e.message || e) }
  }
})

// AI 综合信息处理(批量,可暂停)
ipcMain.handle('ai-process-books-batch', async (event, force = false) => {
  if (setting.titleTranslationMode === 'off' || !setting.titleTranslationMode) {
    const msg = 'AI功能未启用,请先在 设置 → AI功能 中选择模式(本地AI或在线API)'
    sendMessageToWebContents(msg)
    return { total: 0, success: 0, failed: 0, error: msg }
  }
  const bookList = await loadBookListFromDatabase()
  const targets = bookList.filter(b => !b.isCollection && (force || !b.title_cn || !b.tags?.character?.length) && (b.title_jpn || b.title))
  const total = targets.length
  if (total === 0) {
    sendMessageToWebContents('AI信息处理:没有需要处理的漫画')
    return { total: 0, success: 0, failed: 0 }
  }
  sendMessageToWebContents(`开始批量AI信息处理,共 ${total} 本(可随时暂停)`)
  let success = 0
  let failed = 0
  await runConcurrent(targets, 2, async (book, i) => {
    await waitIfAiPaused()
    try {
      const title = book.title_jpn || book.title
      const info = await extractBookInfo(title, setting)
      const changes = mergeBookInfo(book, info)
      if (changes.length) {
        await saveBookToDatabase(book)
        success++
      } else {
        failed++
      }
    } catch (e) {
      failed++
      console.error(`AI处理「${book.title_jpn || book.title}」失败:`, e.message || e)
    }
    if ((i + 1) % 10 === 0 || i + 1 === total) {
      sendMessageToWebContents(`AI信息处理进度: ${i + 1}/${total}(成功 ${success},失败 ${failed})`)
    }
  })
  sendMessageToWebContents(`AI信息处理完成:共 ${total} 本,成功 ${success},失败 ${failed}`)
  return { total, success, failed }
})

// 分析单本漫画标题中的角色与出处,合并写入元数据(tags.character / tags.parody)
ipcMain.handle('analyze-book-title-characters', async (event, book) => {
  try {
    if (!book || book.isCollection) return { ok: false, error: '无效的漫画' }
    const title = book.title_jpn || book.title
    if (!title) return { ok: false, error: '该漫画没有标题' }
    const result = await analyzeTitleCharacters(title, setting)
    if (!result.length) return { ok: true, book, added: [] }
    if (!book.tags) book.tags = {}
    if (!Array.isArray(book.tags.character)) book.tags.character = []
    if (!Array.isArray(book.tags.parody)) book.tags.parody = []
    const added = []
    for (const item of result) {
      if (item.character && !book.tags.character.includes(item.character)) {
        book.tags.character.push(item.character)
        added.push(item.character)
      }
      if (item.parody && item.parody !== '未知' && !book.tags.parody.includes(item.parody)) {
        book.tags.parody.push(item.parody)
      }
    }
    await saveBookToDatabase(book)
    return { ok: true, book, added }
  } catch (e) {
    return { ok: false, error: String(e.message || e) }
  }
})

// 批量分析标题角色(无角色标签的漫画),后台并发执行
ipcMain.handle('analyze-book-titles-characters-batch', async (event, force = false) => {
  if (setting.titleTranslationMode === 'off' || !setting.titleTranslationMode) {
    const msg = 'AI功能未启用,请先在 设置 → AI功能 中选择模式(本地AI或在线API)'
    sendMessageToWebContents(msg)
    return { total: 0, success: 0, failed: 0, error: msg }
  }
  const bookList = await loadBookListFromDatabase()
  const targets = bookList.filter(b => !b.isCollection && (force || !b.tags?.character?.length) && (b.title_jpn || b.title))
  const total = targets.length
  if (total === 0) {
    sendMessageToWebContents('AI角色分析:没有需要分析的标题')
    return { total: 0, success: 0, failed: 0 }
  }
  sendMessageToWebContents(`开始批量分析标题角色,共 ${total} 本`)
  let success = 0
  let failed = 0
  await runConcurrent(targets, 2, async (book, i) => {
    await waitIfAiPaused()
    try {
      const title = book.title_jpn || book.title
      const result = await analyzeTitleCharacters(title, setting)
      if (result.length) {
        if (!book.tags) book.tags = {}
        if (!Array.isArray(book.tags.character)) book.tags.character = []
        if (!Array.isArray(book.tags.parody)) book.tags.parody = []
        for (const item of result) {
          if (item.character && !book.tags.character.includes(item.character)) book.tags.character.push(item.character)
          if (item.parody && item.parody !== '未知' && !book.tags.parody.includes(item.parody)) book.tags.parody.push(item.parody)
        }
        await saveBookToDatabase(book)
        success++
      } else {
        failed++
      }
    } catch (e) {
      failed++
      console.error(`分析「${book.title_jpn || book.title}」失败:`, e.message || e)
    }
    if ((i + 1) % 10 === 0 || i + 1 === total) {
      sendMessageToWebContents(`AI角色分析进度: ${i + 1}/${total}(成功 ${success},失败 ${failed})`)
    }
  })
  sendMessageToWebContents(`AI角色分析完成:共 ${total} 本,成功 ${success},失败 ${failed}`)
  return { total, success, failed }
})

// 图片超分:优先调用本地超分 API(如 Real-ESRGAN / Waifu2x 服务),否则内置 sharp 2x 放大
// ---------- AI:列出某本书的全部图片(供任务运行器遍历) ----------
ipcMain.handle('ai-list-images', async (event, book = {}) => {
  try {
    if (!book || !book.filepath) return { ok: false, error: '缺少书籍路径' }
    const list = await getImageListByBook(book.filepath, book.type)
    const images = (list || []).map(x => (x && (x.absolutePath || x.path)) || x).filter(p => typeof p === 'string' && p)
    return { ok: true, images }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
})
// ---------- AI:文字翻译(文字处理模型) ----------
const resolveAiProfile = (profileId, fallback = {}) => {
  const list = Array.isArray(setting.aiApiProfiles) ? setting.aiApiProfiles : []
  const p = list.find(x => x && x.id === profileId)
  if (p) return { baseUrl: p.baseUrl, model: p.model, apiKey: p.apiKey }
  return fallback
}
ipcMain.handle('ai-translate-text', async (event, payload = {}) => {
  try {
    const text = String(payload.text || '').trim()
    if (!text) return { ok: false, error: '无文本' }
    const prof = resolveAiProfile(payload.profileId, { baseUrl: setting.openaiBaseUrl, model: setting.openaiModel, apiKey: setting.openaiApiKey })
    let base = String(prof.baseUrl || '').trim().replace(/\/+$/, '')
    if (!base) return { ok: false, error: '未配置文字处理模型' }
    if (!/^https?:\/\//i.test(base)) base = 'http://' + base
    const target = payload.targetLang || setting.translateTargetLang || 'zh-CN'
    const res = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(prof.apiKey ? { Authorization: 'Bearer ' + prof.apiKey } : {}) },
      body: JSON.stringify({
        model: prof.model || 'gpt-4o-mini',
        messages: [
          { role: 'system', content: '你是漫画翻译引擎。把用户提供的文本翻译成目标语言,只输出译文,不要解释。目标语言:' + target },
          { role: 'user', content: text },
        ],
        temperature: 0.2,
      }),
    })
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const json = await res.json()
    const out = (json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content) || ''
    return { ok: true, text: out.trim(), target }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
})
// ---------- AI:保存文本产物(漫画文件夹 / 仅预览 / 不保存) ----------
ipcMain.handle('ai-save-text', async (event, payload = {}) => {
  try {
    const mode = payload.mode || 'preview'
    if (mode !== 'folder') return { ok: true, saved: false, text: payload.text }
    const book = payload.book || {}
    const rawDir = book.type === 'folder' && book.filepath ? book.filepath : path.dirname(book.filepath || '')
    if (!rawDir) return { ok: false, error: '无法确定保存目录' }
    // 落点必须在该书所属库根之内;网页版这里的参数全部来自请求体,不能信
    if (!insideServeRoots(rawDir)) return { ok: false, error: '保存目录不在漫画库内' }
    const dir = fs.existsSync(rawDir) ? fs.realpathSync(rawDir) : path.resolve(rawDir)
    // 文件名强制 basename,挡住 ../../ 穿越(曾实测可写到项目根目录)
    const name = path.basename(String(payload.fileName || 'ai_translate.txt'))
    const out = path.join(dir, name)
    if (!(out === dir || out.startsWith(dir + path.sep))) return { ok: false, error: '文件名非法' }
    await fs.promises.writeFile(out, String(payload.text || ''), 'utf-8')
    return { ok: true, saved: true, path: out }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
})
// ---------- AI:单张上色(按保存位置写回) ----------
ipcMain.handle('ai-colorize-image', async (event, payload = {}) => {
  try {
    const filepath = payload.filepath
    if (!filepath) return { ok: false, error: '未指定图片' }
    const prof = resolveAiProfile(payload.profileId, { baseUrl: setting.colorizeApiUrl, model: setting.colorizeApiModel, apiKey: setting.colorizeApiKey })
    let base = String(prof.baseUrl || '').trim().replace(/\/+$/, '')
    if (!base) return { ok: false, error: '未配置上色模型' }
    if (!/^https?:\/\//i.test(base)) base = 'http://' + base
    const buf = await fs.promises.readFile(filepath)
    const res = await fetch(base + '/colorize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', ...(prof.apiKey ? { Authorization: 'Bearer ' + prof.apiKey } : {}) },
      body: buf,
    })
    if (!res.ok) throw new Error('上色 API HTTP ' + res.status)
    const ct = res.headers.get('content-type') || ''
    let outBuf = Buffer.from(await res.arrayBuffer())
    if (ct.includes('application/json')) {
      const j = JSON.parse(outBuf.toString('utf-8'))
      const b64 = (j.image || j.data || '').replace(/^data:image\/\w+;base64,/, '')
      outBuf = Buffer.from(b64, 'base64')
    }
    const mode = setting.colorizeSaveMode || 'same'
    const ext = path.extname(filepath) || '.jpg'
    let target
    if (mode === 'replace') {
      const backup = filepath + '.bak'
      try { await fs.promises.copyFile(filepath, backup) } catch (e) { /* ignore */ }
      target = filepath
    } else if (mode === 'preview') {
      target = path.join(VIEWER_PATH, 'colorized_' + nanoid(8) + ext)
    } else {
      target = filepath.replace(new RegExp(ext + '$'), '_colorized' + ext)
    }
    await fs.promises.writeFile(target, outBuf)
    return { ok: true, path: target, mode }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
})
// ---------- 本地超分模型(Real-ESRGAN / waifu2x)管理 ----------
// 模型下载/解压/删除都是真实文件操作;进度通过 'local-model-progress' 事件推送
// (桌面版走 webContents.send,网页版走 SSE,前端统一用 ipcRenderer.on 接收)
const sendLocalModelProgress = (payload) => {
  if (WEB_MODE) {
    require('./web-electron-shim.js').broadcast('local-model-progress', payload)
  } else if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('local-model-progress', payload)
  }
}

ipcMain.handle('local-model-list', async () => ({
  ok: true,
  platform: localModels.PLATFORM,
  modelsRoot: path.dirname(localModels.installDirOf('__placeholder__')),
  current: String(setting.localUpscaleEngine || ''),
  models: localModels.list(),
}))

ipcMain.handle('local-model-download', async (event, id) => {
  if (localModels.tasks.has(id)) return { ok: false, error: '该模型正在下载中' }
  const started = localModels.list().some(m => m.id === id)
  if (!started) return { ok: false, error: '未知的模型: ' + id }
  sendLocalModelProgress({ id, phase: 'start', percent: 0, message: '准备下载…' })
  // 后台执行,立即返回让前端显示进度
  setImmediate(async () => {
    const res = await localModels.download(id, (prog) => sendLocalModelProgress({ id, ...prog }))
    if (res.ok) {
      sendLocalModelProgress({ id, phase: 'installed', percent: 100, message: '安装完成' })
    } else if (res.cancelled) {
      sendLocalModelProgress({ id, phase: 'cancelled', percent: 0, message: '已取消' })
    } else {
      sendLocalModelProgress({ id, phase: 'error', percent: 0, message: res.error || '下载失败', error: res.error || '' })
    }
  })
  return { ok: true, started: true }
})

ipcMain.handle('local-model-cancel', async (event, id) => localModels.cancel(id))

ipcMain.handle('local-model-delete', async (event, id) => {
  const res = localModels.remove(id)
  // 删掉的正好是当前选用的引擎:顺带清空选择,避免超分时报「未安装」
  if (res.ok && String(setting.localUpscaleEngine || '') === id) {
    setting.localUpscaleEngine = ''
    persistSetting()
  }
  return res
})

ipcMain.handle('local-model-open-dir', async (event, id) => {
  const dir = localModels.installDirOf(id || '')
  try {
    fs.mkdirSync(dir, { recursive: true })
    const err = await shell.openPath(dir)
    return { ok: !err, error: err || '' }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
})

// ---------- 超分结果的落盘 ----------
// 保存方式(setting.upscaleSaveMode):
//   preview 仅预览(留在 viewer 临时目录)
//   same    另存到原图所在目录(文件名加 _upscaled;压缩包内的图解压产物是临时的,
//           这种情况统一存到 <数据目录>/upscaled/)
//   replace 覆盖原文件(先备份 .bak;压缩包内的图无法回写,退化为另存)
const uniquePath = (p) => {
  if (!fs.existsSync(p)) return p
  const ext = path.extname(p)
  const stem = p.slice(0, p.length - ext.length)
  for (let n = 2; n < 1000; n++) {
    const cand = stem + ' (' + n + ')' + ext
    if (!fs.existsSync(cand)) return cand
  }
  return p
}

// 按目标扩展名转存(保持原图格式,避免把 png 存成 jpg 掉透明通道)
const writeImageAs = async (srcImage, targetPath) => {
  const ext = path.extname(targetPath).toLowerCase()
  const pipe = sharp(srcImage, { failOnError: false })
  if (ext === '.png') await pipe.png().toFile(targetPath)
  else if (ext === '.webp') await pipe.webp({ quality: 95 }).toFile(targetPath)
  else if (ext === '.avif') await pipe.avif({ quality: 60 }).toFile(targetPath)
  else await pipe.jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toFile(targetPath)
}

const isTempImage = (p) => p.startsWith(VIEWER_PATH + path.sep) || p.startsWith(TEMP_PATH + path.sep)

// 文件名后缀:原名_<模型>_<倍数>x(如 10_waifu2x_2x.jpg),便于一眼看出是超分产物
const safeFileTag = (v) => String(v || '').replace(/[^A-Za-z0-9._-]/g, '') || 'upscale'
const fmtScale = (v) => {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return '2'
  return String(Math.round(n * 100) / 100)
}

const persistUpscaled = async (srcFilepath, tmpOutPath, meta = {}) => {
  // meta.forcePreview:自动超分(阅读器内放大显示)只用于显示,绝不落盘
  const mode = meta.forcePreview ? 'preview' : String(meta.modeOverride || setting.upscaleSaveMode || 'same')
  const suffix = '_' + safeFileTag(meta.engineName) + '_' + fmtScale(meta.scale) + 'x'
  if (mode === 'preview') {
    return { mode, saved: false, path: tmpOutPath, savePath: '', note: '仅预览,未写入文件' }
  }
  const ext = path.extname(srcFilepath) || '.jpg'
  const fromArchive = isTempImage(srcFilepath)
  if (mode === 'replace' && !fromArchive) {
    try { await fs.promises.copyFile(srcFilepath, srcFilepath + '.bak') } catch (e) {}
    await writeImageAs(tmpOutPath, srcFilepath)
    await fs.promises.rm(tmpOutPath, { force: true }).catch(() => {})
    return { mode: 'replace', saved: true, path: srcFilepath, savePath: srcFilepath, note: '已替换原文件(旧文件备份为 .bak)' }
  }
  let target, note = ''
  if (fromArchive) {
    // 压缩包里的图:解压产物是临时的,统一存到数据目录下的 upscaled/
    const dir = path.join(STORE_PATH, 'upscaled')
    await fs.promises.mkdir(dir, { recursive: true })
    target = path.join(dir, path.basename(srcFilepath, ext) + suffix + ext)
    if (mode === 'replace') note = '原图在压缩包内,无法替换,已另存'
  } else {
    const dir = path.dirname(srcFilepath)
    const stem = path.basename(srcFilepath, ext)
    target = path.join(dir, stem + suffix + ext)
  }
  target = uniquePath(target)
  await writeImageAs(tmpOutPath, target)
  await fs.promises.rm(tmpOutPath, { force: true }).catch(() => {})
  return { mode, saved: true, path: target, savePath: target, note }
}

// 列出某个模型可用的权重(已安装时)
ipcMain.handle('local-model-weights', async (event, id) => ({
  ok: true,
  id,
  weights: localModels.listWeights(id),
  schema: localModels.OPTION_SCHEMA[id] || [],
  options: Object.assign({}, localModels.defaultOptionsOf(id), (setting.localUpscaleOptions || {})[id] || {}),
}))
// options.previewOnly:只返回预览结果,不写入任何文件(阅读器「自动超分放大」用)
// options.skipFilter :跳过「超分过滤设置」的阈值判定(自动超分的前提就是图被放大显示)
ipcMain.handle('upscale-image', async (event, filepath, options) => {
  const opt = options && typeof options === 'object' ? options : {}
  try {
    if (!filepath) return { ok: false, error: '未指定图片' }
    const srcStat = await fs.promises.stat(filepath).catch(() => null)
    if (!srcStat || !srcStat.isFile()) return { ok: false, error: '找不到原图: ' + filepath }

    // ---------- 超分过滤 ----------
    // 「设置 → 功能 → 图片超分 → 过滤设置」:宽和高都 ≥ 阈值的图片视为已足够清晰,直接跳过超分。
    // 默认阈值 1200×2000(旧配置没有这些键时用默认值);某一方向填 0 表示该方向不限制。
    if (setting.upscaleSkipHighRes !== false && !opt.skipFilter) {
      const numOr = (v, dft) => {
        if (v === undefined || v === null || v === '') return dft
        const n = Number(v)
        return Number.isFinite(n) ? Math.max(0, Math.round(n)) : dft
      }
      const minW = numOr(setting.upscaleSkipWidth, 1200)
      const minH = numOr(setting.upscaleSkipHeight, 2000)
      if (minW > 0 || minH > 0) {
        let srcW = 0, srcH = 0
        try {
          const m0 = await sharp(filepath, { failOnError: false }).metadata()
          srcW = m0.width || 0
          srcH = m0.height || 0
        } catch (e) { /* 读不出尺寸就不跳过,按原流程超分 */ }
        if (srcW > 0 && srcH > 0 && srcW >= minW && srcH >= minH) {
          return {
            ok: true,
            skipped: true,
            width: srcW,
            height: srcH,
            minWidth: minW,
            minHeight: minH,
            reason: '图片 ' + srcW + '×' + srcH + ' 已达过滤阈值 ' + minW + '×' + minH + ',跳过超分',
          }
        }
      }
    }

    const tmpOut = path.join(TEMP_PATH, 'upscale_' + nanoid(8) + '.png')

    // 引擎优先级:本地模型 > API 服务 > 内置 Lanczos。
    // options.engine = 'local:<id>' / 'api:<profileId>' 时覆盖设置里的选择(阅读器「自动超分放大」用)。
    const engineOverride = String(opt.engine || '')
    const overrideLocal = engineOverride.startsWith('local:') ? engineOverride.slice(6) : ''
    const overrideApi = engineOverride.startsWith('api:') ? engineOverride.slice(4) : ''
    let localEngine = overrideLocal || (engineOverride ? '' : String(setting.localUpscaleEngine || ''))
    const apiProfileId = overrideApi || (engineOverride ? '' : String(setting.upscaleApiProfileId || ''))
    const upProf = (Array.isArray(setting.aiApiProfiles) ? setting.aiApiProfiles : []).find(p => p && p.id === apiProfileId)
    let apiUrl = (setting.upscaleApiUrl || '').trim()
    let apiKey = ''
    if (upProf && upProf.baseUrl) {
      apiUrl = String(upProf.baseUrl).trim().replace(/\/+$/, '')
      if (!/^https?:\/\//i.test(apiUrl)) apiUrl = 'http://' + apiUrl
      apiUrl = apiUrl + '/upscale'
      apiKey = upProf.apiKey || ''
    }
    // API / 内置缩放用的倍数(输出尺寸与倍数已从设置界面移除,这里保留旧字段做兼容)
    const legacyScale = Math.min(Math.max(Number(setting.upscaleScale) || 2, 1), 8)
    let engine = ''
    let engineName = ''      // 文件名里用的引擎短名
    let scaleUsed = 2        // 文件名里用的倍数

    // 用户明确要求:选什么模型就用什么,不猜、不兜底。
    // 以前没选引擎时会静默走内置 Lanczos(只放大 2 倍 + 锐化),看起来像「超分没效果」;
    // 现在直接告诉用户去设置里选,不再替用户做决定。
    if (!localEngine && !apiUrl) {
      return { ok: false, error: '还没有选择超分模型:请到「设置 → 功能 → 图片超分」里选择要用的模型(本地模型需先下载)' }
    }

    if (localEngine) {
      // 参数来自「本地模型」里该模型自己的设置
      const opts = Object.assign({}, localModels.defaultOptionsOf(localEngine), (setting.localUpscaleOptions || {})[localEngine] || {})
      await localModels.runUpscale(localEngine, filepath, tmpOut, opts)
      engine = 'local:' + localEngine
      engineName = localEngine
      scaleUsed = Number(opts.scale) || (localEngine === 'realesrgan' ? 4 : 2)
    } else if (apiUrl) {
      const buf = await fs.promises.readFile(filepath)
      const res = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', ...(apiKey ? { Authorization: 'Bearer ' + apiKey } : {}), 'X-Upscale-Scale': String(legacyScale) },
        body: buf,
        timeout: 300000
      })
      if (!res.ok) throw new Error('超分 API 请求失败: HTTP ' + res.status)
      const resBuf = Buffer.from(await res.arrayBuffer())
      const contentType = res.headers.get('content-type') || ''
      let imageBuf = resBuf
      if (!contentType.includes('image/') && resBuf.length && resBuf[0] !== 0xFF && resBuf[0] !== 0x89) {
        try {
          const data = JSON.parse(resBuf.toString('utf-8'))
          const b64 = data.image || data.base64 || data.data
          if (!b64) throw new Error('超分 API 响应格式不正确(需返回图片二进制或 {image: base64})')
          imageBuf = Buffer.from(String(b64).replace(/^data:image\/\w+;base64,/, ''), 'base64')
        } catch (e) {
          if (e.message.includes('超分 API 响应格式')) throw e
          throw new Error('超分 API 响应格式不正确(需返回图片二进制或 {image: base64})')
        }
      }
      await sharp(imageBuf, { failOnError: false }).png().toFile(tmpOut)
      engine = 'api'
      engineName = 'api'
      scaleUsed = legacyScale
    }

    const persisted = await persistUpscaled(filepath, tmpOut, { engineName, scale: scaleUsed, forcePreview: !!opt.previewOnly, modeOverride: opt.saveMode })
    let width = 0, height = 0
    try {
      const m = await sharp(persisted.path, { failOnError: false }).metadata()
      width = m.width || 0; height = m.height || 0
    } catch (e) {}
    return { ok: true, engine, path: persisted.path, savePath: persisted.savePath, saved: persisted.saved, mode: persisted.mode, note: persisted.note, width, height }
  } catch (e) {
    return { ok: false, error: String(e.message || e) }
  }
})

// 图片文字提取:优先调用独立 OCR API(OpenAI 兼容),否则用标题翻译 AI 配置
ipcMain.handle('extract-image-text', async (event, filepath) => {
  try {
    if (!filepath) return { ok: false, error: '未指定图片' }
    // 优先使用「功能 → 信息处理 → 文字提取模型」里选择的 API 配置(OpenAI 兼容视觉接口)
    const prof = (Array.isArray(setting.aiApiProfiles) ? setting.aiApiProfiles : []).find(p => p && p.id === setting.ocrApiProfileId)
    if (prof && prof.baseUrl) {
      let base = String(prof.baseUrl).trim().replace(/\/+$/, '')
      if (!/^https?:\/\//i.test(base)) base = 'http://' + base
      const buf = await fs.promises.readFile(filepath)
      const ext = (path.extname(filepath) || '.jpg').replace('.', '')
      const dataUrl = 'data:image/' + (ext === 'png' ? 'png' : ext === 'webp' ? 'webp' : 'jpeg') + ';base64,' + buf.toString('base64')
      const res = await fetch(base + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(prof.apiKey ? { Authorization: 'Bearer ' + prof.apiKey } : {}) },
        body: JSON.stringify({
          model: prof.model || 'qwen2.5-vl:7b',
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: '提取这张漫画图片里的全部文字,按阅读顺序输出纯文本,不要翻译、不要解释、不要多余说明;没有文字就输出空。' },
              { type: 'image_url', image_url: { url: dataUrl } },
            ],
          }],
          temperature: 0.1,
        }),
      })
      if (!res.ok) throw new Error('文字提取 API HTTP ' + res.status)
      const json = await res.json()
      const out = (json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content) || ''
      return { ok: true, text: String(out).trim(), via: 'profile' }
    }
    const ocrUrl = (setting.ocrApiUrl || '').trim()
    if (ocrUrl) {
      const model = setting.ocrApiModel || setting.titleTranslationModel || 'qwen2.5-vl:7b'
      const text = await extractImageTextWithUrl(filepath, ocrUrl, model, setting)
      return { ok: true, text: text || '' }
    }
    const text = await extractImageText(filepath, setting)
    return { ok: true, text: text || '' }
  } catch (e) {
    return { ok: false, error: String(e.message || e) }
  }
})

// 重命名阅读器中的图片文件(仅文件夹类型支持)
ipcMain.handle('rename-image', async (event, { oldPath, newName } = {}) => {
  try {
    if (!oldPath || !newName) return { ok: false, error: '参数错误' }
    const base = path.basename(oldPath)
    const ext = path.extname(base)
    let name = String(newName).trim()
    if (!name) return { ok: false, error: '文件名不能为空' }
    if (/[\\/:*?"<>|]/.test(name)) return { ok: false, error: '文件名包含非法字符' }
    if (ext && !name.toLowerCase().endsWith(ext.toLowerCase())) name += ext
    const newPath = path.join(path.dirname(oldPath), name)
    if (newPath === oldPath) return { ok: false, error: '新文件名与旧文件名相同' }
    if (fs.existsSync(newPath)) return { ok: false, error: '目标文件名已存在' }
    await fs.promises.rename(oldPath, newPath)
    return { ok: true, path: newPath }
  } catch (e) {
    return { ok: false, error: String(e.message || e) }
  }
})

// 重命名标签:更新全库所有漫画中该标签(某分类下)的名称
// 把「标签变更」写回每个库的 Mangas 表。
// 传进来的 mutate(tags) 返回新的 tags(或 null = 这本书不用改)。
// 与 move-tag-category 完全同口径:某个库写失败只记日志,不影响其它库与 metadata。
const writeTagToLibraries = async (mutate) => {
  for (const lib of boxLibraries()) {
    try {
      const model = await modelForLibrary(lib.id)
      const books = await model.findAll({ attributes: ['id', 'tags'] })
      for (const book of books) {
        const tags = book.tags
        if (!tags || typeof tags !== 'object') continue
        const nextTags = mutate(tags)
        if (!nextTags) continue
        await model.update({ tags: nextTags }, { where: { id: book.id } })
      }
    } catch (e) {
      console.error('[tags] 写回库失败(' + String(lib.name || lib.id) + '):', String((e && e.message) || e))
    }
  }
}

// 改名时,把「以标签名为键」的用户配置一起搬走:
//   tagColors(Map: 'cat::tag' -> 颜色) / tagNameLangs(Map) / tagRelations(Map: 'cat::tag' -> {contains, containedBy})
// 不搬的话:改完名颜色没了、译文没了、集合关系断了 —— 用户看到「改个名字全丢了」。
const renameKeyedTagConfigs = (cat, oldName, newName) => {
  const oldKey = cat + '::' + oldName
  const newKey = cat + '::' + newName
  const remap = (obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false
    // 只处理「键里带 :: 」的映射表(ANDC 的 tagColors/tagNameLangs/tagRelations 都是这种形状)
    const keys = Object.keys(obj)
    if (!keys.some(k => k.includes('::'))) return false
    let changed = false
    if (Object.prototype.hasOwnProperty.call(obj, oldKey)) {
      const v = obj[oldKey]
      delete obj[oldKey]
      obj[newKey] = v
      changed = true
    }
    // tagRelations 里别的条目可能「引用」了这个标签名(contains / containedBy)
    for (const k of Object.keys(obj)) {
      const v = obj[k]
      if (!v || typeof v !== 'object') continue
      for (const f of ['contains', 'containedBy']) {
        const arr = v[f]
        if (!Array.isArray(arr)) continue
        if (!arr.includes(oldKey)) continue
        v[f] = [...new Set(arr.map(x => (x === oldKey ? newKey : x)))]
        changed = true
      }
    }
    return changed
  }
  let dirty = false
  for (const f of ['tagColors', 'tagNameLangs', 'tagRelations', 'tagCatOrder']) {
    if (remap(setting[f])) dirty = true
  }
  if (dirty) { try { persistSettingNow() } catch (e) { /* 忽略 */ } }
}

ipcMain.handle('rename-tag', async (event, { cat, oldName, newName } = {}) => {
  try {
    if (!cat || !oldName || !newName) return { ok: false, error: '参数错误' }
    if (oldName === newName) return { ok: true, count: 0 }
    // 标签是全局的(metadata.sqlite):遍历全部元数据行,不受当前库/切换框影响
    const rows = await Metadata.findAll()
    let count = 0
    // 整批一个事务:否则几千行 = 几千次「建 journal → 提交 → 删 journal」,
    // 在网络盘上会把 NAS 日志刷爆而且极慢(用户反馈过)
    await Metadata.sequelize.transaction(async (tx) => {
      for (const row of rows) {
        const tags = row.tags
        if (!tags || typeof tags !== 'object') continue
        const keys = Object.keys(tags).filter(k => sameCat(k, cat) && Array.isArray(tags[k]) && tags[k].includes(oldName))
        if (!keys.length) continue
        const nextTags = { ...tags }
        for (const k of keys) {
          const mapped = [...new Set(nextTags[k].map(v => (v === oldName ? newName : v)))]
          nextTags[k] = mapped
        }
        await Metadata.update({ tags: nextTags }, { where: { hash: row.hash }, transaction: tx })
        invalidateMetadataCache()
        count++
      }
    })
    // ⚠ 各库 Mangas 里也必须改名(与 move-tag-category 同口径)。
    //   书架卡片/详情读的是**库数据库**里的 book.tags,只改 metadata 的话
    //   会出现「设置页显示新名、书架还是旧名」的两份数据打架。
    await writeTagToLibraries((tags) => {
      const keys = Object.keys(tags).filter(k => sameCat(k, cat) && Array.isArray(tags[k]) && tags[k].includes(oldName))
      if (!keys.length) return null
      const nextTags = { ...tags }
      for (const k of keys) nextTags[k] = [...new Set(nextTags[k].map(v => (v === oldName ? newName : v)))]
      return nextTags
    })
    // ★ 还要改「全局标签登记表」以及所有「以标签名为键」的用户配置。
    //   事故:用「新增标签」建的全局标签只存在 setting.globalTags 里(不在 any 书上),
    //   上面的 Metadata 遍历命中 0 行 → rename-tag 返回 ok 但什么都没改,
    //   Setting.vue 里双击改名对它完全无效。
    const renameInGlobalTags = () => {
      const gs = setting.globalTags
      if (!gs || typeof gs !== 'object') return null
      let changed = false
      const next = {}
      for (const [k, arr] of Object.entries(gs)) {
        if (!Array.isArray(arr)) { next[k] = arr; continue }
        if (!sameCat(k, cat)) { next[k] = arr; continue }
        const mapped = arr.map(v => (v === oldName ? newName : v))
        if (arr.includes(oldName)) changed = true
        next[k] = [...new Set(mapped)]
      }
      return changed ? next : null
    }
    const gNext = renameInGlobalTags()
    if (gNext) { setting.globalTags = gNext; count += 1 }
    // 以「cat::name」为键的配置也要跟着改:否则改完名颜色/译文/关系全丢
    try { renameKeyedTagConfigs(cat, oldName, newName) } catch (e) { /* 忽略:配置是可选增强 */ }
    if (gNext) { try { persistSettingNow() } catch (e) { /* 忽略 */ } }
    return { ok: true, count }
  } catch (e) {
    return { ok: false, error: String(e.message || e) }
  }
})

// 单个标签换类别(可同时改名):标签设置 → 编辑标签 里改类别用。
// 与 rename-tag 同口径:遍历全局 metadata.sqlite,整批一个事务。
// 类别键在库里可能是中英混用(character / 角色):统一用「同组别名」匹配
const TAG_CAT_GROUPS = [
  ['character', '角色'],
  ['parody', '作品', '原作'],
  ['group', '社团', '社團', '团队'],
  ['artist', '作者', '艺术家', '藝術家'],
  ['female', '女性'],
  ['male', '男性'],
  ['mixed', '混合'],
  ['language', '语言', '語言'],
  ['other', '其他'],
  ['cosplayer', 'Cosplay'],
]
const tagCatGroup = (cat) => TAG_CAT_GROUPS.find(g => g.includes(String(cat || ''))) || [String(cat || '')]
const sameCat = (a, b) => {
  if (a === b) return true
  const ga = tagCatGroup(a)
  return ga.includes(b) || tagCatGroup(b).some(x => ga.includes(x))
}

// 单个标签换类别(可同时改名):标签设置 → 编辑标签 里改类别用。
// 与 rename-tag 同口径:遍历全局 metadata.sqlite,整批一个事务。
ipcMain.handle('move-tag', async (event, { fromCat, name, toCat, newName, dryRun } = {}) => {
  try {
    if (!fromCat || !name || !toCat) return { ok: false, error: '参数错误' }
    const finalName = String(newName || name)
    const rows = await Metadata.findAll()
    let count = 0
    await Metadata.sequelize.transaction(async (tx) => {
      for (const row of rows) {
        const tags = row.tags
        if (!tags || typeof tags !== 'object') continue
        // 找到这本书里属于「旧类别」的所有键(可能既有 character 又有 角色)
        const fromKeys = Object.keys(tags).filter(k => sameCat(k, fromCat) && Array.isArray(tags[k]) && tags[k].includes(name))
        if (!fromKeys.length) continue
        const nextTags = { ...tags }
        for (const k of fromKeys) {
          const left = nextTags[k].filter(v => v !== name)
          if (left.length) nextTags[k] = left
          else delete nextTags[k]
        }
        // 目标类别:沿用书里已有的同组键,没有就用传入的 toCat
        const targetKey = Object.keys(nextTags).find(k => sameCat(k, toCat) && Array.isArray(nextTags[k])) || toCat
        const target = Array.isArray(nextTags[targetKey]) ? nextTags[targetKey].slice() : []
        if (!target.includes(finalName)) target.push(finalName)
        nextTags[targetKey] = target
        if (!dryRun) await Metadata.update({ tags: nextTags }, { where: { hash: row.hash }, transaction: tx })
        count++
      }
    })
    // ⚠ 各库 Mangas 同步(与 rename-tag 同口径):否则书架还是旧名/旧类别。
    if (!dryRun) {
      await writeTagToLibraries((tags) => {
        const fromKeys = Object.keys(tags).filter(k => sameCat(k, fromCat) && Array.isArray(tags[k]) && tags[k].includes(name))
        if (!fromKeys.length) return null
        const nextTags = { ...tags }
        for (const k of fromKeys) {
          const left = nextTags[k].filter(v => v !== name)
          if (left.length) nextTags[k] = left
          else delete nextTags[k]
        }
        const targetKey = Object.keys(nextTags).find(k => sameCat(k, toCat) && Array.isArray(nextTags[k])) || toCat
        const target = Array.isArray(nextTags[targetKey]) ? nextTags[targetKey].slice() : []
        if (!target.includes(finalName)) target.push(finalName)
        nextTags[targetKey] = target
        return nextTags
      })
    }
    return { ok: true, count }
  } catch (e) {
    return { ok: false, error: String(e.message || e) }
  }
})

// 删除标签:从全库所有漫画中移除该分类下的这个标签
ipcMain.handle('delete-tag', async (event, { cat, name } = {}) => {
  try {
    if (!cat || !name) return { ok: false, error: '参数错误' }
    // 标签是全局的(metadata.sqlite):遍历全部元数据行,不受当前库/切换框影响
    const rows = await Metadata.findAll()
    let count = 0
    // 同改名:整批一个事务,避免几千次 journal 增删
    await Metadata.sequelize.transaction(async (tx) => {
      for (const row of rows) {
        const tags = row.tags
        const arr = tags && tags[cat]
        if (!Array.isArray(arr) || !arr.includes(name)) continue
        const next = arr.filter(v => v !== name)
        const nextTags = { ...tags }
        if (next.length) nextTags[cat] = next
        else delete nextTags[cat]
        await Metadata.update({ tags: nextTags }, { where: { hash: row.hash }, transaction: tx })
        invalidateMetadataCache()
        count++
      }
    })
    // ★ 同时把它从「全局标签登记表」里摘掉(收口在这里,前端不必各调一遍)。
    //   事故:App.vue 的快捷删除只调 delete-tag,globalTags 不动,
    //   下次 save-setting 时 applySetting 又把它补回来 —— 用户看到「删了又回来」。
    //   删除 = 元数据 + 各库 Mangas + 登记表,三处一起清才干净。
    const dropFromGlobal = (gs) => {
      if (!gs || typeof gs !== 'object') return null
      let changed = false
      const next = {}
      for (const [k, arr] of Object.entries(gs)) {
        if (!Array.isArray(arr)) { next[k] = arr; continue }
        // 类别键中英混用(角色/character):用 sameCat 归一,否则只删一半
        const left = sameCat(k, cat) ? arr.filter(v => v !== name) : arr
        if (left.length !== arr.length) changed = true
        if (left.length) next[k] = left
      }
      return changed ? next : null
    }
    const g1 = dropFromGlobal(setting.globalTags)
    if (g1) { setting.globalTags = g1; try { persistSettingNow() } catch (e) { /* 忽略 */ } }
    const g2 = dropFromGlobal(setting.collectTag)
    if (g2) { setting.collectTag = g2; try { persistSettingNow() } catch (e) { /* 忽略 */ } }
    // ⚠ 各库 Mangas 同步删除(与 move-tag-category 同口径),
    //   否则书架卡片上那个标签会一直留着,而设置页已经没了 —— 两份数据打架。
    await writeTagToLibraries((tags) => {
      // 同样用 sameCat:库里可能存「角色」而传进来的是 character
      const keys = Object.keys(tags).filter(k => sameCat(k, cat) && Array.isArray(tags[k]) && tags[k].includes(name))
      if (!keys.length) return null
      const nextTags = { ...tags }
      for (const k of keys) {
        const next = nextTags[k].filter(v => v !== name)
        if (next.length) nextTags[k] = next
        else delete nextTags[k]
      }
      return nextTags
    })
    return { ok: true, count }
  } catch (e) {
    return { ok: false, error: String(e.message || e) }
  }
})

// 整体迁移一个类别下的全部标签到另一个类别(删类别时把标签归入内置「其他」)
// 与 rename-tag / delete-tag 同一口径:遍历全局 metadata.sqlite,整批一个事务。
// 同时写回各库 Mangas 表,避免「Mangas 还是旧类别、Metadata 已是其他」的两份数据打架。
ipcMain.handle('move-tag-category', async (event, { from, to } = {}) => {
  try {
    if (!from || !to) return { ok: false, error: '参数错误' }
    if (from === to) return { ok: true, count: 0 }
    const rows = await Metadata.findAll()
    let count = 0
    await Metadata.sequelize.transaction(async (tx) => {
      for (const row of rows) {
        const tags = row.tags
        if (!tags || typeof tags !== 'object') continue
        // ⚠ 必须用 sameCat 找键:库里可能存中文「角色」而传进来是 character,
        //   用 tags[from] 精确匹配会一个都搬不走(类别删了、标签还挂在中文键下)。
        const fromKeys = Object.keys(tags).filter(k => sameCat(k, from) && Array.isArray(tags[k]) && tags[k].length)
        if (!fromKeys.length) continue
        const nextTags = { ...tags }
        const targetKey = Object.keys(nextTags).find(k => sameCat(k, to) && Array.isArray(nextTags[k])) || to
        const target = Array.isArray(nextTags[targetKey]) ? nextTags[targetKey].slice() : []
        for (const k of fromKeys) {
          for (const tag of nextTags[k]) if (!target.includes(tag)) target.push(tag)
          delete nextTags[k]
        }
        nextTags[targetKey] = target
        await Metadata.update({ tags: nextTags }, { where: { hash: row.hash }, transaction: tx })
        invalidateMetadataCache()
        count++
      }
    })
    // 各库 Mangas 里的同一份标签也搬过去
    for (const lib of boxLibraries()) {
      try {
        const model = await modelForLibrary(lib.id)
        const books = await model.findAll({ attributes: ['id', 'tags'] })
        for (const book of books) {
          const tags = book.tags
          const arr = tags && tags[from]
          if (!Array.isArray(arr) || !arr.length) continue
          const nextTags = { ...tags }
          delete nextTags[from]
          const target = Array.isArray(nextTags[to]) ? nextTags[to].slice() : []
          for (const tag of arr) if (!target.includes(tag)) target.push(tag)
          nextTags[to] = target
          await model.update({ tags: nextTags }, { where: { id: book.id } })
        }
      } catch (e) {
        console.error('[tags] 迁移类别时写库失败(不影响元数据):', String((e && e.message) || e))
      }
    }
    return { ok: true, count }
  } catch (e) {
    return { ok: false, error: String(e.message || e) }
  }
})

// 新增「全局标签」:不挂在任何一本书上,只登记到设置里,让标签列表能显示它。
// 表现与从书里来的标签完全一致(可在标签设置里看到、可被搜索到、可被分配到书)。
ipcMain.handle('add-global-tag', async (event, { cat, name } = {}) => {
  try {
    if (!cat || !name) return { ok: false, error: '参数错误' }
    if (!setting.globalTags || typeof setting.globalTags !== 'object') setting.globalTags = {}
    const arr = Array.isArray(setting.globalTags[cat]) ? setting.globalTags[cat].slice() : []
    if (!arr.includes(name)) arr.push(name)
    setting.globalTags[cat] = arr
    // 登记「前端还没确认这个新增」,防止它随后整份保存时把它冲掉
    notePendingGlobalTag(cat, name)
    persistSettingNow()
    return { ok: true }
  } catch (e) {
    return { ok: false, error: String(e.message || e) }
  }
})

// 从「全局标签登记表」里摘掉一个标签(只动 setting.globalTags,不碰书上的标签)。
// 前端「取消收藏/删除标签」用它,避免走 save-setting 整份回传时被并发保护并回来。
ipcMain.handle('remove-global-tag', async (event, { cat, name } = {}) => {
  try {
    if (!cat || name == null) return { ok: false, error: '参数错误' }
    const changed = removeGlobalTag(cat, name)
    if (changed) persistSettingNow()
    return { ok: true, removed: changed }
  } catch (e) {
    return { ok: false, error: String(e.message || e) }
  }
})

// 同步一个类别下的标签集合:添加不存在的、删除被去掉的。
// 「添加」= 登记为全局标签(不挂任何书),「删除」= 从全库移除(等同 delete-tag 的批量版)。
ipcMain.handle('sync-category-tags', async (event, { cat, add = [], remove = [] } = {}) => {
  try {
    if (!cat) return { ok: false, error: '参数错误' }
    // ① 新增:登记到全局标签
    if (Array.isArray(add) && add.length) {
      if (!setting.globalTags || typeof setting.globalTags !== 'object') setting.globalTags = {}
      const arr = Array.isArray(setting.globalTags[cat]) ? setting.globalTags[cat].slice() : []
      for (const name of add) {
        if (!name) continue
        if (!arr.includes(name)) arr.push(name)
        notePendingGlobalTag(cat, name)
      }
      setting.globalTags[cat] = arr
      persistSettingNow()
    }
    // ② 删除:从全库移除这些标签
    let removed = 0
    if (Array.isArray(remove) && remove.length) {
      const rows = await Metadata.findAll()
      await Metadata.sequelize.transaction(async (tx) => {
        for (const row of rows) {
          const tags = row.tags
          const arr = tags && tags[cat]
          if (!Array.isArray(arr)) continue
          const kept = arr.filter(v => !remove.includes(v))
          if (kept.length === arr.length) continue
          const nextTags = { ...tags }
          if (kept.length) nextTags[cat] = kept
          else delete nextTags[cat]
          await Metadata.update({ tags: nextTags }, { where: { hash: row.hash }, transaction: tx })
        invalidateMetadataCache()
          removed++
        }
      })
      for (const lib of boxLibraries()) {
        try {
          const model = await modelForLibrary(lib.id)
          const books = await model.findAll({ attributes: ['id', 'tags'] })
          for (const book of books) {
            const tags = book.tags
            const arr = tags && tags[cat]
            if (!Array.isArray(arr)) continue
            const kept = arr.filter(v => !remove.includes(v))
            if (kept.length === arr.length) continue
            const nextTags = { ...tags }
            if (kept.length) nextTags[cat] = kept
            else delete nextTags[cat]
            await model.update({ tags: nextTags }, { where: { id: book.id } })
          }
        } catch (e) { /* 单库失败不影响其它 */ }
      }
    }
    return { ok: true, removed }
  } catch (e) {
    return { ok: false, error: String(e.message || e) }
  }
})

ipcMain.on('get-path-sep', async (event, arg) => {
  event.returnValue = path.sep
})


// 初始化Express
const LANBrowsing = express()
// 局域网浏览端口:默认 23786,可用环境变量 LAN_PORT 覆盖(例如 Docker 部署时避免端口冲突)
const port = parseInt(process.env.LAN_PORT || '23786', 10)
const sortkey_map = {
  "date_added": {
    key: "date",
    type: "number"
  },
  "date_modified": {
    key: "mtime",
    type: "date"
  },
  "date_posted": {
    key: "posted",
    type: "number"
  },
  "size": {
    key: "bundleSize",
    type: "number"
  },
  "rating": {
    key: "rating",
    type: "number"
  },
  "read_count": {
    key: "readCount",
    type: "number"
  },
  "random": {}
}

// 设置静态文件夹
const staticFilePath = path.resolve(STORE_PATH, 'public')
fs.mkdirSync(staticFilePath, { recursive: true })
LANBrowsing.use('/static', express.static(staticFilePath))

let mangas = []
let tagTranslation = undefined

// sort
function compareItems(a, b, sortKey, ascending = false) {
  const sortConfig = sortkey_map[sortKey]
  if (!sortConfig) {
    throw new Error(`Invalid sort key: ${sortKey}`)
  }

  const { key, type } = sortConfig

  let valA = a[key]
  let valB = b[key]

  if (type === "number") {
    valA = Number(valA) || 0
    valB = Number(valB) || 0
  } else if (type === "date") {
    valA = new Date(valA).getTime() || 0
    valB = new Date(valB).getTime() || 0
  } else {
    valA = String(valA || "")
    valB = String(valB || "")
  }

  if (valA < valB) return ascending ? -1 : 1
  if (valA > valB) return ascending ? 1 : -1
  return 0
}

const getQueryValue = value => Array.isArray(value) ? value[0] : value

// 格式化标签（LANraragi 扩展按逗号分隔且不带空格）
const formatTags = (tags = {}) => {
  if (!tags || typeof tags !== 'object') return ''

  return Object.entries(tags)
    .map(([key, values]) => {
      const tagValues = Array.isArray(values) ? values : [values]
      return tagValues
        .filter(value => value !== undefined && value !== null && value !== '')
        .map(value => setting.showTranslation ? `${tagTranslation?.[key]?._name || key}:${tagTranslation?.[key]?.[value]?.name || value}` : `${key}:${value}`)
        .join(',')
    })
    .filter(Boolean)
    .join(',')
}

// 库里存的 filepath 是相对路径,两端分隔符不同(桌面 \、容器 /):
// 这些行可能来自「另一端写的库」,所以取文件名不能用 path.basename(容器里 \ 不算分隔符)
const crossBaseName = (p) => String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || ''
const crossExtName = (p) => {
  const b = crossBaseName(p)
  const i = b.lastIndexOf('.')
  return i > 0 ? b.slice(i) : ''
}

const getLANArchiveTitle = (manga) => {
  if (manga.title_jpn && manga.title) return `${manga.title_jpn} || ${manga.title}`
  return manga.title_jpn || manga.title || crossBaseName(manga.filepath)
}

const getLANArchiveTags = (manga) => {
  const tags = manga.tags ? formatTags(manga.tags) : ''
  const extraTags = []
  const dateAdded = Math.floor(Number(manga.date) / 1000)
  if (dateAdded > 0) extraTags.push(`date_added:${dateAdded}`)
  return [tags, ...extraTags].filter(Boolean).join(',')
}

const mangaToLANraragiArchive = (manga) => ({
  arcid: manga.hash,
  extension: crossExtName(manga.filepath),
  filename: crossBaseName(manga.filepath),
  isnew: true,
  lastreadtime: 0,
  pagecount: Number(manga.pageCount || manga.filecount) || 0,
  progress: 0,
  size: Number(manga.filesize || manga.bundleSize) || 0,
  summary: null,
  tags: getLANArchiveTags(manga),
  title: getLANArchiveTitle(manga),
  category: manga.category || '',
  url: manga.url
})

const filterLANBrowsingMangas = (mangaList, query) => {
  const filter = String(getQueryValue(query.filter) || '').toLowerCase()
  const category = getQueryValue(query.category)
  const untaggedOnly = getQueryValue(query.untaggedonly) === 'true'

  return mangaList.filter(manga => {
    if (!manga.hash) return false
    if (category && manga.category !== category) return false
    if (untaggedOnly && manga.status !== 'non-tag' && !_.isEmpty(manga.tags)) return false
    if (!filter) return true

    return JSON.stringify(_.pick(manga, ['title', 'title_jpn', 'status', 'category', 'filepath', 'url'])).toLowerCase().includes(filter)
      || formatTags(manga.tags).toLowerCase().includes(filter)
  })
}

const sortLANBrowsingMangas = (mangaList, sortKey, ascending) => {
  if (sortKey === 'random') return _.shuffle(mangaList)
  if (!sortkey_map[sortKey]) return mangaList
  return mangaList.sort((a, b) => compareItems(a, b, sortKey, ascending))
}

ipcMain.handle('update-tag-translation', async (event, _tagTranslation) => {
  tagTranslation = _tagTranslation
})

LANBrowsing.get('/api/categories', async (req, res) => {
  try {
    const bookList = await loadBookListFromDatabase()
    const categories = [...new Set(bookList.map(manga => manga.category).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
      .map(category => ({ id: category, name: category, pinned: 0 }))

    res.json(categories)
  } catch (error) {
    res.status(500).send(error.message)
  }
})

LANBrowsing.get('/api/search', async (req, res) => {
  try {
    const start = parseInt(getQueryValue(req.query.start), 10) || 0
    const length = parseInt(getQueryValue(req.query.length), 10) || 200
    // 默认使用阅读次数排序, 来匹配 mihon 热门不带 sortby
    let sortKey = getQueryValue(req.query.sortby) || 'read_count'
    let showAll = false
    if (sortKey.includes('_all')) {
      sortKey = sortKey.replace('_all', '')
      showAll = true
    }

    mangas = await loadBookListFromDatabase()
    const totalRecords = mangas.filter(manga => manga.hash).length
    let filterMangas = filterLANBrowsingMangas(mangas, req.query)
    const recordsFiltered = filterMangas.length
    const ascending = getQueryValue(req.query.order) === 'asc'

    filterMangas = sortLANBrowsingMangas(filterMangas, sortKey, ascending)
    const pageMangas = showAll ? filterMangas : filterMangas.slice(start, start + length)

    const responseData = pageMangas.map(mangaToLANraragiArchive)
    const hash = createHash('md5').update(JSON.stringify(responseData)).digest('hex')
    res.json({
      data: responseData,
      hash,
      draw: 0,
      recordsFiltered,
      recordsTotal: totalRecords
    })
  } catch (error) {
    res.status(500).send(error.message)
  }
})

LANBrowsing.get('/api/search/random', async (req, res) => {
  try {
    const count = parseInt(getQueryValue(req.query.count), 10) || 1
    mangas = await loadBookListFromDatabase()
    const totalRecords = mangas.filter(manga => manga.hash).length
    const randomMangas = _.sampleSize(filterLANBrowsingMangas(mangas, req.query), count)

    const responseData = randomMangas.map(mangaToLANraragiArchive)
    const hash = createHash('md5').update(JSON.stringify(responseData)).digest('hex')
    res.json({
      data: responseData,
      hash,
      draw: 0,
      recordsFiltered: 0,
      recordsTotal: totalRecords
    })
  } catch (error) {
    console.error('Failed to fetch random Manga:', error)
    res.status(500).send('Internal Server Error')
  }
})

LANBrowsing.get('/api/archives/:hash/metadata', async (req, res) => {
  try {
    const mangaHash = req.params.hash

    if (_.isEmpty(mangas)) mangas = await loadBookListFromDatabase()
    const manga = mangas.find(manga => manga.hash === mangaHash)

    if (!manga) {
      return res.status(404).send('Manga not found')
    }

    res.json(mangaToLANraragiArchive(manga))
  } catch (error) {
    res.status(500).send(error.message)
  }
})

LANBrowsing.delete('/api/archives/:hash/isnew', async (req, res) => {
  res.status(204).send()
})

// 处理封面图片请求
LANBrowsing.get('/api/archives/:hash/thumbnail', async (req, res) => {
  const hash = req.params.hash
  const found = await findBookAcrossLibraries({ hash })
  const manga = found.row
  if (!manga || !manga.coverPath) {
    return res.status(404).send('Cover not found')
  }
  // 封面按 basename 落到「这本书所属库」的封面目录(库里存的 coverPath 可能是另一端的格式)
  const coverSrc = translateBookPath(manga.coverPath, 'coverPath', null, coverDirOf(libForRow(found)))
  const coverFilePath = path.join(staticFilePath, path.basename(coverSrc))
  await fs.promises.copyFile(coverSrc, coverFilePath)
  if (fs.existsSync(coverFilePath)) {
    res.sendFile(coverFilePath)
  } else {
    res.status(404).send('Cover file not found')
  }
})

let existBook = {
  hash: null,
  imageList: []
}

// 处理章节列表请求
LANBrowsing.get('/api/archives/:hash/files', async (req, res) => {
  try {
    const mangaHash = req.params.hash

    // 从数据库找到对应的漫画
    const found = await findBookAcrossLibraries({ hash: mangaHash })
    const manga = found.row

    if (!manga) {
      return res.status(404).send('Manga not found')
    }

    await clearFolder(VIEWER_PATH)
    await clearFolder(staticFilePath)
    const imageList = await getImageListByBook(localizeRowPath(manga, libForRow(found)), manga.type)

    existBook = {
      hash: manga.hash,
      imageList: imageList.map(p => p.absolutePath)
    }
    // 构造响应数据
    const responseFiles = {
      job: Date.now(), // 示例中的 job 可以是一个随机数或时间戳
      pages: imageList.map((file, index) => `/api/archives/${manga.hash}/page?path=${index + 1}`)
    }

    res.json(responseFiles)
  } catch (error) {
    res.status(500).send(error.message)
  }
})

// 处理章节图片请求
LANBrowsing.get('/api/archives/:hash/page', async (req, res) => {
  const hash = req.params.hash
  const page = parseInt(req.query.path, 10)
  if (isNaN(page) || page < 1) {
    return res.status(400).send('Invalid page number')
  }

  const found = await findBookAcrossLibraries({ hash })
  const manga = found.row
  if (!manga || !manga.filepath) {
    return res.status(404).send('File not found')
  }
  const bookPath = localizeRowPath(manga, libForRow(found))

  // 获取章节图片列表
  try {
    let imageList
    if (manga.hash === existBook.hash) {
      imageList = existBook.imageList
    } else {
      await clearFolder(VIEWER_PATH)
      await clearFolder(staticFilePath)
      imageList = await getImageListByBook(bookPath, manga.type)
      imageList = imageList.map(p => p.absolutePath)
      existBook.hash = manga.hash
      existBook.imageList = imageList
    }
    const imageFilePath = imageList[page - 1]
    if (!imageFilePath) {
      return res.status(404).send('Image not found')
    }

    // 重命名并复制图片文件到静态文件夹
    const imageFileName = `${manga.hash}_${page}${path.extname(imageFilePath)}`
    const imageFile = path.join(staticFilePath, imageFileName)
    await fs.promises.copyFile(imageFilePath, imageFile)

    // 发送图片文件
    if (fs.existsSync(imageFile)) {
      res.sendFile(imageFile)
    } else {
      res.status(404).send('Image file not found')
    }
  } catch (err) {
    console.error(err)
    res.status(500).send('Error processing file')
  }
})

// 处理webview请求
LANBrowsing.get('/reader', async (req, res) => {
  const id = req.query.id
  const manga = (await findBookAcrossLibraries({ hash: id })).row

  // 重定向至manga.url
  if (manga && manga.url) {
    res.redirect(manga.url.replace('exhentai', 'e-hentai'))
  } else {
    res.status(404).send('Manga not found')
  }
})

LANBrowsing.get('/', (req, res) => {
  switch (setting.language) {
    case 'en-US':
      res.redirect('https://github.com/SchneeHertz/exhentai-manga-manager/wiki/LAN-Browsing')
      break
    case 'zh-CN':
    case 'zh-TW':
    default:
      res.redirect('https://github.com/SchneeHertz/exhentai-manga-manager/wiki/%E5%B1%80%E5%9F%9F%E7%BD%91%E6%B5%8F%E8%A7%88')
      break
  }
})

let LANBrowsingInstance
// 启动Express服务器
const enableLANBrowsing = () => {
  // 网页版(Docker)为纯网页服务,局域网浏览 API 无意义,直接忽略
  if (WEB_MODE) {
    sendMessageToWebContents('网页版不需要局域网浏览,该功能已在 Docker 版移除')
    return
  }
  if (LANBrowsingInstance?.listening) {
    LANBrowsingInstance.close(() => {
      LANBrowsingInstance = LANBrowsing.listen(port, '0.0.0.0', () => {
        sendMessageToWebContents(`局域网浏览已重启,监听 http://0.0.0.0:${port}`)
      })
    })
  } else {
    LANBrowsingInstance = LANBrowsing.listen(port, '0.0.0.0', () => {
      sendMessageToWebContents(`局域网浏览已开启,监听 http://0.0.0.0:${port}`)
    })
  }
}

ipcMain.handle('enable-LAN-browsing', async (event, arg) => {
  enableLANBrowsing()
})

// 网页模式:启动 HTTP 服务(前端页面 + IPC 桥 + SSE + 文件服务)
if (WEB_MODE) {
  // 容器里的封面目录同样要迁到「<库名>-cover」:不迁的话 Docker 升级后
  // 旧 <库数据目录>/cover/ 里的封面全变孤儿,整库封面要重新解压一遍。
  // 库盘离线时跳过(会对不可达路径做 mkdir/rename)
  if (!libraryOfflineInfo) ensureCoverDirsMigrated()
  require('./web-server.js').start({
    getSetting: () => setting,
    // 每个账户读自己那份 setting.<账户名>.json(同名账户在 Win 与 NAS 共用);
    // withAccount 把每个请求包进对应账户的上下文 → 多账户并发时互不干扰
    withAccount,
    settingForAccount: (username) => ensureProfileSetting(username),
    // 下载任务可能落在不同目录(改过下载设置的老任务),逐个放行它们的目录
    extraAllowedRoots: () => {
      const out = []
      for (const t of downloadTasks.values()) {
        if (t && t.saveDir) out.push(t.saveDir)
        if (t && t.dir) out.push(t.dir)
      }
      return out
    }
  })
}