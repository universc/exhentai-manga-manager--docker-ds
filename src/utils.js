function getWidth (el, type) {
  if (el === null) return null
  if (type === 'inner') // .innerWidth()
    return el.clientWidth
  else if (type === 'outer') // .outerWidth()
    return el.offsetWidth
  const s = window.getComputedStyle(el, null)
  if (type === 'width') // .width()
    return el.clientWidth - parseInt(s.getPropertyValue('padding-left'), 10) - parseInt(s.getPropertyValue('padding-right'), 10)
  else if (type === 'full') // .outerWidth(includeMargins = true)
    return el.offsetWidth + parseInt(s.getPropertyValue('margin-left'), 10) + parseInt(s.getPropertyValue('margin-right'), 10)
  return null
}

const acceleratorInfo = [
  {
    group: 'Global',
    accelerators: {
      'OpenSetting': 'Ctrl+E',
      'QuitApplication': 'Ctrl+Q',
      'ZoomIn': 'Ctrl++ / Ctrl+= / Ctrl+WheelUp',
      'ZoomOut': 'Ctrl+- / Ctrl+WheelDown',
      'ZoomReset': 'Ctrl+0',
      'FullScreen': 'F11',
      'Minimize': 'Ctrl+M',
      'Reload': 'Ctrl+R',
      'ShowAbout': 'F1',
      'ShowAccelerator': 'Shift+F1',
      'Escape': 'Escape / Backspace / MouseButton3',
      'RevertAction': 'MouseButton4',
    }
  },
  {
    group: 'Home',
    accelerators: {
      'PreviousPage': 'PageUp',
      'NextPage': 'PageDown',
      'FocusUp': 'ArrowUp',
      'FocusDown': 'ArrowDown',
      'FocusLeft': 'ArrowLeft',
      'FocusRight': 'ArrowRight',
      'OpenBook': 'Enter',
      'ManualScan': 'F5',
      'FocusSearch': 'Ctrl+L / F6',
      'ShuffleBook': 'Ctrl+S',
    }
  },
  {
    group: 'BookDetail',
    accelerators: {
      'PreviousBook': 'PageUp',
      'NextBook': 'PageDown',
      'NextRandomBook': 'Shift+PageDown',
      'OpenInnerViewer': 'Enter',
      'OpenExternalViewer': "'",
      'DeleteBook': 'Delete',
    }
  },
  {
    group: 'InnerViewer',
    accelerators: {
      'PreviousBook': 'PageUp',
      'NextBook': 'PageDown',
      'NextRandomBook': 'Shift+PageDown',
      'ScrollUp': 'Ctrl+ArrowUp / Ctrl+ArrowLeft',
      'ScrollDown': 'Ctrl+ArrowDown / Ctrl+ArrowRight',
      'FirstPage': 'Home',
      'LastPage': 'End',
      'InsertEmptyPage': '/',
      'SwitchThumbnail': '=',
      'PreviousPage': 'ArrowLeft / ArrowUp / WheelUp',
      'NextPage': 'ArrowRight / ArrowDown / WheelDown / Space',
      'Zoom': 'Ctrl+WheelUp / Ctrl+WheelDown',
    }
  }
]

// 阅读记录(历史):像 JHenTai 一样**把画廊快照一起存下来** ——
// 这样即使这本书已经不在当前库里(换了库、文件被删、甚至是在线画廊只取过一页),
// 历史里依然能看到它、还能点开读。
const insertLocalReadRecord = (bookId, book) => {
  if (!bookId) return
  const maxRecentRead = 100
  let recentRead = JSON.parse(localStorage.getItem('recentRead') || '[]')
  const recordMap = new Map(recentRead.map(record => [record.id, record]))
  recordMap.delete(bookId)
  const b = book || {}
  // EH 在线书对象没有 site 字段,只能靠 online 或 'eh:' 前缀推;绅士漫画两样都有。
  // 光有 online 布尔值不够:EH 与绅士漫画都是 online,读取端会互相串。
  const site = b.site === 'wnacg' ? 'wnacg'
    : (String(bookId).startsWith('wnacg') ? 'wnacg'
    : ((b.online || String(bookId).startsWith('eh:')) ? 'eh' : 'local'))
  recordMap.set(bookId, {
    id: bookId,
    site,
    read_time: Math.floor(Date.now() / 1000),
    snap: {
      title: b.title || '',
      title_jpn: b.title_jpn || '',
      title_cn: b.title_cn || '',
      coverPath: b.coverPath || '',
      pageCount: b.pageCount == null ? null : b.pageCount,
      filecount: b.pageCount == null ? null : b.pageCount,
      rating: b.rating || 0,
      category: b.category || '',
      tags: b.tags || {},
      url: b.url || '',
      online: !!b.online,
      site,
      type: b.type || '',
      filepath: b.filepath || ''
    }
  })
  recentRead = Array.from(recordMap.values())
  if (recentRead.length > maxRecentRead) {
    recentRead = recentRead.slice(-maxRecentRead) // Keep last 100
  }
  localStorage.setItem('recentRead', JSON.stringify(recentRead))
}

// 记录属于哪个站点(C-02)。1.19.6 及以前的旧记录没有 site 字段,
// 读时按 id 前缀兜底推导即可 —— 历史是用户的阅读轨迹,不做批量重写。
const readRecordSite = (rec) => {
  if (!rec) return 'local'
  const id = String(rec.id || '')
  return rec.site || (rec.snap && rec.snap.site) ||
    (id.startsWith('eh:') ? 'eh' : (id.startsWith('wnacg') ? 'wnacg' : 'local'))
}

// 历史记录(新的在前),带快照与阅读时间
const fetchRecentReadRecords = () => {
  try {
    const list = JSON.parse(localStorage.getItem('recentRead') || '[]')
    return Array.isArray(list) ? list.slice().reverse() : []
  } catch (e) {
    return []
  }
}

// 从历史里移除一条 / 清空历史
const removeReadRecord = (id) => {
  const list = JSON.parse(localStorage.getItem('recentRead') || '[]')
  const next = list.filter(r => r && r.id !== id)
  localStorage.setItem('recentRead', JSON.stringify(next))
  return next.length
}
// 不传 site = 清空全部(保持老调用点的语义);传 'local'|'eh'|'wnacg' = 只清该站点
// recentRead 被人为改坏时不能让「清空历史」直接抛异常:解析失败就整份写空
const clearReadRecords = (site) => {
  if (!site) {
    localStorage.setItem('recentRead', JSON.stringify([]))
    return
  }
  let list = []
  try {
    const raw = JSON.parse(localStorage.getItem('recentRead') || '[]')
    list = Array.isArray(raw) ? raw : []
  } catch (e) { list = [] }
  localStorage.setItem('recentRead', JSON.stringify(list.filter(r => readRecordSite(r) !== site)))
}

const fetchRecentReads = () => {
  const readHist = JSON.parse(localStorage.getItem('recentRead') || '[]')
  return readHist.map(record => record.id).reverse()
}

// ---------- 右键菜单项定义 ----------
// 每个右键菜单(菜单id)包含一组可开关的菜单项(项id)。
// 用户可在 设置 → 右键菜单 中勾选要显示的项,保存在 setting.contextMenuOptions。
const contextMenuDefinitions = {
  title: ['copyTitle', 'copyLink', 'copyTitleAndLink', 'translateTitle'],
  cover: ['getMetadata', 'regenerateCover', 'resetMetadata', 'openFileLocation', 'moveFile', 'deleteFile', 'toggleHidden', 'copyTag', 'pasteTag', 'getMetadataFromLink', 'translateBook', 'upscaleBook', 'restoreBookBak', 'deleteBookBak', 'colorizeBook'],
  image: ['copyImage', 'setCover', 'deleteImage', 'renameImage', 'upscaleImage', 'restoreImageBak', 'ocrImage', 'translateImage', 'colorizeImage', 'imageProperties'],
  comment: ['openLink'],
}

// 默认:全部显示
const defaultContextMenuOptions = () => {
  const result = {}
  for (const [menu, items] of Object.entries(contextMenuDefinitions)) {
    result[menu] = [...items]
  }
  return result
}

// 本版本新增的右键菜单项:旧配置里没有它们,用户也没机会取消过 → 默认显示。
// 用户一旦在设置里显式取消,就写进独立的「已取消」标记,之后不再自动恢复。
// (不能用「已知项」记录判断:那个记录在上一版运行时就已经把新项写进去了,会导致兜底永远失效)
const CONTEXT_MENU_NEW_ITEMS = ['restoreImageBak', 'restoreBookBak']
const CONTEXT_MENU_DISABLED_KEY = 'emmContextMenuDisabledNew'
const readDisabledNewItems = () => {
  try {
    const raw = localStorage.getItem(CONTEXT_MENU_DISABLED_KEY)
    return raw ? new Set(JSON.parse(raw)) : new Set()
  } catch (e) {
    return new Set()
  }
}
// 用户在设置里取消 / 恢复某个新增项时调用
const markContextMenuItemDisabled = (itemId, disabled) => {
  if (!CONTEXT_MENU_NEW_ITEMS.includes(itemId)) return
  try {
    const set = readDisabledNewItems()
    if (disabled) set.add(itemId)
    else set.delete(itemId)
    localStorage.setItem(CONTEXT_MENU_DISABLED_KEY, JSON.stringify([...set]))
  } catch (e) { /* 隐私模式下写不了也不影响 */ }
}
// 判断某个右键菜单项是否启用(未配置过则默认启用)
const isContextMenuItemEnabled = (setting, menuId, itemId) => {
  const options = setting?.contextMenuOptions
  if (!options || !options[menuId]) return true
  if (options[menuId].includes(itemId)) return true
  if (CONTEXT_MENU_NEW_ITEMS.includes(itemId) && !readDisabledNewItems().has(itemId)) return true
  return false
}

