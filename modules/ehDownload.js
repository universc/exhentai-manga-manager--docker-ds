// EH 在线画廊下载:整本 / 单页,可选「原图」。
//
// 口径来自 JHenTai-8.0.16-334:
//   lib/src/service/gallery_download/gallery_download_task_runner.dart
//     · 每页先取「图片页」(/s/<hash>/<gid>-<n>),再从页里取 <img id="img" src> = 正常图
//     · 原图是同页里那句「Download original ...」的链接(_downloadUrlFor: 原图优先,取不到退正常图)
//   lib/src/service/gallery_download/download_path_resolver.dart
//     · 目录 `{gid} - {清理过的标题}`,文件 `{序号}.{扩展名}`;fullimg.php 那种没有扩展名的原图存 .jpg
//
// 与 JHenTai 的差别(有意):不做多 isolate、不做断点续传的 DB 表;进度与状态存在内存里,
// 记录落在 <数据目录>/downloads.json,够用且好维护。

const fs = require('fs')
const path = require('path')
const { URL } = require('url')
const { request, pageCacheDelete } = require('./ehLogin.js')

const DEFAULT_CONCURRENCY = 4
const IMAGE_TIMEOUT = 60000
// 单页下载的总时长上限:死节点会「连上但零字节」,socket 不报错也不结束。
// 没有这个上限,一页能把一个 worker 拖到几分钟,整本看起来像卡死。
const PAGE_TOTAL_BUDGET_MS = 90000

const sleep = (ms) => new Promise(r => setTimeout(r, ms))

// 请求频率节流(照 JHenTai executor 的 Rate(maximum, period)):
//   滑动窗口内最多 maxPerPeriod 个请求,超了就等到窗口滑过去。
//   与「速度限制(KB/s)」是两件事:这个限的是**请求数**,防的是 EH 的限速策略。
const createRequestTicker = (maxPerPeriod, periodSec) => {
  const max = Math.max(0, Number(maxPerPeriod) || 0)
  const periodMs = Math.max(100, (Number(periodSec) || 1) * 1000)
  if (max <= 0) return null
  const stamps = []
  return {
    async acquire () {
      for (;;) {
        const now = Date.now()
        // 丢掉滑出窗口的
        while (stamps.length && now - stamps[0] >= periodMs) stamps.shift()
        if (stamps.length < max) { stamps.push(now); return }
        // 等最老的那次滑出窗口
        const wait = Math.max(20, periodMs - (now - stamps[0]))
        await sleep(Math.min(wait, periodMs))
      }
    }
  }
}

// 全局限速(设置 → 下载设置 → 速度限制)。按「累计字节 / 累计耗时」算平均速度,
// 超了就等一会儿再继续 —— 放在文件粒度就够:图片本身不大,多并发平均下来也很平滑,
// 而且不需要在 request 层改流(JHenTai 也是在下载任务里做节流)。
const createRateLimiter = (bytesPerSec) => {
  const limit = Number(bytesPerSec) || 0
  if (limit <= 0) return null
  let start = Date.now()
  let bytes = 0
  return {
    add: async (n) => {
      bytes += Math.max(0, Number(n) || 0)
      const elapsed = (Date.now() - start) / 1000
      const wait = bytes / limit - elapsed
      if (wait > 0) await sleep(Math.min(wait * 1000, 3000))
      // 空闲很久后重新计一笔,避免攒下大量额度后突然爆发
      if (Date.now() - start > 60000) { start = Date.now(); bytes = 0 }
    }
  }
}

// 文件名/目录名清理:去掉 Windows 不允许的字符(与 JHenTai computeSanitizedGalleryTitle 一致)
const sanitizeName = (s, max = 120) => {
  const t = String(s == null ? '' : s).replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim()
  return (t || 'untitled').slice(0, max)
}

const extOf = (url) => {
  if (/fullimg\.php/i.test(url)) return 'jpg'
  const last = String(url).split('?')[0].split('/').pop() || ''
  const m = /\.([a-z0-9]{2,5})$/i.exec(last)
  return m ? m[1].toLowerCase() : 'jpg'
}

