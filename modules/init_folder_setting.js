const { app } = require('electron')
const fs = require('fs')
const path = require('path')
const { AsyncLocalStorage } = require('async_hooks')
const { getRootPath } = require('./utils.js')


const WEB_MODE = process.env.WEB_MODE === '1'
const rootPath = getRootPath()
// 桌面版默认数据目录 = 当前安装目录下的 data(不再写死 D:\exhentai-manga-manager)。
// 这样装在 C: / 其它盘时,数据跟着安装位置走;网页版仍用 WEB_DATA_DIR,不受影响。
const DEFAULT_DATA_PATH = (!WEB_MODE && app.isPackaged)
  ? path.join(rootPath, 'data')
  : app.getPath('userData')
const LEGACY_DEFAULT_DATA_PATH = 'D:\\exhentai-manga-manager'
const samePath = (a, b) => {
  if (!a || !b) return false
  try { return path.resolve(String(a)).toLowerCase() === path.resolve(String(b)).toLowerCase() } catch { return false }
}
const isLegacyDefaultDataPath = (p) => {
  if (!p) return false
  if (samePath(p, LEGACY_DEFAULT_DATA_PATH)) return true
  if (!WEB_MODE && samePath(p, rootPath)) return true
  return false
}
const looksLikeDataDir = (dir) => {
  try {
    const names = fs.readdirSync(dir)
    return names.some(n => /^setting(\..+)?\.json$/.test(n))
      || names.includes('libraries.json')
      || names.includes('metadata.sqlite')
      || names.includes('database.sqlite')
  } catch { return false }
}
// 把旧版留在「安装目录根」上的用户数据搬进 <安装目录>/data。
// 只搬明确的数据文件/目录,绝不碰程序文件;目标已存在就跳过,不覆盖。
const migrateLegacyRootData = (from, to) => {
  if (!from || !to || samePath(from, to)) return 0
  if (!looksLikeDataDir(from) || looksLikeDataDir(to)) return 0
  try { fs.mkdirSync(to, { recursive: true }) } catch { return 0 }
  let moved = 0
  const moveOne = (name) => {
    const src = path.join(from, name)
    const dst = path.join(to, name)
    try {
      if (!fs.existsSync(src) || fs.existsSync(dst)) return
      try {
        fs.renameSync(src, dst)
      } catch {
        // 跨卷/被占用:复制过去,原文件保留(不删,避免误删用户数据)
        fs.cpSync(src, dst, { recursive: true })
      }
      moved += 1
    } catch (e) {
      console.log('[data-path] 迁移', name, '失败:', String((e && e.message) || e))
    }
  }
  try {
    for (const n of fs.readdirSync(from)) if (/^setting(\..+)?\.json$/.test(n)) moveOne(n)
  } catch { /* 读不到就算了 */ }
  for (const n of [
    'libraries.json', 'users.json', 'sessions.json', 'collectionList.json', 'downloads.json',
    'metadata.sqlite', 'metadata.sqlite-journal', 'database.sqlite', 'database.sqlite-journal',
    'scan-snapshot.json', 'delete-log.jsonl', 'nas-session.json', 'log.txt',
    'cover', 'viewcache', 'models', 'custom-assets', 'upscaled', 'libraries', '.trash',
  ]) moveOne(n)
  return moved
}

