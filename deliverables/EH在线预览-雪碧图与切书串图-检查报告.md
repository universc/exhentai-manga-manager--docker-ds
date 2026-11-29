# EH 在线界面 · 页预览雪碧图 & 切书串图 —— 检查报告

> 检查对象：`exhentai-manga-manager`（Electron 桌面版 + `web-server.js` 网页版）  
> 检查日期：2026-11-29  
> 样本：`.tmp/detail.html`（真实 EH 详情页，gid 4357564，**122 页**，`#gdt` 20 格共用一张雪碧图）  
> 只做代码级核对，未改任何业务代码。

---

## 0. 一句话结论

**问题一（首屏雪碧图慢/失败、后面的先出来）不是"网络慢"，是三件事叠加**：  
首图**没有预热也没有优先级**（自动续拉会先把更小的尾页雪碧图排上去），  
首图**失败后没有任何重试/回退/占位**（`background-image` 没有 error 事件），  
再加上 `contain-intrinsic-size` 的比例写错导致滚动时整片跳动。

**问题二（切书后显示上一本的图）不是一个竞态，是两个缺陷叠加**：  
侧栏 `refreshDetail` **完全没有「请求归属」校验**，而 `detailLoading` 又被当成**跨书的互斥锁** ——  
旧请求没被取消，新请求被这把锁挡在门外，于是旧响应直接写进新书；而且写的是**书架里的同一个对象**，所以脏数据会一直留着。

---

## 1. 先回答"后台有没有结束上一本的加载"

| 入口                     | 切书时是否 abort 了在飞的请求                                                       | 证据                                                                                                                            |
| ---------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| 详情弹窗（BookDetailDialog） | ✅ 会，abort `eh-detail` / `eh-thumbs` / `wnacg-detail` / `wnacg-thumbs` 四组 | `BookDetailDialog.vue:1540-1544`                                                                                              |
| 侧边详情（SideDetailPanel）  | ❌ **不会**，而且**根本没有分组**，主进程无法定位                                            | 6 处 `invoke('get-ex-webpage')` 全都没传 `groupId`：`SideDetailPanel.vue:927/951/1757/1760/1777/1814`；全仓只有弹窗调用过 `cancel-ex-webpage` |
| 关闭弹窗 / 收起侧栏            | ❌ 不 abort，只靠 token 让回调失效（连接还在跑）                                          | 无 `@closed` 清理                                                                                                                |

所以"点了别的漫画，后台还在跑上一本"——**这个判断是对的，确实没结束**（侧栏这条链路）。

---

## 2. 问题表 A：雪碧图加载

> EH 的页预览是**一页 20 格共用一张雪碧图**，文件是 `https://<node>.hath.network/c2/<token>/<gid>-<N>.webp`。  
> 真实样本：格宽 170/200、高 300，20 格**横排一行**→ 整图约 4000×300。最后一页分页通常只有 1~2 格，图很小。

