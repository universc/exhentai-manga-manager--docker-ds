// EH 在线漫画库:站点/来源 URL 与漫画列表页解析。
//
// 口径来自 JHenTai-8.0.16-334:
//   - lib/src/consts/eh_consts.dart           站点与各来源 URL
//   - lib/src/utils/eh_spider_parser.dart     列表页 HTML 的解析(四种版式 + gid 游标翻页 + 评分偏移)
//
// 只做「取列表 + 解析」,不涉及下载入库:HTML 由主进程现成的 get-ex-webpage 通道取回
// (带 Cookie 与代理),这里用 DOMParser 解析 —— 与 SearchDialog.vue 的 resolveEhentaiResult 同一套做法。

export const EH_ONLINE_ID = 'eh-online'
export const EX_HOST = 'exhentai.org'
export const EH_HOST = 'e-hentai.org'

// 是否已填登录 Cookie(ipb_member_id + ipb_pass_hash 是 EH 登录态的必备两项)
export const hasEhCookies = (setting) => {
  const s = setting || {}
  return !!(String(s.ipb_member_id || '').trim() && String(s.ipb_pass_hash || '').trim())
}

// 有有效 igneous 才走 exhentai.org;否则走 e-hentai.org
// ('' / 'null' / 'mystery' / 'deleted' 都是"没有 igneous"的写法,照 JHenTai 的判法)
export const useExSite = (setting) => {
  const v = String((setting || {}).igneous || '').trim()
  return !!v && v !== 'null' && v !== 'mystery' && v !== 'deleted'
}

export const ehHost = (setting) => (useExSite(setting) ? EX_HOST : EH_HOST)

// 列表页 URL。
// source: front(首页) / favorites(收藏) / search(关键词搜索)
// cursor: EH 的 gid 游标(上一页/下一页由页面里的 #uprev / #unext 给出,参数名是 prev / next)
// filter: 「筛选」翻译过来的 EH 查询参数(见 ehFilter.js 的 ehFilterParams),缺省就是不加任何筛选
export const ehListUrl = (setting, { source = 'front', query = '', cursor = null, host = '', filter = null } = {}) => {
  const h = host || ehHost(setting)
  const params = []
  const kw = String(query || '').trim()
  // 语言照 JHenTai 的做法并进 f_search(写进查询串:`language:"chinese"`)
  let search = kw
  if (filter && filter.language) search = (search ? search + ' ' : '') + `language:"${filter.language}"`
  if (search) params.push('f_search=' + encodeURIComponent(search))
  if (filter) {
    if (filter.fCats) params.push('f_cats=' + filter.fCats)
    if (filter.expunged) params.push('f_sh=on')
    if (filter.torrents) params.push('f_sto=on')
    if (filter.pageAtLeast != null) params.push('f_spf=' + filter.pageAtLeast)
    if (filter.pageAtMost != null) params.push('f_spt=' + filter.pageAtMost)
    if (filter.minimumRating > 1) params.push('f_srdd=' + filter.minimumRating)
  }
  if (cursor) params.push('next=' + encodeURIComponent(String(cursor)))
  const qs = params.length ? '?' + params.join('&') : ''
  if (source === 'favorites') return `https://${h}/favorites.php${qs}`
  return `https://${h}/${qs}`
}

const absUrl = (href, host) => {
  const h = String(href || '').trim()
  if (!h) return ''
  if (/^https?:\/\//i.test(h)) return h
  if (h.startsWith('//')) return 'https:' + h
  return `https://${host}/${h.replace(/^\/+/, '')}`
}

// 评分:EH 用 .ir 的 style="background-position:-Xpx -Ypx" 表示星级(JHenTai _parseGalleryRating)
const parseRating = (row) => {
  const style = row.querySelector('.ir') ? (row.querySelector('.ir').getAttribute('style') || '') : ''
  const offs = [...style.matchAll(/(-?\d+)px/g)].map(m => Number(m[1]))
  if (offs.length < 2) return 0
  let value = 5 + offs[0] / 16
  if (offs[1] === -21) value -= 0.5
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(5, Math.round(value * 2) / 2))
}

const intOf = (text) => {
  const m = /(\d+)/.exec(String(text || ''))
  return m ? Number(m[1]) : null
}