// ---------- 文件名补零位数(续传的关键)----------
// ⚠ 以前位数 = String(total).length:同一本第一次收 links 只收到 218 页(3 位 → 001.jpg),
//   后来收全成 1000 页(4 位 → 0001.jpg),续传按新名字去找 → 一个旧文件都匹配不上,
//   于是「整本重下」还留下两套文件(用户看到的就是「继续下载还是从头下」)。
// 现在:位数**固定**,优先级为
//   ① 目录里已有文件的位数(已下好的就是权威,续传才认得上);
//   ② 没有旧文件时:max(4, 总页数的位数) —— 至少 4 位,一本 999 页也写成 0001.jpg。
// 这样换机 / 换版本 / links 收多收少都不会改文件名。
const PAD_MIN = 4
const existingIndexWidth = (dir) => {
  let width = 0
  try {
    for (const f of fs.readdirSync(dir)) {
      const m = /^(\d+)\./.exec(f)
      if (m) width = Math.max(width, m[1].length)
    }
  } catch (e) { /* 目录读不了 → 当没有旧文件 */ }
  return width
}
// 给「单页重下」等外部调用方用:与整本下载同一套位数规则
const indexPad = (dir, total) => {
  const old = dir ? existingIndexWidth(dir) : 0
  return old > 0 ? old : Math.max(PAD_MIN, String(Math.max(0, Number(total) || 0)).length)
}
// 一页「算不算下好了」的判据(体积 + 图片魔数)。
// ⚠ 以前只看 size > 0:下载中途被杀(或写盘到一半断电)会留下几 KB 的半截图,
//   它照样被算成「已下好」—— 于是整本被判 done、封面用那张半截图(空白/破图)、
//   阅读器打开也是破图。EH 的图最小也有几 KB,< 512B 一律当没下好;
//   头 4 字节再按图片魔数校验一次,纯文本 / HTML 错误页绝不会被当成漫画页。
const MIN_PAGE_BYTES = 512
// ⚠ 只看魔数,不能复用 isImageBuffer —— 那个函数带「至少 1KB」的体积下限
//   (它是给整包响应判真假的),拿 12 字节的头去喂它会**永远返回 false**。
const isImageHead = (b) => {
  if (!b || b.length < 3) return false
  return (b[0] === 0xFF && b[1] === 0xD8) // JPEG
    || (b[0] === 0x89 && b[1] === 0x50) // PNG
    || (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) // GIF
    || b.toString('ascii', 0, 4) === 'RIFF' // WEBP
    || (b[0] === 0x42 && b[1] === 0x4D) // BMP
}
const pageFileOk = (full, size) => {
  const n = Number(size)
  if (!Number.isFinite(n) || n < MIN_PAGE_BYTES) return false
  try {
    const fd = fs.openSync(full, 'r')
    try {
      const head = Buffer.alloc(12)
      fs.readSync(fd, head, 0, 12, 0)
      return isImageHead(head)
    } finally { fs.closeSync(fd) }
  } catch (e) { return true } // 读不了头(被占用/权限)就按体积判,别把正常页判死
}

// 目录里「序号 → 文件名」的索引。按**数值**归一,位数不同也认:
// 老版本写过 001.jpg、新版本写 0001.jpg,续传必须两种都当「已下好」,否则就是整本重下留两套文件。
const buildExistingIndex = (dir) => {
  const map = new Map()
  try {
    for (const f of fs.readdirSync(dir)) {
      const m = /^(\d+)\./.exec(f)
      if (!m) continue
      const n = Number(m[1])
      if (!Number.isFinite(n) || n <= 0 || map.has(n)) continue
      map.set(n, f)
    }
  } catch (e) { /* 目录读不了 → 当没有旧文件 */ }
  return map
}

// ---------- 站点级错误识别(照 JHenTai eh_image_exception_matcher.dart)----------
// JHenTai 把「这一页失败」分成两类:
//   · 页面/节点问题(reParse)        → 换节点重试这一页
//   · 站点/账号问题(pause/pauseAll) → **整本停下来**,别再一页一页去撞 EH
// 实测最要命的是第二条:「This IP address has been temporarily banned due to an excessive
// request rate」——EH 对 IP 封禁时回的是 **HTTP 200 + 一句纯文本**,状态码完全正常。
// 旧实现把它当普通失败,于是每页再原地重试 8 次(退避合计约 19 秒)× 剩下的每一页,
// 一边被 ban 一边继续砸请求,表现就是「最后几张图永远卡在 133/135」。
const SITE_ERROR_PATTERNS = [
  { re: /temporarily banned|excessive request rate|automated mirroring/i, kind: 'banned', message: 'EH 临时封禁了这个 IP(请求过于频繁)。已暂停,等封禁解除后点「继续」。' },
  { re: /You have reached the image limit|not have sufficient GP to buy/i, kind: 'imageLimit', message: '已达图片配额上限,暂停全部下载。' },
  { re: /Downloading original files .* requires GP|requires GP, and you do not have enough/i, kind: 'gp', message: '原图需要 GP 额度,暂停等待额度恢复。' },
  { re: /Invalid token|Invalid request|An error has occurred/i, kind: 'reparse', message: '' }
]
const ehSiteErrorOf = (body) => {
  const s = String(body || '')
  if (!s) return null
  for (const p of SITE_ERROR_PATTERNS) {
    if (p.re.test(s)) return { kind: p.kind, message: p.message }
  }
  return null
}