let STORE_PATH = app.getPath('userData')
if (!fs.existsSync(STORE_PATH)) {
  fs.mkdirSync(STORE_PATH, { recursive: true })
}
let isPortable = false
// 自定义数据目录(设置 → 常用 → 本地模式 → 数据文件位置):
// 记录在 userData/bootstrap.json,优先级最高(高于默认目录)
const bootstrapFile = path.join(app.getPath('userData'), 'bootstrap.json')
let bootstrapConfig = {}
try {
  bootstrapConfig = JSON.parse(fs.readFileSync(bootstrapFile, 'utf-8')) || {}
} catch {
  bootstrapConfig = {}
}
let customDataPath = bootstrapConfig.dataPath || null
let legacyCustomDataPath = false
// 旧版把数据目录写死成 D:\exhentai-manga-manager(或直接写成安装目录根)。
// 这不是用户真正选的自定义目录,忽略它,改走新的 <安装目录>/data。
if (customDataPath && !WEB_MODE && isLegacyDefaultDataPath(customDataPath)) {
  legacyCustomDataPath = true
  customDataPath = null
}
// 自定义数据目录不可用时的降级记录:交给 index.js 明确告知用户,并且**不迁移/不落盘**,
// 避免像以前那样「静默换目录」把默认目录里的旧数据当成真数据(用户会以为数据丢了)
let dataPathFallback = null
if (customDataPath) {
  try {
    fs.mkdirSync(customDataPath, { recursive: true })
    STORE_PATH = customDataPath
  } catch (e) {
    dataPathFallback = {
      configured: String(customDataPath),
      actual: STORE_PATH,
      error: String((e && e.message) || e)
    }
    console.log('[data-path] 自定义数据目录不可用:', dataPathFallback.error, '→ 本次临时使用:', STORE_PATH)
  }
} else if (!WEB_MODE && app.isPackaged) {
  try {
    fs.mkdirSync(DEFAULT_DATA_PATH, { recursive: true })
    fs.accessSync(DEFAULT_DATA_PATH, fs.constants.W_OK)
    STORE_PATH = DEFAULT_DATA_PATH
    isPortable = true
    const moved = migrateLegacyRootData(rootPath, DEFAULT_DATA_PATH)
    if (moved) console.log('[data-path] 已把旧安装目录里的', moved, '项用户数据迁移到:', DEFAULT_DATA_PATH)
    if (legacyCustomDataPath) {
      // 把 bootstrap 里的旧 D:\ 值清掉(保留配置名),下次启动直接走默认目录
      try {
        fs.writeFileSync(bootstrapFile, JSON.stringify({
          dataPath: '',
          profile: String(bootstrapConfig.profile || ''),
        }, null, '  '), 'utf-8')
      } catch { /* 写不了就算了,启动时会再次忽略旧值 */ }
    }
  } catch (e) {
    // 安装目录不可写(例如装进 Program Files):退回 userData,并把旧数据一起迁过去
    const fallback = app.getPath('userData')
    dataPathFallback = {
      configured: DEFAULT_DATA_PATH,
      actual: fallback,
      error: String((e && e.message) || e)
    }
    console.log('[data-path] 安装目录不可写:', dataPathFallback.error, '→ 本次使用:', fallback)
    STORE_PATH = fallback
    migrateLegacyRootData(rootPath, fallback)
  }
} else {
  // 网页版 / 开发模式:保持原有逻辑(网页版优先 WEB_DATA_DIR)
  try {
    const dataPath = path.join(rootPath, 'data')
    fs.accessSync(dataPath)
    STORE_PATH = dataPath
    isPortable = true
  } catch {
    try {
      fs.accessSync(path.join(rootPath, 'portable'))
      STORE_PATH = rootPath
      isPortable = true
    } catch {
      STORE_PATH = app.getPath('userData')
    }
  }
}