| 编号     | 现象                                         | 根因（代码级）                                                                                                                                                                                                                                     | 影响                                                                              | 解决方法                                                                                                                            | 落点                                                                       |
| ------ | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| **A1** | 首图总是比别人晚一步，甚至要等"整页都刷出来"才出现                 | 预热是**死代码**：主进程 `index.js:4793-4802` 会 `event.sender.send('eh-early-thumb', …)`，但 `src/` 与 `dist/` 里**没有任何 `ipcRenderer.on('eh-early-thumb')` 监听**（全仓 grep 仅命中 index.js 一处）                                                                  | 首图请求要等「HTML 收完 → DOMParser → Vue 渲染 → 布局」才开始，比原站晚一整趟页面下载（实测样本：命中 10ms，全文 316ms） | 渲染进程补监听：收到 thumb 立刻 `new Image().src = ehImageSrc(thumb)`；`src` 字符串必须与 `spriteStyleOf()` 产出的**完全一致**（同一个 referer），否则是两条缓存条目     | `src/App.vue` 或两个预览组件挂载时注册一次                                             |
| **A2** | **后面的先出来，前面的最后出来**（截图里 21 页的画廊，只有右下角那一格有图） | 首屏 20 格一进来，`previewItems.length(20) < previewTotal(21..N)` → 哨兵/自动续拉**立刻**发 `?p=1`（`BookDetailDialog.vue:1445-1474`、`SideDetailPanel.vue:910-918` 的 `if (want && th.length >= want) return 0`）；尾页雪碧图只有 1 格（≈10KB），首图是 20 格（≈200KB+）→ 后发的先画完 | 观感就是"第一页永远坏"                                                                    | 首图 `onload` 之前不放行下一页（最多等 1.5s 兜底）；或首页只渲染前 N 格、让首图独占首屏                                                                           | `loadMoreOnlineThumbs` / `ensureOnlineThumbs` 入口加一道 `headSpriteReady` 闸门 |
| **A3** | 首图**失败后永久空白**，重开才恢复；后面几页却每次都正常             | 预览格用 `background-image`（`BookDetailDialog.vue:1159-1191`、`SideDetailPanel.vue:854-878`），**没有 load/error 事件**；封面有 `coverViaProxy` 二级回退（`BookCard.vue:748`），**预览没有**；也没有重试                                                                    | 一次 403/509/超时 = 首屏 20 格全空，且无任何提示、无法自愈                                           | 每张雪碧图 URL 建状态表 `loading/ok/failed`：预载成功才赋 `background-image`；失败重试 1 次 → 桌面版回退 `ehProxyImageSrc()`（带 nonce 破缓存）→ 仍失败给浅灰占位 + 点击重试 | 两个组件的 `spriteStyleOf` 改成"预载后再上背景"                                        |
| **A4** | 滚动时预览区整体跳动，图到位瞬间位移                         | `contain-intrinsic-size` 按 `4/3` 预留（`BookDetailDialog.vue:3286`、`SideDetailPanel.vue:2055`），而真实 `#gdt` 格子是 **200×300 = 3/2**（`.tmp/detail.html` 实测）                                                                                         | 离屏格子按 157px 占位、实际 177px → 每行差 20px，滚到底部时滚动条长度跳变                                 | 改成 `calc(var(--preview-cell) * var(--th) / var(--tw))`（变量本来就在格子上）                                                               | 同两处 CSS                                                                  |
| **A5** | 第一页"整片空"，没有"部分成功"                          | 20 格共用一个 `thumb`，单点失败                                                                                                                                                                                                                       | 一张图坏 = 20 格全空（原站也这样，但原站有浏览器缓存兜底）                                                | 与 A3 同解（可重试/可回退）；不追求拆图                                                                                                          | —                                                                        |
| **A6** | 部分网络环境下首图必卡（改代理也没用）                        | 雪碧图在 `*.hath.network`，`ehImageSrc` 判定为"公开图床"→ **直连**（`ehOnline.js:487`），且 `PROXY_BYPASS_RULES = '*.hath.network'` 让它绕开用户代理（`index.js:326`）                                                                                                  | hath 直连不通/被限速的线路，首图超时后无退路（直连失败不会自动改走 `emm-eh://`）                               | 保留直连（实测更快），但把 A3 的回退链接上：直连失败一次后强制走代理，并记住这条 URL                                                                                  | `spriteStyleOf` 的失败分支                                                    |
| **A7** | 偶发"打开就白拉两次 HTML"                           | `?p` 起算口径不统一（`ehOnline.js:397-408` 注释已承认 `?p=1` 可能整页重复），侧栏为此允许连拉 2 页（`SideDetailPanel.vue:948-972`）                                                                                                                                         | 多两次 HTML 往返，和首图抢同一条代理连接                                                         | 记住"哪个 p 返回了新增"，把首屏那页在 `book` 上标成 `thumbPageCursor` 起点；重复页只允许 1 次                                                                | `ehOnline.js` + 两个组件                                                     |