// 图片页 → { url, originalUrl, reloadKey }
// reloadKey 是页面上「重试」链接里的 nl 值:EH 每个 H@H 节点挂了的时候,重取一次会换一个节点
// (JHenTai gallery_download_task_runner 的 _reParseImageUrlAndDownload 就是靠它换源的)
// ⚠ 换源重试必须能重新请求:request() 会把页面缓存 1 小时(照 JHenTai 的 EHCacheManager),
//   而「限速/封禁页」也是 200 —— 不清缓存的话,8 次重试拿到的全是同一份坏响应,
//   reloadKey 换节点的作用等于没有。JHenTai 是真重试(reParse 先 removeCacheByUrl),
//   所以这里也先清掉这一页的缓存再取。
const resolveImagePage = async (pageUrl, { proxy, cookie, reloadKey = '', fresh = false } = {}) => {
  const u = reloadKey
    ? pageUrl + (pageUrl.includes('?') ? '&' : '?') + 'nl=' + encodeURIComponent(reloadKey)
    : pageUrl
  if (fresh) {
    try { pageCacheDelete(u, cookie) } catch (e) { /* 忽略 */ }
    try { pageCacheDelete(pageUrl, cookie) } catch (e) { /* 忽略 */ }
  }
  const res = await request(u, { proxy, cookie, referer: pageUrl, timeout: 30000 })
  const body = res.body || ''
  const m = /<img[^>]*id="img"[^>]*src="([^"]+)"/i.exec(body) || /<img[^>]*src="([^"]+)"[^>]*id="img"/i.exec(body)
  // 原图:页面上那句「Download original 1280 x 1815」的链接。
  // 拿不到就留空 —— 调用方会退回正常图(与 JHenTai _downloadUrlFor 的兜底一致)。
  const om = /href="(https?:\/\/[^"]+)"[^>]*>[^<]*Download\s+original/i.exec(body)
  const nl = /return\s+nl\('([^']+)'\)/.exec(body)
  const siteErr = ehSiteErrorOf(body)
  return {
    url: m ? m[1] : '', originalUrl: om ? om[1] : '', reloadKey: nl ? nl[1] : '',
    siteError: siteErr
  }
}

// 下到一个文件。返回字节数。
// EH 出错时会回 HTML 页面,或者回**一句纯文本**并仍然给 200 —— 实测原图在高峰时段需要 GP,
// 回的就是 "Downloading original files ... requires GP" 这种纯文本。所以不能只看状态码,
// 必须按「图片魔数 + 体积」判一次,否则会把错误信息当漫画页存下来(JHenTai 也有对应的
// eh_image_exception_matcher,是同一个意思)。
const isImageBuffer = (buffer, contentType) => {
  if (!buffer || buffer.length < 1024) return false
  const ct = String(contentType || '').toLowerCase()
  if (ct.includes('text/') || ct.includes('html') || ct.includes('json')) return false
  const b = buffer
  return (b[0] === 0xFF && b[1] === 0xD8) // JPEG
    || (b[0] === 0x89 && b[1] === 0x50) // PNG
    || (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) // GIF
    || b.toString('ascii', 0, 4) === 'RIFF' // WEBP
    || (b[0] === 0x42 && b[1] === 0x4D) // BMP
}
const downloadFile = async (url, filePath, { proxy, cookie, referer, deadline = 0 } = {}) => {
  // ⚠ 以前只认 status === 200:H@H / CDN 一跳转(302)就直接抛 "http 302" ——
  //   整本下载里表现为「这一页永远失败」,封面链路上表现为「封面空白」。
  //   request() 已经会跟随 301/302/303/307/308(最多 5 跳),这里再兜一层:
  //   万一还剩 3xx(超过跳数上限等),就按 location 自己再跟两次;状态码则接受全部 2xx。
  let target = String(url || '')
  let res = null
  for (let hop = 0; hop < 3; hop += 1) {
    // 调用方给了总预算就按剩余时间收窄单次超时,别让每一跳都把 60s 走满
    const remain = deadline ? Math.max(1000, deadline - Date.now()) : IMAGE_TIMEOUT
    if (deadline && Date.now() >= deadline) throw new Error('timeout(总时长用尽)')
    res = await request(target, { proxy, cookie, referer, raw: true, timeout: Math.min(IMAGE_TIMEOUT, remain) })
    const status = res && res.status
    const location = res && res.headers && res.headers.location
    if (status >= 200 && status < 300) break
    if (/^3\d\d$/.test(String(status)) && location) {
      try { target = new URL(location, target).toString() } catch (e) { break }
      continue
    }
    break
  }
  const status = res && res.status
  if (!res || !(status >= 200 && status < 300) || !res.buffer || !res.buffer.length) {
    throw new Error('http ' + status)
  }
  if (!isImageBuffer(res.buffer, res.headers && res.headers['content-type'])) {
    const hint = res.buffer.slice(0, 160).toString('utf-8').replace(/\s+/g, ' ').trim()
    throw new Error('notImage: ' + hint)
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, res.buffer)
  return res.buffer.length
}

