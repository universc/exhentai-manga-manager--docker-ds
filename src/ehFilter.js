// 「筛选」功能的模型层 —— 口径照抄 JHenTai-8.0.16-334 的搜索配置对话框:
//   lib/src/widget/eh_search_config_dialog.dart   界面(分类 10 格 / 关键词 / 语言 / 页数 / 评分 / 两个开关)
//   lib/src/model/search_config.dart              → EH 查询参数(f_cats / f_sh / f_sto / f_spf / f_spt / f_srdd)
//
// 这里的筛选有两处落地:
//   1. 前台列表就地过滤(本地库与 EH在线 都生效):分类 / 语言 / 页数 / 最低评分(见 ehFilterMatch);
//   2. EH在线 模式下再翻译成 EH 的查询参数交给 EH 自己去筛(见 ehFilterParams),这才是 JHenTai 的做法。
// 关键词不在这里:它走软件原本的搜索栏(本地走本地语法、EH在线 走 EH 的 f_search)。

// 10 个 EH 分类,顺序与 JHenTai 那个对话框的两列排布一致。
// bit 是 EH 的 f_cats 位掩码(注意:f_cats 是「排除」位 —— 取消勾选才加上对应的 bit)。
export const EH_FILTER_CATEGORIES = [
  { key: 'doujinshi', name: 'Doujinshi', bit: 2 },
  { key: 'manga', name: 'Manga', bit: 4 },
  { key: 'imageSet', name: 'Image Set', bit: 32 },
  { key: 'gameCg', name: 'Game CG', bit: 16 },
  { key: 'artistCG', name: 'Artist CG', bit: 8 },
  { key: 'cosplay', name: 'Cosplay', bit: 64 },
  { key: 'nonH', name: 'Non-H', bit: 256 },
  { key: 'asianPorn', name: 'Asian Porn', bit: 128 },
  { key: 'western', name: 'Western', bit: 512 },
  { key: 'misc', name: 'Misc', bit: 1 }
]

// 语言下拉:JHenTai 用的是 LocaleConsts.language2Abbreviation 去掉 japanese(日文是默认语言,不列)
export const EH_FILTER_LANGUAGES = [
  'chinese', 'english', 'korean', 'spanish', 'portuguese', 'russian', 'french',
  'italian', 'german', 'polish', 'hungarian', 'thai', 'dutch', 'vietnamese'
]

export const EH_FILTER_STORE_KEY = 'emmEhFilter'

// 黑名单单独存一份**全局**键。★为什么必须剥离:
// 筛选本体是「按库」保存的(App.vue 用 emmEhFilter:<库> 做整份快照、切库时整份覆盖),
// 而黑名单是用户对「标签」的偏好,跟当前在哪个库没有关系。
// 混在按库快照里 → 切库时被另一个库的旧快照整份盖掉 → 用户看到「保存不了 / 时有时无」。
export const EH_BLACKLIST_STORE_KEY = 'emmEhBlacklist'