// ── 配置文件按「用户名 / 配置名」分文件(用户要求:同名账号 → 两端通用读取) ──
//   容器(网页版):环境变量 WEB_PROFILE
//   桌面版:userData/bootstrap.json 里的 profile 字段
// 留空则沿用 setting.json —— 行为与旧版完全一致(默认不改变任何东西)。
const safeProfile = (v) => String(v || '').replace(/[^\w\u4e00-\u9fa5.-]/g, '').slice(0, 64)
// 启动时的配置名:桌面版取 bootstrap.json 的 profile(登录时写入),网页版取 WEB_PROFILE。
// 运行中网页版会随登录账户切换(见 setActiveProfile 与 index.js 的 switchProfile)。
const STARTUP_PROFILE = safeProfile(process.env.WEB_PROFILE || bootstrapConfig.profile || '')
let ACTIVE_PROFILE = STARTUP_PROFILE
// 网页版一个进程要同时服务多个账户:用 AsyncLocalStorage 记住「当前请求属于哪个账户」,
// 于是 getActiveProfile() / getSettingFilePath() 在这条异步链里始终指向该账户的配置文件,
// 多账户并发时不会互相覆盖。桌面版没有上下文,自动回落到 ACTIVE_PROFILE。
const profileStore = new AsyncLocalStorage()
const runWithProfile = (profile, fn) => profileStore.run({ profile: safeProfile(profile || '') }, fn)
const settingFileNameOf = (profile) => profile ? ('setting.' + profile + '.json') : 'setting.json'
const settingFilePathOf = (profile) => path.join(STORE_PATH, settingFileNameOf(profile))
// 当前账户对应的设置文件(随请求上下文切换 —— 同名账户在 Win 与 NAS 上共用同一份)
const getSettingFilePath = () => settingFilePathOf(getActiveProfile())
const getActiveProfile = () => {
  const ctx = profileStore.getStore()
  if (ctx && typeof ctx.profile === 'string') return ctx.profile
  return ACTIVE_PROFILE
}
// 切换「配置名」(账户名);返回是否真的变化了(没变就不必重载设置)
const setActiveProfile = (name) => {
  const safe = safeProfile(name || '')
  if (safe === ACTIVE_PROFILE) return false
  ACTIVE_PROFILE = safe
  return true
}
// 读:优先「账户专属文件」;不存在则回退 setting.json,平滑迁移(第一次保存就会写进新文件)
const resolveSettingReadPath = (profile = ACTIVE_PROFILE) => {
  const target = settingFilePathOf(profile)
  if (fs.existsSync(target)) return target
  const legacy = path.join(STORE_PATH, 'setting.json')
  return (profile && fs.existsSync(legacy)) ? legacy : target
}
// 兼容导出:启动时刻的路径/文件名(读写请一律用 getSettingFilePath())
const SETTING_FILE_NAME = settingFileNameOf(STARTUP_PROFILE)
const SETTING_FILE = settingFilePathOf(STARTUP_PROFILE)
const SETTING_PROFILE = STARTUP_PROFILE

// ── 库配置与账户解耦:库列表 / 活动库 / 切换框 单独存 <数据目录>/libraries.json ──
// 理由:库是「这个数据目录」的属性(漫画放哪、库数据放哪),不该跟着账户设置走;
//       账户只负责"设置"(主题/按钮/显示项等)。首次运行会从现有设置里平滑迁移出来。
const LIBRARIES_FILE = path.join(STORE_PATH, 'libraries.json')
// librariesCleared:用户是否「显式把库删空」过。只在 apply-libraries 提交空列表时置 true,
// 用于区分「用户主动删库」与「旧版配置升级(还没迁移出默认库)」—— 前者绝不能被复活。
const LIBRARY_CONFIG_KEYS = ['libraries', 'activeLibraryId', 'switchBoxes', 'activeBoxIndex', 'librariesCleared']

// 同步 sleep(毫秒):仅用于 rename 的短退避重试,不参与任何锁。
// Atomics.wait 是主线程可用的「真睡眠」,比忙等省 CPU。
const sleepSync = (ms) => {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch (e) {
    const end = Date.now() + ms
    while (Date.now() < end) { /* 兜底忙等(没有 SharedArrayBuffer 时) */ }
  }
}
// 原子写落盘的「改名」环节必须重试:Windows 上杀毒/索引器会短暂占用目标文件,
// 直接 rename 会 EPERM/EBUSY(用户报的 `EPERM: operation not permitted, rename '...tmp' -> '...json'`)。
// 临时文件名带 pid + 序号,所以重试期间不会被别的写者抢走。
const renameSyncWithRetry = (tmp, target, label = 'file') => {
  const DELAYS = [30, 80, 200]
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, target)
      return true
    } catch (e) {
      const code = e && e.code
      const retryable = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
      if (!retryable || i >= DELAYS.length) {
        console.error(`[${label}] 写入失败(${code || 'unknown'}),已重试 ${i} 次:`, String((e && e.message) || e))
        try { fs.unlinkSync(tmp) } catch (e2) { /* 临时文件清不掉也无害 */ }
        throw e
      }
      sleepSync(DELAYS[i])
    }
  }
}
const readLibrariesFile = () => {
  try {
    const j = JSON.parse(fs.readFileSync(LIBRARIES_FILE, 'utf-8'))
    return (j && typeof j === 'object') ? j : null
  } catch { return null }
}
// 临时文件名序号:进程内唯一,避免两次写盘抢同一个 tmp(抢走就会 ENOENT)
let librariesWriteSeq = 0
const writeLibrariesFile = (cfg) => {
  try {
    const out = {}
    for (const k of LIBRARY_CONFIG_KEYS) if (cfg && cfg[k] !== undefined) out[k] = cfg[k]
    const tmp = LIBRARIES_FILE + '.' + process.pid + '.' + (++librariesWriteSeq) + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(out, null, '  '), 'utf-8')
    renameSyncWithRetry(tmp, LIBRARIES_FILE, 'libraries')
  } catch (e) { console.log('[libraries] 写 libraries.json 失败:', String((e && e.message) || e)) }
}
const extractLibraryConfig = (setting) => {
  const out = {}
  for (const k of LIBRARY_CONFIG_KEYS) if (setting && setting[k] !== undefined) out[k] = setting[k]
  return out
}
const applyLibraryConfig = (setting, cfg) => {
  if (!setting || !cfg) return setting
  for (const k of LIBRARY_CONFIG_KEYS) setting[k] = cfg[k]
  return setting
}
// 从现有 setting*.json 里找一份"真的有库"的配置(平滑迁移:
// 例如 setting.json 里库被删空了,而 setting.<账户>.json 里还留着库)
const findLibrariesInSettingFiles = () => {
  try {
    const files = fs.readdirSync(STORE_PATH).filter(n => /^setting(\..+)?\.json$/.test(n))
    let best = null
    for (const n of files) {
      try {
        const j = JSON.parse(fs.readFileSync(path.join(STORE_PATH, n), 'utf-8'))
        const libs = Array.isArray(j.libraries) ? j.libraries : []
        if (!libs.length) continue
        if (!best || libs.length > (best.libraries || []).length) best = extractLibraryConfig(j)
      } catch { /* 跳过坏文件 */ }
    }
    return best
  } catch { return null }
}