// ============================================================================
// 整本下载 —— 照搬 JHenTai 的「每页三阶段懒解析」模型
//
// 来源:lib/src/service/gallery_download/gallery_download_task_runner.dart
//
//   processImage(serialNo):
//     ① 该页已下载           -> 跳过
//     ② 已有图片直链         -> downloadImageTask
//     ③ 已有图片页 href      -> parseImageUrlTask   (取直链)
//     ④ 都没有               -> parseImageHrefTask  (取缩略图页里的 href)
//
// 为什么必须这样(旧实现的原罪):
//   旧版先 listGalleryPageLinks() 一次性收全所有页链接再下载。收链接依赖详情页的分页条,
//   而分页条解析一旦出错(实测:正则只匹配到 ptds 的「1」),pages=1 -> 只收 20 条链接
//   -> 每本都只下前 20 页,却被判「已完成」。整本的正确性全押在一次分页解析上。
//
//   JHenTai 不押这个:页号 N 落在哪个缩略图分页 = N ~/ thumbnailsCountPerPage,
//   只请求那**一页**详情页,用「Showing a - b of c images」里的 a/b 决定这批缩略图覆盖
//   哪几页,并用 c 校正总数。哪一页缺就只重取它所在的那一页,一页解析坏掉不牵连整本。
// ============================================================================