// 按用户在「设置 → 高级 → 右键菜单」里拖动的顺序排列菜单项。
// contextMenuOptions[menuId] 既是「勾选了哪些」也是「顺序」;没有配置过就保持定义顺序。
const sortContextMenuItems = (setting, menuId, items) => {
  // 优先用「完整顺序」(隐藏项也留在原位),老配置回退到「已启用列表」的顺序
  const order = setting?.contextMenuOrder?.[menuId] || setting?.contextMenuOptions?.[menuId]
  if (!Array.isArray(order) || !order.length) return items
  const rank = new Map(order.map((id, index) => [id, index]))
  return [...items].sort((a, b) => {
    const ra = rank.has(a.id) ? rank.get(a.id) : Number.MAX_SAFE_INTEGER
    const rb = rank.has(b.id) ? rank.get(b.id) : Number.MAX_SAFE_INTEGER
    return ra - rb
  })
}

// 右键菜单项「版本迁移」合并 —— 只并入本版本真正新增的项,绝不动用户取消的勾选。
// 历史 bug:之前用 [...new Set([...saved, ...items])] 无条件把定义里的全部项并回去,
// 结果用户取消勾选的菜单项每次打开软件都被"恢复默认全选"(App.vue 启动时还会把这份全选结果写回服务器)。
// 判定依据:localStorage 记录的「上次界面定义过的项 id」。
//   - 无记录(首次运行 / 清了浏览器数据):完全信任已保存值,不做任何并入;
//   - 有记录:只并入 (当前定义 − 上次定义) 的差集;
//   - 某分组从未保存过(undefined):用默认全量。
// 记录跟随「界面版本」,桌面客户端与网页版各自独立、互不干扰。
const CONTEXT_MENU_KNOWN_KEY = 'emmContextMenuKnown'
const mergeContextMenuOptions = (options) => {
  const result = { ...(options || {}) }
  let changed = false
  let known = null
  try {
    const raw = localStorage.getItem(CONTEXT_MENU_KNOWN_KEY)
    if (raw) known = new Set(JSON.parse(raw))
  } catch (e) {
    known = null
  }
  const currentIds = []
  for (const [menu, items] of Object.entries(contextMenuDefinitions)) {
    for (const id of items) currentIds.push(id)
    const saved = Array.isArray(result[menu]) ? result[menu] : null
    if (saved === null) {
      result[menu] = [...items]
      changed = true
      continue
    }
    if (known) {
      const brandNew = items.filter(id => !known.has(id))
      if (brandNew.length) {
        result[menu] = [...new Set([...saved, ...brandNew])]
        changed = true
      }
    }
  }
  try {
    localStorage.setItem(CONTEXT_MENU_KNOWN_KEY, JSON.stringify(currentIds))
  } catch (e) { /* 忽略:隐私模式下写不了 localStorage 也不影响使用 */ }
  return { options: result, changed }
}

// ---------- 封面懒加载 ----------
// 封面缺失(空路径)或加载失败时,请求主进程按需生成封面(以漫画名命名)并更新路径。
// 网页版(Docker)经 web-ipc 桥转发,返回的 coverPath 会被改写为 /api/file?path=...。
// 同一个 book.id 的并发请求合并成一个(同一份 Promise):书架重排/滚动会让同一张卡片
// 的 watch 与 onerror 短时间内各触发一次,不去重就会对同一本重复解压压缩包。
const coverInFlight = new Map()
// 失败重试节奏:第 1 次 1.5s 后、第 2 次 5s 后再试,并且都带 verify(让主进程解码校验,
// 好把「文件非空但已损坏」的封面删掉重生成)。
const COVER_RETRY_DELAYS = [1500, 5000]
const ensureBookCover = (book) => {
  // ★ 不再因 book._coverFailed 直接 return:
  //   那个标记只是「上一次没成功」,而大书库里绝大多数书当时只是**还没轮到生成**。
  //   永久短路会让这些书永远长不出封面(界面一直显示「加载失败」),用户实测就是这个。
  //   重复解压由下面的 coverInFlight 合并 + 主进程 coverJobs 去重 + 卡片层的重试上限兜住。
  if (!book || !book.id) return Promise.resolve()
  const auth = window.__AUTH__ || {}
  if (auth.enabled && auth.role === 'viewer') return Promise.resolve()
  const running = coverInFlight.get(book.id)
  if (running) return running
  const job = (async () => {
    for (let attempt = 0; attempt <= COVER_RETRY_DELAYS.length; attempt++) {
      if (attempt > 0) await new Promise(resolve => setTimeout(resolve, COVER_RETRY_DELAYS[attempt - 1]))
      try {
        const res = await ipcRenderer.invoke('ensure-book-cover', book.id, attempt > 0 ? { verify: true } : {})
        if (res && res.coverPath) {
          book.coverPath = res.coverPath
          // 同名文件重建后浏览器可能仍用旧缓存:换个 nonce 强制重新请求(BookCard 的 coverSrc 会用)
          book._coverNonce = Date.now()
          book._coverFailed = false
          return res.coverPath
        }
      } catch (e) {
        // 主进程报错(解压失败/文件被占用)按失败处理,继续下一轮重试
      }
      book._coverRetry = (book._coverRetry || 0) + 1
    }
    book._coverFailed = true
    return undefined
  })()
  coverInFlight.set(book.id, job)
  job.finally(() => {
    // 只清自己这一份:期间可能有新的请求把 map 覆盖成新的 Promise
    if (coverInFlight.get(book.id) === job) coverInFlight.delete(book.id)
  }).catch(() => {})
  return job
}

// 封面重生成仍失败时调用:这个 coverPath 已经确定是坏的(404/损坏),
// 清掉才能让界面回落到「首字占位块」,否则 <img> 一直挂着加载不出的地址,卡片是一块空白。
// 在线画廊没有「本地封面生成」这回事,不动它。
const clearBookCover = (book) => {
  if (book && !book.online) book.coverPath = ''
}

// 封面反复加载不出来:打「本会话放弃」标记 + 清掉坏地址,让书架卡片 / 详情页
// 统一回落到首字占位块,而不是留一个转不完的圈或一张破图。
// 用户右键「重新生成封面」成功时由 retryBookCover 清掉标记。
const giveUpBookCover = (book) => {
  if (!book) return
  book._coverLoadGivenUp = true
  clearBookCover(book)
}
const retryBookCover = (book) => {
  if (!book) return
  book._coverLoadGivenUp = false
  book._coverFailed = false
}

// ---------- 本地路径 → 浏览器可访问地址 ----------
// ★ 必须逐段做百分号编码,不能直接拼 `file:///` + 路径:
//   · 文件名里有 `#`(如「… (COMIC X-EROS #50).webp」)→ 浏览器把 # 之后当成锚点,
//     真正的请求地址被截断到 # 之前 → 文件不存在 → <img> 永远 onerror;
//   · 文件名里有 `%`(如「… Goukon %7C …」)→ 被当成百分号转义解码成别的字符 → 同样 404。
//   表现就是「封面文件明明在(几十 KB),却一直加载不出来 / 一直转圈」。
//   ⚠ 不能用 encodeURI(它不动 #),也不能整串 encodeURIComponent(盘符冒号会被编成 %3A)。
const toFileUrl = (p) => {
  const s = String(p || '').replace(/\\/g, '/')
  if (!s) return ''
  if (/^(https?:|data:|blob:|file:)/i.test(s)) return s
  // UNC(\\server\share\x.webp)→ file://server/share/x.webp
  if (s.startsWith('//')) {
    return 'file://' + s.slice(2).split('/').map(encodeURIComponent).join('/')
  }
  const drive = /^([A-Za-z]):(?=\/|$)/.exec(s)
  const head = drive ? drive[1] + ':' : ''
  const rest = drive ? s.slice(2) : s
  const body = rest.split('/').map(encodeURIComponent).join('/')
  // 有盘符:C:/x → file:///C:/x ;无盘符(容器/Linux):/data/x → file:///data/x
  return 'file://' + (head ? '/' + head : '') + body
}

// 图片(封面 / 主题背景 / 图标)地址:网页版走 /api/file,桌面版走编码后的 file://
const bookImgSrc = (p) => {
  if (!p) return ''
  const s = String(p)
  // ★ 任何 `scheme://` 地址都原样返回 —— 包括自定义协议 emm-eh://。
  //   以前只认 https/file/data/blob,EH 在线封面(emm-eh://img/?u=…)会被下面的
  //   toFileUrl 拼成 file:///emm-eh:/img/%3Fu%3D…, Chromium 必然 404,
  //   于是「在线画廊一进来,所有封面都写着加载失败」。这是那个 bug 的根因。
  //   盘符 C:/… 只有一个斜杠,不会误匹配。
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return s
  if (/^(data|blob):/i.test(s)) return s
  if (typeof window !== 'undefined' && window.__WEB_MODE__) {
    // 主进程已经把 coverPath 改写成 /api/file?path=...:别再包一层
    if (s.startsWith('/api/')) return s
    return '/api/file?path=' + encodeURIComponent(s)
  }
  return toFileUrl(s)
}

// ---------- 自定义主题 / 图标 ----------
// 本地路径 → 浏览器可访问 URL(别名,统一走 bookImgSrc 的编码规则)
const toAssetUrl = (path) => bookImgSrc(path)

