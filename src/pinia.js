import { defineStore } from 'pinia'
import { ElMessage } from 'element-plus'
import { catDisplayName, resolveCatKey, withCategoryTag } from './utils.js'
import { runBookAiTask } from './aiTasks.js'

// ---------- 提示(Toast)去重与限流 ----------
// 用户报「通知堵塞」:连点按钮 / 批量失败时,以前每来一条就 ElMessage.closeAll() 再弹一条,
// 结果是上一条被硬关掉、新的立刻顶上来 —— 看起来像「消息卡住不动」或「闪一下就没」;
// closeAll + 重新挂 DOM 在短时间内大量调用还会拖住主线程。
// 现在:① 完全相同的文案 1.5s 内只弹一次;② 同时最多 3 条,超出关掉最老的一条(不是全关);
//       ③ 每条自己到期关闭,不会因为新消息把还没看的内容顶掉。
const toastLive = [] // { key, at, handle }
const TOAST_MAX_LIVE = 3
const TOAST_DEDUPE_MS = 1500
const toastPrune = () => {
  const now = Date.now()
  for (let i = toastLive.length - 1; i >= 0; i--) {
    if (now - toastLive[i].at > 8000) toastLive.splice(i, 1)
  }
}
const toastShow = (type, msg) => {
  toastPrune()
  const key = String(type) + '|' + String(msg)
  const now = Date.now()
  const dup = toastLive.find(t => t.key === key && now - t.at < TOAST_DEDUPE_MS)
  if (dup) return
  while (toastLive.length >= TOAST_MAX_LIVE) {
    const oldest = toastLive.shift()
    try { if (oldest && oldest.handle && typeof oldest.handle.close === 'function') oldest.handle.close() } catch (e) { /* 忽略 */ }
  }
  const handle = ElMessage[type] ? ElMessage[type]({ message: msg, offset: 50 }) : ElMessage({ message: msg, offset: 50 })
  toastLive.push({ key, at: now, handle })
}