// 列表行里的标签:EH 每行的 .gt / .gtl / .gtw 带 title="namespace:tag"
const parseRowTags = (row) => {
  const out = {}
  for (const el of row.querySelectorAll('.gt, .gtl, .gtw')) {
    const pair = el.getAttribute('title') || ''
    const i = pair.indexOf(':')
    if (i <= 0) continue
    const cat = pair.slice(0, i).trim() || 'misc'
    const tag = pair.slice(i + 1).trim()
    if (!tag) continue
    if (!out[cat]) out[cat] = []
    if (!out[cat].includes(tag)) out[cat].push(tag)
  }
  return out
}

// 页数:照 JHenTai 的口径按版式取单元格(compact / extended / 网格),
// 都取不到时退回整行文本里的 "NN pages"。
// ⚠️ 兜底正则不能写 \b:列表里文本是连在一起的("66 pages" 后面紧跟日期),`pages\b` 匹配不到。
const PAGE_COUNT_CELLS = [
  ['.gl4c.glhide > div', 1], // compact
  ['.gl3e > div', 4], // extended
  ['.gl5t > div:nth-child(1) > div', 1] // 网格版式
]
const parsePageCount = (row) => {
  for (const [sel, idx] of PAGE_COUNT_CELLS) {
    const divs = row.querySelectorAll(sel)
    if (divs.length > idx) {
      const n = intOf(divs[idx].textContent)
      if (n !== null) return n
    }
  }
  const m = /(\d+)\s*pages(?![a-z])/i.exec(row.textContent || '')
  return m ? Number(m[1]) : null
}

// 列表页里「已收藏」的标记是封面框的 border-color;照 JHenTai 的颜色→分类索引表换算
// (lib/src/config/ui_config.dart:104-115 favoriteTagIndex)
const FAVORITE_TAG_INDEX = {
  '000': 0, f00: 1, fa0: 2, dd0: 3, '080': 4, '9f4': 5, '4bf': 6, '00f': 7, '508': 8, e8e: 9
}
const parseFavoriteTagIndex = (row) => {
  const m = /border-color:\s*#?([0-9a-f]{3})\b/i.exec(row.outerHTML || '')
  if (!m) return null
  const idx = FAVORITE_TAG_INDEX[m[1].toLowerCase()]
  return idx === undefined ? null : idx
}

// 一行 → 一个画廊。四种版式的选择器都试一遍(JHenTai _parseCompact/Extended/Thumbnail/MinimalGallery)
const parseRow = (row, host) => {
  const linkEl = row.querySelector('.gl3c.glname > a')
    || row.querySelector('.gl1e > div > a')
    || row.querySelector('.gl3m.glname > a')
    || row.querySelector('a[href*="/g/"]')
  const href = linkEl ? (linkEl.getAttribute('href') || '') : ''
  if (!/\/g\/\d+\/[0-9a-z]+/i.test(href)) return null
  const img = row.querySelector('img')
  const cnEl = row.querySelector('.cn') || row.querySelector('.gl1m.glcat > div') || row.querySelector('.cs')
  const glink = row.querySelector('.glink')
  const url = absUrl(href, host)
  return {
    // 在线项:和本地书区分开(on: true),书架点击逻辑据此走"打开网页"而不是内置阅读器
    id: 'eh:' + url,
    online: true,
    url,
    title: glink ? (glink.textContent || '').trim() : '',
    category: cnEl ? (cnEl.textContent || '').trim() : '',
    // 原始英文分类(Misc / Doujinshi / Manga …)。
    // 列表页的分类节点会按界面语言翻成中文(「杂项」),而 EH 的 f_cats 与筛选里的
    // 分类键都是英文名 —— 留着原文,黑名单里写英文分类名才能命中。
    categoryEn: cnEl ? ((cnEl.getAttribute('title') || '').trim() || (cnEl.textContent || '').trim()) : '',
    cover: img ? (img.getAttribute('data-src') || img.getAttribute('src') || '') : '',
    pageCount: parsePageCount(row),
    rating: parseRating(row),
    tags: parseRowTags(row),
    // 账号收藏状态:null = 没收藏,0-9 = 在第几个收藏夹(JHenTai gallery.favoriteTagIndex)
    favcat: parseFavoriteTagIndex(row)
  }
}