// 写入自定义数据目录设置(设置 → 常用 → 数据文件位置 → 保存并重启)
const setBootstrapDataPath = (dataPath) => {
  const userData = app.getPath('userData')
  fs.mkdirSync(userData, { recursive: true })
  // ⚠️ 必须带上 profile:否则改一次数据目录就把「配置名」弄丢了。
  // 本进程启动时 SETTING_PROFILE 可能还是空的(用户是这次启动之后才登录的),
  // 这种情况以 bootstrap.json 里的最新值为准,不能用旧的空值把它盖掉。
  let profile = ACTIVE_PROFILE
  try {
    const cur = JSON.parse(fs.readFileSync(path.join(userData, 'bootstrap.json'), 'utf-8')) || {}
    if (!profile && cur.profile) profile = safeProfile(cur.profile)
  } catch { /* 文件不存在/损坏:用启动时那份 */ }
  fs.writeFileSync(
    path.join(userData, 'bootstrap.json'),
    JSON.stringify({ dataPath: String(dataPath || ''), profile }, null, '  '),
    'utf-8'
  )
}

const TEMP_PATH = path.join(STORE_PATH, 'tmp')
const COVER_PATH = path.join(STORE_PATH, 'cover')
const VIEWER_PATH = path.join(STORE_PATH, 'viewer')

const preparePath = () => {
  fs.mkdirSync(TEMP_PATH, { recursive: true })
  fs.mkdirSync(COVER_PATH, { recursive: true })
  fs.mkdirSync(VIEWER_PATH, { recursive: true })
}

const _mange_reader = `"${path.join(getRootPath(), 'resources/extraResources/manga_reader.exe')}"`