// 解析一个缩略图分页:
//   { from, to, count, thumbnails[href], currentPage, pageCount }
// from/to 都是 **0 基**页号(照 JHenTai: parseInt(group1) - 1)
const parseThumbnailsPage = (body) => {
  const s = String(body || '')
  const gp = /<p[^>]*class="gpc"[^>]*>([\s\S]*?)<\/p>/i.exec(s)
  const desc = (gp ? gp[1] : '').replace(/<[^>]+>/g, ' ').replace(/,/g, ' ')
  const m = /Showing\s+(\d+)\s*-\s*(\d+)\s*of\s+(\d+)\s+images/i.exec(desc)
  if (!m) return null
  const from = Math.max(0, Number(m[1]) - 1)
  const to = Math.max(from, Number(m[2]) - 1)
  const count = Number(m[3])
  // 缩略图 href 只从 #gdt 里取(JHenTai: document.querySelector('#gdt'))
  const gdt = /<div[^>]*id="gdt"([\s\S]*?)(?=<div[^>]*id="(?!gdt)|<\/body)/i.exec(s)
  const region = gdt ? gdt[1] : s
  const thumbnails = []
  // ① 常规缩略格:/s/<10位hash>/<gid>-<n>
  const re = /href="(https?:\/\/[^"]*\/s\/[0-9a-f]{10}\/\d+-\d+)"/gi
  // ② MPV(多页查看器)模式:/mpv/<gid>/<token>/#pageN
  //    照 JHenTai GalleryThumbnail.replacedMPVHref 换算成 /s/<hash>/<gid>-<n>。
  //    ⚠ 以前只认 ①,用户开了 MPV 的账号拿到的是 ②,整批缩略格会被判成「没有缩略图」
  //      → 直接抛 noThumbs,整本下不了。
  const reMpv = /href="(https?:\/\/[^"]*\/mpv\/(\d+)\/([^"#\/]+)\/?(?:#page(\d+))?)"/gi
  let t
  while ((t = re.exec(region))) thumbnails.push(t[1])
  if (!thumbnails.length) {
    const mpv = []
    let m2
    while ((m2 = reMpv.exec(region))) {
      const pageNo = m2[4] ? Number(m2[4]) : (mpv.length + 1)
      mpv.push({ href: m2[1], gid: m2[2], pageNo })
    }
    // MPV 的 hash 在缩略格的 data 属性里拿不到时退回原 href:
    // 真要下载还得有 originImageHash,拿不到就保持原样由调用方报错。
    for (const it of mpv) {
      const hashM = /data-origin-hash="([0-9a-f]{10,})"/i.exec(region.slice(Math.max(0, region.indexOf(it.href)), region.indexOf(it.href) + 300))
      if (hashM) {
        const u = new URL(it.href)
        thumbnails.push(u.origin + '/s/' + hashM[1].slice(0, 10) + '/' + it.gid + '-' + it.pageNo)
      }
    }
  }
  // 分页条最后一个页码(照 JHenTai:_detailPageDocument2ThumbnailsPageCount 取倒数第二个 td)
  const pager = /<table[^>]*class="ptt"[\s\S]*?<\/table>/i.exec(s)
  let pageCount = 0
  if (pager) {
    const nums = []
    const rn = /[?&]p=(\d+)/g
    let n
    while ((n = rn.exec(pager[0]))) nums.push(Number(n[1]))
    pageCount = nums.length ? Math.max(...nums) + 1 : 1
  }
  return { from, to, count, thumbnails, pageCount }
}

// 每页三阶段里「取图片页 href」这一步:只请求这一批缩略图所在的那一个分页
const fetchThumbnailsPage = async (galleryUrl, pageIndex, { proxy, cookie, gate, fresh = false } = {}) => {
  const u = pageIndex <= 0
    ? galleryUrl
    : galleryUrl + (galleryUrl.includes('?') ? '&' : '?') + 'p=' + pageIndex
  if (fresh) { try { pageCacheDelete(u, cookie) } catch (e) { /* 忽略 */ } }
  if (gate && gate.acquire) await gate.acquire()
  const doReq = () => request(u, { proxy, cookie, timeout: 20000, referer: galleryUrl })
  const res = gate && gate.slot ? await gate.slot(doReq) : await doReq()
  const info = parseThumbnailsPage(res && res.body)
  if (!info || !info.thumbnails.length) {
    const err = new Error('noThumbs: ' + String((res && res.body) || '').replace(/\s+/g, ' ').slice(0, 80))
    const se = ehSiteErrorOf(res && res.body)
    if (se && se.kind !== 'reparse') { err.siteError = se.kind; err.siteMessage = se.message }
    throw err
  }
  return info
}

// 单页重下用的「按页号取图片页 href」—— 只碰**这一页所在的那个缩略图分页**。
//
// 为什么不能再走 listGalleryPageLinks:
//   那是「整本下载」用的收链接入口,limit 5000 / maxPages 200,一本 584 页的画廊要
//   并发翻 30 个分页,每个分页还要重试 5 次 × 20s。站点限速/代理抽风时,一次点击就能
//   把请求挂上好几分钟;浏览器同源只有 6 条连接,点几次「重新下载」就把连接池占满,
//   整个界面连图片和 SSE 都发不出去 —— 用户看到的正是「点着点着全都没反应,刷新一直转圈」。
//
// JHenTai 的口径(processImage 的 ④):页号 N 落在 floor(N / 每页缩略图数) 那个分页上,
// 只取那一页,用 "Showing a - b of c images" 里的 from 算出格内偏移。
// 正常情况最多 2 个请求(第 0 页拿每页条数;非第 0 页再取目标分页),与小节内容无关。
//
// 返回 { href, total, perPage, pageIndex, from };href 为空表示页号越界。
const resolvePageHrefByIndex = async (galleryUrl, index, { proxy, cookie, gate, maxAttempts = 3 } = {}) => {
  if (!galleryUrl) throw new Error('noUrl')
  const idx = Math.max(0, Number(index) | 0)
  let first = null
  let lastErr = null
  for (let attempt = 0; attempt < Math.max(1, maxAttempts); attempt++) {
    try {
      first = await fetchThumbnailsPage(galleryUrl, 0, { proxy, cookie, gate, fresh: attempt > 0 })
      break
    } catch (e) {
      lastErr = e
      // 站点级封禁/限速:重试也没用,交给调用方按 waiting 语义处理
      if (e && e.siteError) throw e
      await sleep(Math.min(4000, 500 * Math.pow(2, attempt)))
    }
  }
  if (!first) throw (lastErr || new Error('noThumbs'))
  const perPage = Math.max(1, (first.thumbnails || []).length)
  const pageIndex = Math.floor(idx / perPage)
  // 页号超过 EH 自己声明的总页数:直接返回空 href(调用方回 noPage),
  // 不去请求一个不存在的分页 —— 那一页只会回「无缩略格」,错误里还带着整段 HTML。
  const declared = Number(first.count) || 0
  if (declared > 0 && idx >= declared) {
    return { href: '', total: declared, perPage, pageIndex, from: Math.max(0, Number(first.from) || 0) }
  }
  let info = first
  if (pageIndex > 0) {
    let got = null
    for (let attempt = 0; attempt < Math.max(1, maxAttempts); attempt++) {
      try {
        got = await fetchThumbnailsPage(galleryUrl, pageIndex, { proxy, cookie, gate, fresh: attempt > 0 })
        break
      } catch (e) {
        lastErr = e
        if (e && e.siteError) throw e
        await sleep(Math.min(4000, 500 * Math.pow(2, attempt)))
      }
    }
    if (!got) throw (lastErr || new Error('noThumbs'))
    info = got
  }
  const from = Math.max(0, Number(info.from) || 0)
  const off = idx - from
  const thumbs = info.thumbnails || []
  // 偏移越界说明「这一页不在这一批里」(分页条解析异常):退回按 perPage 直接算一次,
  // 仍取不到才认为越界 —— 不能静默返回空,否则界面又是一个「点了没反应」。
  const href = (off >= 0 && off < thumbs.length) ? thumbs[off] : ''
  return { href, total: Number(info.count) || 0, perPage, pageIndex, from }
}

// 整本下载。state: { stopped:false } 由外面持有,暂停时置 stopped = true。
// onProgress(update) 会被频繁调用(每张图一次),调用方负责节流/合并。
const runGalleryDownload = async ({
  galleryUrl, title, saveDir, original = false, proxy, cookie,
  concurrency = DEFAULT_CONCURRENCY, speedLimit = 0, state = {}, onProgress = () => {},
  dir: fixedDir = '', pageCount: knownPageCount = 0, pageRate = 0, pageRateSec = 0,
  maxPerPeriod = 0, periodSec = 1, gate = null
} = {}) => {
  if (!galleryUrl) throw new Error('noUrl')
  if (!saveDir) throw new Error('noSaveDir')
  const limiter = createRateLimiter(speedLimit)
  const reqTick = createRequestTicker(maxPerPeriod, periodSec)
  const ratePages = Math.max(0, Number(pageRate) || 0)
  const rateSec = Math.max(0, Number(pageRateSec) || 0)
  const pageLimiter = (ratePages > 0 && rateSec > 0) ? { n: 0, until: 0 } : null
  const pageTick = async () => {
    if (!pageLimiter) return
    pageLimiter.n += 1
    if (pageLimiter.n >= ratePages) {
      const wait = pageLimiter.until - Date.now()
      if (wait > 0) await sleep(Math.min(wait, 60000))
      pageLimiter.n = 0
      pageLimiter.until = Date.now() + rateSec * 1000
    }
  }
  const tick = async () => { if (reqTick) await reqTick.acquire() }

  // ---------- 1. 先取第 0 个缩略图分页:拿到真实总页数与每页缩略图条数 ----------
  onProgress({ total: 0, done: 0, failed: 0, bytes: 0, phase: 'links', linkCount: 0 })
  let firstPage = null
  let lastErr = null
  for (let attempt = 0; attempt < 5; attempt++) {
    if (state.stopped) throw new Error('stopped')
    try {
      await tick()
      firstPage = await fetchThumbnailsPage(galleryUrl, 0, { proxy, cookie, gate, fresh: attempt > 0 })
      break
    } catch (e) {
      lastErr = e
      if (e && e.siteError) throw e
      await sleep(Math.min(4000, 400 * Math.pow(2, attempt)))
    }
  }
  if (!firstPage) {
    const se = lastErr && lastErr.siteError
    if (se) throw lastErr
    throw new Error('linksFailed: ' + String((lastErr && lastErr.message) || 'request failed'))
  }
  const thumbPerPage = Math.max(1, firstPage.thumbnails.length)
  // ★ 总数以 EH 的「of N images」为准(它才是权威);取不到才用调用方传的
  const total = Math.max(
    Number(firstPage.count) || 0,
    Math.max(0, Number(knownPageCount) || 0),
    firstPage.thumbnails.length
  )

  // ---------- 2. 目录(与旧版同一套规则,续传必须沿用) ----------
  let dir = ''
  if (fixedDir) {
    dir = path.isAbsolute(fixedDir) ? fixedDir : path.join(saveDir, fixedDir)
    try { fs.mkdirSync(dir, { recursive: true }) } catch (e) { /* 建不了再用推断 */ }
  }
  if (!dir || !fs.existsSync(dir)) {
    const gidMatch = /\/g\/(\d+)\//.exec(galleryUrl)
    const gid = gidMatch ? gidMatch[1] : ''
    const plainName = sanitizeName(title)
    const prefixedName = gid ? gid + ' - ' + plainName : plainName
    let dirName = plainName
    try {
      if (gid && fs.existsSync(path.join(saveDir, prefixedName))) {
        dirName = prefixedName
      } else if (fs.existsSync(path.join(saveDir, plainName))) {
        let own = false
        try {
          own = fs.readdirSync(path.join(saveDir, plainName)).some(f => /^\d+\.[A-Za-z0-9]+$/.test(f) && fs.statSync(path.join(saveDir, plainName, f)).size > 0)
        } catch (e) { /* 读不了就当不是 */ }
        dirName = own ? plainName : prefixedName
      }
    } catch (e) { /* 读不了目录就当不存在 */ }
    dir = path.join(saveDir, dirName)
  }
  const resolvedRoot = path.resolve(saveDir)
  const resolvedDir = path.resolve(dir)
  if (resolvedDir !== resolvedRoot && !resolvedDir.startsWith(resolvedRoot + path.sep)) {
    throw new Error('outsideSaveDir: ' + resolvedDir)
  }
  dir = resolvedDir
  fs.mkdirSync(dir, { recursive: true })

  // ---------- 3. 断点续传:先认磁盘上已经完好的页 ----------
  const havePage = new Set()
  let existingBytes = 0
  try {
    for (const f of fs.readdirSync(dir)) {
      const m = /^(\d+)\.[a-z0-9]+$/i.exec(f)
      if (!m) continue
      const n = Number(m[1])
      if (!Number.isFinite(n) || n < 1 || n > total) continue
      const full = path.join(dir, f)
      const st = fs.statSync(full)
      if (pageFileOk(full, st.size)) { havePage.add(n); existingBytes += st.size }
    }
  } catch (e) { /* 读不了就按 0 开始 */ }

  const update = {
    total, done: havePage.size, failed: 0, bytes: existingBytes, imageCount: total
  }
  onProgress({ ...update, dir })

  const pad = indexPad(dir, total)

  // ---------- 4. 每页三阶段(照 JHenTai) ----------
  // imageHrefs[serialNo]   = 图片页地址(第 N 页缩略图里给的)
  // imageUrls[serialNo]    = 已解析出的直链 { url, originalUrl, ext }
  const imageHrefs = new Array(total).fill(null)
  const imageUrls = new Array(total).fill(null)
  // ⚠ 两个 Map 必须分开(这里踩过坑):
  //   pageInfo   = 分页号 -> 已解析的 { from,to,count,thumbnails }(同步数据)
  //   pageFlight = 分页号 -> 正在飞的 Promise(并发合并)
  //   第一版把两者塞进同一个 Map,set 的是 Promise、另一处 set 的是对象,
  //   于是 await 拿到的可能是对象(跳过解析)也可能是 Promise —— 行为不确定,
  //   实测表现为「个别页永远不下载、也不计入 failed」。
  const pageInfo = new Map()
  const pageFlight = new Map()

  // 把某一分页的缩略图 href 摊到「按页号」的数组上
  // ⚠ key 必须统一用 'p'+pageIndex:第一版这里 set 的是数字 key,ensureHref 查的是字符串 key,
  //   两边对不上 -> 第 0 页永远被判成「没取过」-> 每页都重新请求 + 死循环重试。
  const absorbPage = (info, pageIndex) => {
    pageInfo.set(pageIndex, info)
    for (let i = info.from; i <= info.to; i++) {
      const href = info.thumbnails[i - info.from]
      if (href) imageHrefs[i] = href
    }
  }
  absorbPage(firstPage, 0)

  // 取「第 serialNo 页」所在的缩略图分页(必要时请求;同页并发只请求一次)
  const ensureHref = async (serialNo) => {
    if (imageHrefs[serialNo]) return imageHrefs[serialNo]
    const pageIndex = Math.floor(serialNo / thumbPerPage)
    // ① 已经解析过这一分页:直接从缓存把 href 摊过来
    const known = pageInfo.get(pageIndex)
    if (known) {
      absorbPage(known, pageIndex)
      if (imageHrefs[serialNo]) return imageHrefs[serialNo]
    }
    // ② 没有就请求;同一个分页并发只发一次
    let flight = pageFlight.get(pageIndex)
    if (!flight) {
      flight = (async () => {
        await tick()
        return fetchThumbnailsPage(galleryUrl, pageIndex, { proxy, cookie, gate })
      })()
      pageFlight.set(pageIndex, flight)
    }
    let info = null
    try {
      info = await flight
    } catch (e) {
      pageFlight.delete(pageIndex)   // 失败不缓存,下次还能重试
      throw e
    }
    if (info && info.thumbnails) absorbPage(info, pageIndex)
    return imageHrefs[serialNo] || null
  }

  // 换源重试:直链失效(死 H@H 节点)时重取图片页换节点
  const resolveUrlOnce = async (href, reloadKey, fresh) => {
    await tick()
    if (gate && gate.acquire) await gate.acquire()
    return resolveImagePage(href, { proxy, cookie, reloadKey, fresh })
  }

  const downloadOne = async (serialNo) => {
    const index = serialNo + 1
    const name = String(index).padStart(pad, '0')

    // 阶段①:已下好(续传命中)
    if (havePage.has(index)) return 'skip'

    // 阶段③→④:先要 href,再要直链
    let href = await ensureHref(serialNo)
    if (!href) throw new Error('页链接缺失(EH 限速时该页的缩略图分页可能没取到)')

    let info = imageUrls[serialNo]
    let reloadKey = (info && info.reloadKey) || ''
    const maxAttempts = 8
    let lastError = null
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (state.stopped) throw new Error('stopped')
      try {
        if (!info) {
          info = await resolveUrlOnce(href, reloadKey, attempt > 0)
          imageUrls[serialNo] = info
        }
        reloadKey = info.reloadKey || reloadKey
        // 站点级错误(封禁/配额):整本停,不再逐页撞
        if (info.siteError && info.siteError.kind !== 'reparse') {
          const err = new Error('siteError: ' + info.siteError.kind)
          err.siteError = info.siteError.kind
          err.siteMessage = info.siteError.message
          throw err
        }
        // 原图只下原图;该页压根没有原图链接时才用普通图
        const target = original ? (info.originalUrl || info.url) : info.url
        if (!target) { lastError = new Error('noImageUrl'); info = null; continue }
        const full = path.join(dir, name + '.' + extOf(target))
        // ★ 单页总时长上限(照 JHenTai 的 receiveTimeout 语义):
        //   死节点会「连上了但一个字节都不给」,socket 一直不报错。
        //   以前只靠 request 的 60s 单次超时,8 次重试 = 最坏 8 分钟**,worker 被一页拖死,
        //   表现就是「整本停在第 N 页,既不动也不报错」。这里给整页一个硬上限。
        const pageDeadline = Date.now() + PAGE_TOTAL_BUDGET_MS
        const dl = () => downloadFile(target, full, { proxy, cookie, referer: href, deadline: pageDeadline })
        const bytes = gate && gate.slot ? await gate.slot(dl) : await dl()
        havePage.add(index)
        update.done = havePage.size
        update.bytes += bytes
        if (limiter) await limiter.add(bytes)
        if (pageLimiter) await pageTick()
        onProgress({ ...update, dir })
        return 'ok'
      } catch (e) {
        lastError = e
        if (e && e.siteError) throw e
        // 原图被 GP 挡下:整本停下来等额度
        if (original && /requires GP|not have enough|gp\b/i.test(String((e && e.message) || ''))) {
          update.gpBlocked = (update.gpBlocked || 0) + 1
          update.lastError = String(e.message)
          state.stopped = true
          const err = new Error('siteError: gp')
          err.siteError = 'gp'
          throw err
        }
        // 直链坏了:丢掉已解析的直链,下一轮重取图片页换 H@H 节点
        info = null
        imageUrls[serialNo] = null
        await sleep(Math.min(3200, 400 * Math.pow(2, Math.min(attempt, 3))))
      }
    }
    throw lastError || new Error('downloadFailed')
  }

  // ---------- 5. 并发跑完 0..total-1 ----------
  let cursor = 0
  const worker = async () => {
    for (;;) {
      if (state.stopped) return
      const serialNo = cursor++
      if (serialNo >= total) return
      if (havePage.has(serialNo + 1)) { onProgress({ ...update, dir }); continue }
      try {
        await downloadOne(serialNo)
      } catch (e) {
        if (e && e.siteError) {
          update.lastError = e.siteMessage || e.siteError
          if (!update.siteBlocked) update.siteBlocked = e.siteError
          state.stopped = true
          return
        }
        if (String((e && e.message) || '') === 'stopped') return
        update.failed += 1
        update.lastError = String((e && e.message) || e)
        onProgress({ ...update, dir })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, total)) }, () => worker()))
  void lastErr

  // ---------- 6. 收尾对账:以磁盘上真实完好的页为准 ----------
  const missingPages = []
  for (let n = 1; n <= total; n++) if (!havePage.has(n)) missingPages.push(n)
  update.done = havePage.size
  update.missing = missingPages.length
  if (missingPages.length) {
    update.missingRanges = (() => {
      const out = []
      let s = missingPages[0]; let prev = missingPages[0]
      for (let k = 1; k < missingPages.length; k++) {
        const n = missingPages[k]
        if (n === prev + 1) { prev = n; continue }
        out.push(s === prev ? String(s) : s + '-' + prev)
        s = n; prev = n
      }
      out.push(s === prev ? String(s) : s + '-' + prev)
      return out.join(',')
    })()
    update.lastError = update.lastError || ('缺 ' + missingPages.length + ' 页: ' + update.missingRanges)
  } else {
    update.missingRanges = ''
  }
  onProgress({ ...update, dir, finished: true, stopped: !!state.stopped })
  return {
    dir, ...update, stopped: !!state.stopped,
    siteBlocked: update.siteBlocked || '',
    missing: missingPages.length
  }
}