const cursorOf = (doc, id) => {
  const href = doc.querySelector('#' + id) ? (doc.querySelector('#' + id).getAttribute('href') || '') : ''
  const m = /(?:next|prev)=(\d+)/.exec(href)
  return m ? m[1] : null
}

// 明确可识别的失败页(其余情况交给「没有画廊」的兜底)
const detectError = (html) => {
  const h = html || ''
  // 站点实际文案是 "This IP address has been temporarily banned"(不是 Your),
  // 以前只认 "Your IP address" 所以从没匹配上 —— 封禁期只会显示笼统的「获取失败」。
  if (/(?:Your|This) IP address has been temporarily banned|excessive request rate/i.test(h)) return 'ipBanned'
  if (/509 (Bandwidth|Error)|Bandwidth Limit Exceeded/i.test(h)) return 'ipBanned'
  if (/sadpanda|sad panda/i.test(h)) return 'notLoggedIn'
  // EH 的「成人内容确认」中间页:访问带 R18/R18G 或敏感标签的画廊时,
  // 站点先回一张只有「是否继续」按钮的页面(不是画廊页,没有 #gn / #gdt)。
  // 以前这里不认它,于是被当成「解析不出来」→ 详情/预览/下载全失败。
  // 带上 nw=1 Cookie 就不会走到这个页面(见 modules/ehLogin.js 的 EH_ALWAYS_COOKIES);
  // 这里留一条兜底,是为了万一 Cookie 被站点忽略时能给用户一句准确的话。
  if (!/id="gn"/.test(h) && /This gallery is for adults|are you sure you want to continue|I understand|agree to (view|continue)/i.test(h)) {
    return 'needConfirm'
  }
  return ''
}

// 解析列表页 HTML。
// 返回 { galleries, nextGid, prevGid, totalText, error }
//   error: '' | 'empty' | 'parse' | 'noList' | 'ipBanned' | 'notLoggedIn'
export const parseGalleryList = (html, host = EH_HOST) => {
  const out = { galleries: [], nextGid: null, prevGid: null, totalText: '', error: '' }
  if (!html || typeof html !== 'string') { out.error = 'empty'; return out }
  const known = detectError(html)
  if (known) { out.error = known; return out }
  let doc
  try {
    doc = new DOMParser().parseFromString(html, 'text/html')
  } catch (e) {
    out.error = 'parse'
    return out
  }
  const table = doc.querySelector('.itg.gltm, .itg.gltc, .itg.glte, .itg.gld')
  if (!table) { out.error = 'noList'; return out }

  // 表格版式用 tbody > tr;网格版式(.itg.gld)是 div —— 两条路都兜住
  let rows = [...table.querySelectorAll('tbody > tr')]
  if (!rows.length) rows = [...table.querySelectorAll('div')].filter(d => d.querySelector('a[href*="/g/"]'))
  rows = rows.filter(r => !r.querySelector('th')) // 去掉表头行

  const seen = new Set()
  for (const row of rows) {
    const g = parseRow(row, host)
    if (!g || !g.url || seen.has(g.url)) continue
    seen.add(g.url)
    out.galleries.push(g)
  }
  out.nextGid = cursorOf(doc, 'unext')
  out.prevGid = cursorOf(doc, 'uprev')
  const st = doc.querySelector('.searchtext')
  out.totalText = st ? (st.textContent || '').trim() : ''
  return out
}

// 「从剪贴板粘贴 Cookie」:把浏览器里复制来的一整串(Cookie 头 / document.cookie / 开发者工具里的键值对)
// 里的四项抽出来(JHenTai login_page_logic.dart 的 _autoDetectClipboard / pasteCookie 同口径)
export const parseCookieString = (text) => {
  const s = String(text || '')
  const pick = (name) => {
    const m = new RegExp(name + '\\s*[=:]\\s*"?([^;\\s"\\n]+)"?', 'i').exec(s)
    return m ? m[1].trim() : ''
  }
  return {
    igneous: pick('igneous'),
    ipb_pass_hash: pick('ipb_pass_hash'),
    ipb_member_id: pick('ipb_member_id'),
    star: pick('star')
  }
}

