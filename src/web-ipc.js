// 网页版前端桥
// 在浏览器(非 Electron)环境中模拟 window.ipcRenderer / window.electronFunction:
// - invoke  → POST /api/ipc/:channel
// - on      → SSE(/api/events) 事件分发
// - sendSync→ 缓存的 path.sep
// - 本地路径(封面/阅读图片)自动改写为 /api/file?path=... 以便浏览器加载
// - select-folder / select-file 使用网页版目录选择器
if (typeof window !== 'undefined' && !window.ipcRenderer) {
  const FILE_PREFIX = '/api/file?path='

  const isLocalPath = (s) => typeof s === 'string' &&
    !s.startsWith('http://') && !s.startsWith('https://') &&
    !s.startsWith('data:') && !s.startsWith('blob:') &&
    !s.startsWith(FILE_PREFIX) &&
    (s.startsWith('/') || /^[A-Za-z]:[\\/]/.test(s) || s.startsWith('\\\\'))

  const toWebUrl = (p) => FILE_PREFIX + encodeURIComponent(p)
  const toLocalPath = (u) => u.startsWith(FILE_PREFIX) ? decodeURIComponent(u.slice(FILE_PREFIX.length)) : u

  // 服务端 → 前端:把 coverPath / thumbnailPath / (阅读事件中的) filepath 改写为可访问 URL
  const rewriteResponse = (value, extraKeys = []) => {
    const keys = ['coverPath', 'thumbnailPath', ...extraKeys]
    if (Array.isArray(value)) return value.map(v => rewriteResponse(v, extraKeys))
    if (value && typeof value === 'object') {
      for (const key of Object.keys(value)) {
        if (keys.includes(key) && isLocalPath(value[key])) {
          value[key] = toWebUrl(value[key])
        } else {
          value[key] = rewriteResponse(value[key], extraKeys)
        }
      }
      return value
    }
    return value
  }

  // 前端 → 服务端:把 /api/file?path= URL 还原为本地路径
  const rewriteRequest = (value) => {
    if (typeof value === 'string' && value.startsWith(FILE_PREFIX)) return toLocalPath(value)
    if (Array.isArray(value)) return value.map(rewriteRequest)
    if (value && typeof value === 'object') {
      for (const key of Object.keys(value)) value[key] = rewriteRequest(value[key])
      return value
    }
    return value
  }

  // ---------- /api/info(同步获取 pathSep / version / webMode / 账户信息) ----------
  let pathSep = '\\'
  let webVersion = ''
  window.__WEB_MODE__ = false
  window.__REMOTE_DESKTOP__ = false
  window.__AUTH__ = { enabled: false, role: null, username: null }
  try {
    const xhr = new XMLHttpRequest()
    xhr.open('GET', '/api/info', false)
    xhr.send()
    if (xhr.status === 200) {
      const info = JSON.parse(xhr.responseText)
      pathSep = info.pathSep || pathSep
      webVersion = info.version || ''
      window.__WEB_MODE__ = !!info.webMode
      // Windows 客户端远程桌面模式:数据来自 NAS,界面按桌面模式显示(设置与本地模式一致)
      window.__REMOTE_DESKTOP__ = !!info.remoteDesktop
      window.__AUTH__ = {
        enabled: !!info.auth,
        role: info.role || null,
        username: info.username || null,
      }
    }
  } catch (e) { console.error('[web-ipc] /api/info 失败:', e && (e.name + ': ' + e.message)) }
  // 桌面版(preload 已暴露 window.ipcRenderer)整块都不会执行,
  // 账户状态在文件末尾单独注入 —— 见「桌面版(Win)账户状态注入」。

  // ---------- SSE 事件分发 ----------
  // 断线重连后必须补一次状态:断线期间的事件是补不回来的,任务记录会一直停在旧进度
  // (用户说的「通知堵住了,之后再也不更新」就是这个)。
  const listeners = new Map()
  let sseEverConnected = false
  const sse = new EventSource('/api/events')
  sse.onopen = () => {
    if (sseEverConnected) window.dispatchEvent(new Event('emm-sse-resync'))
    sseEverConnected = true
  }
  sse.onerror = () => {
    // EventSource 会按服务端的 retry:3000 自动重连,这里不主动关;重连成功在 onopen 里补状态
  }
  sse.onmessage = (e) => {
    let data
    try { data = JSON.parse(e.data) } catch { return }
    if (!data || typeof data.channel !== 'string') return
    let arg = data.arg
    if (data.channel === 'manga-image' || data.channel === 'manga-thumbnail-image') {
      arg = rewriteResponse(arg, ['filepath'])
    }
    const fns = listeners.get(data.channel)
    if (fns) {
      for (const fn of [...fns]) {
        try { fn({}, arg) } catch (err) { console.error(err) }
      }
    }
  }

  // ---------- 目录/文件选择器 ----------
  const pickPath = (title, mode, filters) => new Promise((resolve) => {
    let current = ''
    let selectedFile = null
    let parent = null

    const overlay = document.createElement('div')
    overlay.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif'
    const box = document.createElement('div')
    box.style.cssText = 'background:#fff;color:#333;width:640px;max-width:92vw;max-height:80vh;border-radius:10px;box-shadow:0 8px 40px rgba(0,0,0,.4);display:flex;flex-direction:column;overflow:hidden'
    box.innerHTML = `
      <div style="padding:14px 18px;font-size:15px;font-weight:600;border-bottom:1px solid #e5e5e5">${title}</div>
      <div style="display:flex;gap:8px;padding:10px 14px;border-bottom:1px solid #eee">
        <input type="text" style="flex:1;padding:7px 10px;border:1px solid #ccc;border-radius:6px;font-size:13px" placeholder="路径" />
        <button data-act="up" style="padding:6px 14px;border:1px solid #ccc;border-radius:6px;background:#f5f5f5;cursor:pointer;font-size:13px">上一级</button>
        <button data-act="go" style="padding:6px 14px;border:1px solid #409eff;border-radius:6px;background:#409eff;color:#fff;cursor:pointer;font-size:13px">进入</button>
      </div>
      <div data-role="list" style="flex:1;overflow-y:auto;padding:6px 0;min-height:220px;font-size:13px"></div>
      <div style="padding:10px 14px;border-top:1px solid #eee;display:flex;justify-content:flex-end;gap:10px">
        <button data-act="cancel" style="padding:6px 18px;border:1px solid #ccc;border-radius:6px;background:#fff;cursor:pointer;font-size:13px">取消</button>
        <button data-act="ok" style="padding:6px 18px;border:none;border-radius:6px;background:#409eff;color:#fff;cursor:pointer;font-size:13px">确定</button>
      </div>`
    overlay.appendChild(box)
    document.body.appendChild(overlay)

    const input = box.querySelector('input')
    const listEl = box.querySelector('[data-role="list"]')

    const joinPath = (base, name) => {
      if (base.endsWith('/') || base.endsWith('\\')) return base + name
      return base + (base.includes('\\') ? '\\' : '/') + name
    }

    const renderList = () => {
      listEl.innerHTML = '<div style="padding:12px 16px;color:#999">加载中…</div>'
      fetch(`/api/list-dir?path=${encodeURIComponent(current)}${mode === 'file' ? '&files=1' : ''}`)
        .then(r => r.json())
        .then(data => {
          if (data.error) {
            listEl.innerHTML = `<div style="padding:12px 16px;color:#e34">${data.error}</div>`
            return
          }
          current = data.path
          parent = data.parent
          input.value = current
          selectedFile = null
          listEl.innerHTML = ''
          const mkRow = (name, isDir) => {
            const row = document.createElement('div')
            row.style.cssText = 'padding:7px 16px;cursor:pointer;display:flex;align-items:center;gap:8px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis'
            row.textContent = (isDir ? '📁 ' : '📄 ') + name
            row.title = name
            row.onmouseenter = () => { row.style.background = '#f0f7ff' }
            row.onmouseleave = () => { if (!row.classList.contains('selected')) row.style.background = '' }
            row.onclick = () => {
              if (isDir) {
                current = joinPath(current, name)
                renderList()
              } else {
                listEl.querySelectorAll('.selected').forEach(el => { el.classList.remove('selected'); el.style.background = '' })
                row.classList.add('selected')
                row.style.background = '#d6e9ff'
                selectedFile = joinPath(current, name)
              }
            }
            return row
          }
          if (parent) listEl.appendChild(mkRow('..', true))
          for (const d of data.dirs) listEl.appendChild(mkRow(d, true))
          if (mode === 'file') for (const f of data.files) listEl.appendChild(mkRow(f, false))
          if (!data.dirs.length && (mode === 'dir' || !data.files.length)) {
            listEl.innerHTML = '<div style="padding:12px 16px;color:#999">(空目录)</div>'
          }
        })
        .catch(err => {
          listEl.innerHTML = `<div style="padding:12px 16px;color:#e34">${err.message}</div>`
        })
    }

    const onEnter = () => {
      const v = input.value.trim()
      if (v) { current = v; renderList() }
    }
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') onEnter() })
    box.querySelector('[data-act="go"]').onclick = onEnter
    box.querySelector('[data-act="up"]').onclick = () => { if (parent) { current = parent; renderList() } }
    box.querySelector('[data-act="cancel"]').onclick = () => { overlay.remove(); resolve(null) }
    box.querySelector('[data-act="ok"]').onclick = () => {
      let result = null
      if (mode === 'file') {
        result = selectedFile || (input.value.trim() || null)
      } else {
        result = input.value.trim() || current || null
      }
      overlay.remove()
      resolve(result)
    }
    renderList()
  })

  // ---------- invoke ----------
  // 请求调度:超时 / 去重 / 慢通道限流
  // 浏览器对同一个源只有 6 条并发连接(HTTP/1.1)。以前这里每条 invoke 都是裸 fetch:
  //   · 没有超时 —— 服务端 handler 一挂几分钟,这条连接就一直被占着;
  //   · 没有去重 —— 同一个「重新下载」连点 6 下就是 6 条请求;
  //   · 慢操作不限流 —— 下载/扫描/移动一起发,界面自己的请求只能排队。
  // 6 条占满之后,连 SSE 推送和封面图都发不出去 —— 用户看到的正是
  // 「点着点着全都没反应,重新打开浏览器一直转圈」。
  // 现在:每个请求到点一定 abort(把连接还回池子);完全相同的请求合并成一条;
  //       慢通道最多同时 2 条,永远给界面留至少 4 条连接。
  const IPC_TIMEOUT_MS = 120 * 1000
  const IPC_TIMEOUT_LONG_MS = 30 * 60 * 1000
  // 个别通道的特殊超时:wnacg-download 是「整本跑完才 resolve」的长作业(见 index.js 注释),
  // 一本大合集能跑一小时;给它 3 小时,避免下载还在跑、前端却先报「请求超时」。
  const IPC_TIMEOUT_BY_CHANNEL = { 'wnacg-download': 3 * 60 * 60 * 1000 }
  const SLOW_CHANNELS = new Set([
    'load-book-list', 'import-sqlite', 'move-downloads', 'move-local-book',
    'delete-local-book', 'rename-local-book', 'regenerate-cover',
    'ai-colorize-image', 'ai-translate-text', 'extract-image-text', 'ai-save-text',
    'eh-debug-download', 'eh-debug-links', 'wnacg-download',
  ])
  const SLOW_MAX_CONCURRENT = 2
  let slowRunning = 0
  const slowWaiters = []
  const acquireSlowSlot = () => new Promise((resolve) => {
    if (slowRunning < SLOW_MAX_CONCURRENT) { slowRunning += 1; return resolve() }
    slowWaiters.push(resolve)
  })
  const releaseSlowSlot = () => {
    const next = slowWaiters.shift()
    if (next) next()
    else slowRunning = Math.max(0, slowRunning - 1)
  }
  const inflightRequests = new Map()

  const postIpc = async (channel, args) => {
    const slow = SLOW_CHANNELS.has(channel)
    if (slow) await acquireSlowSlot()
    const timeoutMs = IPC_TIMEOUT_BY_CHANNEL[channel] || (slow ? IPC_TIMEOUT_LONG_MS : IPC_TIMEOUT_MS)
    const controller = new AbortController()
    // 定时器到点就 abort:即使服务端永远不回包,连接也会被立刻释放
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetch(`/api/ipc/${encodeURIComponent(channel)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ args }),
        signal: controller.signal
      })
      const data = await res.json().catch(() => null)
      if (res.status === 401) {
        window.dispatchEvent(new Event('emm-auth-required'))
        throw new Error(data?.error || '未登录')
      }
      if (!res.ok || !data || data.ok !== true) {
        throw new Error(data?.error || `IPC ${channel} 调用失败`)
      }
      return data.result
    } catch (e) {
      if (e && (e.name === 'AbortError' || /aborted/i.test(String(e.message || '')))) {
        // 带上 timeout 字样:界面层的 ipcErrorText 会把它翻成「请求超时」
        throw new Error('timeout: 请求超时(' + Math.round(timeoutMs / 1000) + 's),已释放连接')
      }
      throw e
    } finally {
      clearTimeout(timer)
      if (slow) releaseSlowSlot()
    }
  }

  const ipcInvoke = async (channel, ...args) => {
    // 完全相同(channel + 参数)的请求正在飞:直接复用同一条,不再另开连接。
    // 参数过大(例如整份 bookList)时不参与去重,避免序列化本身拖慢界面。
    let key = ''
    try {
      const body = JSON.stringify(args)
      if (body.length <= 200 * 1024) key = channel + '|' + body
    } catch (e) { key = '' }
    if (key && inflightRequests.has(key)) return inflightRequests.get(key)
    const p = postIpc(channel, args)
      .then((result) => rewriteResponse(result))
      .finally(() => { if (key) inflightRequests.delete(key) })
    if (key) inflightRequests.set(key, p)
    return p
  }

  const invoke = async (channel, ...args) => {
    switch (channel) {
      case 'open-url':
        if (args[0]) window.open(args[0], '_blank')
        return
      case 'copy-text-to-clipboard': {
        // ⚠️ 局域网 http 页面(例如 http://192.168.1.10:10000)不是安全上下文,
        //    navigator.clipboard 根本不存在 —— 以前这里静默失败,用户点「复制磁力」毫无反应。
        //    退回 textarea + execCommand('copy')(老办法,但这条路上仍然有效),并把成败返回给调用方。
        const text = String(args[0] == null ? '' : args[0])
        try {
          if (navigator.clipboard && window.isSecureContext) {
            await navigator.clipboard.writeText(text)
            return true
          }
        } catch (e) { /* 继续走下面的兜底 */ }
        try {
          const ta = document.createElement('textarea')
          ta.value = text
          ta.setAttribute('readonly', 'readonly')
          ta.style.position = 'fixed'
          ta.style.top = '-1000px'
          ta.style.opacity = '0'
          document.body.appendChild(ta)
          ta.select()
          ta.setSelectionRange(0, text.length)
          const ok = document.execCommand('copy')
          document.body.removeChild(ta)
          return ok
        } catch (e) {
          console.warn('[clipboard] 复制失败', e)
          return false
        }
      }
      case 'read-text-from-clipboard':
        try {
          if (navigator.clipboard && window.isSecureContext) return await navigator.clipboard.readText()
        } catch (e) { /* 下面的兜底同样读不到,返回空串 */ }
        return ''
      case 'read-text-from-clipboard':
        try { return await navigator.clipboard.readText() } catch (e) { return '' }
      case 'get-locale':
        return navigator.language || 'en-US'
      case 'get-path-sep':
        return pathSep
      case 'set-progress-bar':
        return // 进度由 SSE send-action 驱动
      case 'update-window-title':
        document.title = args[0] ? `${window.__APP_NAME__ || 'EX漫画管理器(exhentai-manga-manager)'} | ${args[0]}` : (window.__APP_NAME__ || 'EX漫画管理器(exhentai-manga-manager)')
        return
      case 'switch-fullscreen':
        try {
          if (document.fullscreenElement) await document.exitFullscreen()
          else await document.documentElement.requestFullscreen()
        } catch (e) {}
        return
      case 'select-folder':
        return await pickPath(args[0] || '选择文件夹', 'dir')
      case 'select-file':
        return await pickPath(args[0] || '选择文件', 'file', args[1])
      case 'import-sqlite': {
        const p = await pickPath('选择 sqlite 数据库文件', 'file')
        if (!p) return { success: false }
        // bookList 中的 coverPath 是 URL,需还原为本地路径再交给服务端
        return ipcInvoke(channel, rewriteRequest({ bookList: args[0], sqliteFilePath: p }))
      }
      case 'copy-image-to-clipboard':
        try {
          const url = args[0]
          if (!url) return
          const blob = await (await fetch(url)).blob()
          await navigator.clipboard.write([new ClipboardItem({ [blob.type || 'image/png']: blob })])
        } catch (e) { console.warn('复制图片失败(浏览器剪贴板需要 HTTPS 或 localhost)', e) }
        return
      case 'show-file': {
        // 网页版(含 Docker/NAS 与远程桌面模式):新标签页打开 NAS 上的目录浏览页
        const p = args[0]
        if (p) window.open('/browse?path=' + encodeURIComponent(p), '_blank')
        return
      }
      case 'open-local-book':
        console.warn(`[网页版] ${channel} 在浏览器中不可用`)
        return
      case 'use-new-cover': {
        // 返回的是裸的封面本地路径,需要改写为可访问 URL
        const coverPath = await ipcInvoke(channel, ...args.map(rewriteRequest))
        return isLocalPath(coverPath) ? toWebUrl(coverPath) : coverPath
      }
      default:
        return ipcInvoke(channel, ...args.map(rewriteRequest))
    }
  }

  // 标记:本页是「网页桥」而不是桌面 preload —— 桌面版注入块据此跳过,避免互相覆盖
  window.__EMM_WEB_BRIDGE__ = true
  window.ipcRenderer = {
    invoke,
    on: (channel, listener) => {
      if (!listeners.has(channel)) listeners.set(channel, [])
      listeners.get(channel).push(listener)
    },
    sendSync: (channel) => {
      if (channel === 'get-path-sep') return pathSep
      return undefined
    },
  }

  // 网页版没有 Electron 的 webFrame,界面缩放用 CSS zoom 实现
  // (每级 ×1.2,和桌面端同一套换算;level 允许小数,所以设置里的百分比能精确还原)
  const ZOOM_STEP = 1.2
  const zoomKey = 'emmWebZoomLevel'
  const readZoomLevel = () => {
    const v = Number(localStorage.getItem(zoomKey))
    return Number.isFinite(v) ? v : 0
  }
  const applyZoomLevel = (level) => {
    const lv = Number(level)
    if (!Number.isFinite(lv)) return
    localStorage.setItem(zoomKey, String(lv))
    const factor = Math.pow(ZOOM_STEP, lv)
    // zoom 会同时影响布局尺寸,比 transform: scale 更接近桌面端的缩放行为
    document.documentElement.style.zoom = String(factor)
    document.documentElement.style.setProperty('--emm-web-zoom', String(factor))
  }
  // 启动时恢复上次的缩放
  try { if (readZoomLevel() !== 0) applyZoomLevel(readZoomLevel()) } catch (e) { /* 忽略 */ }
  window.electronFunction = {
    'get-zoom-level': () => readZoomLevel(),
    'set-zoom-level': (level) => applyZoomLevel(level),
    'insert-css': (css) => {
      const style = document.createElement('style')
      style.textContent = css
      document.head.appendChild(style)
    },
  }
}

// ---------- 桌面版(Win)账户状态注入(必须在网页桥之外) ----------
// 桌面版 preload.js 已暴露 window.ipcRenderer,上面的网页桥整块被跳过;
// 若不在这里补一次,Windows 客户端永远拿不到 window.__AUTH__,
// 登录框(LoginDialog)就不会弹出,「必须登录才能使用」也就落不了地。
// 同步 IPC:必须在界面渲染之前拿到状态,否则设置页会先按「未登录」渲染一遍。
// 远程桌面模式(preload-remote.js 故意不暴露 ipcRenderer)不走这里,仍用上面的 /api/info。
// ⚠️ 必须排除网页桥:web-ipc 自己装的桥也有 sendSync(对未知通道返回 undefined),
//    否则这里会用空对象把 /api/info 拿到的正确账户状态覆盖成「未登录」——
//    表现就是网页版设置界面整页空白(所有页签都被 v-if 隐藏)。
if (typeof window !== 'undefined' && !window.__EMM_WEB_BRIDGE__ &&
    window.ipcRenderer && typeof window.ipcRenderer.sendSync === 'function') {
  try {
    const st = window.ipcRenderer.sendSync('auth-status')
    if (st && typeof st === 'object') {
      window.__AUTH__ = {
        enabled: !!st.enabled,
        role: st.role || null,
        username: st.username || null,
      }
    }
  } catch (e) {
    console.error('[web-ipc] 读取桌面版账户状态失败:', (e && e.message) || e)
  }
}