// 字体样式映射
// 分四组:① 开源/免费商用中文字体 ② 开源日文字体 ③ 各系统通用的西文字体(web-safe,引用本机已装字体)
// ④ 通用字体族。微软雅黑、宋体、黑体、苹方、冬青黑体、华文系列等**商业授权中文字体**一律不列。
// 未安装的字体由后面的 sans-serif / serif / monospace 兜底。
const customFontStyles = [
  { value: '', labelKey: 'm.fontStyleDefault' },
  // ① 开源 / 免费商用(中文)
  { value: 'Source Han Sans SC, Noto Sans SC, 思源黑体, sans-serif', labelKey: 'm.fontStyleNoto' },
  { value: 'Source Han Serif SC, Noto Serif SC, 思源宋体, serif', labelKey: 'm.fontStyleNotoSerif' },
  { value: 'LXGW WenKai, LXGW WenKai Screen, 霞鹜文楷, serif', labelKey: 'm.fontStyleLXGW' },
  { value: 'Sarasa Gothic SC, 更纱黑体, sans-serif', labelKey: 'm.fontStyleSarasa' },
  { value: 'Alibaba PuHuiTi, 阿里巴巴普惠体, sans-serif', labelKey: 'm.fontStyleAlibaba' },
  { value: 'HarmonyOS Sans SC, HarmonyOS Sans, 鸿蒙字体, sans-serif', labelKey: 'm.fontStyleHarmonyOS' },
  { value: 'MiSans, 小米兰亭 Pro, sans-serif', labelKey: 'm.fontStyleMiSans' },
  { value: 'OPPO Sans, OPPO Sans SC, sans-serif', labelKey: 'm.fontStyleOPPO' },
  { value: 'Smiley Sans, 得意黑, sans-serif', labelKey: 'm.fontStyleSmiley' },
  // ② 日文(思源日文版为开源;Meiryo / Yu Gothic 是 Windows 自带日文字体)
  { value: 'Noto Sans JP, 思源黑体 JP, sans-serif', labelKey: 'm.fontStyleNotoSansJP' },
  { value: 'Noto Serif JP, 思源宋体 JP, serif', labelKey: 'm.fontStyleNotoSerifJP' },
  { value: 'Meiryo, メイリオ, sans-serif', labelKey: 'm.fontStyleMeiryo' },
  { value: 'Yu Gothic, 游ゴシック, sans-serif', labelKey: 'm.fontStyleYuGothic' },
  // ③ 通用西文字体(Windows / macOS 都自带,无需下载)
  { value: 'Arial, Helvetica, sans-serif', labelKey: 'm.fontStyleArial' },
  { value: 'Verdana, Geneva, sans-serif', labelKey: 'm.fontStyleVerdana' },
  { value: 'Tahoma, Geneva, sans-serif', labelKey: 'm.fontStyleTahoma' },
  { value: 'Trebuchet MS, sans-serif', labelKey: 'm.fontStyleTrebuchet' },
  { value: 'Georgia, serif', labelKey: 'm.fontStyleGeorgia' },
  { value: 'Times New Roman, Times, serif', labelKey: 'm.fontStyleTimes' },
  { value: 'Courier New, monospace', labelKey: 'm.fontStyleCourier' },
  // ④ 通用字体族(由系统映射到本机默认字体)
  { value: 'sans-serif', labelKey: 'm.fontStyleSans' },
  { value: 'serif', labelKey: 'm.fontStyleSerif' },
  { value: 'ui-monospace, monospace', labelKey: 'm.fontStyleMono' },
]