const prepareSetting = () => {
  let setting
  try {
    setting = JSON.parse(fs.readFileSync(resolveSettingReadPath(), { encoding: 'utf-8' }))
    // 新版本新增的设置项:老设置文件里没有这些键,补上默认值,
    // 否则设置界面里对应输入框是空白的(功能本身会用默认值跑)
    if (setting.scanConcurrency === undefined) setting.scanConcurrency = 4
    if (setting.coverConcurrency === undefined) setting.coverConcurrency = 4
    // 新增「绅士漫画下载设置」后,老设置文件里没有这些键:补齐默认值,
    // 否则设置页里的数字框会是空的、开关会显示未选中(实际跑的却是另一套默认值)。
    const wnacgDlDefaults = {
      wnacgDownloadPath: '', wnacgDownloadUseDefault: false,
      wnacgDownloadConcurrency: 4, wnacgDownloadPageRate: 0, wnacgDownloadPageRateSec: 0,
      wnacgDownloadMaxPerPeriod: 2, wnacgDownloadPeriodSec: 1
    }
    for (const [k, v] of Object.entries(wnacgDlDefaults)) {
      if (setting[k] === undefined) setting[k] = v
    }
    // 「压缩包解压后移动」(设置 → 功能 → 文件移动):同样是后加的键,
    // 老 setting 文件里没有 → 不补的话设置页开关是「未勾选」但后端读到的也是 undefined(等于关),
    // 用户勾上又没写进去时行为会飘。统一在读取时补齐。
    const laterDefaults = {
      archiveExtractOnMove: false,
      archiveExtractKeepSource: true,
      // 「重新下载」前的确认框:默认**不弹**(用户要求:设置项「取消重新下载的提示」默认启用)。
      // 老设置文件里没有这个键 → 必须补 true,否则读成 undefined 会把确认框又弹回来。
      downloadSkipRestartConfirm: true
    }
    for (const [k, v] of Object.entries(laterDefaults)) {
      if (setting[k] === undefined) setting[k] = v
    }
    // 「默认下载线路」已移除:清掉老 setting*.json 里可能残留的键,下次保存设置时不再写回
    delete setting.wnacgDownloadDefaultMode
    let needSaveSetting = false
    if (setting.imageExplorer === '"C:\\Windows\\explorer.exe"') {
      setting.imageExplorer = _mange_reader
      needSaveSetting = true
    }
    try {
      // 旧版把图片浏览器路径写成了安装目录里的绝对路径;换盘/换安装目录后它会失效。
      // 只要它指向本项目的 manga_reader.exe 且文件不在了,就改回当前安装目录里的那个。
      const rawExplorer = String(setting.imageExplorer || '').replace(/^"|"$/g, '')
      if (rawExplorer
        && /exhentai-manga-manager[\\/]resources[\\/]extraResources[\\/]manga_reader\.exe$/i.test(rawExplorer)
        && !fs.existsSync(rawExplorer)) {
        setting.imageExplorer = _mange_reader
        needSaveSetting = true
      }
    } catch { /* 只是路径修正,失败不影响启动 */ }
    if (needSaveSetting) {
      fs.writeFileSync(getSettingFilePath(), JSON.stringify((() => { const o = { ...setting }; for (const k of LIBRARY_CONFIG_KEYS) delete o[k]; return o })(), null, '  '), { encoding: 'utf-8' })
    }
  } catch {
    setting = {
      proxy: undefined,
      library: app.getPath('downloads'),
      // 漫画库列表(多库只读兼容层):留空则启动时用上面的 library 自动迁移出一个默认库
      libraries: [],
      activeLibraryId: '',
      metadataPath: undefined,
      imageExplorer: _mange_reader,
      pageSize: 42,
      loadOnStart: false,
      // Windows 客户端:开机自启动 / 窗口置顶 / 全局快捷键(显示/隐藏窗口)
      startOnLogin: false,
      alwaysOnTop: false,
      globalHotkey: 'Control+Alt+X',
      // NAS 远程漫画库:填写网页版/Docker 服务地址(如 http://192.168.1.100:23787)后
      // 重启客户端,窗口将直接加载该服务器,封面与阅读图片均从服务器获取;留空为本地模式
      remoteServer: '',
      // 远程模式自动登录账户(服务器启用账户系统时使用)
      webUsername: '',
      webPassword: '',
      igneous: '',
      ipb_pass_hash: '',
      ipb_member_id: '',
      star: '',
      // EH 在线漫画库(设置 → 常用 → EH设置 → 登录后出现):
      // ehOnlineUser    = 登录成功后拿到的论坛用户名(只用于显示「已登录:xxx」)
      // ehOnlineEnabled = 是否在库列表/切换库循环里显示「EH在线」这一站
      // ehOnlineSource  = EH在线 上次选择的来源(front 首页 / favorites 收藏 / search 搜索)
      ehOnlineUser: '',
      ehOnlineEnabled: false,
      ehOnlineSource: 'front',
      // ehWebpTranscode = 在线读图时是否把 WebP 原图转成 progressive JPEG 再显示。
      //   默认 false(2026-11 改):实测转码每张多 62–94ms、体积涨 32%–95%,
      //   而它换来的「先糊后清晰」在阅读器里收益不稳定;默认直通 WebP,整包到就显示。
      //   想恢复老行为(渐进显示)可以打开。
      ehWebpTranscode: false,
      // 转码质量(50–100),默认 82:实测 q82 只要 23ms,而 q90+mozjpeg 要 62ms 且体积 +95%
      ehWebpTranscodeQuality: 82,
      // 紳士漫畫(wnacg)在线漫画库:
      // wnacgHost          = 站点域名(可换成镜像站,如 www.wnacg.ru)
      // wnacgOnlineEnabled = 是否在库列表/切换库循环里显示「紳士漫畫」这一站
      // wnacgSection       = 上次选的版块(更新/同人志/…),切回来还停在那一栏
      wnacgHost: 'www.wnacg.com',
      wnacgOnlineEnabled: false,
      wnacgSection: 'update',
      // wnacgCookie = 登录后的 Cookie(「登录」按钮会自动写入,也可以从浏览器粘贴)。
      // 只有带它才能看站点对未登录用户隐藏的分类(韩漫 19/20/21/38 就是这种)。
      wnacgCookie: '',
      // 登录后从页面读到的用户名(只用于「已登录:xxx」的显示)
      wnacgUser: '',
      // wnacgDisableAds = 关掉绅士漫画库顶部的站点广告位(默认 false:广告是站点的收入来源)
      wnacgDisableAds: false,
      // 绅士漫画下载(设置 → 功能 → 下载设置 → 绅士漫画下载设置):与 EH 的参数完全分开存。
      //   wnacgDownloadPath            = 保存目录(空 = 回退 EH 的 downloadPath / 网页版第一个库)
      //   wnacgDownloadUseDefault      = 不弹目录选择,直接用上面的目录 + 作品标题
      //   wnacgDownloadConcurrency     = 「下载(阅读)」逐页图的并发数
      //   wnacgDownloadPageRate(+Sec)  = 每 N 页至少间隔 M 秒;两个 0 = 不限速
      //   wnacgDownloadMaxPerPeriod/…Sec = 滑动窗口请求节流,0 = 不限
      wnacgDownloadPath: '',
      wnacgDownloadUseDefault: false,
      wnacgDownloadConcurrency: 4,
      wnacgDownloadPageRate: 0,
      wnacgDownloadPageRateSec: 0,
      wnacgDownloadMaxPerPeriod: 2,
      wnacgDownloadPeriodSec: 1,
      // 压缩包解压后移动(设置 → 功能 → 文件移动):
      //   archiveExtractOnMove       = 移动压缩包时先解压成文件夹再搬(默认关,保持老行为)
      //   archiveExtractKeepSource   = 解压后是否保留原压缩包(默认 true:不替用户删东西)
      archiveExtractOnMove: false,
      archiveExtractKeepSource: true,
      // 下载(设置 → 高级 → 下载设置):
      // downloadPath        = 下载到哪个文件夹(空 = 没设置,点下载时提示先去设置)
      // downloadConcurrency = 同时下载几张图(1-10)
      // downloadOriginal    = 整本下载默认是否下「原图」(每个入口仍可单独选)
      downloadPath: '',
      // 并发默认 6:与 JHenTai 的 downloadTaskConcurrency 默认值一致(原来是 4,偏保守)
      downloadConcurrency: 6,
      // 请求频率限制(照 JHenTai 的 executor Rate(maximum, period)):
      // 每 downloadPeriodSec 秒最多 downloadMaxPerPeriod 个请求;0 = 不限。
      // JHenTai 默认 2 个 / 1 秒 —— 这是避免被 EH 限速最直接的一档。
      downloadMaxPerPeriod: 2,
      downloadPeriodSec: 1,
      downloadOriginal: false,
      showComment: true,
      requireGap: 3000,
      thumbnailColumn: 10,
      showTranslation: false,
      // 目标语言标签:标签名按该语言显示(中/繁/英/日)
      tagTargetLang: '',
      // 标签多语言名称:{ '分类::标签': { default, 'zh-CN', 'zh-TW', ja, en } }
      tagNameLangs: {},
      // 标签关联:{ '分类::标签': { contains: ['分类2::标签2', ...] } }
      tagRelations: {},
      // 标签类别的显示顺序(设置 → 标签设置里拖动调整;影响设置页分组与详细信息里的标签分类顺序)
      tagCatOrder: [],
      // 类别本身的多语言名称:{ '分类': { 'zh-CN', 'zh-TW', ja, en } }
      tagCatNameLangs: {},
      theme: 'light e-hentai',
      widthLimit: undefined,
      directEnter: 'detail',
      language: 'default',
      folderTreeWidth: '',
      advancedSearch: true,
      autoCheckUpdates: false,
      customOptions: '',
      defaultExpandTree: true,
      hidePageNumber: false,
      skipDeleteConfirm: false,
      displayTitle: 'japaneseTitle',
      keepReadingProgress: true,
      // 标题翻译(AI):off / ollama(本地AI) / openai(在线API)
      titleTranslationMode: 'off',
      titleTranslationBaseUrl: '',
      titleTranslationModel: '',
      titleTranslationApiKey: '',
      // 本地/在线分开配置
      ollamaBaseUrl: 'http://127.0.0.1:11434',
      ollamaModel: 'qwen2.5:7b',
      openaiBaseUrl: 'https://api.deepseek.com/v1',
      openaiModel: 'deepseek-chat',
      openaiApiKey: '',
      // 应用名称(浏览器标签页)
      appName: 'EX漫画管理器(exhentai-manga-manager)',
      // 右键菜单项(每个菜单显示哪些项,缺省为全部显示)
      contextMenuOptions: {
        title: ['copyTitle', 'copyLink', 'copyTitleAndLink'],
        cover: ['getMetadata', 'resetMetadata', 'openFileLocation', 'moveFile', 'deleteFile', 'toggleHidden', 'copyTag', 'pasteTag', 'getMetadataFromLink'],
        image: ['copyImage', 'setCover', 'deleteImage'],
        comment: ['openLink']
      },
      // 卡片显示选项
      hideBookmarkButton: false,
      hidePageCount: false,
      hideReadCount: false,
      hideReadButton: false,
      hideNonTag: false,
      hideTitle: false,
      hideRating: false,
      // 填充封面(开关):开 = 封面铺满卡片、文字/按钮透明浮层;关 = 经典卡片布局
      fillCover: false,
      // 封面尺寸与卡片间距(px):宽/高独立;间距分上下/左右
      coverWidth: 220,
      coverHeight: 360,
      cardGapV: 6,
      cardGapH: 6,
      // 自定义主题
      themeCustomBg: '',
      themeCustomBgImage: '',
      themeCustomPrimary: '#409EFF',
      themeCustomFontSize: 14,
      themeCustomFontColor: '',
      themeCustomFontStyle: '',
      // 自定义网站图标
      customIconPath: '',
      // 工具栏元素(设置按钮始终保留;搜索框/搜索按钮/排序框/界面模式框也参与排序)
      toolbarButtons: ['searchInput', 'searchButton', 'folderTree', 'shuffle', 'manualScan', 'incrementalScan', 'batchMetadata', 'tagAnalysis', 'manageCollection', 'manageTag', 'viewerSwitch', 'switchLibrary', 'themeSwitch', 'fullscreen', 'sortSelect', 'uiMode'],
      // 用户显式关掉的工具栏元素(搜索框/搜索按钮/排序框/界面模式框)
      toolbarButtonsHidden: [],
      // 工具栏元素的完整排列顺序(含隐藏项;空 = 定义顺序)
      toolbarButtonOrder: [],
      // 扫描并发数(1~16,默认 4):按设备性能调;NAS 上开太高会拖慢磁盘/CPU,也影响阅读
      scanConcurrency: 4,
      // 封面生成并发(1~16,默认 4)
      coverConcurrency: 4,
      // 每页条数选项
      customPageSizes: '12,24,42,72,500,5000,1000000',
      // 惯性滚动力度:off / low / medium / high
      scrollInertiaLevel: 'medium',
      // 图片 AI 功能(阅读器右键菜单显示)
      enableImageUpscale: true,
      enableImageOcr: true,
      // 图片 AI 本地模型 API:超分(如 Real-ESRGAN 服务)/ 文字提取(OpenAI 兼容);留空用内置或标题翻译AI配置
      upscaleApiUrl: '',
      // 本地超分模型(Real-ESRGAN / waifu2x):在 设置 → 功能 → 本地模型 中下载后选用;
      // 留空则走「使用 API」或内置 Lanczos 缩放
      localUpscaleEngine: '',
      // 本地超分模型各自的参数(权重/倍数/降噪/分块/显卡…),UI 见 设置 → 功能 → 本地模型
      localUpscaleOptions: {
        realesrgan: { model: 'realesrgan-x4plus', scale: 4, tileSize: 0, gpuId: 0, tta: false },
        waifu2x: { model: 'models-cunet', scale: 2, noiseLevel: 0, tileSize: 0, gpuId: 0, tta: false },
      },
      // 本地模型下载源前缀(留空=GitHub 官方;国内可填镜像,如 https://ghproxy.net/) 
      localModelMirror: '',
      upscaleApiModel: '',
      upscaleApiKey: '',
      // 图片上色(独立 AI API)
      enableImageColorize: true,
      colorizeApiUrl: '',
      colorizeApiModel: '',
      colorizeApiKey: '',
      ocrApiKey: '',
      // 可命名保存多个 AI API 配置,各基础功能下拉选用
      aiApiProfiles: [],
      infoApiProfileId: '',
      upscaleApiProfileId: '',
      colorizeApiProfileId: '',
      ocrApiProfileId: '',
      imgTranslateApiProfileId: '',
      // 信息处理:单独指定模型 + 选择要处理的内容
      infoProcessApiProfileId: '',
      infoProcessTasks: ['tags', 'story', 'translate'],
      tagGenCategories: [],
      storyGenTypes: ['summary'],
      translateTargetLang: 'zh-CN',
      infoProcessSaveMode: 'same',
      translateSaveMode: 'folder',
      ocrSaveMode: 'folder',
      storyGenApiProfileId: '',
      tagGenApiProfileId: '',
      // 处理结果的保存位置:same=同一文件夹(另存)/ replace=替换原文件 / preview=仅预览
      upscaleSaveMode: 'same',
      // 本地超分倍数(2/3/4);配置了超分 API 时由 API 决定
      upscaleScale: 2,
      // 超分过滤:图片的宽和高都 ≥ 阈值时跳过超分(默认 1200×2000);阈值填 0 表示该方向不限制
      upscaleSkipHighRes: true,
      upscaleSkipWidth: 1200,
      upscaleSkipHeight: 2000,
      // 内置阅读器:浮层设置栏的弹出方式 / 阅读结束行为 / 自动超分放大
      viewerToolbarHover: true,
      viewerToolbarClick: true,
      viewerEndAction: 'none',
      viewerEndTip: true,
      autoUpscale: false,
      autoUpscaleRatio: 1.05,
      showFullscreenButton: true,
      colorizeSaveMode: 'same',
      ocrApiUrl: '',
      ocrApiModel: 'qwen2.5-vl:7b',
    }
    fs.writeFileSync(getSettingFilePath(), JSON.stringify((() => { const o = { ...setting }; for (const k of LIBRARY_CONFIG_KEYS) delete o[k]; return o })(), null, '  '), { encoding: 'utf-8' })
  }
  return setting
}

const prepareCollectionList = () => {
  let collectionList
  try {
    collectionList = JSON.parse(fs.readFileSync(path.join(STORE_PATH, 'collectionList.json'), { encoding: 'utf-8' }))
  } catch {
    collectionList = []
    fs.writeFileSync(path.join(STORE_PATH, 'collectionList.json'), JSON.stringify(collectionList, null, '  '), { encoding: 'utf-8' })
  }
  return collectionList
}

module.exports = {
  STORE_PATH,
  DEFAULT_DATA_PATH,
  isPortable,
  TEMP_PATH,
  COVER_PATH,
  VIEWER_PATH,
  prepareSetting,
  SETTING_FILE,
  SETTING_FILE_NAME,
  SETTING_PROFILE,
  getSettingFilePath,
  getActiveProfile,
  setActiveProfile,
  resolveSettingReadPath,
  settingFileNameOf,
  safeProfile,
  runWithProfile,
  LIBRARIES_FILE,
  readLibrariesFile,
  writeLibrariesFile,
  extractLibraryConfig,
  applyLibraryConfig,
  findLibrariesInSettingFiles,
  prepareCollectionList,
  preparePath,
  _mange_reader,
  setBootstrapDataPath,
  dataPathFallback,
}