// 单页下载:url 已经是图片地址(阅读器里解析好的);original 时优先用 originalUrl,
// 没有就现取一次图片页拿原图(JHenTai 的 reParse 同思路)。
// ⚠️ 和整本下载一样要「换源重试」:实测单页也会落在死 H@H 节点上(带非标端口的那些
// TLS 直接断),这时按 pageUrl 重取图片页就能拿到另一个节点的地址。
const downloadOnePage = async ({ url, originalUrl, pageUrl, original = false, saveDir, name, proxy, cookie } = {}) => {
  if (!saveDir) throw new Error('noSaveDir')
  let target = original ? (originalUrl || '') : (url || '')
  let reloadKey = ''
  let lastErr = null
  for (let attempt = 0; attempt < 6; attempt++) {
    if (!target && pageUrl) {
      const r = await resolveImagePage(pageUrl, { proxy, cookie, reloadKey })
      reloadKey = r.reloadKey || reloadKey
      // 原图只下原图,不退回普通图(拿不到就报错,让用户等额度恢复);只有这一页压根没原图链接时才用普通图
      target = original ? (r.originalUrl || r.url) : r.url
    }
    if (target) {
      const filePath = path.join(saveDir, sanitizeName(name) + '.' + extOf(target))
      try {
        const bytes = await downloadFile(target, filePath, { proxy, cookie, referer: pageUrl || url })
        return { path: filePath, bytes }
      } catch (e) {
        lastErr = e
      }
    } else {
      lastErr = lastErr || new Error('noUrl')
    }
    // 换源再试:清掉 target,下一轮靠 pageUrl 重新解析
    target = ''
    if (!pageUrl) break
    await sleep(400)
  }
  throw lastErr || new Error('noUrl')
}

module.exports = {
  sanitizeName, extOf, resolveImagePage, downloadFile, runGalleryDownload, downloadOnePage,
  // 缩略图分页解析(照 JHenTai detailPage2RangeAndThumbnails):单页重下 / 诊断也要同一套口径
  parseThumbnailsPage, fetchThumbnailsPage,
  // 单页重下:按页号只取「该页所在的那个缩略图分页」,不再收全本链接
  resolvePageHrefByIndex,
  // 滑动窗口请求节流:紳士漫畫下载(index.js 的 wnacg-download)复用同一套算法,
  // 免得两处限速行为不一致。
  createRequestTicker,
  // 文件名位数规则对外暴露:单页重下(index.js 的 eh-download-page-by-index)必须用同一套,
  // 否则「单页重下」会按另一个位数存成第二个文件,整本续传就永远认为这页没下好。
  PAD_MIN, indexPad, buildExistingIndex
}