// 取颜色的 alpha(支持 #rgb / #rrggbb / #rgba / #rrggbbaa / rgb() / rgba() / hsl() / hsla())
const colorAlpha = (color) => {
  const c = String(color == null ? '' : color).trim()
  let m = c.match(/^rgba?\(([^)]+)\)$/i) || c.match(/^hsla?\(([^)]+)\)$/i)
  if (m) {
    const parts = m[1].split(',')
    return parts.length === 4 ? Number(parts[3]) : 1
  }
  m = c.match(/^#([0-9a-fA-F]{8})$/)
  if (m) return parseInt(m[1].slice(6, 8), 16) / 255
  m = c.match(/^#([0-9a-fA-F]{4})$/)
  if (m) return parseInt(m[1].slice(3, 4), 16) / 15
  return 1
}

// 应用自定义主题(背景色/背景图/字号/字色/字体/主色调,颜色支持调透明度)
const applyCustomTheme = (setting) => {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  const s = setting || {}
  const bg = s.themeCustomBg || ''
  root.style.setProperty('--emm-custom-bg', bg)
  // 背景色带透明度时,让弹层/卡片也用同一个半透明色 —— 否则弹层仍是不透明背景,看不出透明效果
  const translucent = colorAlpha(bg) < 0.999
  root.style.setProperty('--emm-custom-panel-bg', translucent ? bg : '')
  // 卡片框内颜色 / 按钮框内颜色:单独设置优先;没设时若背景是半透明,就跟着背景色走
  root.style.setProperty('--emm-custom-card-bg', s.themeCustomCardBg || (translucent ? bg : ''))
  root.style.setProperty('--emm-custom-button-bg', s.themeCustomButtonBg || (translucent ? bg : ''))
  const bgImage = toAssetUrl(s.themeCustomBgImage)
  root.style.setProperty('--emm-custom-bg-image', bgImage ? `url("${bgImage}")` : '')
  const fontSize = Number(s.themeCustomFontSize)
  root.style.setProperty('--emm-custom-font-size', Number.isFinite(fontSize) && fontSize > 0 ? fontSize + 'px' : '')
  root.style.setProperty('--emm-custom-font-color', s.themeCustomFontColor || '')
  root.style.setProperty('--emm-custom-font-family', s.themeCustomFontStyle || '')
  // 经典文字效果:加粗 / 倾斜 / 下划线
  // 字重:优先用「粗细」下拉;兼容旧配置里的「加粗」开关
  const weight = s.themeCustomFontWeight ? String(s.themeCustomFontWeight) : (s.themeCustomFontBold ? '700' : '')
  root.style.setProperty('--emm-custom-font-weight', weight)
  root.style.setProperty('--emm-custom-font-italic', s.themeCustomFontItalic ? 'italic' : '')
  root.style.setProperty('--emm-custom-font-decoration', s.themeCustomFontUnderline ? 'underline' : '')
  // 主色调(ELEMENT PLUS 变量)
  const primary = s.themeCustomPrimary || '#409EFF'
  root.style.setProperty('--el-color-primary', primary)
  root.style.setProperty('--el-color-primary-light-3', `color-mix(in srgb, ${primary} 70%, white)`)
  root.style.setProperty('--el-color-primary-light-5', `color-mix(in srgb, ${primary} 50%, white)`)
  root.style.setProperty('--el-color-primary-light-7', `color-mix(in srgb, ${primary} 30%, white)`)
  root.style.setProperty('--el-color-primary-light-8', `color-mix(in srgb, ${primary} 20%, white)`)
  root.style.setProperty('--el-color-primary-light-9', `color-mix(in srgb, ${primary} 10%, white)`)
  root.style.setProperty('--el-color-primary-dark-2', `color-mix(in srgb, ${primary} 80%, black)`)
}

// 自定义主题的变量是直接写在 <html> 内联样式上的,内联优先级高于主题类 ——
// 从「自定义」切到别的主题时必须逐个清掉,否则主色调 / 字号 / 字体颜色会一直赖着不走
const CUSTOM_THEME_VARS = [
  '--emm-custom-bg', '--emm-custom-panel-bg', '--emm-custom-card-bg', '--emm-custom-button-bg', '--emm-custom-bg-image',
  '--emm-custom-font-size', '--emm-custom-font-color', '--emm-custom-font-family',
  '--emm-custom-font-weight', '--emm-custom-font-italic', '--emm-custom-font-decoration',
  '--el-color-primary', '--el-color-primary-light-3', '--el-color-primary-light-5',
  '--el-color-primary-light-7', '--el-color-primary-light-8', '--el-color-primary-light-9',
  '--el-color-primary-dark-2',
]
const clearCustomTheme = () => {
  if (typeof document === 'undefined') return
  const style = document.documentElement.style
  for (const name of CUSTOM_THEME_VARS) style.removeProperty(name)
}

// 自动主题用到的 CSS 变量(切换时统一清理)
const AUTO_THEME_VARS = [
  '--emm-auto-primary', '--emm-auto-primary-dark', '--emm-auto-card-bg', '--emm-auto-card-border',
  '--emm-auto-button-bg', '--emm-auto-button-text', '--emm-auto-bg-image',
]

// 像素风格:独立于主题的附加外观(方角硬边 + 关掉圆角/阴影/过渡 + 图片像素化 + 像素字体)
// 只是个 class,具体覆盖规则在 App.vue 的 html.theme-pixel 里
const applyPixelTheme = (setting) => {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.classList.toggle('theme-pixel', !!setting?.pixelTheme)
  // 自带的开源像素字体(方舟像素 Ark Pixel 12px,OFL-1.1):简体/繁体是两个字体族,
  // 按界面语言切换,这样不依赖用户本机是否装了像素字体
  const hant = String(setting?.language || '') === 'zh-TW'
  root.style.setProperty('--emm-pixel-font', hant ? "'EmmPixelHant', 'EmmPixel'" : "'EmmPixel', 'EmmPixelHant'")
  // 自动主题:按当前显示的漫画封面取色,改卡片框/按钮/按钮内颜色/主色调(颜色由 App.vue 写进变量)
  // 只有「像素风格开着 + 清晰度 > 0」时才隐藏未处理的封面(清晰度 0 = 不做像素化,封面要正常显示)
  const coverLevel = Number(setting?.pixelCoverLevel)
  root.classList.toggle('theme-pixel-covers', !!setting?.pixelTheme && Number.isFinite(coverLevel) && coverLevel > 0)
  const autoOn = !!setting?.pixelTheme && setting?.autoTheme !== false
  root.classList.toggle('theme-auto', autoOn)
  if (!autoOn) {
    for (const name of AUTO_THEME_VARS) root.style.removeProperty(name)
    root.classList.remove('theme-auto-bg')
  }
}

// 应用自定义网站图标(浏览器标签页)
const applyFavicon = (setting) => {
  if (typeof document === 'undefined') return
  let link = document.querySelector('link[rel="icon"]')
  if (!link) {
    link = document.createElement('link')
    link.rel = 'icon'
    document.head.appendChild(link)
  }
  const path = setting?.customIconPath
  link.href = path ? toAssetUrl(path) : '/icon.png'
}

// 应用自定义应用名称(浏览器标签页标题)
const DEFAULT_APP_NAME = 'EX漫画管理器(exhentai-manga-manager)'
const applyAppName = (setting) => {
  if (typeof window === 'undefined') return
  const name = setting?.appName || DEFAULT_APP_NAME
  window.__APP_NAME__ = name
  if (document.title && document.title.includes('|')) {
    // 保留当前书名部分
    const current = document.title.split('|').pop().trim()
    document.title = current ? `${name} | ${current}` : name
  } else {
    document.title = name
  }
}

// 应用封面尺寸与卡片间距(通过 CSS 变量)
// coverWidth/coverHeight:封面(卡片)宽/高;经典布局高度自动,coverHeight 仅"填充封面"生效
// cardGapV/cardGapH:卡片间距(上下)/(左右);旧 cardGap 单值自动兼容
const applyCoverStyle = (setting) => {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  const s = setting || {}
  // 三号样式(条状)优先级最高,其次二号,最后一号。三者互斥(设置里三选一保证)。
  const style3 = !!s.cardStyle3
  // 二号样式:主界面换成「封面+标题」密集网格,尺寸取第二套(style2*)。
  //   ── 二号样式的界面缩放用 --emm-card-zoom(整张卡片 zoom),不动全局 Electron zoom
  const style2 = !style3 && !!s.cardStyle2
  // 各样式的「界面缩放」:按比例放大宽/高/间距(连同标题字号),
  //   不用 CSS zoom —— Chromium 这一版 zoom 不影响 flex 布局占位,卡片会互相压住。
  // 三号专属的 zoom 走 --style3-zoom(只给条状模板消费),不碰全局 --emm-card-zoom —— 否则会连累一号/二号/合集一号的标题字号。
  const zoom = style3
    ? Math.max(50, Math.min(300, Number(s.style3UiZoom) || 100)) / 100
    : (style2 ? Math.max(50, Math.min(300, Number(s.style2UiZoom) || 100)) / 100 : 1)
  const baseSize = style2
    ? (Number(s.style2CoverWidth) > 0 ? Number(s.style2CoverWidth) : 140)
    : (Number(s.coverWidth) > 0 ? Number(s.coverWidth) : 220)
  const baseHeight = style2
    ? (Number(s.style2CoverHeight) > 0 ? Number(s.style2CoverHeight) : 220)
    : (Number(s.coverHeight) > 0 ? Number(s.coverHeight) : 360)
  const size = Math.round(baseSize * zoom)
  const height = Math.round(baseHeight * zoom)
  const oldGap = Number(s.cardGap) >= 0 ? Number(s.cardGap) : 6
  const baseGapV = style2
    ? (Number(s.style2CardGapV) >= 0 ? Number(s.style2CardGapV) : 6)
    : (Number(s.cardGapV) >= 0 ? Number(s.cardGapV) : oldGap)
  const baseGapH = style2
    ? (Number(s.style2CardGapH) >= 0 ? Number(s.style2CardGapH) : 8)
    : (Number(s.cardGapH) >= 0 ? Number(s.cardGapH) : oldGap)
  const gapV = Math.round(baseGapV * zoom)
  const gapH = Math.round(baseGapH * zoom)
  root.style.setProperty('--emm-cover-size', size + 'px')
  // ★ 尺寸设置必须**始终**生效:以前只有「不等于默认值」才写变量,默认 220/360 时
  //   手机/平板布局会用「按屏宽自适应列宽」顶掉设置 —— 窗口一窄卡片就缩水(用户截图)。
  root.style.setProperty('--emm-card-width', size + 'px')
  root.style.setProperty('--emm-card-height', height + 'px')
  // 二号样式没有底部按钮行,标题只占一行多;普通经典布局的固定区域约 84px
  root.style.setProperty('--emm-cover-height', Math.max(60, height - Math.round((style2 ? 34 : 84) * zoom)) + 'px')
  root.style.setProperty('--emm-card-gap-v', gapV + 'px')
  root.style.setProperty('--emm-card-gap-h', gapH + 'px')
  // 兼容旧引用
  root.style.setProperty('--emm-card-gap', gapV + 'px')
  // 只给标题字号用(布局尺寸已经按 zoom 放大)。三号不写这里 —— 它有独立的 --style3-zoom,
  // 避免全局改缩放时连累一号卡片/合集一号卡片的字号。
  if (!style3) root.style.setProperty('--emm-card-zoom', String(zoom))

  // ---------- 三号样式(条状)变量 ----------
  // 公式与 BookCard.vue / 预览页共用同一套,任何改动三处必须同步:
  //   行高 = round(行高 × zoom)
  //   内高 = (行高 − 12) × zoom        // 12 = padding 6×2(内容盒,不是行盒)
  //   封面宽 w = floor(min(上限 × zoom, 内高 × 0.75))
  //   封面高 h = w / 0.75              // 宽定高反推,恒等 3:4
  //   间距V = max(round(gapV × zoom), 4)、间距H = round(gapH × zoom)
  if (style3) {
    const rowBase = Number(s.style3RowHeight) > 0 ? Number(s.style3RowHeight) : 96
    const coverMax = Number(s.style3CoverWidth) > 0 ? Number(s.style3CoverWidth) : 64
    const gapVBase = Number(s.style3GapV) >= 0 ? Number(s.style3GapV) : 8
    const gapHBase = Number(s.style3GapH) >= 0 ? Number(s.style3GapH) : 8
    // 渲染行高直接 = round(设置值 × zoom),不设 64 下限 —— 否则缩放 50% 时行高被钉在 64,缩放失效。
    // 64 是「设置输入」的下限(Setting.vue min),不是渲染值下限;触控底线由内高 26≥24 保证。
    const rowH = Math.round(rowBase * zoom)
    const innerH = (rowBase - 12) * zoom
    const coverW = Math.max(24, Math.floor(Math.min(coverMax * zoom, innerH * 0.75)))
    const coverH = coverW / 0.75
    // 间距不再设 4px 下限:用户要求「取消间距限制」,填 0 就是 0。
    const gapV = Math.round(gapVBase * zoom)
    const gapH = Math.round(gapHBase * zoom)
    // 「左右长度」= 网格列宽:不乘 zoom —— 缩放只放大卡片内容(行高/字号),
    // 列宽跟着缩放会让「一行几张」来回跳,用户调宽度时也会被缩放二次放大。
    const cardW = Number(s.style3CardWidth) >= 120 ? Math.round(Number(s.style3CardWidth)) : 320
    root.style.setProperty('--style3-row-h', rowH + 'px')
    root.style.setProperty('--style3-cover-w', coverW + 'px')
    root.style.setProperty('--style3-cover-h', coverH + 'px')
    root.style.setProperty('--style3-gap-v', gapV + 'px')
    root.style.setProperty('--style3-gap-h', gapH + 'px')
    root.style.setProperty('--style3-card-w', cardW + 'px')
    // 只给三号模板的字号用(标题13 / 元信息11 / chip18 都乘这一个值)
    root.style.setProperty('--style3-zoom', String(zoom))
  }
  // 切换回一/二号时,清掉三号遗留变量,避免热重载/迁移等瞬时不一致路径下被误读。
  // 合集抽屉的三号变量写在容器上(collectionCardStyleVars),不受这里影响。
  if (!style3) {
    ;['--style3-row-h', '--style3-cover-w', '--style3-cover-h', '--style3-gap-v', '--style3-gap-h', '--style3-card-w', '--style3-zoom']
      .forEach(k => root.style.removeProperty(k))
  }
}

// ---------- 工具栏按钮 ----------
// 可自定义的界面元素:顺序即默认排列顺序(设置按钮始终保留,不在此列)。
// searchInput / searchButton / sortSelect / uiMode 是后来加入排序的固定元素,
// 老配置里没有它们,由 ensureToolbarButtons() 兜底补上(只有用户显式取消后才不再出现)
const toolbarButtonDefinitions = [
  { id: 'folderTree', labelKey: 'm.folderTree' },
  { id: 'searchInput', labelKey: 'm.toolbarSearchInput' },
  { id: 'searchButton', labelKey: 'm.toolbarSearchButton' },
  { id: 'shuffle', labelKey: 'm.shuffle' },
  { id: 'incrementalScan', labelKey: 'm.incrementalScan' },
  { id: 'manualScan', labelKey: 'm.manualScan' },
  { id: 'batchMetadata', labelKey: 'm.batchGetMetadata' },
  { id: 'tagAnalysis', labelKey: 'm.tagAnalysis' },
  // 「管理」(合集 + 标签合并成一个界面):原来是 manageCollection / manageTag 两个按钮,
  // 两个面板长得几乎一样却要来回切,现在只剩一个入口
  { id: 'manage', labelKey: 'm.manage' },
  { id: 'viewerSwitch', labelKey: 'm.viewerSwitch' },
  // 切换当前漫画库(多库):工具栏下拉,列出所有库
  { id: 'switchLibrary', labelKey: 'm.switchLibrary' },
  { id: 'themeSwitch', labelKey: 'm.themeSwitch' },
  { id: 'fullscreen', labelKey: 'm.fullscreenButton' },
  { id: 'sortSelect', labelKey: 'm.toolbarSortSelect' },
  // 筛选按钮(漏斗):点开即 排序/筛选 框里的筛选条件;可在 高级 → 工具栏按钮 里隐藏
  { id: 'filter', labelKey: 'm.filterButton' },
  // 下载记录:右侧滑出下载列表(EH在线 的整本/单页下载都记在这里)
  { id: 'downloads', labelKey: 'm.downloads' },
  // 侧边详细信息:与下载记录同款右栏,内容照 JHenTai 的详情页(封面/标题/评分/标签/操作)
  { id: 'detailPanel', labelKey: 'm.sideDetail' },
  // 设置按钮:可以拖动排序,但不能隐藏(常驻)
  { id: 'setting', labelKey: 'm.setting' },
  { id: 'uiMode', labelKey: 'm.toolbarUiMode' },
]
const defaultToolbarButtons = () => toolbarButtonDefinitions.map(b => b.id)

// 后来新增、老配置里不存在的工具栏元素:升级后默认仍然显示,只有用户显式关掉才隐藏
// 「显式关掉」记在设置项 toolbarButtonsHidden 里(不是只看 toolbarButtons 缺不缺 ——
// 老配置本来就缺这几项,分不清「没有」和「被关掉」)
// ⚠ 'manage' 必须放进这里:老用户配置里只有 manageCollection / manageTag,没有 manage,
//   不列进来就会出现「升级后管理按钮消失」。
const TOOLBAR_NEW_ITEMS = ['searchInput', 'searchButton', 'sortSelect', 'uiMode', 'switchLibrary', 'filter', 'downloads', 'detailPanel', 'manage']
// 常驻元素:能拖动排序,但永远显示(设置列表里点击不生效)
const TOOLBAR_ALWAYS_ITEMS = ['setting']
// 补齐老配置里缺失的新元素;返回值只决定「显示与否」,排列顺序另由 toolbarButtonOrder 决定
const ensureToolbarButtons = (list, hidden) => {
  // list 缺失(旧配置没这个键)才用默认全开;空数组 = 用户把按钮全关了,尊重
  if (!Array.isArray(list)) return defaultToolbarButtons()
  const off = Array.isArray(hidden) ? hidden : []
  const out = list.filter(id => toolbarButtonDefinitions.some(b => b.id === id))
  for (const b of toolbarButtonDefinitions) {
    if (!out.includes(b.id) && TOOLBAR_NEW_ITEMS.includes(b.id) && !off.includes(b.id)) out.push(b.id)
  }
  return out
}

// 把「定义里有、用户顺序里还没有」的元素,插到它定义顺序里前一个元素之后(而不是一律丢到末尾)。
// 这样老配置升级后,新增按钮会出现在它本该在的位置 —— 例如「切换库(switchLibrary)」会紧跟在
// 「切换阅读器(viewerSwitch)」后面。没有前驱可用时放到最前面。
const insertMissingToolbarItems = (order, definitions = toolbarButtonDefinitions) => {
  const defIds = definitions.map(b => b.id)
  const out = Array.isArray(order) ? order.slice() : []
  for (const id of defIds) {
    if (out.includes(id)) continue
    let inserted = false
    for (let i = defIds.indexOf(id) - 1; i >= 0; i--) {
      const at = out.indexOf(defIds[i])
      if (at > -1) { out.splice(at + 1, 0, id); inserted = true; break }
    }
    if (!inserted) out.unshift(id)
  }
  return out
}

// ---------- 内置标签分类中文名(兜底) ----------
// 标签分类的中文名原本依赖 EhTagTranslation 在线词库(setting.showTranslation);
// 未开启或词库未加载时会回退成英文 key(character/parody…)。这里内置一份常见分类名兜底,
// 保证界面上始终显示中文:resolvedTranslation[cat]?._name || DEFAULT_CAT_NAMES[cat] || cat
const DEFAULT_CAT_NAMES = {
  language: '语言',
  parody: '作品',
  character: '角色',
  group: '社团',
  artist: '作者',
  male: '男性',
  female: '女性',
  mixed: '混合',
  other: '其他',
  cosplayer: 'Cosplay',
  reclass: '重新分类',
  temp: '临时',
  rows: '行数',
  doujinshi: '同人志',
  manga: '漫画',
  artistcg: '作者CG',
  gamecg: '游戏CG',
  western: '欧美',
  nonh: '非H',
  imageset: '图集',
  cosplay: 'Cosplay',
  asianporn: '亚洲',
  misc: '杂项',
  // EH 的 location / mixed / reclass 等命名空间此前缺中文名,直接显示英文键
  location: '地点',
  temp2: '临时2',
  // ★「类别」分组:书的 category(同人志/漫画/画师CG/图集…)作为一组标签时的组名。
  //   注意不要和上面的 doujinshi/manga 等混用 —— 那些是 EH 分类键本身,
  //   这里是一组**标签**的组名,两者语义不同。
  category: '类别',
}
const catDisplayName = (key) => {
  if (key == null || key === '') return ''
  if (DEFAULT_CAT_NAMES[key]) return DEFAULT_CAT_NAMES[key]
  // 大小写兜底:书里可能存 Female,内置表键是 female
  const lk = String(key).toLowerCase()
  const hit = Object.keys(DEFAULT_CAT_NAMES).find(k => k.toLowerCase() === lk)
  return hit ? DEFAULT_CAT_NAMES[hit] : key
}
// 反向映射:中文显示名 → 英文分类键(收藏标签的历史数据可能存的是显示名,如 "角色")
// ⚠ 不能直接 Object.fromEntries:cosplay 与 cosplayer 的显示名都是 'Cosplay',
//   反向表会互相覆盖,导致「两个同名分组」,而其中一个永远归不到正确类别。
//   这里遇到重复显示名时保留**先出现的**(cosplayer 在表里更靠前,是 EH 的正名)。
const CAT_NAME_TO_KEY = (() => {
  const out = {}
  for (const [k, v] of Object.entries(DEFAULT_CAT_NAMES)) {
    if (out[v] === undefined) out[v] = k
  }
  return out
})()
// 分类键归一:① 内置键直接用 ② 中文显示名转回英文键 ③ 大小写兜底 ④ 别名归一
// ⚠ 大小写兜底是必须的:书里可能存 Female,而内置表键是 female,
//   没有这层会分成「Female 组」和「female 组」两个组。
const CAT_ALIASES = {
  '作品': 'parody',
  '原作': 'parody',
  '社团': 'group',
  '社團': 'group',
  '团队': 'group',
  '作者': 'artist',
  '艺术家': 'artist',
  '藝術家': 'artist',
  '角色': 'character',
  '语言': 'language',
  '語言': 'language',
  '其他': 'other',
}
const resolveCatKey = (cat) => {
  if (cat == null || cat === '') return cat
  const raw = String(cat)
  if (DEFAULT_CAT_NAMES[raw]) return raw
  if (CAT_ALIASES[raw]) return CAT_ALIASES[raw]
  const byName = CAT_NAME_TO_KEY[raw]
  if (byName) return byName
  // 大小写兜底
  const lk = raw.toLowerCase()
  const hit = Object.keys(DEFAULT_CAT_NAMES).find(k => k.toLowerCase() === lk)
  if (hit) return hit
  const aliasHit = Object.keys(CAT_ALIASES).find(k => k.toLowerCase() === lk)
  if (aliasHit) return CAT_ALIASES[aliasHit]
  return raw
}

// ---------- 标签类别的显示顺序 ----------
// 默认顺序沿用 EH 官方命名空间的惯例(语言→作品→角色→社团→作者→性別→其它),
// 用户可在 设置 → 标签设置 里拖动「类别标签」调整,结果存 setting.tagCatOrder。
// 没排过的类别一律排在已排序项之后,并保持原有相对顺序(稳定),避免升级后顺序乱跳。
const DEFAULT_CAT_ORDER = Object.keys(DEFAULT_CAT_NAMES)

// ---------- 内置「其他」类别 ----------
// 用来接住「类别被删除后遗留的标签」,所以它必须永远存在、且不允许被删除。
// 只作为兜底与归类目标,不是 EH 的官方命名空间。
const FALLBACK_CAT = 'other'
const isBuiltinCat = (cat) => resolveCatKey(cat) === FALLBACK_CAT
const tagCatRank = (setting, cat) => {
  const key = resolveCatKey(cat)
  const order = (setting && Array.isArray(setting.tagCatOrder)) ? setting.tagCatOrder : []
  let i = order.indexOf(key)
  if (i < 0) i = order.indexOf(cat)
  if (i >= 0) return i
  const d = DEFAULT_CAT_ORDER.indexOf(key)
  return d >= 0 ? order.length + d : order.length + DEFAULT_CAT_ORDER.length
}
// 按用户设定顺序给一组类别名排序(稳定排序:同 rank 保持入参顺序)
const sortCatsByOrder = (setting, cats) => {
  const list = Array.isArray(cats) ? cats.slice() : []
  return list
    .map((cat, i) => ({ cat, i, rank: tagCatRank(setting, cat) }))
    .sort((a, b) => (a.rank - b.rank) || (a.i - b.i))
    .map(x => x.cat)
}

// ---------- 标签多语言名称:按「目标语言标签」设置显示 ----------
// 同一标签可保存多个语言的名称,显示时按 setting.tagTargetLang 选,缺失则依次回退
// 一个标签可以有多个名字(用 / 分隔):第一个用于显示,其余用于匹配/写入
const FIRST_NAME = (v) => String(v == null ? '' : v).split('/')[0].trim()
const getAllNames = (v) => String(v == null ? '' : v).split('/').map(x => x.trim()).filter(Boolean)

const getDisplayTagName = (setting, cat, tag) => {
  if (!tag) return tag
  const map = (setting && setting.tagNameLangs) || {}
  const rec = map[cat + '::' + tag]
  if (!rec) return null
  const lang = (setting && setting.tagTargetLang) || ''
  // 「默认」:优先使用默认名称,再依次回退其它语言
  if (!lang) return FIRST_NAME(rec['default']) || null
  const order = lang === 'en'
    ? ['en', 'default', 'zh-CN', 'zh-TW', 'ja']
    : lang === 'ja'
      ? ['ja', 'default', 'zh-CN', 'zh-TW', 'en']
      : lang === 'zh-TW'
        ? ['zh-TW', 'default', 'zh-CN', 'ja', 'en']
        : ['zh-CN', 'default', 'zh-TW', 'ja', 'en']
  for (const k of order) { if (rec[k]) return FIRST_NAME(rec[k]) }
  return null
}
// 类别显示名(全 app 统一):① 设置 → 标签设置 → 编辑类别 里填的名字(按目标语言/默认)
// ② EhTagTranslation 词库的 _name ③ 内置中文名 ④ 原键
// 以前只有「设置」页读自定义类别名,其他界面直接读词库 → 用户填了中文名在别处还是英文
const categoryDisplayName = (setting, resolved, cat) => {
  if (cat == null || cat === '') return ''
  const key = resolveCatKey(cat)
  // ⚠ 库里同类别的键大小写混用(Female / female / 女性):严格相等会漏,
  //   表现就是「部分类别的中文名不显示」。查记录时一律做不区分大小写的兜底。
  const ciFind = (obj, k) => {
    if (!obj) return undefined
    if (obj[k] !== undefined) return obj[k]
    const lk = String(k).toLowerCase()
    const hit = Object.keys(obj).find(x => x.toLowerCase() === lk)
    return hit !== undefined ? obj[hit] : undefined
  }
  const langs = (setting && setting.tagCatNameLangs) || {}
  const rec = ciFind(langs, key) || ciFind(langs, cat)
  if (rec) {
    const lang = (setting && setting.tagTargetLang) || ''
    if (lang && rec[lang] && String(rec[lang]).trim()) return String(rec[lang]).trim()
    if (rec['default'] && String(rec['default']).trim()) return String(rec['default']).trim()
  }
  const dict = ciFind(resolved, key)
  return (dict && dict._name) || catDisplayName(key) || cat
}

// 画廊类别(EH 的 Doujinshi/Manga/...)的本地化:app 里所有显示类别的地方都走这里
const GALLERY_CATEGORY_KEYS = {
  'Doujinshi': 'catDoujinshi',
  'Manga': 'catManga',
  'Artist CG': 'catArtistCG',
  'Game CG': 'catGameCG',
  'Non-H': 'catNonH',
  'Image Set': 'catImageSet',
  'Western': 'catWestern',
  'Cosplay': 'catCosplay',
  'Asian Porn': 'catAsianPorn',
  'Misc': 'catMisc',
}
// t = vue-i18n 的 $t;没有对应键就原样返回(自建类别/空值安全)
const galleryCategoryName = (cat, t) => {
  if (!cat) return ''
  const key = GALLERY_CATEGORY_KEYS[cat]
  if (!key || typeof t !== 'function') return cat
  const out = t('m.' + key)
  return out && out !== 'm.' + key ? out : cat
}

// ============================================================================
// 把书的「类别」(category:同人志 / 漫画 / 画师CG / 图集 …)也当成一种**标签类别**。
//
// 用户需求:设置→标签→类别标签、主界面标签栏、本地筛选的类别按钮、筛选的关键词
// 联想、筛选的语言下拉 —— 都应该能用到「类别」这一组。
// 而原来 category 只是书的独立字段,不进 tags,所以在这些标签类界面里完全看不到它。
//
// 做法:统一在这里把 category 注入成 cat='category' 的一个标签值,
// 所有聚合标签的地方都走这个函数,保证口径一致。
// ============================================================================
const CATEGORY_TAG_CAT = 'category'
// 把一本书的 tags 展开成「带类别标签」的新对象(不改原对象)
const withCategoryTag = (book) => {
  const tags = (book && book.tags && typeof book.tags === 'object') ? book.tags : {}
  const cat = String((book && book.category) || '').trim()
  if (!cat) return tags
  // 已经有 category 组就合并(避免覆盖),没有就新建
  const exist = tags[CATEGORY_TAG_CAT]
  if (Array.isArray(exist) && exist.includes(cat)) return tags
  return { ...tags, [CATEGORY_TAG_CAT]: [...(Array.isArray(exist) ? exist : []), cat] }
}
// 用来显示「类别」这个分组名的默认名(设置里没自定义时)
const CATEGORY_TAG_CAT_DEFAULT_NAME = '类别'

// 标签颜色:设置 → 标签设置 → 编辑标签 里挑的颜色,对**所有出现这个标签的地方**生效。
// 新键 setting.tagColors['分类::标签'];兼容老数据(收藏标签自带的 color)。
const tagColorOf = (setting, cat, tag) => {
  if (!setting || cat == null || tag == null) return ''
  const norm = resolveCatKey(cat)
  const map = setting.tagColors || {}
  const hit = map[norm + '::' + tag] || map[cat + '::' + tag]
  if (hit) return hit
  const legacy = setting.collectTag || []
  const one = legacy.find(x => x && (x.id === norm + ':' + tag || x.id === cat + ':' + tag))
  return (one && one.color) || ''
}

// 标签最终显示名:①手动填写的多语言名 ②EhTagTranslation 词库(仅当语言是中文时)
// 用户的要求:标签设置里的语言选中文时,就自动翻译(不必再单独开「显示翻译」)。
const tagDisplayName = (setting, resolved, cat, tag) => {
  if (!tag) return tag
  const manual = getDisplayTagName(setting, cat, tag)
  if (manual) return manual
  const rec = resolved && resolved[cat] && resolved[cat][tag]
  if (!rec) return tag
  const lang = (setting && setting.tagTargetLang) || ''
  const legacyOn = !!(setting && setting.showTranslation)
  // 词库只有中文(简繁同源):语言选中文 / 中文(繁) 就用;选「默认」时仍尊重旧的「显示翻译」开关;
  // 选 en / ja 时不再用中文词库硬翻(否则用户选英文反而看到中文)
  if (lang === 'zh-CN' || lang === 'zh-TW') return FIRST_NAME(rec.name) || tag
  if (!lang && legacyOn) return FIRST_NAME(rec.name) || tag
  return tag
}

// ---------- 标签关联(包含 / 被包含) ----------
// 结构:setting.tagRelations = { '分类::标签': { contains: ['分类2::标签2', ...] } }
// 「被包含」由 contains 反向推导,避免双份数据不一致。
const getTagRelations = (setting) => (setting && setting.tagRelations) || {}
// 该标签被哪些集合包含(返回 '分类::标签' 数组,按配置顺序)
const getContainedBy = (setting, cat, tag) => {
  const key = cat + '::' + tag
  const all = getTagRelations(setting)
  const direct = all[key]
  if (direct && Array.isArray(direct.containedBy) && direct.containedBy.length) return direct.containedBy
  const out = []
  for (const [k, v] of Object.entries(all)) {
    if (k !== key && v && Array.isArray(v.contains) && v.contains.includes(key)) out.push(k)
  }
  return out
}
// 该标签包含哪些元素
const getContains = (setting, cat, tag) => {
  const rel = getTagRelations(setting)[cat + '::' + tag]
  return (rel && Array.isArray(rel.contains)) ? rel.contains : []
}
// 该标签的全部名字(手动多语言名称 / 词库名 / 原始名),按 / 拆开去重 —— 用于「写入信息」时匹配
const tagNameVariants = (setting, resolved, cat, tag) => {
  const out = new Set()
  if (tag) out.add(String(tag).trim())
  const map = (setting && setting.tagNameLangs) || {}
  // 键的类别部分可能是中英混用(character / 角色):把同组的键都收集起来,
  // 否则「设置里明明填了中文名,查重/合并时却读不到」→ 合并不了
  const norm = resolveCatKey(cat)
  const keys = [cat + '::' + tag, norm + '::' + tag]
  for (const k of Object.keys(map)) {
    // 只取「同一个标签名」在其它类别写法(中文/英文键)下的记录,别把整个类别都收进来
    const i = String(k).lastIndexOf('::')
    if (i < 0) continue
    const prefix = k.slice(0, i)
    const name = k.slice(i + 2)
    if (name !== String(tag)) continue
    if (prefix === cat || resolveCatKey(prefix) === norm) keys.push(k)
  }
  for (const k of keys) {
    const rec = map[k]
    if (rec) for (const v of Object.values(rec)) for (const n of getAllNames(v)) out.add(n)
  }
  for (const c of [cat, norm]) {
    const dict = resolved && resolved[c] && resolved[c][tag]
    if (dict && dict.name) for (const n of getAllNames(dict.name)) out.add(n)
  }
  return [...out].filter(Boolean)
}

// 标签前面显示什么:① 被某个集合包含 → 用第一个包含它的标签名(如 原神:甘雨)
// ② 否则用类别名(如 角色:甘雨)。绝不用 p/f/a 这种字母
const tagDisplayPrefix = (setting, resolved, cat, tag) => {
  try {
    const sets = getContainedBy(setting, resolveCatKey(cat), tag)
    if (sets && sets.length) {
      const p = String(sets[0]).split('::')
      const nm = getDisplayTagName(setting, resolveCatKey(p[0]), p[1]) || p[1]
      if (nm) return nm
    }
  } catch (e) { /* 关系读不到就用类别名 */ }
  return categoryDisplayName(setting, resolved, cat)
}

// 标签名后加括号显示前 maxSets 个所属集合,如 光辉(碧蓝航线,女)
const formatTagWithSets = (setting, cat, tag, maxSets = 3) => {
  if (!tag) return tag
  let sets = []
  try { sets = getContainedBy(setting, cat, tag) } catch { sets = [] }
  const names = sets.slice(0, maxSets).map(k => { const p = k.split('::'); return p[1] || k })
  return names.length ? tag + '(' + names.join(',') + ')' : tag
}

// ---------- 每页条数 ----------
const parsePageSizes = (raw) => {
  const parsed = String(raw || '')
    .split(/[,，、\s]+/)
    .map(n => parseInt(n, 10))
    .filter(n => Number.isFinite(n) && n > 0)
  return parsed.length ? [...new Set(parsed)] : [12, 24, 42, 72, 500, 5000, 1000000]
}

// ---------- 恢复全部默认 ----------
// 界面/功能类设置的默认值(账户 Cookie、库路径、代理等个人数据保留不清除)
// ---------- 合集成员键(本地 / 在线统一口径) ----------
// 背景:合集一直用「书.hash」当成员键,而**在线书(绅士漫画 / EH 在线)根本没有 hash**。
// 结果是在线书加进合集时,键被写成 undefined:
//   · collection.list 里多出一个 "undefined" / 空串,真正的成员关系没记住;
//   · 聚合时 bookMap.get(undefined) 查不到,合集卡上的成员数、封面、页数全按 0 算;
//   · 卡片/抽屉按 hash 扫 bookList,在线成员永远命中不了 → 点开合集看不见它。
// 这里统一成:有 hash 用 hash(老数据完全不变),否则用 id。
// 在线书的 id 形如 `wnacg:404797` / `eh:1234567`,天然唯一且稳定,适合当键。
const collectionMemberKey = (book) => {
  if (!book) return ''
  const h = book.hash != null && String(book.hash).trim()
  if (h) return String(h)
  const id = book.id != null && String(book.id).trim()
  return id ? id : ''
}

// 一本书可能被用什么键记在 collection.list 里:
// 新数据是 collectionMemberKey,老数据可能只有 hash 或只有 id。
// 匹配时两个都要试,避免「同一本书存了两种键」查不到。
const collectionMemberKeys = (book) => {
  if (!book) return []
  const out = new Set()
  const h = book.hash != null && String(book.hash).trim()
  if (h) out.add(String(h))
  const id = book.id != null && String(book.id).trim()
  if (id) out.add(String(id))
  return [...out]
}

const defaultUiSettings = () => ({
  pageSize: 42,
  loadOnStart: false,
  showComment: true,
  requireGap: 3000,
  thumbnailColumn: 10,
  showTranslation: false,
  theme: 'light e-hentai',
  widthLimit: undefined,
  directEnter: 'detail',
  // 点击策略:detail=详细界面 / content=内容界面(阅读器) / thumbnail=阅读器缩略图
  // 点击策略默认:单击封面 / 阅 / 读 = 内容界面;单击标题 = 详细界面
  clickCoverAction: 'content',
  clickYueAction: 'content',
  clickTitleAction: 'detail',
  // 标记「点击策略新默认值已应用」,只迁移一次
  clickPolicyDefaultsV2: true,
  clickDuAction: 'content',
  clickPageCountAction: 'thumbnail',
  dblClickCoverAction: 'content',
  // 合集预览图点击策略(详情界面/侧栏里那些成员封面):
  //   detail = 进入详情(默认,与原有行为一致) / read = 直接开始阅读
  collectionPreviewClickAction: 'detail',
  // 「编辑信息」里信息块的显示顺序(可拖动调整)
  detailEditBlockOrder: ['title', 'status', 'url', 'category', 'tags'],
  language: 'default',
  folderTreeWidth: '',
  advancedSearch: true,
  customOptions: '',
  defaultExpandTree: true,
  hidePageNumber: false,
  skipDeleteConfirm: false,
  displayTitle: 'japaneseTitle',
  keepReadingProgress: true,
  trimTitleRegExp: '^\\d+[-]?\\s*|\\s*(\\[[^\\]]*\\]|\\([^\\)]*\\)|【[^】]*】|（[^）]*）)\\s*',
  defaultScraper: 'exhentai',
  defaultInsertEmptyPage: true,
  disableRandomTag: false,
  // 随机标签:默认禁用,勾选后启用(与「显示收藏标签」互斥)
  randomTagsEnabled: false,
  // 目标语言标签:标签名按该语言显示(中/繁/英/日)
  tagTargetLang: '',
  // 标签类别的显示顺序(设置 → 标签设置 里拖动「类别标签」调整;
  // 影响设置页的类别分组顺序与「详细信息」里标签分类的上下顺序)
  tagCatOrder: [],
  // 类别本身的多语言名称:{ '分类': { 'zh-CN', 'zh-TW', ja, en } }
  tagCatNameLangs: {},
  viewerType: 'original',
  autoNextManga: false,
  showCollectTag: true,
  // 标签多语言名称:{ '分类::标签': { 'zh-CN': '', ja: '', en: '', 'zh-TW': '' } }
  tagNameLangs: {},
  tagRelations: {},
  titleTranslationMode: 'off',
  titleTranslationBaseUrl: '',
  titleTranslationModel: '',
  titleTranslationApiKey: '',
  // 本地/在线分开配置(新)
  ollamaBaseUrl: 'http://127.0.0.1:11434',
  ollamaModel: 'qwen2.5:7b',
  openaiBaseUrl: 'https://api.deepseek.com/v1',
  openaiModel: 'deepseek-chat',
  openaiApiKey: '',
  contextMenuOptions: defaultContextMenuOptions(),
  // 右键菜单项的完整显示顺序(与「启用与否」分开存,这样隐藏的项会留在原地而不是被挤到后面)
  contextMenuOrder: {},
  hideBookmarkButton: false,
  hidePageCount: false,
  hideReadCount: false,
  hideReadButton: false,
  hideNonTag: false,
  hideTitle: false,
  hideRating: false,
  // 隐藏合集卡片右上角的「合集」标签(设置 → 高级 → 卡片样式,和普通卡片开关同一排)
  hideCollectionTag: false,
  // 合集界面卡片:总开关 —— 关掉时抽屉里的卡片完全跟随主界面卡片样式,
  // 打开后才展开下面这一整套独立开关与尺寸(用户要求「启用后才展开设置」)
  collectionCardStyleEnabled: false,
  // 合集界面卡片的二号样式(封面 + 标题的密集网格,只作用在抽屉里)
  collectionCardStyle2: false,
  // 合集界面卡片(打开合集后的底部抽屉):与普通卡片完全独立的一整套开关 + 第二套尺寸
  //   collectionHideCount     : 隐藏页数角标
  //   collectionHideReadCount : 隐藏阅读数角标
  //   collectionFillCover     : 合集抽屉卡片单独用「填充封面」布局
  collectionHideBookmarkButton: false,
  collectionHideCount: false,
  collectionHideReadCount: false,
  collectionHideReadButton: false,
  collectionHideNonTag: false,
  collectionHideTitle: false,
  collectionHideRating: false,
  collectionFillCover: false,
  collectionUiZoom: 100,
  collectionCoverWidth: 220,
  collectionCoverHeight: 360,
  collectionCardGapV: 6,
  collectionCardGapH: 6,
  // 二号样式:主界面只显示「封面 + 标题」的密集网格,并拥有自己的第二套尺寸
  cardStyle2: false,
  style2UiZoom: 100,
  style2CoverWidth: 140,
  style2CoverHeight: 220,
  style2CardGapV: 6,
  style2CardGapH: 8,
  // 填充封面(开关):开 = 封面铺满卡片、文字/按钮透明浮层;关 = 经典卡片布局
  fillCover: false,
  coverWidth: 220,
  // 封面高度:填充封面布局的固定卡片高度(经典布局高度由内容自适应)
  coverHeight: 360,
  // 卡片间距(上下)/(左右)
  cardGapV: 6,
  cardGapH: 6,

  // ---------- 卡片样式:三套样式各自的显隐与尺寸 ----------
  // 二号样式(封面+标题密集网格):隐藏标题 / 隐藏类别(右上角类别标签) / 填充封面
  style2HideTitle: false,
  style2HideNonTag: false,
  style2FillCover: false,
  // 三号样式(条状列表):5 项尺寸 + 7 项显隐(无收藏按钮、无填充封面)
  style3UiZoom: 100,
  style3RowHeight: 96,
  style3CoverWidth: 64,
  style3GapV: 8,
  style3GapH: 8,
  style3HideTitle: false,
  style3HideNonTag: false,
  style3HideRating: false,
  style3HidePageCount: false,
  style3HideReadCount: false,
  style3HideReadButton: false,
  style3ShowTags: true,
  // 三号条状卡的「左右长度」= 网格列宽(px)。用户要求能横向拉长/缩短。
  style3CardWidth: 320,

  // 合集界面卡片:三选一(collectionCardStyle2 旧字段沿用) + 各自一套尺寸/显隐
  collectionCardStyle3: false,
  // 合集二号
  collectionStyle2UiZoom: 100,
  collectionStyle2CoverWidth: 140,
  collectionStyle2CoverHeight: 220,
  collectionStyle2CardGapV: 6,
  collectionStyle2CardGapH: 8,
  collectionStyle2HideTitle: false,
  collectionStyle2HideNonTag: false,
  collectionStyle2FillCover: false,
  // 合集三号(条状;无角标开关 —— 抽屉里是普通书卡,不是合集卡)
  collectionStyle3UiZoom: 100,
  collectionStyle3RowHeight: 96,
  collectionStyle3CoverWidth: 64,
  collectionStyle3GapV: 8,
  collectionStyle3GapH: 8,
  collectionStyle3HideTitle: false,
  collectionStyle3HideNonTag: false,
  collectionStyle3HideRating: false,
  collectionStyle3HidePageCount: false,
  collectionStyle3HideReadCount: false,
  collectionStyle3HideReadButton: false,
  collectionStyle3ShowTags: true,
  collectionStyle3CardWidth: 320,

  themeCustomBg: '',
  themeCustomBgImage: '',
  themeCustomPrimary: '#409EFF',
  themeCustomFontSize: 14,
  themeCustomFontColor: '',
  themeCustomFontStyle: '',
  themeCustomFontBold: false,
  themeCustomFontWeight: '',
  themeCustomFontItalic: false,
  themeCustomFontUnderline: false,
  themeCustomCardBg: '',
  themeCustomButtonBg: '',
  // 高级主题:像素风格(独立开关,可与任意主题叠加)
  pixelTheme: false,
  // 像素风音效(仅像素风格开启时生效)
  pixelSfx: true,
  // 封面像素化强度:0 = 完全不处理封面,越大降采样越狠(块越大)
  pixelCoverLevel: 60,
  // 像素画参数(参考 image2pixel.app):块大小 / 颜色数量 / 显示网格 / 算法
  pixelBlockSize: 4,
  pixelColorCount: 32,
  pixelShowGrid: false,
  pixelAlgorithm: 'average',
  // 自动主题:按当前显示的漫画封面取色,联动卡片框/按钮/按钮内颜色/主色调(像素风格开启时自动打开)
  autoTheme: false,
  customIconPath: '',
  toolbarButtons: defaultToolbarButtons(),
  // 用户显式关掉的「后加入」工具栏元素(搜索框/搜索按钮/排序框/界面模式框)
  toolbarButtonsHidden: [],
  customPageSizes: '12,24,42,72,500,5000,1000000',
  scrollInertiaLevel: 'medium',
  // 惯性滑动的物理参数(替代旧的档位;旧配置会自动换算)
  inertiaEnabled: true,
  inertiaFriction: 0.93,
  inertiaMaxVelocity: 1500,
  inertiaFollow: 0.3,
  enableImageUpscale: true,
  enableImageOcr: true,
  enableImageColorize: true,
  upscaleApiModel: '',
  upscaleApiKey: '',
  colorizeApiUrl: '',
  colorizeApiModel: '',
  colorizeApiKey: '',
  ocrApiKey: '',
  aiApiProfiles: [],
  infoApiProfileId: '',
  upscaleApiProfileId: '',
  colorizeApiProfileId: '',
  ocrApiProfileId: '',
  imgTranslateApiProfileId: '',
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
  upscaleSaveMode: 'same',
  upscaleScale: 2,
  // 超分过滤:图片宽和高都 ≥ 阈值(默认 1200×2000)时跳过超分,避免对已经足够清晰的图白跑一次
  upscaleSkipHighRes: true,
  upscaleSkipWidth: 1200,
  upscaleSkipHeight: 2000,
  // 内置阅读器:浮层设置栏的弹出方式与阅读结束行为
  viewerToolbarHover: true,   // 鼠标移到屏幕顶部(1/22)时弹出设置栏
  viewerToolbarClick: true,   // 点击画面中央 1/4 区域时弹出设置栏
  viewerEndAction: 'none',    // 阅读完成后:none=不处理 / exit=退出阅读器 / next=打开下一本 / random=打开随机一本 / detail=打开这本书的详情
  uiFrameRate: 'auto',        // 界面动画帧率上限:auto=跟随显示器 / 60 / 120
  viewerEndTip: true,         // 到最后一页时给一次提示
  // 自动超分放大:图片被放大显示时自动超分(仅用于显示,不落盘)
  autoUpscale: false,
  autoUpscaleRatio: 1.05,          // 显示尺寸超过原图这个倍数时触发自动超分
  autoUpscaleEngine: '',           // 自动超分用的模型:空=跟随「图片超分」;local:<id> / api:<profileId>
  autoUpscaleSaveMode: 'preview',  // 自动超分的保存方式:preview=只用于显示(默认,不落盘)
  // 阅读方向:vertical=上下(卷轴) / ltr=左右 / rtl=右左(日漫)
  readingDirection: 'vertical',
  // 卷轴模式下是否并排显示两页(和 ComicRead 的卷轴双页一致)
  scrollDoubleMode: false,
  // 阅读时设置栏里显示哪些按钮(顺序即数组顺序;留空=全部显示;「退出」按钮固定常驻不在此列)
  viewerToolbarButtons: [],
  // 阅读器底部「上一本 / 随机 / 下一本」按钮是否显示
  showNextMangaButtons: true,
  // 阅读器里图片之间的距离(px)与缩略图之间的距离(px),0 = 紧贴
  viewerImageGap: 0,
  viewerThumbnailGap: 0,
  // 点设置栏按钮时是否弹一句用法提示(可在 设置 → 内置阅读器 里关掉)
  viewerButtonTips: true,
  // 设置栏按钮的完整顺序(含隐藏项;空=定义顺序)
  viewerToolbarOrder: [],
  // 主界面工具栏按钮的完整顺序(含隐藏项;空=定义顺序)
  toolbarButtonOrder: [],
  // 界面:是否显示右上角的方框全屏按钮
  showFullscreenButton: true,
  // 超分输出尺寸:scale=按倍数 / width=按目标宽度(px)
  upscaleSizeMode: 'scale',
  upscaleTargetWidth: 2000,
  colorizeSaveMode: 'same',
})

// ---------- 合集内排序(合集抽屉 / 合集详情预览图共用同一套口径) ----------
// 名称必须走「自然序」:位数按数值比,1 < 2 < 10 < 11。
// 默认的 localeCompare 是纯字典序,「第1话」后面会跟「第10话、第11话…」,
// 然后才是「第2话」—— 用户反馈的「名称排序明显有问题」就是这个。
// numeric:true 打开数值感知;对中文标题也不影响字形排序(仍然按 zh-Hans-CN 拼音/笔画规则)。
const collectionTitleCollator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' })

// 取出参与比较的键:标题(调用方给显示标题取法)/ 时间(mtime 优先,退发布日期)/ 页数 / 评分
export const collectionSortValueOf = (book, key, titleOf) => {
  if (!book) return key === 'title' ? '' : 0
  if (key === 'title') {
    const t = typeof titleOf === 'function' ? titleOf(book) : ''
    return String(t || book.title || book.title_jpn || '')
  }
  if (key === 'time') {
    const raw = book.mtime || book.date || book.posted
    const n = raw ? new Date(raw).getTime() : 0
    return Number.isFinite(n) ? n : 0
  }
  if (key === 'pages') return Number(book.pageCount) || 0
  return Number(book.rating) || 0
}

// sort() 的比较函数:asc=true 升序,false 降序
export const compareCollectionBooks = (a, b, key, asc, titleOf) => {
  const dir = asc ? 1 : -1
  const va = collectionSortValueOf(a, key, titleOf)
  const vb = collectionSortValueOf(b, key, titleOf)
  if (key === 'title') return dir * collectionTitleCollator.compare(String(va), String(vb))
  if (va === vb) return 0
  return dir * (va < vb ? -1 : 1)
}

export {
  getWidth,
  acceleratorInfo,
  insertLocalReadRecord,
  readRecordSite,
  fetchRecentReads,
  fetchRecentReadRecords,
  removeReadRecord,
  clearReadRecords,
  contextMenuDefinitions,
  defaultContextMenuOptions,
  isContextMenuItemEnabled,
  markContextMenuItemDisabled,
  sortContextMenuItems,
  mergeContextMenuOptions,
  ensureBookCover,
  clearBookCover,
  giveUpBookCover,
  retryBookCover,
  toAssetUrl,
  toFileUrl,
  bookImgSrc,
  customFontStyles,
  applyCustomTheme,
  clearCustomTheme,
  applyPixelTheme,
  applyFavicon,
  applyCoverStyle,
  applyAppName,
  DEFAULT_APP_NAME,
  toolbarButtonDefinitions,
  defaultToolbarButtons,
  TOOLBAR_NEW_ITEMS,
  TOOLBAR_ALWAYS_ITEMS,
  ensureToolbarButtons,
  insertMissingToolbarItems,
  DEFAULT_CAT_NAMES,
  resolveCatKey,
  DEFAULT_CAT_ORDER,
  FALLBACK_CAT,
  isBuiltinCat,
  tagCatRank,
  sortCatsByOrder,
  catDisplayName,
  getDisplayTagName,
  tagDisplayName,
  tagColorOf,
  galleryCategoryName,
  // 「类别」作为标签类别:把 book.category 注入成 cat='category' 的标签
  withCategoryTag,
  CATEGORY_TAG_CAT,
  CATEGORY_TAG_CAT_DEFAULT_NAME,
  tagNameVariants,
  tagDisplayPrefix,
  categoryDisplayName,
  getTagRelations,
  getContainedBy,
  getContains,
  formatTagWithSets,
  parsePageSizes,
  defaultUiSettings,
  // 合集成员键(本地 / 在线统一口径)
  collectionMemberKey,
  collectionMemberKeys,
}