// 标签归一化,只做四件事:小写、下划线转空格、连续空白压一个、去首尾。
// 黑名单的匹配与去重共用这一个口径 —— 'Full_Color' / ' FULL  COLOR ' / 'full color' 是同一条。
export const normTag = (s) => String(s || '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase()

// 筛选对象里「不是类别」的保留字段。逐本书调用,所以提到模块级,不要在 ehFilterMatch 里新建 Set。
const FILTER_RESERVED_KEYS = new Set(['keyword', 'language', 'pageAtLeast', 'pageAtMost',
  'minimumRating', 'expunged', 'torrents', 'blacklist', 'blacklistEnabled'])

// 黑名单字段的补齐:只认这两个字段,其余一律丢掉。
// ★老版本没有 blacklistEnabled:字段缺失时按「有内容 = 启用」推断,
//   绝不能默认 false 把老用户本来在生效的黑名单全放出来。
const normalizeBlacklist = (raw) => {
  const o = (raw && typeof raw === 'object') ? raw : {}
  const blacklist = String(o.blacklist || '').trim()
  const blacklistEnabled = (o.blacklistEnabled === undefined || o.blacklistEnabled === null)
    ? blacklist.length > 0
    : !!o.blacklistEnabled
  return { blacklist, blacklistEnabled }
}

export const saveGlobalBlacklist = (v) => {
  try {
    localStorage.setItem(EH_BLACKLIST_STORE_KEY, JSON.stringify(normalizeBlacklist(v)))
  } catch (e) { /* 隐私模式等写不了就算了,只是不记忆 */ }
}

// 全局黑名单的当前值。★判定只看「键在不在」(raw !== null),不看「内容是否为空」:
//   用户主动清空(键在、值为空)→ 返回空对象,尊重用户;从没写过(键不在)→ 返回 null,
//   由 overlayGlobalBlacklist 回落到快照自带的那份。以前这里会把「读到的空」写死回全局键,
//   首次读取就把空值永久落盘 —— 那是词条丢失的真正元凶,已删。
export const loadGlobalBlacklist = () => {
  let raw = null
  try { raw = localStorage.getItem(EH_BLACKLIST_STORE_KEY) } catch (e) { return null }
  if (raw === null) return null
  try { return normalizeBlacklist(JSON.parse(raw)) } catch (e) { return null }  // 隐私模式/坏数据:当作没写过,回落快照
}

// 把全局黑名单盖到一份(可能来自按库快照的)筛选上,返回新对象。
// ★读时兜底,不写盘,也永远不扩大词条(写盘式并集自愈已删除)。
export const overlayGlobalBlacklist = (f) => {
  const base = normalize(f)
  const g = loadGlobalBlacklist()
  return g ? { ...base, ...g } : base
}

// 默认:分类全开、不限语言/页数、最低评分 1(即「没有任何筛选」)
// blacklistEnabled = 黑名单总开关。默认关闭:新用户填了黑名单才勾「启用」。
export const defaultEhFilter = (extraCats = []) => {
  const f = { keyword: '', language: '', pageAtLeast: null, pageAtMost: null, minimumRating: 1, expunged: false, torrents: false, blacklist: '', blacklistEnabled: false }
  for (const c of EH_FILTER_CATEGORIES) f[c.key] = true
  // 本地库的动态类别(按已有标签生成的)默认也是「全部勾上」= 不筛选
  for (const k of (Array.isArray(extraCats) ? extraCats : [])) {
    if (k && !Object.prototype.hasOwnProperty.call(f, k)) f[k] = true
  }
  return f
}

const normalize = (raw) => {
  const base = defaultEhFilter()
  if (!raw || typeof raw !== 'object') return base
  const out = { ...base }
  for (const c of EH_FILTER_CATEGORIES) out[c.key] = raw[c.key] !== false
  // ★ 保留「动态类别」的勾选状态(本地库的类别按钮由已有标签生成,
  //   key 可能是任意类别值,不在 EH_FILTER_CATEGORIES 里)。
  //   以前这里只遍历 EH 常量,动态 key 会被整个丢掉 ——
  //   于是用户点「AI图集」这类按钮,apply 之后 normalize 一过就没了 → 点了不生效。
  for (const k of Object.keys(raw)) {
    if (FILTER_RESERVED_KEYS.has(k)) continue
    if (EH_FILTER_CATEGORIES.some(c => c.key === k)) continue
    if (typeof raw[k] !== 'boolean') continue
    out[k] = raw[k]
  }
  out.keyword = String(raw.keyword || '')
  out.language = EH_FILTER_LANGUAGES.includes(raw.language) ? raw.language : ''
  const num = (v) => (v === null || v === undefined || v === '' || Number.isNaN(Number(v))) ? null : Number(v)
  out.pageAtLeast = num(raw.pageAtLeast)
  out.pageAtMost = num(raw.pageAtMost)
  const r = Number(raw.minimumRating)
  out.minimumRating = Number.isFinite(r) ? Math.min(5, Math.max(1, r)) : 1
  out.expunged = !!raw.expunged
  out.torrents = !!raw.torrents
  // 黑名单标签:逗号(中英文)分隔;匹配时不区分大小写
  out.blacklist = String(raw.blacklist || '').trim()
  // 黑名单总开关。★向后兼容:老版本没有这个字段,而老用户填了黑名单本来就在生效,
  //   所以「字段缺失」时按「黑名单非空 = 启用」推断,绝不能默认成 false 把老用户的黑名单全放出来。
  out.blacklistEnabled = raw.blacklistEnabled === undefined || raw.blacklistEnabled === null
    ? out.blacklist.length > 0
    : !!raw.blacklistEnabled
  return out
}

// 把外部(对话框 / localStorage)给的值补齐成一份完整、合法的筛选条件。
// ehFilterActive / ehFilterMatch 都假定传进来的是「已经 normalize 过的」——
// 逐本书过滤时不要每本书都 normalize 一遍(那是万本库里的无用开销)。
export const normalizeEhFilter = normalize

export const loadEhFilter = () => {
  let raw = null
  try { raw = JSON.parse(localStorage.getItem(EH_FILTER_STORE_KEY) || 'null') } catch (e) { raw = null }
  // 先补齐,再用全局黑名单覆盖 —— 黑名单不跟库走,老位置里那份可能已经过期
  return overlayGlobalBlacklist(raw)
}

export const saveEhFilter = (f) => {
  const n = normalize(f)
  try {
    localStorage.setItem(EH_FILTER_STORE_KEY, JSON.stringify(n))
  } catch (e) { /* 隐私模式等写不了就算了,只是不记忆 */ }
  // 黑名单同时落到全局键:它是全局偏好,不能只活在这份「会切库覆盖」的筛选里
  saveGlobalBlacklist({ blacklist: n.blacklist, blacklistEnabled: n.blacklistEnabled })
}

// 把一条标签的**原始名**加进黑名单(去重,大小写不敏感)。
// 为什么要原始名:过滤用的是 book.tags 里的原值,写翻译后的显示名永远命不中。
// 返回 { changed, blacklist, blacklistEnabled }:调用方据此决定要不要问「是否立即启用」。
export const addTagToBlacklist = (tag) => {
  const name = String(tag || '').trim()
  const cfg = loadEhFilter()
  if (!name) return { changed: false, blacklist: cfg.blacklist, blacklistEnabled: !!cfg.blacklistEnabled }
  // 比较用的归一化与 ehFilterMatch 同一口径(normTag),让 '  FULL  COLOR  ' 与 'Full Color' 视为同一条。
  // 写入仍用 name(只 trim 首尾的原写法):大小写与内部空白都保留用户输入的样子。
  const terms = String(cfg.blacklist || '').split(/[,，、]+/).map(s => s.trim()).filter(Boolean)
  const exists = terms.some(s => normTag(s) === normTag(name))
  if (!exists) terms.push(name)
  cfg.blacklist = terms.join(',')
  saveEhFilter(cfg)
  return { changed: !exists, blacklist: cfg.blacklist, blacklistEnabled: !!cfg.blacklistEnabled }
}

// 单独开关黑名单(标签右键「加入黑名单」后问「是否立即启用」用)
export const setBlacklistEnabled = (on) => {
  const cfg = loadEhFilter()
  cfg.blacklistEnabled = !!on
  saveEhFilter(cfg)
  return cfg
}

// 有哪些条件真的在起作用(关键词不算 —— 它走搜索栏)
export const ehFilterActive = (f) => {
  const x = normalize(f)
  if (EH_FILTER_CATEGORIES.some(c => !x[c.key])) return true
  // 动态类别:任意一个被关掉也算筛选生效(否则漏斗按钮不高亮,用户以为没开)
  if (Object.keys(x).some(k => {
    if (['keyword', 'language', 'pageAtLeast', 'pageAtMost', 'minimumRating',
         'expunged', 'torrents', 'blacklist', 'blacklistEnabled'].includes(k)) return false
    if (EH_FILTER_CATEGORIES.some(c => c.key === k)) return false
    return typeof x[k] === 'boolean' && x[k] === false
  })) return true
  if (x.language) return true
  if (x.pageAtLeast != null || x.pageAtMost != null) return true
  if (x.minimumRating > 1) return true
  // 黑名单没勾「启用」就不算生效条件(填了内容但关着开关 = 不筛)
  if (x.blacklistEnabled && x.blacklist) return true
  return false
}

// 黑名单拆分结果按「筛选对象」缓存(WeakMap:筛选条件一换就是新对象,旧的自然回收)
const blacklistCache = new WeakMap()

// 本地列表的就地过滤(分类按 EH 的同名分类)。
// ⚠️ 逐本书调用,传入的 f 必须是 normalizeEhFilter() 过的(不再在这里重复 normalize)。
export const ehFilterMatch = (f, book) => {
  const x = f
  if (!book) return false
  // ★ 类别只做「排除」:只排除「book.category 精确命中某个被显式取消勾选的类别键/类别名」的书。
  //   以前是「必须命中已勾类别才保留」的强判定 —— 上次会话/上一个库残留的 false 键(如 {'同人志': false})
  //   会让没有该分类的库里所有书都不命中而整批消失;book.category 为空还会被当成 misc 强判。
  //   现在 book.category 为空 = 没有类别信息,不做类别判定。
  const catKeys = Object.keys(x).filter(k => !FILTER_RESERVED_KEYS.has(k) && typeof x[k] === 'boolean')
  if (catKeys.length) {
    const cat = String(book.category || '').trim().toLowerCase()
    if (cat) {
      // 两种命中口径沿用旧实现:动态类别按 key 原值比,EH 10 类再比一次英文分类名
      const excluded = catKeys.some(k => {
        if (x[k]) return false
        if (String(k).toLowerCase() === cat) return true
        const eh = EH_FILTER_CATEGORIES.find(c => c.key === k)
        return !!(eh && String(eh.name).toLowerCase() === cat)
      })
      if (excluded) return false
    }
  }
  if (x.language) {
    // ★ 2026-11 容错:book.tags 正常情况下是 {类别: [标签]} 对象,但被外部写坏的书
    //   可能是字符串(直接从库里读出来没 parse)。以前这里 .some 不存在 → 抛 TypeError,
    //   整个书架列表计算炸掉 → 白屏。现在非数组一律当作「没有语言标签」。
    const langs = (book.tags && Array.isArray(book.tags.language)) ? book.tags.language : []
    const want = x.language.toLowerCase()
    if (!langs.some(l => String(l).toLowerCase() === want)) return false
  }
  if (x.pageAtLeast != null && Number(book.pageCount || 0) < x.pageAtLeast) return false
  if (x.pageAtMost != null && Number(book.pageCount || 0) > x.pageAtMost) return false
  if (x.minimumRating > 1 && Number(book.rating || 0) < x.minimumRating) return false
  // 黑名单标签:命中任意一条就整本排除
  // ⚠ 校验点①:总开关关掉时整段跳过 —— 黑名单里写什么都不参与过滤
  if (x.blacklistEnabled && x.blacklist) {
    // 拆分结果缓存:列表里几千本书逐本调用,不要每次都 split
    let parsed = blacklistCache.get(x)
    if (!parsed) {
      const list = x.blacklist.split(/[,，、]+/).map(t => t.trim()).filter(Boolean)
      const bare = new Set()
      const byNs = new Map()
      for (const t of (list.length ? list : [String(x.blacklist)])) {
        const i = t.indexOf(':')
        // 可选命名空间前缀(`female:full color`):冒号前非空才是前缀,只进 byNs、不进裸名集合
        // (否则前缀就失去区分作用)。没有前缀的词条按裸名 —— 含 ':x' 这种冒号开头的写法。
        if (i <= 0) { bare.add(normTag(i === 0 ? t.slice(1) : t)); continue }
        const ns = normTag(t.slice(0, i))
        const name = normTag(t.slice(i + 1))
        if (!ns || !name) continue
        if (!byNs.has(ns)) byNs.set(ns, new Set())
        byNs.get(ns).add(name)
      }
      parsed = { bare, byNs }
      blacklistCache.set(x, parsed)
    }
    // ★为什么必须整标签精确匹配(不是子串):拉黑 color 会命中 watercolor / multicolor print,
    //   把用户没想排的书一起藏了;多词词条也只能匹配「同一个标签」,不能靠 full + color 两个标签拼出来。
    // 前缀词条只在本 namespace 下比,裸名词条在任意 namespace 下比 —— 同名标签挂在不同分类才区分得开。
    const { bare, byNs } = parsed
    const hit = (ns, tag) => {
      const n = normTag(tag)
      if (!n) return false
      if (bare.has(n)) return true
      const set = byNs.get(normTag(ns))
      return !!set && set.has(n)
    }
    const tags = (book.tags && typeof book.tags === 'object') ? book.tags : {}
    for (const k of Object.keys(tags)) {
      const arr = tags[k]
      if (!Array.isArray(arr)) continue
      if (arr.some(t => hit(k, t))) return false
    }
    // 只有「词条本身就是 EH 的英文分类名」才允许比分类:
    // 在线书的 category 是中文名(如「同人志」),英文词条不该命中它;
    // 而本地库里确实存在只有 category 没有 tags 的书,完全删掉会漏。
    // ★ 但「有 category 又没有 tags」的在线书(没打开过详情)也得能被分类黑名单命中,
    //   所以英文原文(categoryEn,列表页的原始分类)与中文名**都**拿来比,
    //   而 bare 里装的本来就是 normTag 后的小写英文,中文名自然比不上、不会误伤。
    for (const catRaw of [book.categoryEn, book.category]) {
      const cat = normTag(catRaw)
      if (!cat) continue
      // ① 词条就是 EH 英文分类名(Misc / Doujinshi …)
      if (EH_FILTER_CATEGORIES.some(c => normTag(c.name) === cat) && bare.has(cat)) return false
      // ② 词条就是本书的分类名本身(在线书列表页给的中文名「同人志」、本地库的自定义类别)
      //    —— 拉黑一个分类名 = 该分类整类隐藏,与「拉黑一个标签」同一个直觉。
      if (bare.has(cat)) return false
    }
  }
  return true
}

// 翻译成 EH 的查询参数(JHenTai SearchConfig.toQueryParameters 同款)。
// 只返回「与本项筛选有关」的参数,其余由 ehListUrl 负责。
export const ehFilterParams = (f) => {
  const x = normalize(f)
  const out = {}
  if (!ehFilterActive(f)) return out
  // f_cats 是排除位:把**没勾**的分类的 bit 加起来
  const excluded = EH_FILTER_CATEGORIES.filter(c => !x[c.key]).reduce((sum, c) => sum + c.bit, 0)
  if (excluded) out.fCats = excluded
  if (x.language) out.language = x.language
  if (x.expunged) out.expunged = true
  if (x.torrents) out.torrents = true
  if (x.pageAtLeast != null) out.pageAtLeast = x.pageAtLeast
  if (x.pageAtMost != null && (x.pageAtLeast == null || x.pageAtMost >= x.pageAtLeast)) out.pageAtMost = x.pageAtMost
  if (x.minimumRating > 1) out.minimumRating = x.minimumRating
  // 黑名单只做本地过滤(见 ehFilterMatch):投喂给站点的 -词条 会把「首页最新」变成「搜索结果」,还会让列表骤减
  return out
}