// ---------- 画廊详情页(/g/<gid>/<token>/)----------
// 口径来自 JHenTai detailPage2GalleryAndDetailAndApikey / _detailPageDocument2Tags /
// _detailPageDocument2Thumbnails:#gn 标题、#gj 日文标题、#gd1 封面、#gdc 分类、
// #gdd 信息表(Posted / Length / Language 等)、#gdn 上传者、#grt2 评分、#taglist 标签、#gdt 页预览。
const detailLabelValue = (doc) => {
  const out = {}
  for (const tr of doc.querySelectorAll('#gdd tr')) {
    const k = tr.querySelector('.gdt1')
    const v = tr.querySelector('.gdt2')
    if (k && v) out[(k.textContent || '').trim().toLowerCase().replace(/:\s*$/, '')] = (v.textContent || '').trim()
  }
  return out
}

// 详情页标签:每行 <td class="tc">language:</td><td><div id="td_language:chinese" class="gt"><a>chinese</a>
const parseDetailTags = (doc) => {
  const out = {}
  for (const tr of doc.querySelectorAll('#taglist tr')) {
    const ns = (tr.querySelector('td.tc')?.textContent || '').trim().replace(/:\s*$/, '') || 'misc'
    for (const div of tr.querySelectorAll('td:nth-child(2) div')) {
      const id = div.getAttribute('id') || ''
      let tag = (div.querySelector('a')?.textContent || '').trim()
      if (!tag) {
        const k = id.indexOf(':')
        tag = (k > 0 ? id.slice(k + 1) : id.replace(/^[a-z]+_/i, '')).replace(/_/g, ' ').trim()
      } else {
        tag = tag.replace(/_/g, ' ')
      }
      if (!tag) continue
      if (!out[ns]) out[ns] = []
      if (!out[ns].includes(tag)) out[ns].push(tag)
    }
  }
  return out
}

// 详情页页预览缩略图(导出给「详情界面/侧栏」做分页续拉)。⚠ 真实页面(#gdt class="gt200")是「雪碧图」:所有页共用同一张 url,
// 靠 style 里的 width/height 与 background-position 的 -Npx 偏移定位第几页(见 JHenTai offSet 的处理)。
export const parseGalleryThumbs = (doc, host) => {
  const roots = [...doc.querySelectorAll('#gdt > a')]
  if (!roots.length) roots.push(...doc.querySelectorAll('#gdt a'))
  const out = []
  const seen = new Set()
  for (const a of roots) {
    const href = a.getAttribute('href') || ''
    if (!href || seen.has(href)) continue
    const styled = a.querySelector('[style*="url("]') || a.querySelector('div[style]')
    if (!styled) continue
    const style = styled.getAttribute('style') || ''
    const um = /url\(\s*['"]?([^'")]+)['"]?\s*\)/.exec(style)
    if (!um) continue
    const wm = /width:\s*(\d+)px/.exec(style)
    const hm = /height:\s*(\d+)px/.exec(style)
    const om = /\)\s*-\s*(\d+)px/.exec(style)
    seen.add(href)
    out.push({
      href: absUrl(href, host),
      thumb: absUrl(um[1], host),
      width: wm ? Number(wm[1]) : null,
      height: hm ? Number(hm[1]) : null,
      offsetX: om ? Number(om[1]) : 0
    })
  }
  // 整张雪碧图的总宽 = max(每格 offsetX + 单格宽)。
  // 预览格子要用 CSS 变量做缩放(拖宽时零 JS 重算),必须知道原图总宽,
  // 才能把 background-size 写成「总宽 × 缩放比」;否则只会显示第一格。
  const spriteWidth = out.reduce((mx, t) => Math.max(mx, (t.offsetX || 0) + (t.width || 0)), 0)
  if (spriteWidth > 0) out.forEach(t => { t.spriteWidth = spriteWidth })
  return out
}