export const useAppStore = defineStore('appStore', {
  state: () => ({
    cat2letter: {
      language: 'l',
      parody: 'p',
      character: 'c',
      group: 'g',
      artist: 'a',
      female: 'f',
      male: 'm',
      mixed: 'x',
      other: 'o',
      cosplayer: 'cos'
    },
    keyMap: {
      normal: {
        next: 'ArrowRight',
        prev: 'ArrowLeft',
        click: 1
      },
      reverse: {
        next: 'ArrowLeft',
        prev: 'ArrowRight',
        click: -1
      }
    },
    statusOption: [
      'non-tag',
      'tagged',
      'tag-failed'
    ],
    categoryOption: [
      'Doujinshi',
      'Manga',
      'Artist CG',
      'Game CG',
      'Non-H',
      'Image Set',
      'Western',
      'Cosplay',
      'Asian Porn',
      'Misc',
    ],
    searchTypeList: [
      { label: "exhentai(sha1)", value: "exhentai" },
      { label: "e-hentai(sha1)", value: "e-hentai" },
      { label: "exhentai(keyword)", value: "exsearch" },
      { label: "e-hentai(keyword)", value: "e-search" },
      { label: "hentag(keyword)", value: "hentag" },
      { label: "exhentai(.ehviewer file from EhViewer)", value: ".ehviewer" },
    ],
    setting: {},
    bookDetail: {},
    resolvedTranslation: {},
  // 每本书当前正在执行的任务:translate / colorize / upscale / extract
  bookTasks: {},
  bookTaskPaused: {},
  bookTaskAborted: {},
    bookList: [],
    // 全局标签(来自 metadata.sqlite,与当前库/切换框无关)
    allTags: [],
    displayBookList: [],
    chunkDisplayBookList: [],
    collectionList: [],
    openCollectionBookList: [],
    serviceAvailable: true,
    sortValue: undefined,
    // 「管理」视图(合集 + 标签合并后只剩一个开关):
    // 以前是 editCollectionView / editTagView 两个标志,两个网格各用一套选中态
    // (book.collected / book.selected)。两个标志互不复位 —— 「先点管理合集、再点管理标签」
    // 之后它们会同时为 true,同一批书被两套网格叠着渲染两遍。
    // 现在统一成一个 manageView,选中态只用 book.selected。
    manageView: false,
    localeFile: null,
    folderTreeData: [],
  }),
  getters: {
    cookie: (state) => {
      return `igneous=${state.setting.igneous};ipb_pass_hash=${state.setting.ipb_pass_hash};ipb_member_id=${state.setting.ipb_member_id};star=${state.setting.star}`
    },
    pathSep: () => {
      return ipcRenderer.sendSync('get-path-sep')
    },
    displayBookCount (state) {
      // 与 customChunk 共用 isCountedBook:总数 = 真实会铺出来的格子数。
      // 以前 hidden 视图单独一套口径、切页那边又按 isVisibleBook 数,两边一对不上就空页。
      return _.sumBy(state.displayBookList, book => this.isCountedBook(book) ? 1 : 0)
    },
    tagList (state) {
      const uniqedTagMap = new Map()
      state.bookList.filter(b => {
        return !b.hiddenBook && !b.folderHide
      }).forEach(b => _.forEach(withCategoryTag(b), (tags, cat) => {
        const tagSet = uniqedTagMap.get(cat) || uniqedTagMap.set(cat, new Set()).get(cat)
        tags.forEach(tag => tagSet.add(tag))
      }))
      const uniqedTagArray = _.flatMap(_.entries(uniqedTagMap), ([cat, tagSet]) => {
        return _.map([...tagSet], tag => `${cat}##${tag}`)
      }).sort()
      return uniqedTagArray.map(combinedTag => {
        const tagArray = _.split(combinedTag, '##')
        const letter = state.cat2letter[tagArray[0]] ? state.cat2letter[tagArray[0]] : tagArray[0]
        let labelHeader = tagArray[0]
        let labelTail = tagArray[1]
        if (state.setting.showTranslation) {
          labelHeader = state.resolvedTranslation[tagArray[0]]?._name || catDisplayName(tagArray[0])
          labelTail = state.resolvedTranslation[tagArray[0]]?.[tagArray[1]]?.name || tagArray[1]
        }
        return {
          label: `${labelHeader}:${labelTail}`,
          value: `"${tagArray[1]}"$`
        }
      })
    },
    tagListRaw (state) {
      // 标签是全局的:优先用 metadata.sqlite 的全量标签(get-all-tags),不受当前库/切换框影响;
      // 还没加载到全量标签时退回「当前书架的书」,避免设置页标签列表空着
      const tagArray = (Array.isArray(state.allTags) && state.allTags.length)
        ? state.allTags.map(t => `${t.cat}##${t.tag}`)
        : _(state.bookList.map(b => {
            return _.map(withCategoryTag(b), (tags, cat) => {
              return _.map(tags, tag => `${cat}##${tag}`)
            })
          }))
          .flattenDeep().value()
      // 去重键用英文分类名,使「角色##X」与「character##X」合并为一条(避免下拉/标签栏重复)
      const seen = new Set()
      const uniqedTagArray = []
      for (const combinedTag of tagArray.sort()) {
        const parts = _.split(combinedTag, '##')
        // 标签名也要忽略大小写:Glasses 与 glasses 是同一个标签,
        // 否则列表里并排显示两个,而「新增标签」的 canAddTag 忽略大小写又建不出第二个 —— 自相矛盾。
        const dedupeKey = resolveCatKey(parts[0]) + '##' + String(parts[1]).toLowerCase()
        if (seen.has(dedupeKey)) continue
        seen.add(dedupeKey)
        uniqedTagArray.push(combinedTag)
      }
      return uniqedTagArray.map(combinedTag => {
        const tagArray = _.split(combinedTag, '##')
        const letter = state.cat2letter[tagArray[0]] ? state.cat2letter[tagArray[0]] : tagArray[0]
        return {
          id: `${tagArray[0]}:${tagArray[1]}`,
          letter,
          cat: tagArray[0],
          tag: tagArray[1],
        }
      })
    },
    // 本地库「实际类别」:书 category 字段的原值(tagListRaw 的 category 组)。
    // ★ 必须用原值:category 是写进数据库的值,翻译只用于展示;
    //   把 Doujinshi 译成「同人志」会和库里真实的「同人志」撞名(用户报障)。
    localCategoryValues () {
      const out = []
      const seen = new Set()
      for (const item of this.tagListRaw) {
        if (!item || String(item.cat || '').toLowerCase() !== 'category') continue
        const value = String(item.tag || '').trim()
        if (!value) continue                     // 空值不产生类别项
        const dedupeKey = value.toLowerCase()     // 大小写去重,保留首次出现的写法
        if (seen.has(dedupeKey)) continue
        seen.add(dedupeKey)
        out.push(value)
      }
      return out
    },
    tagListForSelect (state) {
      if (state.setting.showTranslation) {
        return state.tagListRaw.map(({letter, cat, tag}) => {
          const labelHeader = state.resolvedTranslation[cat]?._name || catDisplayName(cat)
          const labelTail = state.resolvedTranslation[cat]?.[tag]?.name || tag
          return {
            label: `${labelHeader}:${labelTail}`,
            // 必须带 letter 前缀(如 l:"chinese"$):EditView 的 resolveGroupTagSelected
            // 用 /^([\p{L}\d]+):"..."$/u 解析,不带前缀会 match=null 直接抛 TypeError。
            value: `${letter}:"${tag}"$`
          }
        })
      } else {
        return state.tagListRaw.map(({letter, cat, tag}) => {
          return {
            label: `${cat}:${tag}`,
            // 同上:letter 前缀不能省,否则「更改标签」提交时解析不出来
            value: `${letter}:"${tag}"$`
          }
        })
      }
    },
    tag2cat (state) {
      const temp = {}
      const tagArray = _(state.bookList.map(b => {
        return _.map(withCategoryTag(b), (tags, cat) => {
          return _.map(tags, tag => `${cat}##${tag}`)
        })
      }))
      .flattenDeep().value()
      const uniqedTagArray = [...new Set(tagArray)]
      uniqedTagArray.forEach(combinedTag => {
        const tagArray = _.split(combinedTag, '##')
        temp[tagArray[1]] = tagArray[0]
      })
      return temp
    },
    customOptions (state) {
      return _.compact(_.get(state.setting, 'customOptions', '').split('\n'))
        .map(str => ({label: str.trim(), value: str.trim().replace(/\s+(?=(?:[^\'"]*[\'"][^\'"]*[\'"])*[^\'"]*$)/g, '|||')}))
    },
    visibleChunkDisplayBookList (state) {
      return state.chunkDisplayBookList.filter(book => !book.collectionHide && (state.sortValue === 'hidden' || !book.hiddenBook) && !book.folderHide)
    },
    // 合并后的「管理」网格用这一个列表(原 visibleChunkDisplayBookListForEditTagView)。
    // 合集视图那一份(!book.hiddenBook 过滤)已删除:合集与标签共用同一个网格,
    // 隐藏书在这里也要能被选中/编辑(用户可以在「其他 → 显示漫画」里把它放出来)。
    visibleManageBookList (state) {
      // ★ 管理界面也要能看见合集卡(用户要求):以前把 isCollection 全滤掉,
      //   合集在管理视图里完全消失,没法从这一侧进合集。
      //   chunkDisplayBookList 本身已经是「算作书架格子」的那一批(合集成员不在里面),
      //   这里只需要把被文件夹树挡掉的书滤掉。
      return state.chunkDisplayBookList.filter(book => !book.folderHide)
    },
  },
  actions: {
    // 拉取全局标签列表(设置 → 标签 用;来自 metadata.sqlite)
    async loadAllTags () {
      try {
        const res = await ipcRenderer.invoke('get-all-tags')
        this.allTags = (res && Array.isArray(res.tags)) ? res.tags : []
      } catch (e) { /* 忽略 */ }
    },
    // ---------- 任务互斥 ----------
    // 任务名(给提示用)
    taskLabelOf (kind) {
      return ({ translate: '翻译' , colorize: '上色', upscale: '超分', extract: '提取文字' })[kind] || '任务'
    },
    // 取书名(提示里必须写清是哪一本,否则批量/多书场景看不出是谁完成了)
    taskBookTitleOf (book) {
      if (!book) return '未知漫画'
      try {
        const t = this.getDisplayTitle(book)
        if (t && String(t).trim()) return String(t).trim()
      } catch (e) { /* 回落 */ }
      const raw = book.title_jpn || book.title || book.title_cn || ''
      if (raw) return String(raw)
      // 最后兜底:文件名
      try { return this.returnTrimFileName(book) || '未知漫画' } catch (e) { return '未知漫画' }
    },
    // 这本书现在是否已经有任务在跑
    isBookTaskRunning (id) {
      return !!(id && this.bookTasks && this.bookTasks[id])
    },
    // 统一任务入口:批量 = 单次任务的复用
    // ★ 2026-12 起:同一本书**同时只允许一个任务**。
    //   以前没有任何互斥:连点两次会真的启动两个 runBookAiTask,同一批图被重复处理、
    //   输出文件互相覆盖,bookTaskProgress 也会被后启动的那个覆盖(进度条乱跳)。
    //   现在撞上正在跑的任务就直接提示并返回,不再启动第二个。
    //   返回值:true = 已启动;false = 被拦下(调用方据此统计"跳过了几本")。
    runBookTask (book, kind) {
      const id = book && book.id
      if (!id) return false
      const label = this.taskLabelOf(kind)
      const title = this.taskBookTitleOf(book)
      if (this.isBookTaskRunning(id)) {
        const running = this.taskLabelOf(this.bookTasks[id])
        ElMessage({
          message: '「' + title + '」正在执行「' + running + '」,请等它结束、或右键封面暂停/中止后再试。',
          type: 'warning',
          duration: 4000,
          showClose: true,
        })
        return false
      }
      const chars = { translate: '翻', colorize: '色', upscale: '分', extract: '字' }
      this.setBookTask(id, kind)
      this.bookTaskPaused = this.bookTaskPaused || {}
      this.bookTaskPaused[id] = false
      ElMessage({ message: (chars[kind] || '任务') + ' · ' + title + ' —— 右键可暂停/中止', type: 'info', duration: 3000 })
      runBookAiTask(this, book, kind, (done, total) => {
        const p = this.bookTaskProgress && this.bookTaskProgress[id]
        if (p) p.done = done
      }).then(res => {
        // ★ 2026-12:提示里必须带书名。以前只说「分 完成(20 张)」,
        //   批量跑十几本时根本看不出是哪一本完成了。
        const results = (res && Array.isArray(res.results)) ? res.results : []
        // 成功 / 跳过 / 失败 分开数:以前只要 ok 就报"完成 N 张",
        // 即使每张都失败(比如任务期间移动了文件夹)也一样报完成。
        let okCount = 0, skippedCount = 0, failedCount = 0
        for (const r of results) {
          if (!r) continue
          if (r.error) { failedCount += 1; continue }
          if (r.res && r.res.ok === false) { failedCount += 1; continue }
          if (r.res && r.res.skipped) { skippedCount += 1; continue }
          okCount += 1
        }
        if (res && res.error === 'aborted') {
          ElMessage({ message: '「' + title + '」' + label + '已中止', type: 'warning', duration: 3000, showClose: true })
          return
        }
        if (!res || !res.ok) {
          ElMessage({ message: '「' + title + '」' + label + '结束:' + ((res && res.error) || '未知错误'), type: 'error', duration: 5000, showClose: true })
          return
        }
        const parts = []
        if (okCount) parts.push('成功 ' + okCount + ' 张')
        if (skippedCount) parts.push('跳过 ' + skippedCount + ' 张(已达过滤阈值)')
        if (failedCount) parts.push('失败 ' + failedCount + ' 张')
        const detail = parts.length ? parts.join(',') : ('共 ' + res.total + ' 张')
        // 一张都没成功 → 按失败报,别用绿色"完成"掩盖
        if (failedCount && !okCount && !skippedCount) {
          const sample = results.find(r => r && (r.error || (r.res && r.res.ok === false)))
          const why = (sample && (sample.error || (sample.res && sample.res.error))) || ''
          ElMessage({
            message: '「' + title + '」' + label + '全部失败(' + failedCount + ' 张)' + (why ? ':' + why : ''),
            type: 'error',
            duration: 6000,
            showClose: true,
          })
          return
        }
        ElMessage({
          message: '「' + title + '」' + label + '完成(' + detail + ')',
          type: failedCount ? 'warning' : 'success',
          duration: (skippedCount || failedCount) ? 6000 : 3000,
          showClose: true,
        })
      })
      return true
    },
    setBookTask (id, kind) {
      if (!this.bookTasks) this.bookTasks = {}
      this.bookTasks[id] = kind
    },
    pauseBookTask (id) {
      this.bookTaskPaused = this.bookTaskPaused || {}
      this.bookTaskPaused[id] = true
      ElMessage({ message: '已暂停,右键可继续或中止', type: 'warning', duration: 2000 })
    },
    resumeBookTask (id) {
      this.bookTaskPaused = this.bookTaskPaused || {}
      this.bookTaskPaused[id] = false
      ElMessage({ message: '已继续', type: 'success', duration: 2000 })
    },
    abortBookTask (id) {
      this.bookTaskAborted = this.bookTaskAborted || {}
      this.bookTaskAborted[id] = true
      this.clearBookTask(id)
      ElMessage({ message: '已中止任务', type: 'error', duration: 2000 })
    },
    isBookTaskPaused (id) {
      return !!(this.bookTaskPaused && this.bookTaskPaused[id])
    },
    clearBookTask (id) {
      if (this.bookTasks) delete this.bookTasks[id]
    },

    isBook (book) {
      // isCollection mean book is collection
      return !book.isCollection
    },
    isVisibleBook (book) {
      // folderHide mean book hide by not selecting at folder tree
      // collectionHide mean book hide because book in collection
      // hiddenBook mean book hide by user operation
      return !book.folderHide && !book.collectionHide && !book.hiddenBook
    },
    // 分页唯一口径:**这一条算不算书架上的一个格子**。
    // 总数(el-pagination 的 total)与切页(customChunk)必须用同一个判断,
    // 否则算出来的页数和实际能铺出来的条数对不上 —— 最后一页就会是空的。
    // ★ 合集成员(collectionHide)不算:它们已经被收进合集卡里,
    //   合集卡本身算一条。扫 14648 本、其中 35 本是 2 个合集的成员 →
    //   书架上是 14648 - 35 + 2 = 14615 个格子。
    isCountedBook (book) {
      if (!book) return false
      // 「隐藏」视图里只认 hiddenBook:那个视图本身就是把隐藏的书捞出来看
      if (this.sortValue === 'hidden') return !!book.hiddenBook
      return this.isVisibleBook(book)
    },
    printMessage(type, msg) {
      // 去重 + 最多 3 条同时在场(见文件顶部 toastShow 的说明)。
      // ⚠ 不要传 zIndex: 3001 —— 经核对 element-plus 源码,这个 prop 是**摆设**:
      //   message.mjs 里声明了 zIndex prop,但 message2.mjs 的 customStyle
      //   只写 `zIndex: currentZIndex.value`(全局递增计数,基数 2000),
      //   **从不读取 props.zIndex**。所以传了也不生效。
      //   抬高层级改用全局 CSS(见 App.vue 里 .el-message 的覆盖)。
      toastShow(type, msg)
    },
    returnFileNameWithExt (filepath) {
      return filepath.split(/[/\\]/).pop()
    },
    // 在线书(绅士漫画 / EH)的 filepath 是**作品页 URL**,不是磁盘路径。
    // 直接 returnFileName 会得到 "photos-index-aid-404973" 这种东西,
    // 再被 getDisplayTitle 当成"文件名"顶掉真实标题 —— 卡片上就只剩一串 aid(用户截图)。
    // 所以在线书一律视为"没有文件名",返回空串让调用方回退到 title。
    returnFileName (book) {
      if (!book || book.online) return ''
      const fileNameWithExtension = this.returnFileNameWithExt(book.filepath || '')
      if (book.type === 'folder') return fileNameWithExtension
      return fileNameWithExtension.split('.').slice(0, -1).join('.')
    },
    returnTrimFileName (book) {
      const fileNameWithExtension = this.returnFileNameWithExt(book.filepath)
      let fileNameWithoutExtension = fileNameWithExtension
      try {
        if (book.type !== 'folder') {
          fileNameWithoutExtension = fileNameWithExtension.split('.').slice(0, -1).join('.')
        }
        if (this.setting.trimTitleRegExp) {
          fileNameWithoutExtension = fileNameWithoutExtension.replace(new RegExp(this.setting.trimTitleRegExp, 'g'), '')
        }
        if (this.setting.searchKeySuffix) {
          fileNameWithoutExtension = fileNameWithoutExtension + ' ' + this.setting.searchKeySuffix
        }
      } catch (e) {
        console.log(e)
      }
      return fileNameWithoutExtension
    },
    getDisplayTitle (book) {
      if (book.isCollection) return book.title
      switch (this.setting.displayTitle) {
        case 'englishTitle':
          return book.title
        case 'japaneseTitle':
          return book.title_jpn || book.title
        case 'chineseTitle':
          return book.title_cn || book.title_jpn || book.title
        case 'filename': {
          // 用户要求:文件名 → 中文 → 日文 → 英文 → 默认标题
          // ★ 在线书的 returnFileName 现在返回空串(见上面),所以这里会一路回退到
          //   画廊标题 —— 以前在线书在这一档显示的是 "photos-index-aid-xxxxx"(报 bug 的那种)
          const byName = this.returnFileName(book)
          return byName || book.title_cn || book.title_jpn || book.title || ''
        }
        default:
          return book.title_jpn || book.title || this.returnFileName(book) || ''
      }
    },
    async resetMetadata (book) {
      book.title = this.returnFileName(book)
      book.title_jpn = null
      book.posted = null
      book.filecount = null
      book.rating = null
      book.filesize = null
      book.category = null
      book.tags = {}
      book.status = 'non-tag'
      book.url = null
      await this.saveBook(book)
    },
    saveBook (book) {
      // 同一本书在不同地方可能是「副本」(详情页/侧栏/搜索结果):保存后把常用字段同步回书架那份,
      // 否则回列表一看还是旧值(评分/标记/标题最明显)。
      try {
        if (book && book.id && Array.isArray(this.bookList)) {
          const hit = this.bookList.find(b => b && b.id === book.id && b !== book)
          if (hit) {
            for (const k of ['rating', 'mark', 'status', 'hiddenBook', 'tags', 'title', 'title_jpn', 'category', 'pageCount', 'readCount']) {
              if (k in book) hit[k] = book[k]
            }
          }
        }
      } catch (e) { /* 同步失败不影响落盘 */ }
      return ipcRenderer.invoke('save-book', _.cloneDeep(book))
    },
    async switchMark (book) {
      book.mark = !book.mark
      await this.saveBook(book)
    },
    isChineseTranslatedManga (book) {
      return _.includes(book?.tags?.language, 'chinese') ? true : false
    },
    // 在线画廊的语言缩写(照 JHenTai locale_consts.language2Abbreviation,码按用户习惯:
    // 中文 CH、英文 EH、日文 JP)。取不到语言时返回 ''(调用方决定兜底显示什么)。
    // 来源两个:列表行里的 tags.language(compact/extended 版式带标签)或详情合并进来的 book.language。
    onlineLanguageCode (book) {
      if (!book) return ''
      const fromTags = _.find(book.tags?.language || [], t => t !== 'translated')
      const raw = fromTags || book.language || ''
      const key = String(raw).trim().toLowerCase().replace(/\s+/g, '')
      if (!key) return ''
      const map = {
        chinese: 'CH', english: 'EH', japanese: 'JP', korean: 'KR', spanish: 'ES',
        french: 'FR', german: 'DE', russian: 'RU', italian: 'IT', portuguese: 'PT',
        thai: 'TH', vietnamese: 'VI', polish: 'PL', dutch: 'NL', hungarian: 'HU',
        turkish: 'TR', indonesian: 'ID', arabic: 'AR', hebrew: 'HE', hindi: 'HI',
        bengali: 'BN', urdu: 'UR', persian: 'FA', czech: 'CS', greek: 'EL',
        swedish: 'SV', finnish: 'FI', danish: 'DA', norwegian: 'NO', romanian: 'RO'
      }
      if (map[key]) return map[key]
      // 详情页的语言是展示文本(Chinese / TR+EN 之类):按前缀再认一次
      for (const [name, code] of Object.entries(map)) {
        if (key.startsWith(name.slice(0, 4))) return code
      }
      // 处理 "TR+EN" / "EN,ZH" 这种复合串:取第一段
      const first = key.split(/[+,;]/)[0]
      return (first || '').slice(0, 2).toUpperCase()
    },
    copyTagClipboard (book) {
      ipcRenderer.invoke('copy-text-to-clipboard', JSON.stringify(_.pick(book, ['tags', 'status', 'category'])))
    },
    async pasteTagClipboard (book) {
      const text = await ipcRenderer.invoke('read-text-from-clipboard')
      _.assign(book, JSON.parse(text))
      await this.saveBook(book)
    },
    filterFolderMethod (node, keyword) {
      if (!keyword) return true
      const label = node.text || node.label || ''
      return label.toLowerCase().includes(keyword.toLowerCase())
    },
  }
})