---

## 3. 问题表 B：切书串图 / 未取消

| 编号     | 现象                                 | 根因（代码级）                                                                                                                                                                                                                                                                                   | 影响                                                                                                            | 解决方法                                                                                                                            | 落点                                                                       |                                                                        |    |
| ------ | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------- | -- |
| **B1** | 点 B，预览/上传者/时间/大小却是 A 的             | `SideDetailPanel.refreshDetail()`（1749-1830）在 `await` 之后**直接**写 `Object.assign(bookDetail.value, mergeDetailIntoBook(bookDetail.value, detail))`（1817）+ `syncOnlinePreview()`（1819），**没有任何 token / bookId 校验**；而 `bookDetail` 是全局 store（`SideDetailPanel.vue:1126` 的 computed），切书后它已经指向 B | A 的详情包写进 B；因为 `this.bookDetail = book` 是**书架数组里的同一个对象**（`App.vue:3752/3771`），脏数据会留在书架里，重新打开也在                 | 入口领 `myToken = ++previewToken` + `myId = b.id`；每个 `await` 后判 `stillMine()`（token 未变 && `bookDetail.value.id === myId`），不满足就整体丢弃 | `SideDetailPanel.vue`（照抄 `BookDetailDialog.vue:1278-1280` 的 `stillMine`） |                                                                        |    |
| **B2** | 切到 B 后 B **永远不加载自己的详情**，一直挂着 A 的内容 | `detailLoading` 既是 loading 状态、又被当互斥锁：1745 \`if (b.uploader                                                                                                                                                                                                                                |                                                                                                               | detailLoading.value) return\`                                                                                                   | A 还在飞 → 点 B → `refreshDetail` 被这行直接挡掉；等 A 的回包回来又写进 B（触发 B1）→ 用户看到"切了但没换" | `detailLoading` 只用于显示；改成 `detailLoadingId`（记当前请求属于哪本书）或 `pendingCount` | 同上 |
| **B3** | 连点几本越来越慢                           | 侧栏 6 处 `get-ex-webpage` **不带 groupId** → 主进程无法 abort；切书也不调 `cancel-ex-webpage`                                                                                                                                                                                                            | 旧请求继续占代理连接和带宽，新书请求排队 → 竞态窗口被放大，越点越慢                                                                           | 侧栏统一用 `groupId: 'eh-side-detail'` / `'eh-side-thumbs'`；watch 切书时 cancel 这两组（与弹窗的组名区分开，避免互相误杀）                                   | `SideDetailPanel.vue`                                                    |                                                                        |    |
| **B4** | 切书后评论区还是上一本的评论                     | `loadComments()`（512-560）同样没有归属校验，`comments.value = …` 直接覆盖                                                                                                                                                                                                                               | 与 B1 同一类竞态                                                                                                    | 与 B1 同一套 `stillMine()` 守卫                                                                                                       | `SideDetailPanel.vue:512`                                                |                                                                        |    |
| **B5** | 弹窗的"归属校验"挡不住被侧栏污染的缓存               | `mergeDetailIntoBook()`（`ehOnline.js:411-431`）**不写** `thumbsOwnerId`（绅士漫画的 `mergeWnacgDetail` 会写，`wnacgOnline.js:1113`）                                                                                                                                                                   | 侧栏合并后 `thumbsOwnerId` 仍是上次弹窗写入的旧值 → `BookDetailDialog.vue:1570` 的 `thumbsOwner === b.id` **恰好成立**，脏缩略图被当成合法缓存 | `mergeDetailIntoBook` 增加 `thumbsOwnerId: book.id`；`syncOnlinePreview` 只接受 owner 匹配的 thumbnails                                  | `ehOnline.js` + 两个组件                                                     |                                                                        |    |
| **B6** | 极端情况下 B 的网格混进 A 追加的条目              | `ensureOnlineThumbs`（910-977）token 只判"是否是本轮"，但 `syncOnlinePreview()` 读的是**当前** `book.value`，两者可能不是同一本                                                                                                                                                                                     | 网格顺序/条数错乱                                                                                                     | token 里带上 bookId，二者都要匹配才允许写 UI                                                                                                  | `SideDetailPanel.vue`                                                    |                                                                        |    |

---

## 4. 问题表 C：附带发现（不影响主诉，但同源）

| 编号 | 发现                                                                                                         | 落点                                                                   |
| -- | ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| C1 | 关闭弹窗、收起侧栏都不 abort，只让回调失效（连接/带宽继续占用）                                                                        | `BookDetailDialog.vue` `@closed`；`SideDetailPanel` `visible → false` |
| C2 | `loadMoreOnlineThumbs` 的 `finally { onlineThumbsBusy = false }` 是**模块级变量且不判 token**，可能把新请求的 busy 清掉，导致并发两页 | `BookDetailDialog.vue:1266-1268`                                     |
| C3 | 详情页首屏 `previewTotal` 直接用 `pageCount`，配合 `?p` 口径问题会多拉一页                                                     | `BookDetailDialog.vue:1307-1308`                                     |



---

## 5. 修复批次建议（先止血，再谈体验）

### P0 —— 只动"调度与守卫"，不碰渲染（风险最低，先做）

1. 侧栏 `refreshDetail` / `loadComments` 加 `stillMine()`（token + bookId，每个 await 后校验）。
2. `detailLoading` 不再是互斥锁，改成按 bookId 记（`loadingBookId`）。
3. 侧栏 6 处请求补 `groupId`，切书时 `cancel-ex-webpage`。
4. `mergeDetailIntoBook` 写 `thumbsOwnerId`；`syncOnlinePreview` 校验 owner。

> 做完这一批，"切书显示上一本"和"后台没结束"就都没了；此时再谈首图才有意义（否则测的还是脏数据）。

### P1 —— 首图优先（不换渲染方式，避免 v1.18.10 的 `<img>` 回归）

1. 恢复 `eh-early-thumb` 预热监听（URL 必须与 `spriteStyleOf` 一致）。
2. 雪碧图 URL 状态机：`预载 → 成功才上背景 → 失败重试 1 次 → 桌面回退 emm-eh → 占位+可点重试`。
3. `headSpriteReady` 闸门：首图没就绪不放行下一页（1.5s 超时兜底）。
4. `contain-intrinsic-size` 改成真实比例 `--th/--tw`。

### P2 —— 体验收尾

1. 首屏只画可见段，尾页小雪碧图不参与首屏竞争。
2. 关闭弹窗/收起侧栏也 abort。
3. `?p` 起点口径统一（把"首次返回新增的那一页"记到 book 上）。

---

## 6. 怎么验证（不用改业务代码）

1. **看时序**：DevTools → Network 筛 `c2/`，对比 `-0.webp` 与 `-1.webp` 的 `Start time / Content Download`。
   - 修复前：`-0` 的 start 最晚（等 HTML 收完），`-1` 后发先至。
   - 修复后：`-0` 的 start 应 ≤ 详情页 HTML 的 `DOMContentLoaded`，且 `-1` 的 start 在 `-0` 的 finish 之后。
2. **看取消**：切书 A→B，A 的详情 HTML 请求状态应变成 `(canceled)`（现在侧栏是继续跑完）。
3. **看失败路径**：把 `-0.webp` 的 URL 改坏（DevTools 里 block request URL），观察是否有占位 + 自动重试（现在应该是永久空白）。
4. **看缓存归属**：切书后立刻看 `bookDetail.uploader / size / thumbnails.length` 是否还是 A 的值。

---

## 7. 明确不做什么

- **不**把预览格改回 `<img loading="lazy">`（v1.18.10 已实测严重回归）。
- **不**做雪碧图切片/服务端降采样（改动面大，收益不如 A1~A3）。
- **不**去掉 `content-visibility`（几十上百格时它是必要的），只修占位比例。