// 解析画廊详情页。返回 { ok, error, title, titleJpn, category, cover, pageCount, rating,
//                         uploader, posted, language, size, tags, thumbnails }
export const parseGalleryDetail = (html, host = EH_HOST) => {
  const out = {
    ok: false, error: '', title: '', titleJpn: '', category: '', cover: '',
    pageCount: null, rating: 0, uploader: '', posted: '', language: '', size: '',
    tags: {}, thumbnails: []
  }
  if (!html || typeof html !== 'string') { out.error = 'empty'; return out }
  const known = detectError(html)
  if (known) { out.error = known; return out }
  let doc
  try {
    doc = new DOMParser().parseFromString(html, 'text/html')
  } catch (e) { out.error = 'parse'; return out }
  const gn = doc.querySelector('#gn')
  if (!gn) { out.error = 'noDetail'; return out }
  out.ok = true
  out.title = (gn.textContent || '').trim()
  out.titleJpn = (doc.querySelector('#gj')?.textContent || '').trim()
  out.category = (doc.querySelector('#gdc .cs')?.textContent || doc.querySelector('#gdc')?.textContent || '').trim()
  // 封面:#gd1 里的 div 用 background:url(...)
  const coverStyle = doc.querySelector('#gd1 div[style*="url("]')?.getAttribute('style') || ''
  const cm = /url\(\s*['"]?([^'")]+)['"]?\s*\)/.exec(coverStyle)
  if (cm) out.cover = absUrl(cm[1], host)
  const info = detailLabelValue(doc)
  const len = (info.length || info.pages || '')
  const pn = parseInt(len, 10)
  out.pageCount = Number.isFinite(pn) ? pn : null
  out.posted = info.posted || ''
  out.language = info.language || ''
  out.size = info['file size'] || info.filesize || info.size || ''
  out.uploader = (doc.querySelector('#gdn a')?.textContent || '').trim()
  out.rating = parseRating(doc.querySelector('#grt2') || doc)
  out.tags = parseDetailTags(doc)
  out.thumbnails = parseGalleryThumbs(doc, host)
  // H@H 归档页链接(照 JHenTai 的 detailsPage 里的 archivePageUrl):
  // ⚠ EH 把「Archive Download」写成 <a href="#" onclick="return popUp('…archiver.php?gid=…&token=…',480,320)">
  //   —— 链接在 onclick 里、href 是 "#"。以前只查 href 所以永远拿不到。
  let archLink = doc.querySelector('a[href*="archiver.php"]')?.getAttribute('href') || ''
  if (!archLink || archLink === '#') {
    const el = doc.querySelector('[onclick*="archiver.php"]')
    const oc = (el && el.getAttribute('onclick')) || ''
    const m = /['"]([^'"]*archiver\.php[^'"]*)['"]/i.exec(oc)
    if (m) archLink = m[1]
  }
  out.archivePageUrl = archLink && archLink !== '#' ? absUrl(archLink.replace(/&amp;/g, '&'), host) : ''
  return out
}

// ---------- 在线画廊 ↔ 软件自己的「书」 ----------
// 把画廊映射成书的形状,好让软件原有的卡片(BookCard)与详情(BookDetailDialog)直接复用 ——
// 这是「EH 在线跟本地长得一样」的关键:显示层不另起一套。
// ⚠️ filepath 给 url 兜底:卡片/详情里有些分支会取文件名(例如「显示标题 = 文件名」),留空会崩。
export const galleryToBook = (g) => {
  if (!g) return null
  const pages = (g.pageCount == null) ? null : g.pageCount
  return {
    id: g.id,                 // 'eh:<url>'
    online: true,
    url: g.url,
    type: 'online',
    filepath: g.url,
    title: g.title || '',
    title_jpn: '',
    title_cn: '',
    category: g.category || '',
    categoryEn: g.categoryEn || '',
    coverPath: ehImageSrc(g.cover || ''),
    pageCount: pages,
    filecount: pages,
    rating: g.rating || 0,
    tags: g.tags || {},
    status: 'tagged',
    posted: null,
    mark: false,
    readCount: 0,
    // 账号收藏状态(null / 0-9):卡片上的收藏星与右键「收藏」用它
    favcat: (g.favcat === undefined ? null : g.favcat),
    // 种子数量:undefined = 还没查过(卡片右下角的藤蔓按钮据此显隐,查完写成品)
    torrentCount: undefined
  }
}

// EH 详情页的缩略图是**分页**的(每页 20 张,?p=1/2/3...)。
// 只取**一页**:这是「滚到底才拉下一页」的基础能力(照 JHenTai 的做法),
// 以前一次性把整本分页预取完,首屏被拖慢、代理请求被白耗。
//   fetchHtml(url) -> Promise<html>   由调用方注入(渲染进程用 get-ex-webpage)
// ⚠ 必须用 URL + searchParams 拼分页地址:以前是字符串拼接 `url + '?p=N'`,
//   遇到「URL 已带 query」就会生成 ?p=1&p=2,站点按其中一个取值 → 翻页恒返回同一批。
export const fetchGalleryThumbsPage = async ({ url, page = 1, host = EH_HOST, fetchHtml } = {}) => {
  try {
    const u = new URL(String(url || '').replace(/#.*$/, ''))
    u.searchParams.set('p', String(page))
    const html = await fetchHtml(u.toString())
    if (!html || typeof html !== 'string') return []
    return parseGalleryThumbs(new DOMParser().parseFromString(html, 'text/html'), host)
  } catch (e) {
    // 预览是锦上添花:单页失败不抛到界面,当作「这一页没有」
    return []
  }
}

// 合并两批缩略图:primary 优先(通常是详情页刚给的首批),extra 里「没出现过」的追加在后面。
// 缩略图挂在 book 上是**共享状态**:详细界面和侧边详情都会往同一本书上写。
// 任何一边都不能整体替换 —— 否则另一边已经拉到的分页会被抹掉,
// 之后又从第 1 页重拉、全是重复,「无进展就停」把网格钉死在首屏。
export const mergeThumbLists = (primary, extra) => {
  const out = []
  const seen = new Set()
  const push = (th) => {
    const key = th && th.href
    if (!key || seen.has(key)) return
    seen.add(key)
    out.push(th)
  }
  ;(Array.isArray(primary) ? primary : []).forEach(push)
  ;(Array.isArray(extra) ? extra : []).forEach(push)
  return out
}

// 把详情页解析结果合并进卡片对象(详情界面要用:日文标题 / 上传者 / 时间 / 大小 / 页预览)
export const mergeDetailIntoBook = (book, detail) => {
  if (!book || !detail) return book
  const pages = (detail.pageCount == null) ? book.pageCount : detail.pageCount
  return {
    ...book,
    title_jpn: detail.titleJpn || book.title_jpn || '',
    category: detail.category || book.category,
    // 详情页 #gdc .cs 给的是分类原文(英文);列表页那份可能是界面上翻译过的中文
    categoryEn: detail.category || book.categoryEn || '',
    coverPath: ehImageSrc(detail.cover || '') || book.coverPath,
    pageCount: pages,
    filecount: pages,
    rating: detail.rating || book.rating,
    tags: (detail.tags && Object.keys(detail.tags).length) ? detail.tags : book.tags,
    uploader: detail.uploader || '',
    posted: detail.posted || '',
    size: detail.size || '',
    language: detail.language || '',
    thumbnails: detail.thumbnails || [],
    // ★ 缩略图必须带「归属 id」:详细界面读缓存前会校验 thumbsOwnerId === book.id
    //   (绅士漫画的 mergeWnacgDetail 早就这么做了,这里以前漏了)。
    //   漏掉的后果有两个:
    //     ① 侧栏合并过的书,弹窗永远不认这份缓存 → 每次都重新拉一遍详情;
    //     ② 竞态把 A 的缩略图写进 B 时,归属字段还是上一本留下的旧值,
    //        校验恰好通过 → 脏缩略图被当成「本书合法缓存」显示出来。
    thumbsOwnerId: (detail.thumbnails && detail.thumbnails.length)
      ? ((book && book.id) || '')
      : (book.thumbsOwnerId || ''),
    // H@H 归档页(详情页底部 Archive Download 的链接)
    archivePageUrl: detail.archivePageUrl || book.archivePageUrl || ''
  }
}

// ---------- 在线图片地址:能直连就直连,直连不通再回退到应用自己的代理 ----------
// 取图有两条路,选哪条取决于「这个地址由谁去取」:
//   ① 直连:把归一化后的 https 原地址交给 <img>,由 Chromium 自己的网络栈取 ——
//      连接池、HTTP 缓存、并发全都回来了(以前每个预览格都要跨进程转发一次)。
//      前提在主进程侧:defaultSession 配了用户设置的代理(Chromium 侧不再 bypass
//      *.hath.network,见 index.js 的 PROXY_BYPASS_RULES),ehgt.org / e-hentai.org 的
//      图片请求由 webRequest 补 Referer(站点校验收图来源,缺了 403)。
//      ★ 2026-12:预览图已改用 ②(ehSprite.js 统一走 ehProxyImageSrc);
//        直连只在「根本没配代理」时才有意义。
//   ② 代理:emm-eh:// 自定义协议(桌面)/ /api/ex-image(网页版),由主进程/服务端带 Cookie 与代理取回。
// ⚠ 绅士漫画(wnacg)的图床不在那份 bypass 名单里,直连会被代理截断 → 必须继续走代理。
// ⚠ exhentai.org 同样不直连:EX 的图必须带 sadpanda 那套登录 Cookie,而 Chromium 的
//   defaultSession 里**没有** EH 登录态(主进程只往独立的登录分区写过 Cookie,从没往
//   defaultSession 写过)。补 Referer 也救不回来 → 直连必然 403,只会让每张图白跑一次
//   注定失败的请求(+ 闪一下空白),所以这类地址一律继续走代理(那条链路主进程自己带 Cookie)。
//   直连只保留「公开图床」:hath.network / ehgt.org / e-hentai.org。
//   hath.network 虽然阅读器走 tracker 分支用不到直连,仍留着 —— 将来无 tracker 取大图时要用。
const EH_IMG_HOST_RE = /^https?:\/\/([^/]+\.)?(hath\.network|ehgt\.org|e-hentai\.org)(:\d+)?\//i
const isEhImageUrl = (u) => EH_IMG_HOST_RE.test(String(u || ''))

const normalizeImageUrl = (url) => {
  let u = String(url || '').trim()
  // ★ 列表页的缩略图常是协议相对地址(//ehgt.org/…):直接丢给 <img> 会被解析成
  //   file://ehgt.org/… → 必然失败;主进程的 emm-eh 也只放行 https,所以统一补成 https。
  if (u.startsWith('//')) u = 'https:' + u
  if (/^http:\/\//i.test(u)) u = u.replace(/^http:/i, 'https:')
  return u
}

// 一律走代理(旧行为):桌面版 → emm-eh://,网页版 → /api/ex-image。
// 直连失败时由调用方回退到它,保证「不比以前差」。
export const ehProxyImageSrc = (url, tracker, referer) => {
  const u = normalizeImageUrl(url)
  if (!u || !/^https?:\/\//i.test(u)) return u
  const tr = tracker ? '&t=' + encodeURIComponent(String(tracker)) : ''
  const rf = referer ? '&r=' + encodeURIComponent(String(referer)) : ''
  if (typeof window !== 'undefined' && window.__WEB_MODE__) {
    return '/api/ex-image?url=' + encodeURIComponent(u) + tr + rf
  }
  return 'emm-eh://img/?u=' + encodeURIComponent(u) + tr + rf
}

// opts.tracker:可选的「进度标识」(通常是这一页的 id)。带上它,主进程就能在读取图片时
//   按这个 id 回推下载进度,占位上的环形进度条就显示真实百分比(照 JHenTai 的 loadingProgress)。
// opts.referer:这一页的**图片页 URL**(/s/<hash>/<gid>-<n>)。
//   ⚠ 很重要:EH 的 H@H 节点会校验收图来源。以前统一用站点根当 referer,实测更容易被拒;
//   浏览器读图时 referer 天然就是图片页本身。现在把它透传给主进程(直连时用不到,
//   直连的 Referer 由主进程 webRequest 补 —— 但回退到代理时还要靠它)。
export const ehImageSrc = (url, tracker, referer) => {
  const u = normalizeImageUrl(url)
  if (!u || !/^https?:\/\//i.test(u)) return u
  // 网页版:浏览器和站点之间没有代理,图只能由服务器取 → 保持原样
  if (typeof window !== 'undefined' && window.__WEB_MODE__) return ehProxyImageSrc(u, tracker, referer)
  // 阅读器要按 tracker 回推进度:只有 emm-eh:// 认 t / r 参数,不能直连
  if (tracker) return ehProxyImageSrc(u, tracker, referer)
  // 桌面版 + 公开图床:交给 Chromium 直连(见上面两条路的取舍与前提)
  if (isEhImageUrl(u)) return u
  // 其余一律走代理:绅士漫画的图床不在 bypass 名单里、exhentai 的图需要登录 Cookie
  return ehProxyImageSrc(u, tracker, referer)
}
