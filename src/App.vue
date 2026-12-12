<template>
  <el-config-provider :locale="localeFile">
    <!-- 网页版账户登录(启用账户系统且未登录时显示) -->
    <LoginDialog />
    <el-button v-if="setting.showFullscreenButton !== false" class="fullscreen-button" circle :icon="FullScreen" size="large" @click="switchFullscreen"></el-button>
    <!-- 主界面与「下载记录」并排:左主右栏,中间那条可以拖宽度 -->
    <div class="app-body">
    <!-- 文件夹树：左侧入坞面板（原来是左抽屉，现在可拖宽，宽度持久化） -->
    <FolderTree
      ref="FolderTreeRef"
      :width="folderTreePanelWidth"
      @update:width="onFolderTreeWidthChange"
      @chunk-list="chunkList"
    />
    <div class="app-main">
    <el-row :gutter="20" class="book-search-bar">
      <el-col :span="24">
        <div class="toolbar-flex" ref="toolbarFlexRef" :style="toolbarWidth ? { width: toolbarWidth + 'px' } : {}">
          <!-- 工具栏元素:显示项与排列顺序都在 设置 → 高级 → 工具栏按钮 里调整(设置按钮始终保留) -->
          <template v-for="id in toolbarOrderIds" :key="id">
            <!-- 搜索输入框:搜索历史放在下拉弹层底部,排成**横排芯片**(见 footer 插槽 + .search-history-panel) -->
            <el-autocomplete
              v-if="id === 'searchInput'" v-show="!toolbarCollapsedIds.includes(id)" :data-tb-id="id"
              ref="searchInputRef"
              :model-value="searchString"
              :fetch-suggestions="querySearch"
              @keyup.enter="searchBook"
              @change="handleSearchStringChange"
              @input="handleInput"
              @focus="syncSearchPopperWidth"
              clearable
              :fit-input-width="false"
              :trigger-on-focus="true"
              popper-class="emm-search-suggest"
              :popper-style="searchPopperStyle"
              class="search-input"
            >
              <template #default="{ item }">
                <!-- 占位项不给任何文字(只为让弹层弹出来),样式里直接隐藏这一行 -->
                <span v-if="item.isHistoryPlaceholder" class="autocomplete-placeholder"></span>
                <template v-else>
                  <span class="autocomplete-label">{{ item.label }}</span>
                  <span class="autocomplete-value" v-if="item.value !== item.label">{{ item.value }}</span>
                </template>
              </template>
              <!-- 搜索历史:横排芯片(自动换行),点一下直接搜;点 ✕ 删单条
                   「清除」是滚动区里的**最后一项**:记录多时要滑到底才看得到,居中占一整行 -->
              <template #footer>
                <div v-if="searchHistory.length" class="search-history-panel">
                  <div class="search-history-chips">
                    <el-tag
                      v-for="h in searchHistory"
                      :key="'sh-' + h"
                      class="search-history-chip"
                      :class="{ 'is-selected': String(searchTyping || searchString || '') === h }"
                      size="small"
                      closable
                      disable-transitions
                      @click="applySearchHistory(h)"
                      @close="removeSearchHistory(h)"
                    >{{ h }}</el-tag>
                    <div class="search-history-foot">
                      <el-button class="search-history-clear" link size="small" :icon="MdTrash" @click="clearSearchHistory">{{ $t('m.clear') }}</el-button>
                    </div>
                  </div>
                </div>
              </template>
            </el-autocomplete>
            <!-- 搜索按钮 -->
            <el-button v-else-if="id === 'searchButton'"  v-show="!toolbarCollapsedIds.includes(id)" :data-tb-id="id" type="primary" :icon="Search32Filled" plain @click="searchBook" :title="$t('m.search')"></el-button>
            <!-- 排序/筛选:方向由箭头单独切换 -->
            <div v-else-if="id === 'sortSelect'"  v-show="!toolbarCollapsedIds.includes(id)" :data-tb-id="id" class="sort-select-wrap">
              <el-select :class="['sort-select', { 'is-wnacg': wnacgActive }]"
                         :popper-class="wnacgActive ? 'sort-select-wnacg' : ''"
                         :placeholder="$t('m.sort_filter')" clearable v-model="sortBaseValue">
                <!-- 绅士漫画:下拉里直接是站点分类(更新 / 同人志 / 单行本 / 杂志&短篇 / 韩漫)。
                     全部靠左;分类标题「左短线 + 文字 + 右侧长线」,文字位置不变 -->
                <!-- 排行模式:下拉顶部一排周期切换(今日/本週/本月/今年),点了换周期重拉。
                     放在 #header 插槽里(el-select-dropdown__header 承载,一定渲染在选项列表上方)。
                     ★ v-if 必须放在 template 上:插槽整个不传,Element Plus 就不会渲染那个
                       自带内边距+下边框的 header 容器 —— 条件写在里面会留一条空白(用户反馈的「更新上方有个空白」) -->
                <template #header v-if="wnacgActive && wnacgRankMode">
                  <div class="wnacg-period-row">
                    <span v-for="p in WNACG_RANK_PERIODS" :key="'wp-' + p.id"
                          :class="['wnacg-period-item', { active: wnacgRankPeriod === p.id }]"
                          @click.stop.prevent="setWnacgRankPeriod(p.id)">{{ p.label }}</span>
                  </div>
                </template>
                <template v-if="wnacgActive">
                  <template v-for="sec in wnacgSectionOptions" :key="'wnacg-' + sec.id">
                    <!-- 顶层栏目:左边一小段短线 + 文字 + 右边一条贯穿到行尾的长线,文字位置不动 -->
                    <el-option :label="sec.label" :value="'wnacg:' + sec.id">
                      <span class="wnacg-sec-title">
                        <i class="wnacg-sec-rule"></i>
                        <span class="wnacg-sec-label">{{ sec.label }}</span>
                        <!-- 我的书架:后面跟一个「+」= 新增书架分类(点了不选这个选项) -->
                        <i v-if="sec.id === 'shelf'" class="wnacg-add-btn"
                           title="+"
                           @click.stop.prevent="addWnacgFavClass">+</i>
                        <i class="wnacg-sec-line"></i>
                      </span>
                    </el-option>
                    <el-option v-for="sub in (sec.children || [])" :key="'wnacg-' + sub.id"
                               :label="sub.label" :value="'wnacg:' + sub.id"></el-option>
                  </template>
                </template>
                <el-option-group v-if="!wnacgActive" :label="$t('m.filter')">
                  <el-option :label="$t('m.all')" value=""></el-option>
                  <el-option :label="$t('m.bookmarkOnly')" value="mark"></el-option>
                  <!-- 合集:本地与在线**同一套**(用户要求绅士漫画合集和本地一样)。
                       「隐藏」仍然只有本地有(在线列表没有这个概念)。
                       「仅合集」不出现于 EH 在线:它会把站点列表换成合集聚合 -->
                  <el-option v-if="!ehOnlineActive" :label="$t('m.collectionOnly')" value="collection"></el-option>
                  <el-option v-if="!onlineActive" :label="$t('m.hiddenOnly')" value="hidden"></el-option>
                  <el-option :label="$t('m.recentReadOnly')" value="recentRead"></el-option>
                </el-option-group>
                <!-- 绅士漫画:这一整组排序都不显示(站点列表本身就是按更新时间倒序) -->
                <el-option-group v-if="!wnacgActive" :label="$t('m.sort')">
                  <el-option :label="$t('m.shuffle')" value="shuffle"></el-option>
                  <!-- EH 在线的书这些字段恒 null/恒 0,排了等于没排 → 只在这一来源下隐藏 -->
                  <el-option v-if="!ehOnlineActive" :label="$t('m.addTime')" value="addTime"></el-option>
                  <el-option v-if="!ehOnlineActive" :label="$t('m.mtime')" value="mtime"></el-option>
                  <el-option v-if="!ehOnlineActive" :label="$t('m.postTime')" value="postTime"></el-option>
                  <el-option :label="$t('m.rating')" value="rating"></el-option>
                  <el-option v-if="!ehOnlineActive" :label="$t('m.readCount')" value="readCount"></el-option>
                  <el-option :label="$t('m.artist')" value="artist"></el-option>
                  <el-option :label="$t('m.title')" value="title"></el-option>
                  <el-option :label="$t('m.page')" value="page"></el-option>
                </el-option-group>
              </el-select>
              <!-- 本地库:排序方向箭头;绅士漫画:同位置的「排行」按钮(下拉换成收藏榜分类) -->
              <el-button
                v-if="!wnacgActive"
                class="sort-dir-btn"
                plain
                :title="sortDirection === 'asc' ? $t('m.sortAsc') : $t('m.sortDesc')"
                @click="toggleSortDirection"
              >{{ sortDirection === 'asc' ? '↑' : '↓' }}</el-button>
              <el-button
                v-if="wnacgActive"
                class="sort-dir-btn wnacg-rank-btn"
                :type="wnacgRankMode ? 'primary' : 'default'"
                plain
                :title="$t('m.wnacgRankBtn')"
                @click="toggleWnacgRankMode"
                :icon="Trophy"></el-button>
            </div>
            <!-- 筛选(漏斗):点开就是 JHenTai 那个筛选对话框 —— 分类 / 关键词 / 语言 / 页数 / 最低评分
                 (可在 高级 → 工具栏按钮 里隐藏;有筛选在生效时按钮高亮) -->
            <el-button
              v-else-if="id === 'filter'" v-show="!toolbarCollapsedIds.includes(id) && !wnacgActive" :data-tb-id="id"
              type="primary"
              plain
              :icon="MdFunnel"
              :title="$t('m.filterButton')"
              @click="ehFilterVisible = true"
            ></el-button>
            <!-- 下载记录:右侧滑出下载列表(可在 高级 → 工具栏按钮 里隐藏);再点一次收回 -->
            <el-button
              v-else-if="id === 'downloads'" v-show="!toolbarCollapsedIds.includes(id)" :data-tb-id="id"
              type="primary"
              plain
              :icon="MdCloudDownload"
              :title="$t('m.downloads')"
              :class="{ 'is-filtering': downloadPanelVisible }"
              @click="toggleDownloadDrawer"
            ></el-button>
            <!-- 侧边详细信息:与下载记录同款右栏(封面/标题/评分/标签/操作,照 JHenTai 详情页) -->
            <el-button
              v-else-if="id === 'detailPanel'" v-show="!toolbarCollapsedIds.includes(id)" :data-tb-id="id"
              type="primary"
              plain
              :icon="InfoFilled"
              :title="$t('m.sideDetail')"
              :class="{ 'is-filtering': detailPanelVisible }"
              @click="detailPanelVisible = !detailPanelVisible"
            ></el-button>
            <!-- UI 模式切换:自动 → 手机 → 平板 → 电脑(桌面客户端与网页版都有) -->
            <el-button v-else-if="id === 'uiMode'"  v-show="!toolbarCollapsedIds.includes(id)" :data-tb-id="id" :icon="uiModeIcon" plain @click="switchUiMode" :title="$t('m.switchUiMode') + ': ' + $t(uiModeLabelKey)"></el-button>
            <!-- 设置按钮:与界面模式按钮一套样式(纯 plain,图标不跟主色调) -->
            <el-button v-else-if="id === 'setting'"  v-show="!toolbarCollapsedIds.includes(id)" :data-tb-id="id" :icon="SettingIcon" plain @click="$refs.SettingRef.dialogVisibleSetting = true" :title="$t('m.setting')"></el-button>
            <!-- 切换库:点一下 = 切到下一个「库切换」框(书架显示该框内所有库合并的漫画) -->
            <!-- 切换库:点一下 = 切到下一条「库切换」框(循环) -->
            <el-button v-else-if="id === 'switchLibrary'"  v-show="!toolbarCollapsedIds.includes(id)" :data-tb-id="id" type="primary" plain :icon="switchLibraryIcon" :loading="buttonLoadBookListLoading" @click="switchBox()" :title="$t('m.switchLibraryCurrent') + ':' + (boxLabel || '—')"></el-button>
            <!-- 可自定义的界面按钮 -->
            <el-button
              v-else-if="toolbarButtonMap[id]" v-show="!toolbarCollapsedIds.includes(id)" :data-tb-id="id"
              type="primary"
              :icon="toolbarButtonMap[id].icon"
              plain
              :title="$t(toolbarButtonMap[id].titleKey)"
              :loading="toolbarButtonMap[id].loading"
              @click="toolbarButtonMap[id].action()"
            ></el-button>
          </template>
          <!-- 历史视图:清空历史(JHenTai 历史页标题栏那个删除按钮) -->
          <el-button
            v-if="sortValue === 'recentRead' && !manageView"
            type="danger"
            plain
            :icon="MdTrash"
            :title="$t('m.historyClear')"
            @click="clearHistory"
          ></el-button>
          <!-- ★ 2026-11:原来这里有一排「管理合集/管理标签」的功能按钮
               (添加/智能生成/编辑/保存/退出)。用户要求把它们做进右侧面板里 ——
               现在都在 EditView.vue 的面板头部 .emm-manage-actions 中,工具栏不再占位。 -->
          <!-- 设置按钮已并入上面的排序序列(常驻,不可隐藏) -->
          <!-- ★ 2026-12:原来这里有个「服务器配置」按钮(Win 远程桌面模式才有),
               用户要求删除 —— 远程模式下要改服务器只能走托盘菜单 Exit Remote NAS Mode
               退回本地模式再重新配置,所以这个按钮纯属摆设。 -->
          <!-- ⋯ 溢出收纳:一行放不下的按钮收进这里(显示项、顺序、行为都与工具栏上的按钮一致)
               唤出与收纳规则见 methods.recalcToolbarOverflow -->
          <el-dropdown v-if="toolbarCollapsedIds.length" trigger="click" @command="runToolbarAction">
            <el-button type="primary" plain :icon="MoreFilled" :title="$t('m.more')" :aria-label="$t('m.more')"></el-button>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item v-for="id in toolbarCollapsedIds" :key="'tb-ov-' + id" :command="id">
                  <component :is="toolbarMenuItemIcon(id)" v-if="toolbarMenuItemIcon(id)" class="emm-overflow-icon" />
                  <span>{{ toolbarMenuItemTitle(id) }}</span>
                </el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
        </div>
      </el-col>
    </el-row>
    <RandomTags
      ref="randomTagsRef"
      v-if="!manageView && (setting.randomTagsEnabled || setting.showCollectTag)"
      @search="handleSearchString"
    />
    <el-row :gutter="20" class="book-card-area" v-if="!authBlocked">
      <!-- card-style-3 = 三号条状样式(类似下载记录的一行):
           ★ --style3-* 六个变量由 utils.js 的 applyCoverStyle 写到 :root(唯一写入方)。
             这里绝不能内联覆盖 —— 行内 z=1 会盖掉全局,界面缩放静默失效。 -->
      <el-col :span="24" v-if="!manageView" class="book-card-list"
        :class="{ 'card-style-2': setting.cardStyle2, 'card-style-3': setting.cardStyle3 }"
        :role="setting.cardStyle3 ? 'list' : undefined"
        :style="{
          height: (setting.randomTagsEnabled || setting.showCollectTag) ? 'calc(100vh - 134px)' : 'calc(100vh - 96px)'
        }">
        <!-- 绅士漫画:站点自己的广告位,做成卡片样式放在列表最上面。
             pointer-events: none —— 只曝光、不产生点击(误点属于无效点击,扣的是站点的钱)。
             地址/尺寸/脚本都从站点页面里抠(extractWnacgAdSlot),不写死。 -->
        <div class="wnacg-ad-card" v-show="wnacgActive && !setting.wnacgDisableAds">
          <span class="wnacg-ad-tag">{{ $t('m.wnacgAdLabel') }}</span>
          <!-- 第一条:站点自己的静态图广告(原站在广告位上方) -->
          <img v-if="wnacgAdBanner" :key="'wnacg-ad-banner-' + wnacgAdKey"
               class="wnacg-ad-img" :src="wnacgAdBannerSrc" alt="">
          <!-- 第二条:广告联盟的 728x90 位。放进 iframe 有两个好处:
               ① 广告脚本不跟我们自己的页面混在一起;② 换版块时重建 iframe 就等于重新请求广告 -->
          <!-- 广告没填充时隐藏(留白条比不显示更难看;见 wnacgAdEmpty 的说明) -->
          <iframe v-if="wnacgAdSlot && !setting.wnacgDisableAds && !wnacgAdEmpty" :key="'wnacg-ad-slot-' + wnacgAdKey"
                  class="wnacg-ad-frame" :width="wnacgAdSlot.width" :height="wnacgAdSlot.height"
                  sandbox="allow-scripts allow-same-origin" :srcdoc="wnacgAdFrameHtml"></iframe>
        </div>
        <!-- EH在线 重新加载/搜索/排序:立刻摆上骨架卡,而不是留着旧列表装作没事(用户说的「卡半天」) -->
        <div class="online-skeleton" v-if="onlineReloading && !visibleRenderedBookList.length">
          <div class="online-skeleton-card" v-for="n in (Number(setting.pageSize) > 24 ? 24 : Number(setting.pageSize) || 12)" :key="'sk' + n">
            <div class="online-skeleton-cover"></div>
            <div class="online-skeleton-line"></div>
            <div class="online-skeleton-line short"></div>
          </div>
        </div>
        <!-- ★ 条件判断提到 <template> 上(见 methods.shouldRenderCard):
             一个 frame 里两个分支都可能不渲染(例如已收进合集的普通书 collectionHide=true),
             但 v-for 已经占了位 → 书架出现空白卡片位。不渲染就不占位。
             ⚠ :key 必须放在 <template v-for> 上(放在内层 div 上 Vue 不认)。 -->
        <template v-for="(book, index) in visibleRenderedBookList" :key="book.id">
          <div
            v-if="shouldRenderCard(book)"
            class="book-card-frame"
            :tabindex="index + 1"
            :style="{ '--emm-in-delay': Math.min(index, 40) * 14 + 'ms' }"
          >
            <transition name="pop">
              <!-- show book card when book isn't a collection, book isn't hidden because collected,
                and book isn't hidden by user except sorting by onlyHiddenBook
                and book isn't hidden by folder select -->
              <BookCard
                :book="book"
                v-if="!book.isCollection"
                @open-book-detail="$refs.BookDetailDialogRef.openBookDetail(book)"
                @handle-click-cover="handleClickCover(book)"
                @title-click="onTitleClick(book)"
                @on-book-context-menu="onBookContextMenu"
                @handle-search-string="handleSearchString"
                @search-from-tag="searchFromTag"
                @tag-long-press="openQuickTagEdit"
                @cover-click="onCoverClick(book)"
                @cover-dblclick="onCoverDblClick(book)"
                @yue-click="onYueClick(book)"
                @du-click="onDuClick(book)"
                @page-count-click="onPageCountClick(book)"
                @online-favorite="onOnlineFavorite"
                @open-torrents="openTorrentDialog"
                @open-local-book="$refs.BookDetailDialogRef.openLocalBook(book)"
              />
              <!-- 合集卡:按键与普通卡一致 —— 阅/读按钮打开合集,页数/状态/双击进合集详情,
                   封面与标题都能右键出合集菜单 -->
              <BookCardCollection
                :book="book"
                v-else
                @open-collection="onCoverClick(book)"
                @open-collection-info="openCollectionDetail"
                @title-click="onTitleClick(book)"
                @cover-dblclick="onCoverDblClick(book)"
                @pagecount-click="onPageCountClick(book)"
                @yue-click="onYueClick(book)"
                @du-click="onDuClick(book)"
                @edit-collection="editCollectionFromCard"
              />
            </transition>
          </div>
        </template>
        <!-- 逐排加载哨兵:滚动到这里时继续加载下一排 -->
        <div ref="renderSentinel" class="render-sentinel"></div>
        <!-- 触底加载的底部状态:加载中转圈;在线库全部加载完且**已到最后一页**才写「没有更多了」。
             ★ 两个用户反馈都在这:
               ① 以前只要 onlineHasMore 变 false 就显示(比如第 2/3 页还没翻完就显示),
                  现在必须 currentPage 已经到最后那一页才显示;
               ② 加载失败时也显示「没有更多了」,用户没法再试 ——
                  现在失败状态显示成可点击的「加载失败,点击重试」,点一下重新拉。 -->
        <div class="load-more-footer" v-if="visibleChunkDisplayBookList.length && (listLoadingMore || (onlineActive && showLoadMoreEnd))">
          <el-icon v-if="listLoadingMore" class="is-loading" :size="20"><Loading /></el-icon>
          <template v-else-if="onlineActive && showLoadMoreEnd">
            <!-- 上次加载失败(onlineLoadFailed)→ 可点击重试,不再骗用户说「没有更多了」 -->
            <span v-if="onlineLoadFailed" class="load-more-end is-retry" :title="$t('m.loadMoreRetryHint')" @click="retryLoadMoreOnline">
              ⚠ {{ $t('m.loadMoreFailedRetry') }}
            </span>
            <span v-else class="load-more-end" :title="$t('m.loadMoreClickHint')" @click="retryLoadMoreOnline">{{ $t('m.noMoreData') }}</span>
          </template>
        </div>
        <!-- 空列表:以前这里有两套提示(历史为空 / 筛选为空 +「清除筛选」),
             还有一个 EH 在线的「这一页没有内容」弹窗 —— 用户要求全部去掉,
             统一改成主界面中间「无内容」+ 下面一个「重新加载」按钮。 -->
        <div class="book-empty-hint main-empty-hint" v-if="!visibleChunkDisplayBookList.length && !listLoadingMore && !buttonLoadBookListLoading">
          <div class="main-empty-title">{{ $t('m.emptyContent') }}</div>
          <el-button size="small" type="primary" plain @click="reloadFromEmpty">{{ $t('m.reload') }}</el-button>
        </div>
      </el-col>
      <EditView
        ref="EditViewRef"
        @auto-collection="autoCollectionVisible = true"
        @preview-manga="previewManga"
        @open-collection="openCollection"
        @open-tag-settings="openTagSettings"
        @open-add-tag="openAddTag"
        @incremental-scan="incrementalScan"
        @search-from-tag="searchFromTag"
        @load-book-list="loadBookList"
        @get-books-metadata="(bookList, gap, callback) => $refs.SearchDialogRef.getBooksMetadata(bookList, gap, callback)"
        @handle-remove-book-display="handleRemoveBookDisplay"
        @tag-long-press="openQuickTagEdit"
      />
    </el-row>
    <el-row class="pagination-bar">
      <el-pagination
        v-model:currentPage="currentPage"
        v-model:page-size="setting.pageSize"
        :page-sizes="pageSizeOptions"
        size="small"
        layout="total, sizes, prev, pager, next, jumper"
        :total="displayBookCount"
        @size-change="handleSizeChange"
        @current-change="handleCurrentPageChange"
        background
      />
    </el-row>
    </div>
    <!-- 两个右栏(侧边详细信息 / 下载记录)按打开顺序排:先开的在左,后开的在右 -->
    <template v-for="name in panelOrder" :key="'rpanel-' + name">
      <!-- 侧边详细信息:与下载记录同层同款的右栏(内容照 JHenTai 的详情页) -->
      <SideDetailPanel
        v-if="name === 'detail'"
        v-show="detailPanelVisible"
        :visible="detailPanelVisible"
        :width="detailPanelWidth"
        :can-navigate-back="sideDetailCanGoBack"
        @close="detailPanelVisible = false"
        @update:width="onDetailPanelWidthChange"
        @read="onSideDetailRead"
        @download-gallery="({ book }) => openDownloadDialog(book)"
        @download-wnacg="({ book, mode }) => startWnacgDownload(book, mode)"
        @download-series="(p) => startSeriesDownload(p.chapters, p.mode)"
        @read-url="({ url, title }) => openWnacgChapterInReader(url, title)"
        @open-torrents="openTorrentDialog"
        @favorite="onOnlineFavorite"
        @open-uploader="openWnacgUploader"
        @search-from-tag="searchFromTag"
        @refresh-list="refreshAfterFilterChange"
        @open-book-detail="onSideDetailOpenDetail"
        @open-book-detail-in-panel="onSideDetailOpenInPanel"
        @navigate-back="onSideDetailNavigateBack"
        @get-metadata="(b) => $refs.SearchDialogRef.getBookInfo(b)"
        @toggle-hidden="onSideDetailToggleHidden"
        @rescan="onSideDetailRescan"
        @delete-book="onSideDetailDelete"
        @open-gallery-url="onSideDetailOpenGalleryUrl"
        @open-image="onSideDetailOpenImage"
        @open-url="(u) => ipcRenderer.invoke('open-url', u)"
        @open-path="onSideDetailOpenPath"
        @open-hh-download="openHhDownloadDialog"
        @edit-tag="openFullTagEdit"
        @collection-read="onSideCollectionRead"
        @collection-rescan="onSideCollectionRescan"
        @collection-get-metadata="(c) => getCollectionMetadata({ collection: c })"
        @collection-toggle-hidden="(c) => collectionHiddenChange({ collection: c, hidden: !c.hiddenBook })"
        @collection-delete="(c) => deleteCollectionFromDetail({ collection: c, withFiles: false })"
        @collection-delete-files="(c) => deleteCollectionFromDetail({ collection: c, withFiles: true })"
        @collection-add-member="(c) => openCollectionMemberPicker(c && c.id)"
        @collection-remove-member="collectionRemoveMember"
        @open-tag-settings="openTagSettings"
        @open-add-tag="openAddTag"
        @collection-rename="collectionRename"
        @collection-tags-change="collectionTagsChange"
        @all-comments="onSideDetailAllComments"
      @save-book="onSideDetailSaveBook"
      />
      <!-- 下载记录:和主界面**同层**(不是浮层);拖动左边缘可以调整这一栏的宽度。
           列表照 JHenTai 的下载网格模式:封面网格,没下完的封面上压暗 + 圆环进度 + 中央状态按钮 -->
      <!-- 下载记录栏：移植自重构版（redesign/v1）的 DownloadPanel.vue。
           纯展示组件：数据走 downloadTaskViews / previewViews 两个 computed，
           动作全部 emit 回 App.vue 原方法（一个没改名）；拖宽手柄保留
           （startDownloadPanelResize 与旧版同一实现）。 -->
      <DownloadPanel
        v-else-if="name === 'download'"
        :visible="downloadPanelVisible"
        :width="downloadPanelWidth"
        :preview-task="previewTask"
        :task-views="downloadTaskViews"
        :path-missing="downloadPathMissing"
        :resumable-count="resumableDownloadCount"
        :movable-count="movableDownloadCount"
        :done-count="previewDoneCount"
        :total-count="previewTotalCount"
        :preview-views="previewViews"
        :warn-id="downloadWarn.id"
        @resize-start="startDownloadPanelResize"
        @resume-all="resumeAllDownloads"
        @open-folder="openDownloadFolder"
        @move-all="moveAllCompletedDownloads"
        @close="downloadPanelVisible = false"
        @back="closeDownloadPreview"
        @task-action="downloadAction"
        @move-one="moveOneDownload"
        @delete-with-files="deleteDownloadWithFiles"
        @open-preview="openDownloadPreview"
        @open-task-detail="openDownloadTaskDetail"
        @tag-click="onDownloadTagClick"
        @cover-error="onDownloadCoverError"
        @warn-hover="hoverDownloadWarn"
        @warn-leave="leaveDownloadWarn"
        @warn-toggle="toggleDownloadWarn"
        @preview-context="onPreviewContextMenu"
        @preview-page="openDownloadPageInReader"
        @preview-img-error="onPreviewImgError"
        @retry-img="retryPreviewImg"
        @restart-book="confirmRestartDownload(previewTask)"
        @task-context="onTaskContextMenu"
        @open-setting="openDownloadSetting"
      />
    </template>
    <!-- 管理合集:底部抽屉(从下往上滑出,可拖上边缘改高度)。
         ★ P1-5:它以前是第三个右栏,用户觉得「看合集时右侧太挤」,改成底部抽屉。
           因为不在 panelOrder 里,所以必须**放在上面那个 v-for 之外**单独渲染,
           否则会渲染两次(见 computed.panelOrder)。 -->
    <transition name="collection-drawer-slide">
      <div
        v-show="drawerVisibleCollection"
        class="collection-bottom-drawer"
        :class="{ 'is-series-drawer': seriesDrawerMode }"
        :style="{ height: collectionDrawerHeight + 'px' }"
      >
        <!-- 上边缘拖动条:往上拖变高,往下拖变矮(200 ~ 70vh) -->
        <div class="collection-drawer-resizer" :title="$t('m.collectionDrawerResizeHint')" @mousedown="startCollectionDrawerResize"></div>
        <div class="collection-drawer-header">
          <span class="collection-drawer-title">{{ openCollectionTitle }}</span>
          <span class="collection-drawer-count" v-if="collectionDrawerList.length">{{ $t('m.collectionBookCount', { n: collectionDrawerList.length }) }}</span>
          <span class="collection-drawer-actions">
            <!-- 添加漫画:弹窗里勾选还没进这个合集的书,确认后直接写入 collectionList。
                 按钮带文字(用户要求名称就是「添加漫画」),放在编辑按钮左边 -->
            <!-- 绅士漫画的合集抽屉:只是「看 + 下载」,没有本地合集那套增删成员 / 改名的动作 -->
            <el-button v-if="!seriesDrawerMode" type="primary" :icon="Plus" plain size="small" class="collection-add-button" @click="openCollectionMemberPicker(openCollectionId)">{{ $t('m.addMangaToCollection') }}</el-button>
            <el-button v-if="!seriesDrawerMode" type="primary" :icon="Edit" plain link class="collection-edit-button" :title="$t('m.editCollection')" @click="editCurrentCollection"></el-button>
            <!-- 排序:按名称 / 时间 / 页数 / 评分。再点同一个字段切换升降序。
                 ★ 以前这里是卡片上的拖动方块(vuedraggable 手柄),用户要求去掉方块、
                   改成「编辑与关闭之间放一个排序按钮」。排序结果照旧写回 collection.list,
                   所以关掉抽屉后合集内的顺序也变了。 -->
            <el-dropdown trigger="click" :hide-on-click="false" @command="applyCollectionSort">
              <el-button type="primary" :icon="Sort" plain link class="collection-sort-button" :title="collectionSortHint"></el-button>
              <template #dropdown>
                <el-dropdown-menu>
                  <el-dropdown-item v-for="opt in collectionSortOptions" :key="opt.value" :command="opt.value">
                    <span class="collection-sort-item" :class="{ 'is-active': collectionSortKey === opt.value }">
                      {{ opt.label }}<span v-if="collectionSortKey === opt.value" class="collection-sort-arrow">{{ collectionSortAsc ? '↑' : '↓' }}</span>
                    </span>
                  </el-dropdown-item>
                </el-dropdown-menu>
              </template>
            </el-dropdown>
            <el-button text @click="drawerVisibleCollection = false">✕</el-button>
          </span>
        </div>
        <div class="collection-drawer-body">
          <!-- 绅士漫画合集:抽屉先弹出来,章节/封面还在路上 —— 给个明确的加载态,
               而不是让用户对着空抽屉猜「是不是没点动」 -->
          <div v-if="collectionDrawerLoading" class="collection-drawer-loading">
            <el-icon class="is-loading" :size="20"><Loading /></el-icon>
            <span>{{ $t('m.loading') }}</span>
          </div>
          <!-- 合集抽屉始终读合集自己的配置;collectionCardStyleEnabled 只保留字段,不再做渲染守卫 -->
          <div v-else-if="collectionDrawerList.length" class="collection-book-card-list" :class="{ 'card-style-2': setting.collectionCardStyle2, 'card-style-3': setting.collectionCardStyle3 }" :role="setting.collectionCardStyle3 ? 'list' : undefined" :style="collectionCardStyleVars">
            <div v-for="(book, index) in collectionDrawerList" :key="book.id != null ? book.id : book.hash" class="book-card-frame">
              <BookCard
                :book="book"
                collection-view
                :tabindex="index + 1"
                @open-book-detail="$refs.BookDetailDialogRef.openBookDetail(book)"
                @title-click="onTitleClick(book)"
                @handle-click-cover="handleClickCover(book)"
                @on-book-context-menu="onBookContextMenu"
                @handle-search-string="handleSearchString"
                @search-from-tag="searchFromTag"
                @tag-long-press="openQuickTagEdit"
                @cover-click="onCoverClick(book)"
                @cover-dblclick="onCoverDblClick(book)"
                @yue-click="onYueClick(book)"
                @du-click="onDuClick(book)"
                @page-count-click="onPageCountClick(book)"
                @online-favorite="onOnlineFavorite"
                @open-torrents="openTorrentDialog"
                @open-local-book="$refs.BookDetailDialogRef.openLocalBook(book)"
              />
            </div>
          </div>
          <div v-else class="collection-drawer-empty">{{ $t('m.collectionEmptyBooks') }}</div>
        </div>
      </div>
    </transition>
    <!-- 管理标签的右侧操作面板:由 EditView.vue 用 <Teleport> 投送到这里。
         ★ 为什么不在 EditView 里直接当 el-col:那样它会嵌在 .book-card-area 的 el-row 里,
           被工具栏和分页条夹住(高度只有中间一段),和「侧边详细信息」那种整列通高的右栏观感完全不同。
           投送到 .app-body 这一层之后,它就和 detail / download / collection 三个右栏平级。 -->
    <div id="emm-manage-tag-slot" class="emm-manage-tag-slot"></div>
    </div>
    <!-- 下载记录(右侧滑出):进度 / 暂停 / 继续 / 删除 / 打开下载文件夹 -->

    <!-- 种子列表(照 JHenTai 的 EHGalleryTorrentsDialog:名称 + 做种/下载/大小 + 复制磁力) -->
    <el-dialog v-model="torrentDialogVisible" :title="$t('m.torrentsTitle')" width="620px">
      <div v-if="torrentLoading" class="torrent-loading"><el-icon class="is-loading" :size="22"><Loading /></el-icon></div>
      <div v-else-if="!torrentList.length" class="torrent-empty">{{ $t('m.torrentNone') }}</div>
      <div v-else class="torrent-list">
        <div v-for="(tr, i) in torrentList" :key="i" class="torrent-item" :class="{ 'is-outdated': tr.outdated }">
          <div class="torrent-name" :title="tr.name" @click="openTorrentInBrowser(tr)">{{ tr.name }}</div>
          <div class="torrent-meta">
            <span>{{ $t('m.torrentSize') }}: {{ tr.size || '—' }}</span>
            <span>{{ $t('m.torrentSeeds') }}: {{ tr.seeds }}</span>
            <span>{{ $t('m.torrentPeers') }}: {{ tr.peers }}</span>
            <span v-if="tr.uploader">{{ $t('m.torrentUploader') }}: {{ tr.uploader }}</span>
            <span v-if="tr.postTime">{{ tr.postTime }}</span>
            <span v-if="tr.outdated" class="torrent-outdated">{{ $t('m.torrentOutdated') }}</span>
          </div>
          <div class="torrent-actions">
            <el-button size="small" type="primary" plain @click="openTorrent(tr)">{{ $t('m.torrentOpen') }}</el-button>
            <el-button size="small" @click="copyTorrentMagnet(tr)">{{ $t('m.torrentCopyMagnet') }}</el-button>
          </div>
        </div>
      </div>
    </el-dialog>

    <!-- 收藏夹选择(EH 账号的 10 个收藏夹) -->
    <el-dialog v-model="favoritePickerVisible" :title="$t('m.favoriteCategory')" width="380px">
      <div v-if="favoriteCategoryLoading" class="torrent-loading"><el-icon class="is-loading" :size="22"><Loading /></el-icon></div>
      <div v-else class="favorite-list">
        <div v-for="cat in favoriteCategoryList" :key="cat.index" class="favorite-item" @click="pickFavorite(cat.index)">
          <span class="favorite-name">{{ cat.index + 1 }}. {{ cat.name }}</span>
          <span v-if="cat.count >= 0" class="favorite-count">{{ cat.count }}</span>
        </div>
        <div v-if="favoritePickerBook && favoritePickerBook.favcat != null" class="favorite-remove" @click="removeFavoriteFromPicker">
          {{ $t('m.favoriteRemoveOption') }}
        </div>
      </div>
    </el-dialog>

    <el-dialog v-model="moveFileDialogVisible" :title="$t('m.moveFile')" width="400px">
      <el-cascader
        v-model="moveFileTargetFolder"
        :options="folderTreeData"
        :props="{ checkStrictly: true }"
        filterable
        clearable
        style="width: 100%"
        :filter-method="filterFolderMethod"
        popper-class="book-tag-edit-cascader-popper"
      />
      <template #footer>
        <el-button @click="moveFileDialogVisible = false">{{$t('c.cancel')}}</el-button>
        <el-button type="primary" @click="confirmMoveFile">{{$t('m.move')}}</el-button>
      </template>
    </el-dialog>
    <!-- 标签快速编辑:长按卡片上的收藏标签(鼠标右键亦可)弹出 -->
    <el-dialog v-model="quickTagDialogVisible" :title="$t('m.quickTagEdit')" width="380px">
      <div v-if="quickTag" class="quick-tag-body">
        <p class="quick-tag-line">
          <el-tag size="small" effect="dark" :color="quickTag.color">{{ quickTagLabel }}</el-tag>
          <span class="quick-tag-raw">{{ quickTag.cat }}</span>
        </p>
        <p class="quick-tag-line quick-tag-langs">
          <el-input v-model="quickTagLangs['default']" size="small" :placeholder="$t('m.tagNameDefault')" />
          <el-input v-model="quickTagLangs['zh-CN']" size="small" :placeholder="$t('m.tagNameZh')" />
          <el-input v-model="quickTagLangs['zh-TW']" size="small" :placeholder="$t('m.tagNameZhTw')" />
          <el-input v-model="quickTagLangs.ja" size="small" :placeholder="$t('m.tagNameJa')" />
          <el-input v-model="quickTagLangs.en" size="small" :placeholder="$t('m.tagNameEn')" />
          <el-button size="small" type="primary" @click="quickTagSaveLangs">{{ $t('m.saveTagNames') }}</el-button>
        </p>
        <el-input v-model="quickTagNewName" size="small" :placeholder="$t('m.newTagName')" @keyup.enter="quickTagRename" />
      </div>
      <template #footer>
        <div class="quick-tag-actions">
          <el-button size="small" @click="quickTagFilter">{{ $t('m.filterByThisTag') }}</el-button>
          <el-button size="small" @click="quickTagCopy">{{ $t('m.copyTagName') }}</el-button>
          <el-button size="small" @click="quickTagRemoveFromBook">{{ $t('m.removeTagFromThisBook') }}</el-button>
          <el-button size="small" type="primary" :disabled="!quickTagNewName || quickTagNewName === quickTag?.tag" @click="quickTagRename">{{ $t('m.renameTagGlobal') }}</el-button>
          <el-button size="small" type="danger" @click="quickTagDelete">{{ $t('m.deleteTagGlobal') }}</el-button>
        </div>
      </template>
    </el-dialog>
    <!-- 下载弹窗:所有「下载」入口(侧边详细 / 详细界面 / 右键)统一走它:位置 / 名称 / 原图 -->
    <DownloadDialog ref="DownloadDialogRef" @start="startGalleryDownloadFromDialog" @open-setting="openDownloadSetting" />
    <!-- 移动弹窗:只能在**已有库的文件夹及其子文件夹**里选(设置里填了默认路径就不弹这个) -->
    <el-dialog v-model="moveDialog.visible" :title="$t('m.downloadMovePickTitle')" width="440px" append-to-body>
      <LibraryFolderPicker v-model="moveDialog.target" :placeholder="$t('m.downloadMovePick')" />
      <div class="move-dialog-hint" v-if="moveDialog.target">{{ moveDialog.target }}</div>
      <template #footer>
        <el-button size="small" @click="moveDialog.visible = false">{{ $t('m.cancel') }}</el-button>
        <el-button size="small" type="primary" :disabled="!moveDialog.target" @click="confirmMoveDialog">{{ $t('m.ok') }}</el-button>
      </template>
    </el-dialog>
    <!-- 选择漫画加入合集:合集抽屉的「添加漫画」与合集详情编辑态的「添加漫画」共用 -->
    <CollectionMemberPicker
      v-model="collectionPickerVisible"
      :collection-id="collectionPickerId"
      @confirm="confirmCollectionMembers"
    />
    <!-- 绅士漫画合集:选要下载的章节(可多选) -->
    <SeriesDownloadPicker
      v-model="seriesPicker.visible"
      :chapters="seriesPicker.chapters"
      :preset-selected="seriesPicker.preset"
      :preset-mode="seriesPicker.mode"
      @confirm="confirmSeriesDownloadPick"
    />
    <BookDetailDialog
      ref="BookDetailDialogRef"
      :collection-sort-key="collectionSortKey"
      :collection-sort-asc="collectionSortAsc"
      @download-gallery="({ book }) => openDownloadDialog(book)"
      @download-wnacg="({ book, mode }) => startWnacgDownload(book, mode)"
      @download-series="(p) => startSeriesDownload(p.chapters, p.mode)"
      @download-series-pick="(p) => openSeriesDownloadPick(p.chapters, p.mode, p.preset)"
      @read-url="({ url, title }) => openWnacgChapterInReader(url, title)"
      @open-torrents="openTorrentDialog"
      @open-content-view="openContentView"
      @open-thumbnail-view="openThumbnailView"
      @save-collection="$refs.EditViewRef.saveCollection()"
      @handle-remove-book-display="handleRemoveBookDisplay"
      @open-search-dialog="$refs.SearchDialogRef.openSearchDialog(bookDetail)"
      @get-book-info="$refs.SearchDialogRef.getBookInfo(bookDetail)"
      @search-from-tag="searchFromTag"
      @open-uploader="openWnacgUploader"
      @jump-mange-detail="jumpMangeDetail"
      @add-to-history="addBookToHistory"
      @open-hh-download="openHhDownloadDialog"
      @edit-tag="openFullTagEdit"
      @open-tag-settings="openTagSettings"
      @open-add-tag="openAddTag"
      @refresh-list="refreshAfterFilterChange"
      @edit-collection="editCollectionFromDetail"
      @delete-collection="deleteCollectionFromDetail"
      @collection-rename="collectionRename"
      @collection-tags-change="collectionTagsChange"
      @collection-remove-member="collectionRemoveMember"
      @collection-set-cover="collectionSetCover"
      @collection-hidden-change="collectionHiddenChange"
      @get-collection-metadata="getCollectionMetadata"
      @add-collection-member="(c) => openCollectionMemberPicker(c && c.id)"
    />
    <!-- 全软件统一的「增加标签」弹窗:与 设置 → 标签 里的「编辑标签」是同一个组件 -->
    <TagEditorDialog ref="TagEditorRef" @refresh="loadBookList" />
    <!-- H@H 归档下载(EH 服务端打包):照 JHenTai 的 EHDownloadHHDialog -->
    <HhDownloadDialog
      v-model="hhDialogVisible"
      :archive-page-url="hhDialogUrl"
    />
    <!-- 自动生成合集:按名字与文件夹结构给出建议,用户勾选后才写盘 -->
    <!-- ★ 「智能生成」保存后**不要**退出管理面板(用户常常一次生成多个合集,需要留在面板里核对结果)。
         实现上不是去调 EditView 的 saveCollection({ keepOpen:true }) ——
         · AutoCollectionDialog 自己已经 invoke('save-collection-list') 写盘,并把新列表写回 pinia 的
           collectionList,管理面板由 store 驱动,天然就是最新的,再存一次是重复写盘;
         · saveCollection() 内部还有 emit('loadBookList') —— 那会把整库重新读一遍 + 重建文件夹树 +
           清空当前选中的合集,等于刚生成完就把用户眼前的结果抹掉。
         所以这里只留一条注释,不挂 @applied 处理器(原来的空表达式 `... && null` 已删除)。 -->
    <AutoCollectionDialog
      v-model="autoCollectionVisible"
    />
    <InternalViewer
      ref="InternalViewerRef"
      @to-next-manga="toNextManga"
      @to-next-manga-random="toNextMangaRandom"
      @update-window-title="updateWindowTitle"
      @rescan-book="(book) => $refs.BookDetailDialogRef.rescanBook(book)"
      @download-page="downloadCurrentPage"
      @open-book-detail="openBookDetailAfterRead"
    />
    <TagGraph ref="TagGraphRef" @search="handleSearchString"/>
    <SearchDialog ref="SearchDialogRef"/>
    <EhFilterDialog v-model:visible="ehFilterVisible" :filter="ehFilterForDialog" :online="onlineActive" @apply="applyEhFilterAndRefresh"/>
    <Setting ref="SettingRef" @load-book-list="loadBookList" @load-collection-list="loadCollectionList" @cover-style-change="onCoverStyleChange" @library-changed="onLibraryChanged"/>
  </el-config-provider>
</template>

<script>
import { defineComponent } from 'vue'
import { ElMessageBox } from 'element-plus'
import { Setting as SettingIcon, FullScreen, Edit, Loading, Close, Clock, InfoFilled, Warning, Refresh, ArrowLeft, FolderOpened, MoreFilled, Sort, Plus, Trophy } from '@element-plus/icons-vue'
import { ArrowTrendingLines20Filled, Collections24Regular, Search32Filled, Save16Regular, Wand24Regular } from '@vicons/fluent'
import { MdShuffle, MdRefresh, MdSync, MdCodeDownload, MdExit, MdBook, MdColorPalette, MdFolderOpen, MdPhonePortrait, MdTabletPortrait, MdDesktop, MdFunnel, MdTrash, MdCloudDownload, MdPlay, MdPause } from '@vicons/ionicons4'
import { TreeViewAlt, CicsSystemGroup, Catalog } from '@vicons/carbon'

import { getWidth, fetchRecentReadRecords, readRecordSite, removeReadRecord, clearReadRecords, isContextMenuItemEnabled, sortContextMenuItems, mergeContextMenuOptions, applyCustomTheme, applyFavicon, applyCoverStyle, applyAppName, defaultToolbarButtons, ensureToolbarButtons, insertMissingToolbarItems, TOOLBAR_NEW_ITEMS, TOOLBAR_ALWAYS_ITEMS, clearCustomTheme, applyPixelTheme, toAssetUrl, parsePageSizes, tagDisplayName, tagColorOf, galleryCategoryName as galleryCategoryNameOf, tagDisplayPrefix as tagDisplayPrefixOf, retryBookCover, compareCollectionBooks, defaultUiSettings, collectionMemberKey, collectionMemberKeys } from './utils.js'
import { extractCoverColors, pixelateToDataUrl } from './cover-color.js'
// 内置的默认像素底图(构建后会变成带 hash 的资源 URL)
import pixelDefaultBg from './assets/pixel-default-bg.png'
import { attachPixelSfx, playPixelSfx } from './pixel-sfx.js'
import { attachInertiaScroll } from './inertia-scroll.js'

import Setting from './components/Setting.vue'
import TagGraph from './components/TagGraph.vue'
import InternalViewer from './components/InternalViewer.vue'
import SearchDialog from './components/SearchDialog.vue'
import HhDownloadDialog from './components/HhDownloadDialog.vue'
import AutoCollectionDialog from './components/AutoCollectionDialog.vue'
import BookDetailDialog from './components/BookDetailDialog.vue'
import CollectionMemberPicker from './components/CollectionMemberPicker.vue'
import SeriesDownloadPicker from './components/SeriesDownloadPicker.vue'
import TagEditorDialog from './components/TagEditorDialog.vue'
import FolderTree from './components/FolderTree.vue'
import BookCard from './components/BookCard.vue'
import BookCardCollection from './components/BookCardCollection.vue'
import EditView from './components/EditView.vue'
import RandomTags from './components/RandomTags.vue'
import LoginDialog from './components/LoginDialog.vue'
import EhFilterDialog from './components/EhFilterDialog.vue'
import SideDetailPanel from './components/SideDetailPanel.vue'
import DownloadPanel from './components/DownloadPanel.vue'
import DownloadDialog from './components/DownloadDialog.vue'
import LibraryFolderPicker from './components/LibraryFolderPicker.vue'
import { EH_ONLINE_ID, hasEhCookies, ehHost, ehListUrl, parseGalleryList, parseGalleryDetail, galleryToBook, ehImageSrc, EX_HOST, EH_HOST } from './ehOnline.js'
import { prepareSprite } from './ehSprite.js'
import { WNACG_ONLINE_ID, WNACG_SECTIONS, wnacgHost, wnacgSectionUrl, parseWnacgList, wnacgToBook, isWnacgUrl,
  parseWnacgShelf, parseWnacgFavDialog, wnacgAidOf, findWnacgFavDel, extractWnacgAdSlot, wnacgImageSrc, WNACG_RANK_SECTIONS, WNACG_RANK_PERIODS, WNACG_CATE_BADGE, wnacgIsRankSection, extractWnacgFavClasses, wnacgHtmlLooksBroken, wnacgParentCategory, wnacgIsSeriesCategory, parseWnacgChapterCover, parseWnacgDetail, wnacgGuessNextPageUrl } from './wnacgOnline.js'
import { loadEhFilter, saveEhFilter, ehFilterActive as ehFilterIsActive, ehFilterMatch, ehFilterParams, normalizeEhFilter, overlayGlobalBlacklist, EH_FILTER_CATEGORIES } from './ehFilter.js'

import { mapWritableState, mapActions } from 'pinia'
import { useAppStore } from './pinia.js'

// 只读账户(viewerRole)在「书卡右键菜单」里看不到的项(A6):
// 这些都是会写盘 / 写库的动作,服务端本来就会 403 —— 与其让用户点了报错,不如不显示。
// 在线画廊分支:EH 两个下载入口 + 紳士漫畫三条下载入口,全部是写盘动作。
const ONLINE_VIEWER_WRITE_IDS = new Set([
  'downloadGallery', 'downloadGalleryOriginal',
  'wnacgDlSeries'
])
// EH 在线列表没有这些排序所依赖的字段(见 ehOnline.js galleryToBook:posted=null、readCount=0、
// 无入库/修改时间),「仅合集」也不是在线列表的东西 → 下拉里不显示,记忆里的旧值要回落
const EH_ONLINE_HIDDEN_SORTS = ['collection', 'addTime', 'mtime', 'postTime', 'readCount']
const LOCAL_VIEWER_WRITE_IDS = new Set([
  'getMetadata', 'resetMetadata', 'moveFile', 'deleteFile', 'toggleHidden',
  'pasteTag', 'getMetadataFromLink',
  // 重新生成封面:要解压取帧 + 写封面文件(写盘),只读账户点了必然 403
  'regenerateCover',
  // 任务类(翻译/超分/上色 都要写库,暂停/继续/中止 会改任务状态)
  'translateBook', 'upscaleBook', 'colorizeBook',
  'pauseTask', 'resumeTask', 'abortTask',
  // .bak 备份的批量删除/还原:直接动盘上的文件
  'deleteBookBak', 'restoreBookBak'
])

export default defineComponent({
  components: {
    Setting,
    TagGraph,
    InternalViewer,
    SearchDialog,
    BookDetailDialog,
    CollectionMemberPicker,
    SeriesDownloadPicker,
    TagEditorDialog,
    FolderTree,
    BookCard,
    BookCardCollection,
    EditView,
    RandomTags,
    LoginDialog,
    EhFilterDialog,
    HhDownloadDialog,
    AutoCollectionDialog,
    SideDetailPanel,
    DownloadPanel,
    DownloadDialog,
    LibraryFolderPicker,
  },
  setup () {
    return {
      SettingIcon, FullScreen, Edit, Loading, Close, Clock, InfoFilled, Warning, Refresh, ArrowLeft, FolderOpened, MdPlay, MdPause, Sort,
      Collections24Regular, Search32Filled, ArrowTrendingLines20Filled, Save16Regular, Wand24Regular,
      MdRefresh, MdCodeDownload, MdExit, MdShuffle, MdFolderOpen, MoreFilled,
      MdPhonePortrait, MdTabletPortrait, MdDesktop, MdFunnel, MdTrash, MdCloudDownload,
      // 排行按钮的奖杯(element-plus icons):不加进 setup 返回,模板里 :icon="Trophy" 拿到的是 undefined
      Trophy,
      // 排行下拉顶部的周期按钮数据源:同上,模板 v-for 只认 setup 返回的绑定
      WNACG_RANK_PERIODS,
      // TagGroup 已随「管理标签」按钮合并进「管理」而不再使用(图标统一用 CicsSystemGroup)
      TreeViewAlt, CicsSystemGroup
    }
  },
  data () {
    return {
      // 切库竞态序号:每次「重建库视图」+1,所有在途的异步刷新回来前都要对一次。
      // 旧库响应 / 旧库 $nextTick 回调一律丢弃,绝不允许覆盖新库的列表与数量。
      _libLoadSeq: 0,
      // 切库请求序号:连点两次时,先发出的那次后回来也不能把界面状态改回去。
      _libSwitchSeq: 0,
      // home
      searchString: '',
      // 「点搜索之前」的主界面状态(整套列表状态):点 X 清空搜索时原样贴回
      searchPrevState: null,
      // 正在还原搜索前快照:期间屏蔽自动重排(否则 chunkDisplayBookList 会被重算)
      _restoringSearchSnap: false,
      // 「EH在线」/「紳士漫畫」没被勾进任何「库切换」框时的临时站位:存的是库 id(''=不在线库)
      // 勾进框之后切换库完全按框走,这个标志不再参与(见 computed onlineSource)
      onlineStopActive: '',
      // 在线库(两个来源共用一套书架数据流,切换时按 onlineSource 选解析器):
      //   onlineItems   = 当前来源已取到的条目(EH 画廊 或 wnacg 相册)
      //   onlineCursors = EH 的 gid 游标;wnacg 用「下一页地址」翻页(见 wnacgNextUrl)
      onlineItems: [],
      onlineCursors: [null],
      onlinePagesFetched: 0,
      // 紳士漫畫:当前版块(更新/同人志/…,存 localStorage)、已翻到第几页、下一页地址
      // 排行模式:排序框旁边的「排行」按钮,点一下下拉就换成站点收藏榜的分类
      wnacgRankMode: (() => {
        try { return localStorage.getItem('emmWnacgRankMode') === '1' } catch (e) { return false }
      })(),
      // 排行榜周期(今日/本週/本月/今年)
      wnacgRankPeriod: (() => {
        try {
          const p = localStorage.getItem('emmWnacgRankPeriod')
          return ['day', 'week', 'month', 'year'].includes(p) ? p : 'week'
        } catch (e) { return 'week' }
      })(),
      // 账号的书架分类(我的书架下拉的子项)
      wnacgFavClasses: [],
      // 上传者的投稿列表(详情里点上传者时动态加一版块)
      wnacgUserSections: [],
      wnacgSection: (() => {
        try {
          const saved = localStorage.getItem('emmWnacgSection') || 'update'
          // 只认菜单里真实存在的版块(分类 / 排行两套都算),老版本/手改的脏值一律回到「更新」。
          // ★「历史」故意不在 known 里:它是视图,永远不写 emmWnacgSection,
          //   它自己的记忆由排序槽 emmSortState:<来源> 承担(U-07)。
          const known = WNACG_SECTIONS.some(sec => sec.id === saved || (sec.children || []).some(c => c.id === saved))
            || wnacgIsRankSection(saved)
          return known ? saved : 'update'
        } catch (e) { return 'update' }
      })(),
      wnacgPage: 0,
      wnacgNextUrl: '',
      // 站点的两条广告:静态图(.dlh)+ 广告联盟 728x90 位。
      // 都从列表页 HTML 里抠出来,渲染成一张不可点击的卡片。
      wnacgAdSlot: null,
      wnacgAdBanner: '',
      // 广告联盟没给广告(iframe 里是空白):收到 iframe 的 postMessage 后置真,
      // 用于把这条空白隐藏掉,不留 90px 白条
      wnacgAdEmpty: false,
      // 换广告时递增:让 Vue 重建广告容器(只改 id 属性换不掉里面的 iframe)
      wnacgAdKey: 0,
      onlineHasMore: true,
    // 上一次「补下一页」是否失败:界面据此显示「加载失败,点击重试」而不是「没有更多了」
    onlineLoadFailed: false,
      onlineQuery: '',
      onlineLoading: false,
      // 搜索框弹出的下拉底部的「搜索历史」(只存本机),排成横排芯片
      searchHistory: (() => {
        try { return JSON.parse(localStorage.getItem('emmSearchHistory') || '[]') } catch (e) { return [] }
      })(),
      // 输入框里此刻正在敲的内容(handleInput 实时维护);querySearch 用它判断「是不是空框」
      searchTyping: '',
      // 下拉弹层的宽度:跟搜索框一样宽(聚焦/输入时实测输入框宽度写进来)
      searchPopperWidth: 0,
      // 卡片种子的数量查询:只查当前渲染出来的卡,并发 2、间隔 500ms,结果缓存在本机
      torrentQueue: [],
      torrentPending: new Set(),
      torrentRunning: 0,
      // 下载记录右栏(与主界面同层,可拖宽)/ 种子对话框 / 收藏夹选择
      downloadPanelVisible: false,
      downloadPanelWidth: Math.min(900, Math.max(240, Number(localStorage.getItem('emmDownloadPanelWidth')) || 380)),
      downloadRecords: [],
      // 下载记录的「墓碑」:主进程是唯一真源,但它的进度事件是异步的 ——
      // 用户点了删除,几秒前发出来的 eh-download-progress 仍会随后到达,
      // 前端 unshift 一下就把已删的记录塞回来了(用户反馈的「删了又出现」)。
      // 这里记下「已删除 / 已清空」的痕迹,所有插入路径先过一遍过滤。
      downloadTombstones: {},
      // 最近一次「清空记录」的时间:重新拉记录时,createdAt 比它早的一律丢掉(防服务端残留)
      downloadClearedAt: 0,
      // 侧边详细信息(与下载记录同款右栏,内容照 JHenTai 详情页;数据是「最近点开的那本」)
      detailPanelVisible: false,
      detailPanelWidth: Math.min(900, Math.max(240, Number(localStorage.getItem('emmDetailPanelWidth')) || 340)),
      // 两个右栏(侧边详细信息 / 下载记录)的打开顺序:先开的排左边,后开的排右边
      panelOpenSeq: { detail: 0, download: 0, collection: 0 },
      collectionPanelWidth: Number((typeof localStorage !== 'undefined' && localStorage.getItem('emmCollectionPanelWidth')) || 380),
      folderTreePanelWidth: Number((typeof localStorage !== 'undefined' && localStorage.getItem('emmFolderTreePanelWidth')) || 300),
      panelSeq: 0,
      // 下载记录里感叹号弹出的错误信息:{ id, pinned }
      downloadWarn: { id: '', pinned: false },
      // H@H 归档下载弹窗(照 JHenTai 的 H@H 按钮)
      hhDialogVisible: false,
      hhDialogUrl: '',
      // 自动生成合集的对话框
      autoCollectionVisible: false,
      // 封面加载失败的任务(网络/代理挂了):{ [taskId]: true },失败就退回灰底占位,不显示破图
      failedCovers: {},
      // 封面换源次数:{ [taskId]: n }。本地图坏了/远端图坏了时换个地址再试,
      // 否则一张坏图会一直被浏览器缓存成「加载失败」,封面永远空白。
      downloadCoverRetry: {},
      // 在线列表:改每页数量等操作期间先压住「自动补页」,避免自激循环(改完 1 秒后恢复)
      suppressOnlineAppend: false,
      // 在线列表:正在「清空后重新加载」(排序/搜索/重新加载)。
      // 界面据此显示骨架屏,而不是继续摆着旧内容、看起来像卡死。
      onlineReloading: false,
      // 在线列表:两次自动补页的最小间隔(毫秒),防止滚动事件连发时连着打 EH
      onlineLastAppendAt: 0,
      // 补下载标签的防重入(打开面板时可能被连续调用)
      backfillTagsRunning: false,
      // 「移动到本地库」弹窗:ids = 要移动的记录,target = 选中的库文件夹(绝对路径)
      moveDialog: { visible: false, ids: [], target: '' },
      // 下载预览图片加载重试计数 / 最终失败标记 / 重拉随机数(按页码)
      previewImgRetry: {},
      previewImgFailed: {},
      previewImgNonce: {},
      // 预览:点某个任务的封面 → 在右栏里翻看已经下好的页
      previewTask: null,
      downloadPreviewFiles: [],
      previewRefreshTimer: null,
      // 单页重下进行中的页码(1 基 → 时间戳):格子显示转圈,结果由 eh-download-page-result 收回
      previewPageBusy: {},
      torrentDialogVisible: false,
      torrentLoading: false,
      torrentList: [],
      favoritePickerVisible: false,
      favoritePickerBook: null,
      favoriteCategoryLoading: false,
      favoriteCategoryList: [],
      // EH在线:「仅收藏」= 我账号的收藏(换数据源去 /favorites.php 拉),不是本地 mark
      onlineFavOnly: false,
      // 「筛选」(JHenTai 那个筛选对话框):分类 / 关键词 / 语言 / 页数 / 最低评分 / 两个 EH 开关
      ehFilterVisible: false,
      ehFilter: loadEhFilter(),
      // 网页版账户系统:未登录时整页门禁。mounted 里判定,true 时既不读设置也不读书架,
      // 模板里书架区域整块不渲染 —— 登录框后面看不到任何书。
      authBlocked: false,
      // 上次「筛选」写进搜索栏的关键词。用它区分「筛选写的词」与「用户手打的词」:
      // 只有前者会在筛选里把关键词清空后被一起清掉,手打的搜索不会被误删。
      filterAppliedKeyword: '',
      // ★ 2026-12 真正生效的搜索词(搜索框里有字 ≠ 已经搜过)。
      // 所有「重排/刷新整库」的路径(bookList watcher、合集聚合、加合集、扫描批次…)
      // 都要按它把结果再筛一遍 —— 否则搜索一遇到这些刷新就退回整库(用户说的「退出搜索」)。
      // 取消搜索(清空搜索框)、切库时清空。
      searchAppliedKeyword: '',
      currentPage_: 1,
      progress: 0,
      // 后台扫描是否进行中(用于扫描按钮 loading 与进度条动画)
      scanning: false,
      randomTags: [],
      // EH在线 追加下一页时置位:让这一次重排保住滚动位置与已渲染数量(见 bookList watcher / chunkList)
      keepScrollOnNextChunk: false,
      // 逐排加载:当前页已渲染的卡片数量(滚动到哨兵时按排增加)
      renderedCount: 0,
      renderBatchSize: 24,
      // 窗口尺寸变化后延迟补满首屏(见 onResize / ensureRenderFilled)
      resizeFillTimer: null,
      buttonLoadBookListLoading: false,
      buttonGetMetadatasLoading: false,
      actionHistory: [],
      // 工具栏宽度(与下方漫画卡片行对齐,随窗口/封面尺寸自适应)
      toolbarWidth: 0,
      // 窗口宽度快照(data):isMobile/isTablet 这类「该不该切手机布局」的判断必须依赖它,
      // 直接在 computed 里读 window.innerWidth 是非响应式的 —— computed 没有依赖就永不重算,
      // 缩放窗口后 auto 模式永远停留在登录时的布局,窄窗口下工具栏跑桌面收纳直接死局。
      windowW: typeof window !== 'undefined' ? window.innerWidth : 1280,
      // 一行放不下时被收进 ⋯ 的工具条目 id（顺序 = toolbarOrderIds 的相对顺序）
      toolbarCollapsedIds: [],
      // 每个条目实测宽度缓存（图标尺寸会随主题字号/像素模式变，估不准，只能量）
      toolbarWidthCache: {},
      // 上一次「打开下一本」的时间戳(1 秒冷却)
      lastMangaSwitchAt: 0,
      // 混合背景:上次取色用的封面地址 / 滚动节流定时器 / 像素音效解绑函数
      lastAutoThemeCover: null,
      // 背景图像素化的去重签名
      lastPixelBgSrc: null,
      pixelFallbackTimer: null,
      mixBgTimer: null,
      pixelSfxDetach: null,
      // 排序方向(仅排序类有效,筛选/随机无方向)
      sortDirection_: 'desc',
      // collection
      drawerVisibleCollection: false,
      // 绅士漫画合集抽屉:「先弹抽屉再加载」—— 打开瞬间是 true,章节/封面回来才置 false
      collectionDrawerLoading: false,
      // 侧栏返回栈的**深度**(响应式)。
      // 栈本身是实例字段(_sideDetailNavStack,不进 data),computed 读不到它的变化 →
      // 以前 sideDetailCanGoBack 算一次就永久缓存,箭头要么一直显示、要么永远不出现。
      sideDetailNavDepth: 0,
      // 当前抽屉是不是「绅士漫画合集」模式(只是看 + 下载,没有增删成员那套)
      seriesDrawerMode: false,
      openCollectionTitle: undefined,
      // 「添加漫画」选择弹窗(抽屉 / 合集详情共用)
      collectionPickerVisible: false,
      // 绅士漫画合集的多选下载弹窗:{ visible, chapters, preset, mode }
      seriesPicker: { visible: false, chapters: [], preset: [], mode: 'read' },
      collectionPickerId: '',
      // 当前打开的合集 id(P2-8 拖拽排序要写回 collectionList 里对应的那一个)
      openCollectionId: undefined,
      // 底部抽屉里的本地列表:排序只动它,排完写回 collectionList
      collectionDrawerList: [],
      // 合集抽屉排序:当前字段('' = 没排过,保持合集原有顺序) + 是否升序
      // ★ 记住上次的选择(存 localStorage):以前关掉客户端就忘,下次打开抽屉看到的是
      //   collection.list 里存的老顺序,非得点一下排序按钮才「生效」(用户反馈的第 4.1 条)。
      collectionSortKey: (() => {
        try { return localStorage.getItem('emmCollectionSortKey') || '' } catch (e) { return '' }
      })(),
      collectionSortAsc: (() => {
        try { return localStorage.getItem('emmCollectionSortAsc') !== '0' } catch (e) { return true }
      })(),
      // 底部抽屉高度(px):范围 200 ~ 70vh,拖动后存 localStorage
      collectionDrawerHeight: Math.max(200, Number((typeof localStorage !== 'undefined' && localStorage.getItem('emmCollectionDrawerHeight')) || 360)),
      // move file
      moveFileDialogVisible: false,
      moveFileTargetBook: null,
      moveFileTargetFolder: null,
      // UI 模式:auto(随窗口宽度) / phone(手机) / tablet(平板) / desktop(电脑)
      uiMode: 'auto',
      // 标签快速编辑(长按卡片标签):当前标签 / 所属漫画 / 新名字
      quickTagDialogVisible: false,
      quickTag: null,
      quickTagBook: null,
      quickTagNewName: '',
      quickTagLangs: { 'zh-CN': '', ja: '', en: '' },
    }
  },
  computed: {
    // 合集抽屉的排序菜单(名称 / 时间 / 页数 / 评分)
    collectionSortOptions () {
      return [
        { value: 'title', label: this.$t('m.sortByName') },
        { value: 'time', label: this.$t('m.sortByTime') },
        { value: 'pages', label: this.$t('m.sortByPages') },
        { value: 'rating', label: this.$t('m.sortByRating') },
      ]
    },
    collectionSortHint () {
      const cur = this.collectionSortOptions.find(o => o.value === this.collectionSortKey)
      if (!cur) return this.$t('m.collectionSort')
      return cur.label + ' ' + (this.collectionSortAsc ? '↑' : '↓')
    },
    // 快速编辑弹窗标题里的标签:严格「类别:标签」(被集合包含时用集合名),不用 c:/f: 这种字母
    quickTagLabel () {
      const t = this.quickTag
      if (!t) return ''
      const cat = t.cat
      const prefix = tagDisplayPrefixOf(this.setting, this.resolvedTranslation, cat, t.tag)
      return prefix + ':' + tagDisplayName(this.setting, this.resolvedTranslation, cat, t.tag)
    },
    ...mapWritableState(useAppStore, [
      'bookTasks',
      'bookTaskPaused',
      'cat2letter',
      'keyMap',
      'categoryOption',
      'setting',
      'bookDetail',
      'bookList',
      'displayBookList',
      'chunkDisplayBookList',
      'collectionList',
      'openCollectionBookList',
      'serviceAvailable',
      'sortValue',
      'manageView',
      'folderTreeData',
      'localeFile',
      'displayBookCount',
      'tagList',
      'tag2cat',
      'resolvedTranslation',
      'customOptions',
      'visibleChunkDisplayBookList',
    ]),
    currentPage: {
      get () {
        return this.currentPage_
      },
      set (val) {
        const pageLimit = Math.ceil(this.displayBookCount / this.setting.pageSize)
        if (Number.isInteger(val)) {
          if (val < 1) {
            this.currentPage_ = 1
          } else if (val > pageLimit) {
            this.currentPage_ = pageLimit
          } else {
            this.currentPage_ = val
          }
        }
      }
    },
    // 有几个任务可以「继续」(暂停/失败/等待中)
    // 能「移动」的记录:已下完(或至少不在下载中)且还没移走
    movableDownloadCount () {
      return (this.downloadRecords || []).filter(t => this.canMoveDownload(t)).length
    },
    resumableDownloadCount () {
      // 已移到库里的记录不给「继续」:它的 dir 指向库里那本书,续传会往书里写多余页
      // 绅士漫画任务现在也支持暂停/继续了(后端按文件名跳过已下好的页,断点续传)
      // ★ 用有效状态:后端漏判成 done、但实际缺页的记录也要能「继续」
      return (this.downloadRecords || []).filter(t =>
        !t.movedTo && ['paused', 'failed', 'waiting'].includes(this.downloadEffectiveStatus(t))).length
    },
    previewDoneCount () {
      return (this.downloadPreviewFiles || []).filter(Boolean).length
    },
    previewTotalCount () {
      return (this.downloadPreviewFiles || []).length
    },
    // 预览里「还没下好的格子」该显示成什么:
    //   done    = 已下好(正常出图,不查这里)
    //   failed  = 这一页试过且失败了(任务已停/该页已判失败)
    //   waiting = 任务正在下,这一页迟早会好(转圈)
    //   pending = 任务暂停/还没开始(时钟)
    // 首页/末页的顺序由文件序号决定,失败数按「任务失败数」从后往前扣 ——
    // EH 的失败页没有落盘记录,只能这样给用户一个诚实的近似。
    previewFailedIndexes () {
      const t = this.previewTask
      const n = (this.downloadPreviewFiles || []).length
      if (!t || !n) return []
      const failed = Math.min(Number(t.failed) || 0, n)
      const out = []
      for (let k = 0; k < failed; k++) out.push(n - 1 - k)
      return out
    },
    // 没设下载目录时,右栏给一句提示
    downloadPathMissing () {
      return !String(this.setting.downloadPath || '').trim()
    },
    // 两个右栏的左右顺序:按打开顺序排(每次打开都重新排到最右),都没开过时默认详细信息在左
    downloadTaskViews () {
      return (this.downloadRecords || []).map((task) => {
        const effectiveStatus = this.downloadEffectiveStatus(task)
        return {
          id: task.id,
          task,
          coverSrc: this.downloadCoverSrc(task),
          // 彻底放弃(本地与远端都试过)才为 true:此时模板画灰底占位,不再摆一张破图
          coverFailed: !!this.failedCovers[task.id],
          percent: this.downloadPercent(task),
          canMove: this.canMoveDownload(task),
          // 「删除记录和文件」:站点任务只有盘上还有文件时才给这颗按钮(已移进书库的不给)
          canDeleteFiles: task.source !== 'wnacg' || (!task.movedTo && !!(task.dir || task.filePath)),
          tags: this.downloadTaskTags(task),
          sizeText: this.downloadSizeText(task.bytes),
          timeText: this.downloadTimeText(task),
          // ★ 用「有效状态」而不是原始状态:后端漏判(标 done 但只有 20/75)的记录
          //   在界面上必须显示成「失败/未完成」,并且能点「继续」补齐。
          statusText: this.downloadStatusText(effectiveStatus),
          // DownloadPanel 模板里用:进度条颜色 / 圆环状态 / 暂停⇄继续 按钮都按它走
          effectiveStatus,
          hintText: this.downloadHintText(task),
          pending: effectiveStatus !== 'done',
          // 绅士漫画任务在标签行显示「绅士漫画 · 线路」,只读展示、点了不触发 EH 标签搜索
          wnacgTag: this.wnacgTaskTag(task),
        }
      })
    },
    // 预览页视图模型：页码状态/文案一次算好
    previewViews () {
      return (this.downloadPreviewFiles || []).map((f, i) => ({
        index: i,
        file: f,
        src: f ? this.previewImgSrc(f, i) : '',
        imgFailed: !!this.previewImgFailed[i],
        ready: !!f,
        // 这一页正在「重新下载」:格子上转圈,别再显示成「失败」(点了没反应的感觉就是这么来的)
        busy: !!this.previewPageBusy[i],
        state: this.previewPageState(i),
        stateText: this.previewPageStateText(i),
      }))
    },
    // 底部加载状态:在线模式下正在取下一页(触底加载的转圈)
    // 两个右栏的左右顺序:按打开顺序排(每次打开都重新排到最右),都没开过时默认详细信息在左。
    // ★ 管理合集已从第三个右栏改成**底部抽屉**(P1-5),所以这里只剩 detail / download。
    //   'collection' 仍会出现在 panelOpenSeq 里(recordPanelOpen('collection') 依旧被调用,
    //   只是不再参与右栏排序),这里必须把它排除,否则抽屉会被渲染两次。
    panelOrder () {
      const s = this.panelOpenSeq
      const right = ['detail', 'download']
      const opened = right.filter(k => s[k])
      const rest = right.filter(k => !s[k])
      return opened.sort((a, b) => s[a] - s[b]).concat(rest)
    },
    listLoadingMore () {
      return this.onlineActive ? this.onlineLoading : false
    },
    // 还有没有内容可加载(本地=还有下一页或还有没渲染出来的排)
    hasMoreToLoad () {
      if (this.renderedCount < this.chunkDisplayBookList.length) return true
      if (this.onlineActive) return this.onlineHasMore
      const pageSize = Number(this.setting.pageSize) || 1
      return this.currentPage < Math.max(1, Math.ceil(this.displayBookCount / pageSize))
    },
    // 是否已经翻到「在线库的最后一页」。
    // 在线库的分页是按「每页数量」切 onlineItems 的,所以最后一页 = 总页数那页。
    // ★ 口径必须与 customChunk 一致:切页只数「本地筛选后仍然可见」的条目,
    //   拿 onlineItems.length 算会把被黑名单筛掉的条目也当成能铺格子的,
    //   总页数偏大 → 用户翻到「最后一页」其实早就没内容了,而真正的下一页永远排不到。
    onlineAtLastPage () {
      if (!this.onlineActive) return false
      const pageSize = Math.max(1, Number(this.setting.pageSize) || 42)
      const totalPages = Math.max(1, Math.ceil(this.onlineVisibleCount() / pageSize))
      return (Number(this.currentPage) || 1) >= totalPages
    },
    // 底部「没有更多了」/「加载失败,点击重试」是否要显示。
    // ★ 用户要求:只有**最后一页**才显示「没有更多了」。
    //   以前只要 onlineHasMore===false 就显示(第 2 页就可能出现),
    //   而且加载失败时也显示,用户没法知道其实是失败了、更没法重试。
    showLoadMoreEnd () {
      if (!this.onlineActive) return false
      if (this.onlineLoadFailed) return true          // 失败:总是给重试入口
      if (this.onlineHasMore) return false            // 还有更多:不显示
      return this.onlineAtLastPage                    // 没更多了:只在最后一页显示
    },
    // 「筛选」(JHenTai 那个筛选对话框)里有条件在生效 → 漏斗按钮高亮
    ehFilterActive () {
      return ehFilterIsActive(this.ehFilter)
    },
    // 合集抽屉卡片的第二套尺寸(只作用在打开合集后的底部抽屉):
    // 写成 CSS 变量给列表,主界面怎么调都不会影响抽屉,反之亦然。
    // ★ collectionCardStyleEnabled 只保留字段,不再是渲染守卫 —— 抽屉始终读合集自己的配置。
    collectionCardStyleVars () {
      const s = this.setting || {}
      // 取第一个有效正数 / 非负整数:新字段优先、老字段兜底(老配置升级后观感不跳变)
      const firstPos = (...vals) => {
        for (const v of vals) {
          if (typeof v === 'boolean' || v === '' || v == null) continue
          const n = Number(v)
          if (isFinite(n) && n > 0) return n
        }
        return 0
      }
      const firstNonNeg = (...vals) => {
        for (const v of vals) {
          if (typeof v === 'boolean' || v === '' || v == null) continue
          const n = Number(v)
          if (isFinite(n) && n >= 0) return n
        }
        return undefined
      }
      // ---------- 合集三号:条状行 ----------
      // 公式必须与 utils.js 的 applyCoverStyle 三号分支逐字一致。
      // 变量作用域只在抽屉容器上,不污染 :root 的主界面 --style3-*。
      if (s.collectionCardStyle3) {
        const zoom = Math.max(50, Math.min(300, firstPos(s.collectionStyle3UiZoom, 100))) / 100
        const rowSetting = firstPos(s.collectionStyle3RowHeight, 96)
        // 渲染行高 = round(设置值 × zoom),不设 64 下限 —— 否则缩放 50% 时被钉在 64,缩放失效。
        // 64 是设置输入下限;触控底线由内高 (64-12)×0.5=26≥24 保证。与 utils.js / Setting.vue 三处一致。
        const rowH = Math.round(rowSetting * zoom)
        const innerH = (rowSetting - 12) * zoom
        const cap = firstPos(s.collectionStyle3CoverWidth, 64)
        // 宽度必须 floor、高度由宽反推(留小数),保证 h/w ≡ 4/3
        const cw = Math.max(24, Math.floor(Math.min(cap * zoom, innerH * 0.75)))
        const ch = cw / 0.75
        const gv = firstNonNeg(s.collectionStyle3GapV)
        const gh = firstNonNeg(s.collectionStyle3GapH)
        // 间距不再设 4px 下限:用户要求「取消间距限制」,填 0 就是 0。
        const gapV = Math.round((gv === undefined ? 8 : gv) * zoom)
        const gapH = Math.round((gh === undefined ? 8 : gh) * zoom)
        // 「左右长度」= 网格列宽,不乘 zoom(缩放只放大内容,列宽保持用户设置)
        const cardW = Number(s.collectionStyle3CardWidth) >= 120 ? Math.round(Number(s.collectionStyle3CardWidth)) : 320
        return {
          '--style3-row-h': rowH + 'px',
          '--style3-cover-w': cw + 'px',
          '--style3-cover-h': ch + 'px',
          '--style3-gap-v': gapV + 'px',
          '--style3-gap-h': gapH + 'px',
          '--style3-card-w': cardW + 'px',
          '--style3-zoom': String(zoom),
          // 下面是通用兜底;条状封面高度直接读 --style3-cover-h,这里只给隐藏的经典元素用
          '--emm-cover-size': cw + 'px',
          '--emm-card-width': cw + 'px',
          '--emm-card-height': rowH + 'px',
          // 第三个口径:条状没有底部按钮行,不走一号的 84 / 二号的 34
          '--emm-cover-height': Math.max(40, rowH - Math.round(18 * zoom)) + 'px',
          '--emm-card-gap-v': gapV + 'px',
          '--emm-card-gap-h': gapH + 'px',
          '--emm-card-gap': gapV + 'px'
          // 不写 --emm-card-zoom:它归一号/二号使用,三号字号只吃 --style3-zoom
        }
      }
      // ---------- 合集二号 / 一号:沿用原有竖卡口径 ----------
      const style2 = !!s.collectionCardStyle2
      const baseW = firstPos(style2 && s.collectionStyle2CoverWidth, s.collectionCoverWidth, s.coverWidth, 220)
      const baseH = firstPos(style2 && s.collectionStyle2CoverHeight, s.collectionCoverHeight, s.coverHeight, 360)
      const baseGapV = firstNonNeg(style2 && s.collectionStyle2CardGapV, s.collectionCardGapV)
      const baseGapH = firstNonNeg(style2 && s.collectionStyle2CardGapH, s.collectionCardGapH)
      // 界面缩放:按比例放大宽/高/间距(标题字号也跟着放大),不用 CSS zoom
      const zoom = Math.max(50, Math.min(300, firstPos(style2 && s.collectionStyle2UiZoom, s.collectionUiZoom, 100))) / 100
      const w = Math.round(baseW * zoom)
      const h = Math.round(baseH * zoom)
      const gapV = Math.round((baseGapV === undefined ? 6 : baseGapV) * zoom)
      const gapH = Math.round((baseGapH === undefined ? 6 : baseGapH) * zoom)
      return {
        '--emm-cover-size': w + 'px',
        '--emm-card-width': w + 'px',
        '--emm-card-height': h + 'px',
        // 二号样式没有底部按钮行,标题只占一行多(与主界面的 34px 口径一致)
        '--emm-cover-height': Math.max(60, h - Math.round((style2 ? 34 : 84) * zoom)) + 'px',
        '--emm-card-gap-v': gapV + 'px',
        '--emm-card-gap-h': gapH + 'px',
        '--emm-card-gap': gapV + 'px',
        '--emm-card-zoom': String(zoom)
      }
    },
    // 窗口最小宽度 = 至少并排放下两张卡(按当前生效的尺寸算)。
    // 以前窗口能随便缩到比两张卡还窄,卡片就被「按屏宽自适应」挤扁 —— 设置直接失效。
    // 现在把窗口下限锁在两张卡,卡片永远按设置里的尺寸显示。
    minWindowWidth () {
      const s = this.setting || {}
      const style2 = !!s.cardStyle2
      const mainW = Number(style2 ? s.style2CoverWidth : s.coverWidth) || 220
      const mainZoom = style2 ? (Number(s.style2UiZoom) || 100) / 100 : 1
      const collW = Number(s.collectionCoverWidth) || mainW
      const collZoom = (Number(s.collectionUiZoom) || 100) / 100
      const effW = Math.max(mainW * mainZoom, collW * collZoom)
      const gapH = Math.max(Number(s.cardGapH) || 6, Number(s.collectionCardGapH) || 6)
      // 两张卡 + 左右间距 + 卡片区留白 + 竖向滚动条 + 窗口边框
      return Math.max(560, Math.round(effW * 2 + gapH * 4 + 80))
    },
    // 当前「筛选属于哪个库」:每个在线库各一份,本地库各一份
    filterLibKey () {
      if (this.onlineActive) return this.onlineSourceId
      const id = this.setting && this.setting.activeLibraryId
      return id ? String(id) : ''
    },
    // 对话框里的「关键词」直接镜像搜索栏(关键词真正的家在搜索栏,不另存一份),
    // 否则会看到「框里写着一个词、实际搜的是另一个」这种前后不一致。
    ehFilterForDialog () {
      return { ...this.ehFilter, keyword: this.searchString || '' }
    },
    // 可自定义的工具栏元素:图标 / 悬浮说明 / 动作(显示顺序由 toolbarOrderIds 决定)
    toolbarButtonMap () {
      return {
        folderTree: { icon: TreeViewAlt, titleKey: 'm.folderTree', loading: false, action: () => this.$refs.FolderTreeRef.openFolderTree() },
        shuffle: { icon: MdShuffle, titleKey: 'm.shuffle', loading: false, action: () => this.shuffleBook() },
        // EH在线 模式下没有本地书可扫:这两个按钮改成「重新加载」(按用户要求)
        manualScan: {
          icon: MdRefresh,
          titleKey: this.onlineActive ? 'm.ehOnlineRefresh' : 'm.manualScan',
          loading: this.onlineActive ? false : (this.buttonLoadBookListLoading || this.scanning),
          action: () => this.onlineActive ? this.reloadOnline() : this.loadBookList(true)
        },
        incrementalScan: {
          icon: MdSync,
          titleKey: this.onlineActive ? 'm.ehOnlineRefresh' : 'm.incrementalScan',
          loading: this.onlineActive ? false : this.scanning,
          action: () => this.onlineActive ? this.reloadOnline() : this.incrementalScan()
        },
        batchMetadata: { icon: MdCodeDownload, titleKey: 'm.batchGetMetadata', loading: this.buttonGetMetadatasLoading, action: () => this.getBookListMetadata() },
        tagAnalysis: { icon: ArrowTrendingLines20Filled, titleKey: 'm.tagAnalysis', loading: false, action: () => this.$refs.TagGraphRef.displayTagGraph() },
        // 「管理」(合集 + 标签合并):原来 manageCollection / manageTag 两个按钮,
        // 两个面板长得几乎一样却要来回切,现在合成一个入口
        manage: { icon: CicsSystemGroup, titleKey: 'm.manage', loading: false, action: () => this.$refs.EditViewRef.enterManageView() },
        viewerSwitch: { icon: MdBook, titleKey: 'm.viewerSwitch', loading: false, action: () => this.switchViewerType() },
        themeSwitch: { icon: MdColorPalette, titleKey: 'm.themeSwitch', loading: false, action: () => this.switchTheme() },
        fullscreen: { icon: FullScreen, titleKey: 'm.fullscreenButton', loading: false, action: () => this.switchFullscreen() },
        setting: { icon: SettingIcon, titleKey: 'm.setting', loading: false, action: () => { this.$refs.SettingRef.dialogVisibleSetting = true } },
      }
    },
    // 工具栏元素的显示顺序 —— 搜索框/搜索按钮/排序框/界面模式切换 与普通按钮一起排序
    // 显示哪些由 toolbarButtons 决定(ensureToolbarButtons 补齐老配置里没有的新元素),
    // 排列顺序由 toolbarButtonOrder(含隐藏项的完整顺序)决定;没拖过排序时按默认顺序,
    // 其中新元素固定在默认位置(搜索框/搜索按钮在最前,排序框/界面模式切换在最后)。
    toolbarOrderIds () {
      const map = this.toolbarButtonMap
      const enabledButtons = ensureToolbarButtons(this.setting?.toolbarButtons, this.setting?.toolbarButtonsHidden)
      const savedOrder = Array.isArray(this.setting?.toolbarButtonOrder) ? this.setting.toolbarButtonOrder : []
      const base = savedOrder.length ? savedOrder.slice() : defaultToolbarButtons()
      const head = ['searchInput', 'searchButton']
      const tail = ['sortSelect', 'setting', 'uiMode']
      // 老配置的排序里还没有新元素(用户新版里没拖过)→ 按默认位置摆放
      const hasNew = savedOrder.some(id => TOOLBAR_NEW_ITEMS.includes(id))
      const composed = hasNew
        ? base
        : [...head, ...base.filter(id => !head.includes(id) && !tail.includes(id)), ...tail]
      // 新增元素插到定义顺序里前一个元素之后(与设置页共用 utils.js 的同一个函数)
      const fullOrder = insertMissingToolbarItems(composed)
      // 只读账户:隐藏写操作类按钮(扫描/批量元数据/合集编辑/标签编辑),服务端同样会拦截
      const viewerBlock = new Set(['manualScan', 'incrementalScan', 'batchMetadata', 'manage'])
      // 在线来源(EH 在线 / 绅士漫画)下这 5 个入口点了没意义:本地库专属能力。
      // 只影响渲染,不动 setting.toolbarButtons/toolbarButtonOrder(设置页看到的是用户配置)。
      const onlineBlock = new Set(['manage', 'tagAnalysis', 'batchMetadata', 'viewerSwitch', 'folderTree'])
      // ⚠️ 搜索框/搜索按钮/排序框不是 toolbarButtonMap 里的普通按钮(模板里各有一段 v-if 分支),
      //    不能被 map[id] 判空挡掉,必须单独放行
      // ⚠️ 模板分支类按钮(不在 toolbarButtonMap 里)必须在这里放行,否则会被 map[id] 判空挡掉 ——
      //    「筛选」按钮当初就是这么没渲染出来的,「下载记录」同理
      const plainItems = new Set(['searchInput', 'searchButton', 'sortSelect', 'uiMode', 'switchLibrary', 'filter', 'downloads', 'detailPanel'])
      return fullOrder.filter(id => {
        // 常驻元素(设置按钮)不参与「显示/隐藏」判断,永远显示
        if (!TOOLBAR_ALWAYS_ITEMS.includes(id) && !enabledButtons.includes(id)) return false
        // 在线来源:本地专属入口整条隐藏(⋯ 溢出菜单读的是同一个列表,自动一起消失)
        if (this.onlineActive && onlineBlock.has(id)) return false
        if (plainItems.has(id)) return true
        return !!map[id] && !(this.viewerRole && viewerBlock.has(id))
      })
    },
    // 正在跑的任务数量(超分/翻译等):减少到 0 时播放完成音效
    bookTaskCount () {
      const store = useAppStore()
      return Object.keys(store.bookTasks || {}).length
    },
    // 多库:所有漫画库 / 当前框里的库名(工具栏「切换库」悬浮提示用)
    libraries () {
      const list = Array.isArray(this.setting?.libraries) ? this.setting.libraries : []
      // 「EH在线」「紳士漫畫」是前端虚拟库:没有本地文件夹、不写进 setting.libraries
      // (塞进去会牵动后端的扫描 / 每库一个 sqlite / 缓存搬迁),只在库列表与工具栏循环里多出这两项
      const out = list.slice()
      if (this.ehOnlineAvailable) out.push(this.ehOnlineLibrary)
      if (this.wnacgAvailable) out.push(this.wnacgLibrary)
      return out
    },
    ehOnlineLibrary () {
      return { id: EH_ONLINE_ID, name: this.$t('m.ehOnline'), online: true, path: '', dataPath: '' }
    },
    wnacgLibrary () {
      return { id: WNACG_ONLINE_ID, name: this.$t('m.wnacgLibrary'), online: true, path: '', dataPath: '' }
    },
    // 出现条件:已填登录 Cookie,且用户打开了「EH在线」(登录成功后会自动打开)
    ehOnlineAvailable () {
      return !!this.setting?.ehOnlineEnabled && hasEhCookies(this.setting)
    },
    // 「紳士漫畫」不需要登录:打开开关就有
    wnacgAvailable () {
      return !!this.setting?.wnacgOnlineEnabled
    },
    // 勾进「库切换」框里的虚拟库 id(可能两个都在)
    boxOnlineIds () {
      const ids = new Set()
      for (const b of this.switchBoxes) {
        for (const id of (b && Array.isArray(b.libraryIds) ? b.libraryIds : [])) {
          if (id === EH_ONLINE_ID || id === WNACG_ONLINE_ID) ids.add(id)
        }
      }
      return ids
    },
    onlineIdsInAnyBox () {
      return this.boxOnlineIds.size > 0
    },
    // 当前框里生效的在线库 id(一个框勾了两个时按勾选顺序取第一个可用的)
    activeBoxOnlineId () {
      const box = this.switchBoxes[this.activeBoxIndex]
      const ids = box && Array.isArray(box.libraryIds) ? box.libraryIds : []
      for (const id of ids) {
        if (id === EH_ONLINE_ID && this.ehOnlineAvailable) return EH_ONLINE_ID
        if (id === WNACG_ONLINE_ID && this.wnacgAvailable) return WNACG_ONLINE_ID
      }
      return ''
    },
    // 当前生效的在线库 id:勾进框时看当前框;没勾进任何框时看临时站位
    onlineSourceId () {
      if (this.onlineIdsInAnyBox) return this.activeBoxOnlineId
      const stop = this.onlineStopActive
      if (stop === EH_ONLINE_ID && this.ehOnlineAvailable) return EH_ONLINE_ID
      if (stop === WNACG_ONLINE_ID && this.wnacgAvailable) return WNACG_ONLINE_ID
      return ''
    },
    // 'eh' | 'wnacg' | '' —— 列表/详情/图片都按它选解析器
    onlineSource () {
      const id = this.onlineSourceId
      return id === WNACG_ONLINE_ID ? 'wnacg' : id === EH_ONLINE_ID ? 'eh' : ''
    },
    onlineActive () {
      return !!this.onlineSource
    },
    wnacgActive () {
      return this.onlineSource === 'wnacg'
    },
    // EH 在线(不含绅士漫画):下拉里要隐藏「仅合集 / 添加时间 / 修改时间 / 上传时间 / 阅读次数」
    ehOnlineActive () {
      return this.onlineActive && this.onlineSource === 'eh'
    },
    // 紳士漫畫 版块菜单(排序/筛选下拉里直接用)
    wnacgSectionOptions () {
      const base = this.wnacgRankMode ? WNACG_RANK_SECTIONS : WNACG_SECTIONS
      // 我的书架下面挂账号的书架分类(登录后自动拉取)
      const list = base.map(sec => sec.id === 'shelf' ? { ...sec, children: this.wnacgShelfChildren } : sec)
      // 「历史」是视图不是站点版块(D-07):只出现在正常版块菜单里,排行模式没有;
      // 紧挨「我的书架」正上方,且不挂子项/「+」
      if (!this.wnacgRankMode) {
        const i = list.findIndex(s => s.id === 'shelf')
        const hist = { id: 'history', label: this.$t('m.recentReadOnly'), kind: 'history' }
        i >= 0 ? list.splice(i, 0, hist) : list.push(hist)
      }
      return list.concat(this.wnacgUserSections)
    },
    wnacgShelfChildren () {
      const list = [{ id: 'shelf', label: '全部' }]
      for (const c of this.wnacgFavClasses) list.push({ id: 'shelf-c-' + c.id, label: c.name })
      return list
    },
    // 广告位 iframe 的内容(一句话:把站点上那段广告位 + 广告脚本原样搬进来)
    wnacgAdFrameHtml () {
      const slot = this.wnacgAdSlot
      if (!slot) return ''
      const host = wnacgHost(this.setting)
      // ★ 广告没填充时把这块**收掉**,而不是留一条 90px 的空白(用户截图反馈的问题)。
      //   广告联盟不保证每次都给广告(填充率有限),没给的时候 iframe 里就是纯空白,
      //   而 iframe 有固定高度 → 卡片上留一道白条,看起来像界面坏了。
      //   做法:轮询检查广告位里有没有实际内容;超过时限还没有就 postMessage 通知父页面隐藏。
      const check = [
        '(function(){',
        '  var el=document.getElementById(' + JSON.stringify(slot.id) + ');',
        '  var tries=0, maxTries=40;',            // 40 x 500ms = 20 秒
        '  function hasAd(){',
        '    if(!el) return false;',
        '    if(el.children.length) return true;',
        '    var img=el.querySelector("img,iframe,canvas,video");',
        '    return !!img;',
        '  }',
        '  function done(){',
        '    try{ parent.postMessage({__wnacgAdEmpty:true},"*") }catch(e){}',
        '  }',
        '  var t=setInterval(function(){',
        '    if(hasAd()){ clearInterval(t); return }',
        '    tries++;',
        '    if(tries>=maxTries){ clearInterval(t); done() }',
        '  },500);',
        '})();'
      ].join('\n')
      return '<!doctype html><html><head><meta charset="utf-8">'
        + '<base href="https://' + host + '/">'
        + '<style>html,body{margin:0;padding:0;overflow:hidden;background:transparent}</style>'
        + '</head><body>'
        + '<div id="' + slot.id + '" data-adxad-v3="' + slot.spot + '"'
        + ' style="width:' + slot.width + 'px;height:' + slot.height + 'px"></div>'
        + '<script src="' + slot.script + '" data-site-id="' + host + '"><\/script>'
        + '<script>' + check + '<\/script>'
        + '</body></html>'
    },
    // 静态广告图也走应用自己的图片代理(网站在境外,直连多半不通)
    wnacgAdBannerSrc () {
      const u = String(this.wnacgAdBanner || '')
      if (!u) return ''
      return wnacgImageSrc(u, 'https://' + wnacgHost(this.setting) + '/')
    },
    // ⚠️ Options API 的模板拿不到 <script> 里 import 的组件(要靠 this.xxx),
    // 所以图标必须经 computed 暴露,否则按钮是空白的(用户报的 bug)
    switchLibraryIcon () {
      // 用 carbon 的 Catalog(目录本)和「切换阅读器」的 MdBook 区分开
      return Catalog
    },
    switchBoxes () {
      return Array.isArray(this.setting?.switchBoxes) ? this.setting.switchBoxes : []
    },
    activeBoxIndex () {
      return Number.isInteger(this.setting?.activeBoxIndex) ? this.setting.activeBoxIndex : 0
    },
    boxLabel () {
      if (this.onlineActive) return this.onlineSource === 'wnacg' ? this.$t('m.wnacgLibrary') : this.$t('m.ehOnline')
      const boxes = Array.isArray(this.setting?.switchBoxes) ? this.setting.switchBoxes : []
      const box = boxes[Number.isInteger(this.setting?.activeBoxIndex) ? this.setting.activeBoxIndex : 0]
      const ids = box && Array.isArray(box.libraryIds) ? box.libraryIds : []
      return this.libraries.filter(l => ids.includes(l.id)).map(l => l.name).join(' + ')
    },
    activeLibraryName () {
      const lib = this.libraries.find(l => l.id === this.setting?.activeLibraryId)
      return lib ? lib.name : ''
    },
    // 网页版标志(Vue 模板不能直接访问 window,需经 computed)
    isWebMode () {
      return !!window.__WEB_MODE__
    },
    // Windows 客户端远程桌面模式(数据来自 NAS,界面按桌面模式显示)
    isRemoteDesktop () {
      return !!window.__REMOTE_DESKTOP__
    },
    // 网页版(Docker)账户:普通账户只读
    viewerRole () {
      const auth = window.__AUTH__ || {}
      return !!auth.enabled && auth.role === 'viewer'
    },
    // 桌面客户端(Win 本地/远程桌面)与纯网页版(浏览器)区分
    isDesktopClient () {
      return !this.isWebMode || this.isRemoteDesktop
    },
    // 移动端界面(emm-mobile 布局)
    // Win 客户端:auto 模式按老行为(<768px);NAS 网页版:含平板(<1024px)
    isMobile () {
      if (this.uiMode === 'phone' || this.uiMode === 'tablet') return true
      if (this.uiMode === 'desktop') return false
      if (this.isDesktopClient) return this.windowW < 768
      return this.windowW < 1024
    },
    // 搜索建议弹层的样式(宽度与搜索框等宽)。
    // 内部滚动条是 2px 的细线,会吃掉一点内容宽,这里补回去,视觉上才与搜索框严丝合缝。
    searchPopperStyle () {
      return this.searchPopperWidth ? { width: (this.searchPopperWidth + 2) + 'px' } : {}
    },
    // 工具栏按钮增减(设置里改显隐/排序)会挤压搜索框,弹层宽度要跟着重算
    toolbarOrderSignature () {
      return this.toolbarOrderIds.join('|')
    },
    // 平板布局(emm-tablet):仅 NAS 网页版区分手机/平板列数
    isTablet () {
      if (this.uiMode === 'tablet') return true
      if (this.uiMode === 'phone' || this.uiMode === 'desktop') return false
      if (this.isDesktopClient) return false
      return this.windowW >= 768 && this.windowW < 1024
    },
    // UI 模式切换按钮图标:auto(自适应) / phone / tablet / desktop
    uiModeIcon () {
      if (this.uiMode === 'phone') return MdPhonePortrait
      if (this.uiMode === 'desktop') return MdDesktop
      return MdTabletPortrait
    },
    uiModeLabelKey () {
      return 'm.uiMode' + (this.uiMode.charAt(0).toUpperCase() + this.uiMode.slice(1))
    },
    // 工具栏上下文按钮已删除(用户要求):Win 远程桌面模式不再显示「服务器配置」。
    // 本地模式的「打开库文件夹」按钮也早就删了。
    // 自定义每页显示条数选项(逗号分隔;始终包含当前每页数量,避免选择栏失效)
    pageSizeOptions () {
      const parsed = parsePageSizes(this.setting?.customPageSizes)
      const current = Number(this.setting?.pageSize)
      if (Number.isFinite(current) && current > 0 && !parsed.includes(current)) {
        return [...parsed, current].sort((a, b) => a - b)
      }
      return parsed
    },
    // 逐排渲染:只渲染当前已加载的前 N 张卡片,滚动时继续加载下一排
    visibleRenderedBookList () {
      const list = this.visibleChunkDisplayBookList
      const n = Number.isFinite(this.renderedCount) ? this.renderedCount : 0
      return list.slice(0, n)
    },
    // 排序方向(↑正序 / ↓倒序)
    sortDirection: {
      get () { return this.sortDirection_ },
      set (val) {
        this.sortDirection_ = val
        this.saveSortState()
      }
    },
    // 排序下拉显示的基础值(不含方向;方向由箭头单独切换)
    sortBaseValue: {
      get () {
        // 紳士漫畫:下拉顶部那组是站点版块(更新/同人志/…),显示当前版块;
        // 「历史」是视图不是版块,必须单独判,否则会被显示成当前版块
        if (this.wnacgActive) return this.sortValue === 'recentRead' ? 'wnacg:history' : 'wnacg:' + this.wnacgSection
        if (!this.sortValue) return ''
        const reverseMap = {
          addAscend: 'addTime', addDescend: 'addTime',
          mtimeAscend: 'mtime', mtimeDescend: 'mtime',
          postAscend: 'postTime', postDescend: 'postTime',
          scoreAscend: 'rating', scoreDescend: 'rating',
          readCountAscend: 'readCount', readCountDescend: 'readCount',
          artistAscend: 'artist', artistDescend: 'artist',
          titleAscend: 'title', titleDescend: 'title',
          pageAscend: 'page', pageDescend: 'page',
        }
        return reverseMap[this.sortValue] || this.sortValue
      },
      set (val) {
        if (val == null) val = ''
        // 紳士漫畫版块:换栏目 = 清空列表重拉(与站点导航一个语义)
        if (String(val).startsWith('wnacg:')) {
          const section = String(val).slice(6)
          // 「历史」是本地数据视图(D-07):走现有历史渲染,不发站点请求、不清列表、
          // 绝不写 emmWnacgSection(它不是版块,写进去下次启动会被当成脏值)
          if (section === 'history') {
            if (this.sortValue === 'recentRead') return
            this.handleSortChange('recentRead', this.bookList)
            return
          }
          // 换版块 = 离开搜索:站点搜索不分分类,带着搜索词选版块会变成「搜索该词」,
          // 结果每个版块都一样(用户看到的「打开的全是同人志/汉化」就是它)
          const hadQuery = !!(this.onlineQuery || this.searchString || this.filterAppliedKeyword)
          if (hadQuery) {
            this.onlineQuery = ''
            this.searchString = ''
            this.searchTyping = ''
            this.filterAppliedKeyword = ''
          }
          // 同版块不重复拉(除非正要离开历史视图:那时必须重新取一次该版块的列表)
          if (section === this.wnacgSection && this.onlineItems.length && !hadQuery && this.sortValue !== 'recentRead') return
          // 从「历史」切到真实版块:必须先换掉 sortValue,否则列表回来后 bookList watcher
          // 会按 recentRead 再把它渲染成历史(用户看到的就是「点了更新没反应」)
          if (this.sortValue === 'recentRead') this.sortValue = 'postDescend'
          this.wnacgSection = section
          try { localStorage.setItem('emmWnacgSection', section) } catch (e) { /* 忽略 */ }
          this.setting.wnacgSection = section
          // 版块也是「当前排序」的一部分:显式落盘,别依赖 bookList 引用变化间接触发
          this.saveSortState()
          this.clearOnlineListForReload()
          this.loadOnlineList(true)
          return
        }
        const base = this.combineSortValue(val)
        // EH在线:「仅收藏」= 我账号的收藏 → 换数据源重新拉一次(EH 的 /favorites.php)
        if (this.onlineActive) {
          const wantFav = base === 'mark' && this.onlineSource === 'eh'
          if (wantFav !== this.onlineFavOnly) {
            this.onlineFavOnly = wantFav
            this.sortValue = base
            this.loadOnlineList(true)
            return
          }
          // 从「历史」切到别的排序:历史是本地视图,手上没有站点列表 → 必须重新拉一次,
          // 否则只会在旧的历史记录上重排,看着像「切了排序没反应」。
          // ⚠ 必须先给 sortValue 赋值再 loadOnlineList:否则 loadOnlineList 顶端的
          //   「历史视图守卫」会把这次重拉整个吃掉(既不清列表也不打站点)。
          if (this.sortValue === 'recentRead' && base !== 'recentRead') {
            this.sortValue = base
            this.clearOnlineListForReload()
            this.loadOnlineList(true)
            return
          }
        }
        this.handleSortChange(base, this.displayBookList)
      }
    },
    // 侧栏「返回」按钮是否显示(有历史才显示)。
    // ⚠ 必须写在 computed 里:以前它是 methods 里的一个方法,模板写
    //   :can-navigate-back="sideDetailCanGoBack" —— 传过去的是**函数本身**(永远为真),
    //   所以不管栈里有没有历史,箭头都一直显示。改成 computed 才会按栈深度实时求值。
    sideDetailCanGoBack () {
      return this.sideDetailNavDepth > 0
    },
  },
  watch: {
    // 卡片尺寸/样式变了 → 同步窗口最小宽度(主进程 setMinimumSize)
    minWindowWidth: {
      immediate: true,
      handler (w) {
        try { ipcRenderer.invoke('set-window-min-width', w) } catch (e) { /* 网页版没有窗口 */ }
      }
    },
    // 工具栏:按钮集合/顺序、编辑视图、界面语言变化都会改变按钮宽度 → 重新量一次
    toolbarOverflowSignature () {
      this.scheduleToolbarRecalc()
    },
    // 切库(或进/出 EH在线):筛选是**按库独立**的 —— 先把当前筛选存回旧库,再取新库那份
    filterLibKey (key, oldKey) {
      // ★ 迟到触发(两次切库交错、flush 晚于下一次切换)时直接放弃:此刻 this.filterLibKey
      //   已经是别的来源,拿旧来源算出来的筛选去覆盖快照,会把用户「取消勾选某类别」的偏好
      //   静默丢掉(QA 观察到的「跨会话换库后该键消失」)。新来源自己那次 watcher 会接着做。
      if (key !== this.filterLibKey) return
      // 先恢复新来源自己的排序:本 watcher 声明早于 wnacgActive watcher,同一 flush 内先跑,
      // 后面那些「本地专用排序 → 站点版块」的逻辑才是基于已恢复的值判断的
      this.restoreSortState(!oldKey)
      this.sanitizeSortForSource()
      if (this.bookList && this.bookList.length) this.handleSortChange(this.sortValue, this.bookList)
      const store = (k, v) => { try { localStorage.setItem('emmEhFilter:' + k, JSON.stringify(v)) } catch (e) { /* 忽略 */ } }
      // 只在内容真的变了才写盘:没改动还写一次,等于把「可能被误裁过的内存版本」落盘
      const storeIfChanged = (k, v) => {
        if (!k) return
        try { if (localStorage.getItem('emmEhFilter:' + k) === JSON.stringify(v)) return } catch (e) { /* 读不了就照写 */ }
        store(k, v)
      }
      // ★ 读快照时只在「来源类型变化(本地↔在线)或启动首帧」裁剪类别键:
      //   localCategoryValues 来自全局 allTags,本地 A→B 切库时它还是 A 的类别集
      //   → 拿它裁 B 的快照会把 B 独有的未勾选类别当脏键删掉(偏好永久丢失)。
      //   本地↔本地切库不裁,脏键交给写路径(筛选面板确定 / applyEhFilterAndRefresh)收口。
      const isOnlineKey = (k) => k === EH_ONLINE_ID || k === WNACG_ONLINE_ID
      const mayTrim = !oldKey || isOnlineKey(oldKey) !== isOnlineKey(key)
      const read = (k) => {
        try {
          const raw = localStorage.getItem('emmEhFilter:' + k)
          if (!raw) return null
          const f = normalizeEhFilter(JSON.parse(raw))
          // 类别信息还没加载出来(启动首帧)时也不裁
          return (mayTrim && this.sourceCategoryKeys().size) ? this.sanitizeCategoryKeys(f) : f
        } catch (e) { return null }
      }
      // 只有「内存里这份筛选确实属于旧来源」时才写回旧快照:
      // _ehFilterFor 记录 this.ehFilter 是从哪个来源的键读进来的,对不上就不写(宁可少写一次)
      if (oldKey && this._ehFilterFor === oldKey) storeIfChanged(oldKey, this.ehFilter)
      if (!key) return
      let next = read(key)
      if (!next) {
        // 这个库还没存过筛选:老版本那份全局筛选迁给第一个库,其它库一律从「无筛选」开始
        const hasAny = (() => { try { return Object.keys(localStorage).some(k => k.startsWith('emmEhFilter:')) } catch (e) { return false } })()
        next = (!hasAny && ehFilterIsActive(this.ehFilter)) ? this.ehFilter : normalizeEhFilter({})
        store(key, next)
      }
      // ★ 黑名单是全局的,按库快照里那份可能是在别的库改之前写的 → 读出来一律用全局值覆盖,
      //   否则切库后黑名单会「时有时无」(用户报的「保存不了」)。类别键的裁剪同上:只在来源类型变化时做。
      next = mayTrim ? this.sanitizeCategoryKeys(overlayGlobalBlacklist(next)) : overlayGlobalBlacklist(next)
      // 记下「内存里这份筛选现在属于哪个来源」,供下次切库时判断能不能写回
      this._ehFilterFor = key
      if (JSON.stringify(next) !== JSON.stringify(this.ehFilter)) {
        this.ehFilter = next
        this.$nextTick(() => {
          if (this.onlineActive) this.loadOnlineList(true)
          else if (this.bookList && this.bookList.length) this.handleSortChange(this.sortValue, this.displayBookList)
        })
      }
    },
    'setting.coverWidth' () { this.recomputeToolbarWidth() },
    'setting.cardGapV' () { this.recomputeToolbarWidth() },
    'setting.cardGapH' () { this.recomputeToolbarWidth() },
    toolbarOrderSignature () {
      // 工具栏元素变了(增删/排序),搜索框宽度会变,弹层要跟着变
      this.$nextTick(() => this.scheduleSyncSearchPopperWidth())
    },
    // ⚠️ 这里原来被下面那个重复的 watch 段覆盖掉了(同一个对象里 watch 只能有一份),
    //    所以卡片尺寸变化后工具栏宽度其实一直没重算 —— 现在合并到一处。
    bookList (newList, oldList) {
      // EH在线 追加下一页(列表只是变长)时:不要回顶,也不要把已渲染的卡片收回去 ——
      // 用户正看到一半,列表突然弹回顶部/缩成一行就是这个原因
      this.keepScrollOnNextChunk = this.onlineActive && Array.isArray(oldList) && newList.length > oldList.length
      this.handleSortChange(this.sortValue, this.bookList)
    },
    // 两个右栏:每次打开都记一次顺序(后开的排右边);关闭不记
    detailPanelVisible (v) { if (v) this.recordPanelOpen('detail') },
    downloadPanelVisible (v) { if (v) this.recordPanelOpen('download') },
    // 像素风格 / 像素音效 / 混合背景
    'setting.pixelTheme' (val) {
      // 开启像素风格时自动打开「自动主题」(用户仍可手动关掉)
      // 开启像素风格 → 自动打开「自动主题」
      if (val) this.setting.autoTheme = true
      applyPixelTheme(this.setting)
      this.syncPixelSfx()
      this.$nextTick(() => {
        this.applyPixelCovers()
        this.applyPixelBackground()
        this.applyAutoTheme()
      })
    },
    'setting.themeCustomBgImage' () { this.lastPixelBgSrc = null; this.$nextTick(() => this.applyPixelBackground()) },
    'setting.pixelSfx' () { this.syncPixelSfx() },
    // 任务减少(完成/中断)时来一段完成音效
    bookTaskCount (val, old) {
      // 音效是像素风格的专属功能,普通模式保持安静
      if (!this.setting?.pixelTheme || this.setting?.pixelSfx === false) return
      if (typeof old === 'number' && val < old) playPixelSfx('done')
    },
    'setting.autoTheme' () {
      applyPixelTheme(this.setting)
      this.lastAutoThemeCover = null
      this.$nextTick(() => this.applyAutoTheme())
    },
    // 「EH在线」/「紳士漫畫」被关掉时:正停在这一站就自动回到本地书架,
    // 否则界面会停在一个已经不存在的库上
    ehOnlineAvailable (val) {
      if (!val && (this.onlineStopActive === EH_ONLINE_ID || this.boxOnlineIds.has(EH_ONLINE_ID))) {
        this.onlineStopActive = ''
        this.resetLibraryViewState()
        this.loadBookList()
      }
    },
    wnacgAvailable (val) {
      if (!val && (this.onlineStopActive === WNACG_ONLINE_ID || this.boxOnlineIds.has(WNACG_ONLINE_ID))) {
        this.onlineStopActive = ''
        this.resetLibraryViewState()
        this.loadBookList()
      }
    },
    // 设置里勾了「禁用广告」:iframe 会被 v-if 卸掉,这里只是把待执行的刷新取消掉
    'setting.wnacgDisableAds' (val) {
      if (val) clearTimeout(this._wnacgAdTimer)
    },
    // 进「紳士漫畫」时:本地专用的筛选态(仅收藏/合集/隐藏/历史)在站内没有对应物,
    // 留着会让下拉显示「版块」实际却是另一套过滤 —— 统一回到按发布时间排。
    wnacgActive (val) {
      if (!val) return
      // 注意:recentRead 不在这里 —— 它是 D-07 要在绅士漫画里保留的历史视图记忆,
      // 放进来会被立刻改写成 postDescend
      const localOnly = ['mark', 'collection', 'hidden',
        'addAscend', 'addDescend', 'mtimeAscend', 'mtimeDescend',
        'readCountAscend', 'readCountDescend', 'artistAscend', 'artistDescend']
      if (localOnly.includes(this.sortValue)) {
        this.handleSortChange('postDescend', this.bookList)
      }
    },
    'setting.pixelCoverLevel' () { this.refreshPixelArt() },
    'setting.pixelBlockSize' () { this.refreshPixelArt() },
    'setting.pixelColorCount' () { this.refreshPixelArt() },
    'setting.pixelAlgorithm' () { this.refreshPixelArt() },
    'setting.pixelShowGrid' () { this.$nextTick(() => this.applyPixelCovers()) },
    // 卡片列表变化(翻页/排序/搜索/扫描)后重算混合背景 + 重新像素化封面
    visibleRenderedBookList () {
      // 新滚进来的在线卡片顺带查一下「有没有种子」(右下角的藤蔓按钮据此显隐)
      this.queueTorrentChecks()
      this.$nextTick(() => {
        this.applyPixelCovers()
        this.applyAutoTheme()
      })
    },
  },
  mounted () {
    // ★ 广告 iframe 的空填充上报:iframe 里检测到广告位一直没内容会 postMessage 过来,
    //   我们把这条广告隐藏掉(否则卡片上留一条 90px 白条,看起来像界面坏了)。
    this._onAdEmptyMessage = (ev) => {
      if (ev && ev.data && ev.data.__wnacgAdEmpty) {
        this.wnacgAdEmpty = true
      }
    }
    window.addEventListener('message', this._onAdEmptyMessage)
    // ★未登录门禁(网页版账户系统):必须在读设置/读书架之前。
    //   以前 mounted 无条件 load-setting → load-book-list,而 LoginDialog 只是半透明遮罩,
    //   于是登录框后面把整库的书都露出来了(隐私问题)。
    const auth = window.__AUTH__ || {}
    if (auth.enabled && !auth.role) {
      // 未登录:不读设置、不读书架、不读收藏夹 —— 只让登录框显示(登录成功后整页 reload)
      this.authBlocked = true
      this.bookList = []
      this.chunkDisplayBookList = []
      return
    }
    // 工具栏溢出收纳:窗口 resize 会派发 resize,侧栏开合不会 → 再挂一个 ResizeObserver
    this._toolbarOnResize = () => this.scheduleToolbarRecalc()
    window.addEventListener('resize', this._toolbarOnResize)
    if (typeof ResizeObserver !== 'undefined' && this.$refs.toolbarFlexRef) {
      this._toolbarObserver = new ResizeObserver(() => this.scheduleToolbarRecalc())
      this._toolbarObserver.observe(this.$refs.toolbarFlexRef)
    }
    this.$nextTick(() => this.recalcToolbarOverflow())
    // UI 模式初始化(自动/手机/平板/电脑)与 body 标记
    this.uiMode = localStorage.getItem('emmUiMode') || 'auto'
    this.applyUiMode()
    // 标签翻译:语言选了中文就启动时把词库准备好(主进程有磁盘缓存;以前只在设置页里加载,
    // 所以打开应用后卡片上的标签一直是英文)
    this.loadTagTranslation()
    window.addEventListener('resize', this.onResize)
    // 工具栏与卡片行对齐:随窗口/封面尺寸实时重算
    this.recomputeToolbarWidth()
    this.coverResizeObserver = new ResizeObserver(() => this.recomputeToolbarWidth())
    const cardArea = document.querySelector('.book-card-area')
    if (cardArea) this.coverResizeObserver.observe(cardArea)
    window.addEventListener('resize', this.recomputeToolbarWidth)
    // 搜索框尺寸一变(缩窗口/工具栏增减/侧栏拖宽)就同步下拉弹层宽度
    this.observeSearchBox()
    // 下载进度 / 完成 / 删除:主进程推过来,右栏就地更新(JHenTai 的下载页也是实时刷)。
    // 绅士漫画下载也走同一套 eh-download-progress 广播,进度直接进「下载记录」,不再弹百分比消息。
    ipcRenderer.on('eh-download-progress', (event, task) => this.upsertDownloadRecord(task))
    ipcRenderer.on('eh-download-done', (event, task) => this.upsertDownloadRecord(task))
    ipcRenderer.on('eh-download-removed', (event, arg) => this.removeDownloadRecord(arg && arg.id))
    ipcRenderer.on('eh-download-cleared', () => this.clearDownloadRecordsLocal())
    // 单页重下的结果(网页版/远程模式走 SSE,桌面版走 webContents.send)
    ipcRenderer.on('eh-download-page-result', (event, res) => this.onPageRedownloadResult(res))
    // ★ 详情页「首图预热」:主进程边收 HTML 边扫 #gdt,命中第一张雪碧图就把地址推过来。
    //   以前主进程一直在发这个事件(index.js 的 get-ex-webpage),但渲染进程**没人监听**,
    //   等于白写:首图请求要等「HTML 收完 → 解析 → Vue 渲染 → 布局」才开始,
    //   比站点自己晚一整趟页面下载(实测:命中 10ms / 全文 316ms)。
    //   这里收到就立刻按同一口径预载(referer 必须和 spriteStyleOf 一致,否则是两条缓存)。
    if (!this._onEhEarlyThumb) {
      this._onEhEarlyThumb = (_e, payload) => {
        const thumb = payload && payload.thumb
        if (!thumb) return
        prepareSprite({ raw: thumb, referer: String((payload && payload.pageUrl) || '') })
      }
      ipcRenderer.on('eh-early-thumb', this._onEhEarlyThumb)
    }
    // SSE 断线重连:断线期间的事件补不回来,重连后必须把任务记录整体拉一次,
    // 否则面板会永远停在断线前的进度(看起来就是「通知堵住了」)
    this._onSseResync = () => {
      if (this.downloadPanelVisible || (this.downloadRecords || []).length) this.refreshDownloadRecords()
    }
    window.addEventListener('emm-sse-resync', this._onSseResync)
    this.refreshDownloadRecords()
    ipcRenderer.on('send-message', (event, arg) => {
      if (arg === 'Scan complete') {
        // 后台扫描完成:重新加载列表
        this.scanning = false
        this.loadBookList(false)
        this.printMessage('success', this.$t('c.scanComplete'))
        return
      }
      if (arg === '开始加载漫画库' || arg.startsWith('从漫画库找到')) {
        // 扫描进度消息不弹窗,避免消息轰炸卡住界面
        if (arg === '开始加载漫画库') this.scanning = true
        console.log(arg)
        return
      }
      if (arg.includes('失败') || arg.includes('failed') || arg.startsWith('扫描结果异常')) {
        if (arg.startsWith('扫描失败') || arg.startsWith('扫描结果异常')) this.scanning = false
        console.error(arg)
        return
      }
      this.printMessage('info', arg)
      console.log(arg)
    })
    ipcRenderer.invoke('load-setting')
    .then(async (res) => {
      // 老设置文件里没有新版本新增的键 → 用默认值补全,否则设置界面对应输入框是空的
      const withDefaults = (obj) => Object.assign({}, defaultUiSettings(), obj || {})
      this.setting = withDefaults(res)
      // 二号样式上一版默认高 210(封面不是 3:4):统一挪到 220,和「添加漫画」网格一致
      if (Number(this.setting.style2CoverHeight) === 210 && Number(this.setting.style2CoverWidth) === 140) {
        this.setting.style2CoverHeight = 220
      }
      // 右键/长按菜单:只把「本版本新增」的项并入已保存配置。
      // 必须用 mergeContextMenuOptions —— 无条件把定义里的全部项并回去,
      // 会把用户取消勾选的项恢复成默认全选(历史 bug)。
      try {
        const mergedMenuOptions = mergeContextMenuOptions(res.contextMenuOptions)
        res.contextMenuOptions = mergedMenuOptions.options
        this.setting = withDefaults(res)
        if (mergedMenuOptions.changed && !this.viewerRole) {
          ipcRenderer.invoke('save-setting', JSON.parse(JSON.stringify(res)))
        }
      } catch (e) { /* 忽略:不影响启动 */ }
      // 新版本自动把「增量扫描」按钮补进工具栏(紧跟手动扫描;之后可在设置中拖出)
      if (Array.isArray(res.toolbarButtons) && !res.toolbarButtons.includes('incrementalScan')) {
        const list = [...res.toolbarButtons]
        const idx = list.indexOf('manualScan')
        list.splice(idx >= 0 ? idx + 1 : list.length, 0, 'incrementalScan')
        res.toolbarButtons = list
        this.setting = withDefaults(res)
        ipcRenderer.invoke('save-setting', _.cloneDeep(res))
      }
      // 应用名称 / 自定义主题 / 自定义图标 / 封面尺寸
      applyAppName(this.setting)
      applyCoverStyle(this.setting)
      if (this.setting.theme === 'custom') {
        document.documentElement.classList.add('theme-custom')
        applyCustomTheme(this.setting)
      } else {
        // 非自定义主题:确保上一次会话/上一次切换留下的自定义变量不残留
        clearCustomTheme()
      }
      // 高级主题:像素风格(独立开关)
      applyPixelTheme(this.setting)
      applyFavicon(this.setting)
      this.recomputeToolbarWidth()
      // 设置就绪后才算得出 filterLibKey:先恢复该来源的排序,再取列表 ——
      // 否则第一次 loadBookList 会按默认值/上一次的来源去拉(历史视图还会白打站点请求)
      this.restoreSortState(true)
      // 启动就停在在线库(框里勾了 EH 在线)时,这里同样要清洗,否则脏排序会带进首屏
      this.sanitizeSortForSource()
      if (this.setting.loadOnStart) {
        // 扫描内部会先返回现有列表再后台扫,不需要先调一次 loadBookList():
        // 以前先 loadBookList() 再 loadBookList(true),同一份书架被取两遍,启动白等一轮 IPC
        this.loadBookList(true)
      } else {
        this.loadBookList()
      }
    })
    .catch(() => {
      // 未登录/会话失效:登录弹窗会由 emm-auth-required 事件触发
    })
    this.sortValue = localStorage.getItem('sortValue')
    this.sortValue = this.sortValue === 'null' ? undefined : this.sortValue === 'undefined' ? undefined : this.sortValue
    this.sortDirection_ = localStorage.getItem('sortDirection') || 'desc'
    // 旧全局键只当「首次升级」的兜底初值,真正的记忆按来源分槽(C-04)
    this.restoreSortState(true)
    // 类 macOS 惯性滚动(滚轮停止后继续滑行,力度可设置)
    this.inertiaDetachCardArea = attachInertiaScroll(document.querySelector('.book-card-area'), {
      getParams: () => ({
        enabled: this.setting?.inertiaEnabled !== false,
        friction: this.setting?.inertiaFriction,
        maxVelocity: this.setting?.inertiaMaxVelocity,
        follow: this.setting?.inertiaFollow,
      })
    })
    // 逐排加载:滚动接近底部时再加载下一排(比 IntersectionObserver 更可靠)
    this.cardAreaScrollListener = () => {
      const area = document.querySelector('.book-card-area')
      if (!area) return
      if (area.scrollTop + area.clientHeight >= area.scrollHeight - 600) {
        this.renderedCount += this.renderBatchSize
        // EH在线:滚到当前内容的真正底部才补下一页(触发判断在 appendOnlinePageIfNeeded 里,
        // 要求距底 ≤100px;补页后列表变长,必须再滚到底才会补下一批 —— 不会连发)
        this.appendOnlinePageIfNeeded()
      }
      // 滚动时节流:新滚进来的封面做像素化 + 按当前可见封面重算混合背景
      if (this.setting?.pixelTheme) {
        clearTimeout(this.mixBgTimer)
        this.mixBgTimer = setTimeout(() => {
          this.applyPixelCovers()
          this.applyAutoTheme()
        }, 400)
      }
    }
    const cardAreaEl = document.querySelector('.book-card-area')
    if (cardAreaEl) cardAreaEl.addEventListener('scroll', this.cardAreaScrollListener, { passive: true })
    window.addEventListener('keydown', this.resolveKey)
    // passive:滚轮事件不阻塞浏览器默认滚动,消除滚轮卡顿感
    window.addEventListener('wheel', this.resolveWheel, { passive: true })
    window.addEventListener('mousedown', this.resolveMouseDown)
    // 主界面防复制:拦复制/剪切/开始选择/拖拽
    this.antiCopyHandler = (e) => this.onAntiCopy(e)
    for (const ev of ['copy', 'cut', 'selectstart', 'dragstart']) document.addEventListener(ev, this.antiCopyHandler, true)
    // 像素风点击音效(仅像素风格开启时挂载)+ 混合背景首次取色
    this.syncPixelSfx()
    this.$nextTick(() => {
      this.applyPixelCovers()
      this.applyAutoTheme()
    })
    // 首屏封面是懒加载的:过一会儿再补几次,避免「不滚动就一直不像素化」
    this.applyPixelBackground()
    setTimeout(() => this.applyPixelCovers(), 700)
    setTimeout(() => this.applyPixelCovers(), 1800)
    setTimeout(() => this.applyPixelCovers(), 3500)
    ipcRenderer.on('send-action', async (event, arg) => {
      switch (arg.action) {
        case 'setting':
          this.$refs.SettingRef.dialogVisibleSetting = true
          this.$refs.SettingRef.activeSettingPanel = 'general'
          break
        case 'about':
          this.$refs.SettingRef.dialogVisibleSetting = true
          this.$refs.SettingRef.activeSettingPanel = 'about'
          break
        case 'accelerator':
          this.$refs.SettingRef.dialogVisibleSetting = true
          this.$refs.SettingRef.activeSettingPanel = 'accelerator'
          break
        case 'send-progress':
          this.progress = +arg.progress > 1 ? 100 : +arg.progress < 0 ? 0 : +arg.progress * 100
          break
        case 'scan-batch':
          // 扫描批次入库完成:节流轻刷列表,扫到多少就先显示多少(不重建文件夹树,
          // 避免打断用户浏览;整轮扫描完成后仍会做一次完整刷新)
          this.queueScanBatchLoad()
          break
        case 'tag-fail-non-tag-book':
          if (this.currentUI() === 'home') {
            for (const book of this.displayBookList) {
              if (book.status === 'non-tag' && this.isBook(book) && this.isVisibleBook(book)) {
                book.status = 'tag-failed'
                await this.saveBook(book)
              }
            }
          }
          break
      }
    })
  },
  beforeUnmount () {
    if (this._onAdEmptyMessage) window.removeEventListener('message', this._onAdEmptyMessage)
    clearTimeout(this._toolbarRecalcTimer)
    clearTimeout(this._toolbarRecalcTimer2)
    if (this._toolbarOnResize) window.removeEventListener('resize', this._toolbarOnResize)
    if (this._toolbarObserver) { this._toolbarObserver.disconnect(); this._toolbarObserver = null }
    window.removeEventListener('keydown', this.resolveKey)
    window.removeEventListener('wheel', this.resolveWheel)
    window.removeEventListener('mousedown', this.resolveMouseDown)
    if (this.pixelSfxDetach) { this.pixelSfxDetach(); this.pixelSfxDetach = null }
    if (this.antiCopyHandler) {
      for (const ev of ['copy', 'cut', 'selectstart', 'dragstart']) document.removeEventListener(ev, this.antiCopyHandler, true)
      this.antiCopyHandler = null
    }
    clearTimeout(this.mixBgTimer)
    clearTimeout(this._onlineReloadGuard)
    if (this._searchBoxObserver) { this._searchBoxObserver.disconnect(); this._searchBoxObserver = null }
    if (this._searchPopperRaf) { cancelAnimationFrame(this._searchPopperRaf); this._searchPopperRaf = null }
    clearTimeout(this._searchPopperTimer)
    if (this._onSseResync) { window.removeEventListener('emm-sse-resync', this._onSseResync); this._onSseResync = null }
  },
  methods: {
    // 取标签翻译词库(主进程下载 + 缓存)。失败就保持原始标签,不打扰用户。
    async loadTagTranslation () {
      try {
        const st = this.setting || {}
        if (!st.tagTargetLang && !st.showTranslation) return
        const res = await ipcRenderer.invoke('load-tag-translation', {})
        if (res && res.ok && res.data) {
          useAppStore().resolvedTranslation = res.data
          // 词库到位后,把库里所有标签的中文名写进「标签名称」(只补空的)
          this.backfillLibraryTagNames()
        }
      } catch (e) { /* 忽略 */ }
    },
    ...mapActions(useAppStore, [
      'loadAllTags',
      'runBookTask',
      'pauseBookTask',
      'resumeBookTask',
      'abortBookTask',
      'isBookTaskPaused',
      'isBook',
      'isVisibleBook',
      'isCountedBook',
      'printMessage',
      'getDisplayTitle',
      'resetMetadata',
      'saveBook',
      'copyTagClipboard',
      'pasteTagClipboard',
      'filterFolderMethod',
    ]),

    // base function
    currentUI () {
      if (document.activeElement.tagName === 'INPUT' || document.activeElement.tagName === 'TEXTAREA') {
        return 'inputing'
      }
      if (!!document.querySelector('.is-message-box')) {
        return 'message-box'
      }
      if (this.$refs.SettingRef.dialogVisibleSetting) {
        return 'setting'
      }
      if (this.$refs.SearchDialogRef.dialogVisibleEhSearch) {
        return 'search-dialog'
      }
      if (this.$refs.InternalViewerRef.drawerVisibleViewer) {
        if (this.$refs.InternalViewerRef.showThumbnail) {
          return 'viewer-thumbnail'
        } else {
          return 'viewer-content'
        }
      }
      if (this.$refs.InternalViewerRef.isComicReadDisplay) {
        return 'viewer-comicread'
      }
      if (this.$refs.BookDetailDialogRef.dialogVisibleBookDetail) {
        if (this.$refs.BookDetailDialogRef.editingTag) {
          return 'edit-tag'
        } else {
          return 'bookdetail'
        }
      }
      if (this.$refs.TagGraphRef.dialogVisibleGraph) {
        return 'tag-graph'
      }
      if (this.$refs.FolderTreeRef.sideVisibleFolderTree) {
        return 'folder-tree'
      }
      if (this.$refs.EditViewRef.manageView) {
        return 'edit-manage'
      }
      if (this.drawerVisibleCollection) {
        return 'collection'
      }
      return 'home'
    },
    resolveKey (event) {
      // 阅读器里的翻页键由 InternalViewer.handleViewerKey 统一处理(按阅读方向)
      const currentUIValue = this.currentUI()
      const bookEachLine = Math.floor(getWidth(document.querySelector('.book-card-area div:first-child'), 'width') / getWidth(document.querySelector('.book-card'), 'full'))
      if (currentUIValue !== 'inputing') {
        if (event.key === 'Backspace') {
          document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}))
          return
        }
      }
      if (currentUIValue === 'viewer-content' || currentUIValue === 'viewer-thumbnail') {
        if (event.key === 'PageDown') {
          if (event.shiftKey) {
            this.toNextMangaRandom()
          } else {
            this.toNextManga(1)
          }
        } else if (event.key === 'PageUp') {
          this.toNextManga(-1)
        } else if (event.key === '=') {
          this.$refs.InternalViewerRef.showThumbnail = !this.$refs.InternalViewerRef.showThumbnail
        }
        if (currentUIValue === 'viewer-content') {
          // 翻页 / 滚动 / 缩放全部交给阅读器按「阅读方向」处理(InternalViewer.handleViewerKey)。
          // 旧实现滚的是 .el-drawer__body,而真正滚动的是 .drawer-viewer-body,卷轴下键盘等于没反应。
          if (this.$refs.InternalViewerRef.handleViewerKey &&
              this.$refs.InternalViewerRef.handleViewerKey(event)) {
            return
          }
        }
      } else if (currentUIValue === 'viewer-comicread') {
        // do nothing for now
      } else if (currentUIValue === 'bookdetail') {
        if (event.key === 'Enter') {
          event.preventDefault()
          this.$refs.InternalViewerRef.viewManga(this.bookDetail)
        } else if (event.key === "'") {
          this.$refs.BookDetailDialogRef.openLocalBook(this.bookDetail)
        } else if (event.key === 'Delete') {
          this.$refs.BookDetailDialogRef.deleteLocalBook(this.bookDetail)
        } else if (event.key === 'PageDown') {
          if (event.shiftKey) {
            this.jumpMangeDetailRandom()
          } else {
            this.jumpMangeDetail(1)
          }
        } else if (event.key === 'PageUp') {
          this.jumpMangeDetail(-1)
        }
      } else if (currentUIValue === 'home') {
        if (event.key === 'Enter') {
          event.preventDefault()
          document.activeElement.querySelector('.book-cover').click()
        } else if (event.key === 'F5') {
          this.loadBookList(true)
        } else if (event.key === 'F6' || (event.ctrlKey && event.key === 'l')) {
          document.querySelector('.search-input .el-input__inner').select()
        } else if (event.ctrlKey && event.key === 's') {
          this.shuffleBook()
        } else if (event.key === 'PageUp') {
          event.preventDefault()
          this.currentPage -= 1
          this.handleCurrentPageChange(this.currentPage)
        } else if (event.key === 'PageDown') {
          event.preventDefault()
          this.currentPage += 1
          this.handleCurrentPageChange(this.currentPage)
        } else if (event.key === 'ArrowDown') {
          event.preventDefault()
          this.jumpBookByTabindex(bookEachLine, '.book-card-area')
        } else if (event.key === 'ArrowUp') {
          event.preventDefault()
          this.jumpBookByTabindex(-bookEachLine, '.book-card-area')
        } else if (event.key === 'ArrowLeft') {
          event.preventDefault()
          this.jumpBookByTabindex(-1, '.book-card-area')
        } else if (event.key === 'ArrowRight') {
          event.preventDefault()
          this.jumpBookByTabindex(1, '.book-card-area')
        }
      } else if (currentUIValue === 'collection') {
        if (event.key === 'Enter') {
          document.activeElement.querySelector('.book-cover').click()
        } else if (event.key === 'ArrowDown') {
          this.jumpBookByTabindex(bookEachLine, '.collection-drawer')
        } else if (event.key === 'ArrowUp') {
          this.jumpBookByTabindex(-bookEachLine, '.collection-drawer')
        } else if (event.key === 'ArrowLeft') {
          this.jumpBookByTabindex(-1, '.collection-drawer')
        } else if (event.key === 'ArrowRight') {
          this.jumpBookByTabindex(1, '.collection-drawer')
        }
      }
    },
    // ---------- 高级主题:封面真降采样像素化 ----------
    // CSS 的 image-rendering 对高分辨率原图看不出效果,所以直接把封面缩到 72px 宽再显示
    async applyPixelCovers () {
      const nodes = Array.from(document.querySelectorAll('.book-card-list .book-cover, .book-card-list .book-cover-fill'))
      const level = Number(this.setting?.pixelCoverLevel)
      // 清晰度拉条:0 = 完全不像素化封面;越大降采样越狠(块越粗)
      const pixelOn = !!this.setting?.pixelTheme && Number.isFinite(level) && level > 0
      if (!pixelOn) {
        for (const el of nodes) {
          if (el.dataset.pixelOriginal) {
            el.src = el.dataset.pixelOriginal
            delete el.dataset.pixelOriginal
            delete el.dataset.pixelDone
            delete el.dataset.pixelWidth
            delete el.dataset.pixelSig
            const host = el.closest('.book-cover-frame') || el.closest('.book-card')
            if (host) { delete host.dataset.pixelGrid; host.style.removeProperty('--pixel-cols'); host.style.removeProperty('--pixel-rows') }
          }
          el.style.removeProperty('opacity')
        }
        return
      }
      // 像素画参数(参考 image2pixel.app)
      const blockSize = Math.max(2, Math.min(20, Math.round(Number(this.setting?.pixelBlockSize) || 4)))
      const colorCount = Math.max(0, Math.min(64, Math.round(Number(this.setting?.pixelColorCount) || 0)))
      const algorithm = this.setting?.pixelAlgorithm || 'average'
      const showGrid = !!this.setting?.pixelShowGrid
      const pixelSig = blockSize + '/' + colorCount + '/' + algorithm
      const area = document.querySelector('.book-card-area')
      const areaRect = area ? area.getBoundingClientRect() : null
      let processed = 0
      for (const el of nodes) {
        if (processed >= 40) break
        if (areaRect) {
          const r = el.getBoundingClientRect()
          if (r.bottom < areaRect.top - 300 || r.top > areaRect.bottom + 300) continue
        }
        // 图片可能还没加载完(懒加载),加载完成后再补一次,免得「不动就不处理」
        if (!el.dataset.pixelHooked) {
          el.dataset.pixelHooked = '1'
          el.addEventListener('load', () => this.applyPixelCovers(), { once: true })
        }
        const cur = el.currentSrc || el.src
        if (!cur || cur.startsWith('data:')) continue
        if (el.dataset.pixelFailed) continue
        // 同一套参数已经处理过就不重复处理,免得滚动时反复闪
        if (el.dataset.pixelDone && el.dataset.pixelSig === pixelSig) continue
        // 先把原图藏起来,处理完再显示 —— 否则会「先看到原图,再变成像素图」
        el.style.opacity = '0'
        let res = await pixelateToDataUrl(cur, { blockSize, colorCount, algorithm })
        let dataUrl = res && res.dataUrl
        if (!dataUrl) {
          // 主进程兜底:只能按块大小降采样(nativeImage 不做量化与网格)
          const fallbackWidth = Math.max(16, Math.round(240 / blockSize))
          try { dataUrl = await ipcRenderer.invoke('pixelate-cover', cur, fallbackWidth) } catch (e) { dataUrl = null }
        }
        if (!dataUrl) {
          el.dataset.pixelFailed = '1'
          el.style.removeProperty('opacity')
          continue
        }
        // 显示网格:行列数写进外层容器,网格由 CSS 覆盖层画(inset + repeating-linear-gradient)
        const host = el.closest('.book-cover-frame') || el.closest('.book-card')
        if (host) {
          if (showGrid && res) {
            host.dataset.pixelGrid = res.cols + 'x' + res.rows
            host.style.setProperty('--pixel-cols', res.cols)
            host.style.setProperty('--pixel-rows', res.rows)
          } else {
            delete host.dataset.pixelGrid
            host.style.removeProperty('--pixel-cols')
            host.style.removeProperty('--pixel-rows')
          }
        }
        el.dataset.pixelOriginal = cur
        el.dataset.pixelDone = '1'
        el.dataset.pixelSig = pixelSig
        el.src = dataUrl
        el.style.removeProperty('opacity')
        processed++
      }
    },
    // 参数变化后立刻重刷一次(清掉旧的 data-pixel-* 标记,否则失败过的封面会被跳过)
    refreshPixelArt () {
      for (const el of document.querySelectorAll('.book-card-list img[data-pixel-done], .book-card-list img[data-pixel-failed]')) {
        delete el.dataset.pixelDone
        delete el.dataset.pixelFailed
        delete el.dataset.pixelSig
      }
      this.lastPixelBgSrc = null
      this.$nextTick(() => {
        this.applyPixelCovers()
        this.applyPixelBackground()
      })
      // 兜底:万一有封面卡在处理中,5 秒后强制显示出来,不能一直空着
      clearTimeout(this.pixelFallbackTimer)
      this.pixelFallbackTimer = setTimeout(() => {
        for (const el of document.querySelectorAll('.book-card-list img:not([data-pixel-done])')) {
          el.dataset.pixelFailed = '1'
          el.style.removeProperty('opacity')
        }
      }, 5000)
    },
    // 背景图不做像素化(用户要求:背景保持原样)
    applyPixelBackground () {
      document.documentElement.style.removeProperty('--emm-pixel-bg-image')
      this.lastPixelBgSrc = null
    },
    // ---------- 高级主题:像素音效 / 自动主题 ----------
    syncPixelSfx () {
      if (this.pixelSfxDetach) { this.pixelSfxDetach(); this.pixelSfxDetach = null }
      if (this.setting?.pixelTheme && this.setting?.pixelSfx !== false) {
        this.pixelSfxDetach = attachPixelSfx()
      }
    },
    // 自动主题:取「当前可见的那张封面」的主色,联动卡片框 / 按钮 / 按钮内颜色 / 主色调
    async applyAutoTheme () {
      if (!(this.setting?.pixelTheme && this.setting?.autoTheme !== false)) return
      const covers = Array.from(document.querySelectorAll('.book-card-list .book-cover, .book-card-list .book-cover-fill'))
      if (!covers.length) return
      // 每页只取一次色:固定用列表第一张封面,不随滚动反复取色
      const el = covers[0]
      const src = el && (el.dataset.pixelOriginal || el.currentSrc || el.src)
      if (!src || src === this.lastAutoThemeCover) return
      this.lastAutoThemeCover = src
      const colors = await extractCoverColors(src)
      if (!colors) return
      const toHex = (c) => '#' + c.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')
      const shade = (c, k) => c.map((v) => Math.round(v * k))
      const lighten = (c, k) => c.map((v) => Math.round(v + (255 - v) * k))
      const vivid = colors.vivid || colors.average
      const avg = colors.average
      // 用户要求:底色取浅色、文字取深色 —— 底色统一提亮,文字固定深色,对比稳定
      const btnBg = lighten(avg, 0.55)
      const cardBg = lighten(avg, 0.68)
      const btnText = '#1a1a1a'
      const cardText = '#1f1f1f'
      const root = document.documentElement.style
      root.setProperty('--emm-auto-primary', toHex(vivid))
      root.setProperty('--emm-auto-primary-dark', toHex(shade(vivid, 0.7)))
      root.setProperty('--emm-auto-card-bg', `rgba(${cardBg[0]}, ${cardBg[1]}, ${cardBg[2]}, 0.45)`)
      root.setProperty('--emm-auto-card-border', toHex(shade(vivid, 0.65)))
      root.setProperty('--emm-auto-card-text', cardText)
      root.setProperty('--emm-auto-button-bg', `rgba(${btnBg[0]}, ${btnBg[1]}, ${btnBg[2]}, 0.6)`)
      root.setProperty('--emm-auto-button-text', btnText)
    },
    // ---------- 主界面防复制(卡片区/工具栏/随机标签;输入框与搜索框照常可用) ----------
    antiCopyTarget (t) {
      if (!t || typeof t.closest !== 'function') return false
      if (t.closest('input, textarea, [contenteditable="true"], .el-input, .el-textarea, .el-select')) return false
      return !!(t.closest('.book-card-area') || t.closest('.toolbar-flex') || t.closest('.random-tags') || t.closest('.render-sentinel'))
    },
    onAntiCopy (e) {
      if (this.antiCopyTarget(e.target)) e.preventDefault()
    },
    resolveWheel (event) {
      if (event.ctrlKey) {
        const level = electronFunction['get-zoom-level']()
        if (event.deltaY > 0) {
          electronFunction['set-zoom-level'](level - 1)
        } else {
          electronFunction['set-zoom-level'](level + 1)
        }
      }
    },
    resolveMouseDown (event) {
      const currentUIValue = this.currentUI()
      if (event.button === 3) {
        if (currentUIValue === 'viewer-comicread') {
          this.$refs.InternalViewerRef.closeComicReader()
          return
        }
        document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}))
        // clear search result when at home page
        if (currentUIValue === 'home') {
          this.handleSearchStringChange()
          this.$refs.FolderTreeRef.resetSelect()
        }
      } else if (event.button === 4) {
        if (currentUIValue !== 'viewer-content' && currentUIValue !== 'viewer-thumbnail' && currentUIValue !== 'viewer-comicread') {
          this.revertAction()
        }
      }
    },
    switchFullscreen () {
      ipcRenderer.invoke('switch-fullscreen')
    },
    // 重算工具栏宽度,使其与下方漫画卡片行的左/右边缘对齐(rAF 节流,宽度过渡平滑)
    recomputeToolbarWidth () {
      if (this._toolbarRaf) return
      this._toolbarRaf = requestAnimationFrame(() => {
        this._toolbarRaf = null
        const area = document.querySelector('.book-card-area')
        if (!area) return
        const rootStyle = getComputedStyle(document.documentElement)
        const size = parseFloat(rootStyle.getPropertyValue('--emm-cover-size')) || 220
        // 行宽计算只依赖横向间距(卡片间距(左右))
        const gap = parseFloat(rootStyle.getPropertyValue('--emm-card-gap-h')) || parseFloat(rootStyle.getPropertyValue('--emm-card-gap')) || 6
        const frameW = size + 2 * gap
        const w = area.clientWidth
        if (!w) return
        const n = Math.max(1, Math.floor((w + 2 * gap) / frameW))
        this.toolbarWidth = n * frameW - 2 * gap
        // 工具栏宽度变了 → 搜索框宽度跟着变 → 弹层也要跟着变
        this.scheduleSyncSearchPopperWidth()
      })
    },
    // 阅读器类型切换按钮
    switchViewerType () {
      this.setting.viewerType = this.setting.viewerType === 'comicread' ? 'original' : 'comicread'
      ipcRenderer.invoke('save-setting', _.cloneDeep(this.setting))
      this.printMessage('info', this.setting.viewerType === 'comicread' ? 'ComicRead' : this.$t('m.originalViewer'))
    },
    // 主题循环切换按钮
    switchTheme () {
      // 'light deprecated1' 放在末尾：不打断现有循环顺序，只是多停一站
      const themes = ['dark', 'light', 'dark exhentai', 'light e-hentai', 'nhentai', 'custom', 'light deprecated1']
      const current = this.setting.theme || 'light'
      const idx = themes.indexOf(current)
      const next = themes[(idx + 1) % themes.length]
      this.setting.theme = next
      // ⚠️ 不能直接 setAttribute('class', …):会把 theme-pixel / theme-auto 一起抹掉
      //    (症状就是「切完主题像素风格失效,得关掉再打开」)
      const root = document.documentElement
      const keepClasses = ['theme-pixel', 'theme-auto'].filter(c => root.classList.contains(c))
      root.setAttribute('class', next)
      keepClasses.forEach(c => root.classList.add(c))
      if (next === 'custom') {
        document.documentElement.classList.add('theme-custom')
        applyCustomTheme(this.setting)
      } else {
        root.classList.remove('theme-custom')
        // 清掉自定义主题写在 <html> 上的内联变量,否则按钮主色调等会继续生效
        clearCustomTheme()
      }
      // 切主题后重新把像素风格挂回去
      applyPixelTheme(this.setting)
      ipcRenderer.invoke('save-setting', _.cloneDeep(this.setting))
      this.printMessage('info', next)
    },
    customChunk (list, size, index) {
      // 容错:每页数量必须是有效正数,否则回退 42,避免整页空白
      const safeSize = Number(size)
      const chunkSize = Number.isFinite(safeSize) && safeSize > 0 ? safeSize : 42
      const result = []
      let count = 0
      let countIndex = 0
      _.forEach(list, (book) => {
        // ★ 不占格子的条目直接跳过,既不算进页内名额、也不放进结果。
        //   合集成员(collectionHide)以前会被塞进 chunk,占了页内名额却不渲染,
        //   一页下来缺一块;总数又把这 35 本算掉了,页数却按含它们的口径 → 最后一页全空。
        //   现在总数和切页都用 isCountedBook,页数 = ceil(格子数 / 每页),完全对齐。
        if (!this.isCountedBook(book)) return
        if (countIndex === index) result.push(book)
        count++
        if (count >= chunkSize) {
          countIndex++
          count = 0
        }
        if (countIndex > index) return false
      })
      return result
    },
    sortList(label) {
      return (a, b) => {
        if (_.get(a, label) && _.get(b, label)) {
          if (_.get(a, label) > _.get(b, label)) {
            return -1
          } else if (_.get(a, label) < _.get(b, label)) {
            return 1
          } else {
            return 0
          }
        } else if (_.get(a, label)) {
          return -1
        } else if (_.get(b, label)) {
          return 1
        } else {
          return 0
        }
      }
    },
    // 切换库(工具栏):点一下 = 切到下一个「库切换」框,书架显示该框内所有库合并的漫画
    // 点一下工具栏按钮 = 切到下一条「库切换」框(循环)。只有一条框时点了不会变,所以提示一下
    // 启用了「EH在线」时,循环尾部多一站:最后一个框 → EH在线 → 回到第一个框
    // 工具栏按钮溢出收纳:
    //   旧版页头是一行 nowrap + overflow:hidden —— 按钮一多就被裁掉且**没有任何提示**,
    //   搜索框还会被 flex 压到 120px 底线。这里加一层「量宽度 → 末尾收进 ⋯」。
    //   ⋯ 菜单里的项与工具栏上的按钮同顺序、同图标、同动作。
    //
    // 永不收纳(与重构版 AppHeader 的 PINNED 一致):设置(随时要能进)、排序复合控件(主操作)、
    // 搜索框与搜索按钮(中段主操作)。其余按渲染顺序从末尾往前收。
    toolbarPinnedIds () {
      return ['setting', 'sortSelect', 'searchInput', 'searchButton']
    },
    // 搜索框的体验底线:低于这个宽度就把右侧按钮收起来,而不是继续压搜索框。
    // 与 .toolbar-flex .search-input 的 min-width:120px 是同一个口径。
    toolbarSearchMinWidth () {
      return 120
    },
    // ⋯ 菜单项的 i18n 文案:与模板里各分支的 :title 一一对应
    toolbarMenuItemTitle (id) {
      const map = {
        searchButton: 'm.search',
        filter: 'm.filterButton',
        downloads: 'm.downloads',
        detailPanel: 'm.sideDetail',
        uiMode: 'm.switchUiMode',
        setting: 'm.setting',
        switchLibrary: 'm.switchLibraryCurrent',
        searchInput: 'm.search',
        sortSelect: 'm.sort_filter'
      }
      if (map[id]) return this.$t(map[id])
      const def = this.toolbarButtonMap[id]
      return def ? this.$t(def.titleKey) : this.$t('m.more')
    },
    // ⋯ 菜单项的图标:普通按钮直接复用 toolbarButtonMap,特殊分支单独映射
    toolbarMenuItemIcon (id) {
      if (id === 'filter') return MdFunnel
      if (id === 'downloads') return MdCloudDownload
      if (id === 'detailPanel') return InfoFilled
      if (id === 'uiMode') return this.uiModeIcon
      if (id === 'switchLibrary') return this.switchLibraryIcon
      if (id === 'setting') return SettingIcon
      if (id === 'searchButton') return Search32Filled
      const def = this.toolbarButtonMap[id]
      return def ? def.icon : null
    },
    // ⋯ 菜单项的动作:必须与模板里对应分支的 @click 完全一致
    runToolbarAction (id) {
      switch (id) {
        case 'searchButton': return this.searchBook()
        case 'filter': this.ehFilterVisible = true; return
        case 'downloads': return this.toggleDownloadDrawer()
        case 'detailPanel': this.detailPanelVisible = !this.detailPanelVisible; return
        case 'uiMode': return this.switchUiMode()
        case 'setting':
          if (this.$refs.SettingRef) this.$refs.SettingRef.dialogVisibleSetting = true
          return
        case 'switchLibrary': return this.switchBox()
        default: {
          const def = this.toolbarButtonMap[id]
          if (def && typeof def.action === 'function') def.action()
        }
      }
    },
    // resize / 侧栏开合都会改变可用宽度,统一走 80ms 防抖
    scheduleToolbarRecalc () {
      clearTimeout(this._toolbarRecalcTimer)
      clearTimeout(this._toolbarRecalcTimer2)
      this._toolbarRecalcTimer = setTimeout(() => { this.recalcToolbarOverflow() }, 80)
      // .toolbar-flex 的 width 带 300ms 过渡（见它的 transition: width .3s ease）：
      // 过渡途中 clientWidth 是**中间值**，只算一次会把「动画还没走完」当成真实宽度，
      // 于是多收几个按钮、而且不会自己回来。过渡结束之后再算一次。
      this._toolbarRecalcTimer2 = setTimeout(() => { this.recalcToolbarOverflow() }, 420)
    },
    /**
     * 重新计算「末尾哪几个条目要收进 ⋯」。
     * 宽度全部取实测值并缓存:图标尺寸会随主题字号/像素模式变,估出来的值一定不准。
     * 1) 若有条目还没量过(刚在设置里启用),先全部展开量一遍;
     * 2) 用缓存算「固定项 + 搜索框底线 + gap」是否超过容器宽;
     * 3) 超了就从末尾往前收,直到「剩下的 + ⋯ 自己」放得下。
     */
    // 收纳算法（v3，全真实测量）：不做任何宽度估算/缓存。
    // 每一步都以 row.scrollWidth vs clientWidth 的真实布局为准：
    //   ① 全展开量自然状态；② 真溢出才收（从末尾往前，每收一个确认一次）；
    //   ③ 有余量则尝试放回（防止过度收纳）。⋯ 按钮随 collapsedIds 渲染，
    //   收纳判断里天然包含它自己的宽度，因此「⋯ 自己被裁掉」在结构上不再可能。
    async recalcToolbarOverflow () {
      if (this._toolbarMeasuring) { this._toolbarRecalcQueued = true; return }
      this._toolbarMeasuring = true
      try {
        const row = this.$refs.toolbarFlexRef
        if (!row) return
        const ids = this.toolbarOrderIds || []
        const clear = () => { if (this.toolbarCollapsedIds.length) this.toolbarCollapsedIds = [] }
        if (!ids.length) { clear(); return }
        // 移动端（wrap 布局）本来就不溢出，跳过收纳
        if (getComputedStyle(row).flexWrap === 'wrap') { clear(); return }
        // ★ 性能快路径：容器宽度 + 按钮集合 + 影响图标宽度的主题类都没变时，直接跳过。
        //   这条函数是「全真实测量」，每收/放一个按钮都要 await $nextTick() 再读一次
        //   scrollWidth/clientWidth（强制同步布局），最坏要跑几十轮。
        //   窗口横向拖动时 resize 每帧都来一次，每次都跑满整轮 → 拖窗口明显掉帧。
        //   只要宽度和按钮集合没变，上一轮算出来的 collapsedIds 就仍然正确，重算没有意义。
        const fitSig = row.clientWidth + '|' + ids.join(',') + '|' +
          String(document.documentElement.className || '') + '|' +
          String(this.setting && this.setting.theme || '')
        if (this._toolbarFitSig === fitSig) return
        // ⚠ 先清空再跑：万一这一轮中途抛异常/提前失败，签名不能留在「已完成」状态，
        //   否则后续所有 recalc 都会被跳过，工具栏收纳永久卡错。
        this._toolbarFitSig = ''
        const pinned = this.toolbarPinnedIds()
        const overflow = () => row.scrollWidth > row.clientWidth + 1
        // ① 全部展开，量自然宽度
        clear()
        await this.$nextTick()
        // ② 没溢出就完事（这里也要记签名：否则「窗口够宽、不溢出」的常态下
        //    每次 resize 还是会重新 clear + nextTick + 强制读一次布局）
        if (!overflow()) { this._toolbarFitSig = fitSig; return }
        // ③ 从末尾往前收，每收一个用真实布局确认
        const hidden = []
        let guard = 0
        while (overflow() && guard++ <= ids.length) {
          let picked = null
          for (let i = ids.length - 1; i >= 0; i--) {
            if (!pinned.includes(ids[i]) && !hidden.includes(ids[i])) { picked = ids[i]; break }
          }
          if (!picked) break
          hidden.push(picked)
          const next = hidden.slice().sort((a, b) => ids.indexOf(a) - ids.indexOf(b))
          this.toolbarCollapsedIds = next
          await this.$nextTick()
        }
        // ④ 收缩：有余量就放回「最靠近末尾」的一个，放不下即停
        let restore = 0
        while (this.toolbarCollapsedIds.length && restore++ <= ids.length) {
          const candidate = this.toolbarCollapsedIds[this.toolbarCollapsedIds.length - 1]
          const next = this.toolbarCollapsedIds.filter(id => id !== candidate)
          this.toolbarCollapsedIds = next
          await this.$nextTick()
          if (overflow()) {
            // 放不下 → 收回 candidate。★ 这里必须给 Vue 一个**新的数组引用**：
            // next 是 filter 出来的 raw 数组，在上面 push 不触发响应式，
            // 而把它原样再赋给 toolbarCollapsedIds 是同引用赋值（hasChanged=false）同样不触发 ——
            // 两条路都走不通时 candidate 在 DOM 里永远收不回去（幽灵按钮仍占位），
            // 溢出就永久卡死且没有任何后续事件会来纠正它（缩放震荡后「⋯ 被裁一半」即此因）。
            const rolled = next.concat(candidate)
            rolled.sort((a, b) => ids.indexOf(a) - ids.indexOf(b))
            this.toolbarCollapsedIds = rolled
            await this.$nextTick()
            break
          }
        }
        // 走到这里说明整轮测量顺利完成 → 记下签名，下次同样的环境直接跳过
        this._toolbarFitSig = fitSig
      } finally {
        this._toolbarMeasuring = false
        // 测量期间又有新的 resize 进来 → 排队补算一次，保证最终状态正确
        if (this._toolbarRecalcQueued) {
          this._toolbarRecalcQueued = false
          this.recalcToolbarOverflow()
        }
      }
    },

    // ---------- 切库:状态重建 + 竞态防护 ----------
    // 「当前库」的唯一标识:活动库 + 当前框 + 框内库集合 + 在线/本地。
    // 所有异步刷新都带上它,回来对不上就丢弃 —— 旧库响应不许写进新库界面。
    libraryToken () {
      const s = this.setting || {}
      const boxes = Array.isArray(s.switchBoxes) ? s.switchBoxes : []
      const idx = Number.isInteger(s.activeBoxIndex) ? s.activeBoxIndex : 0
      const box = boxes[idx]
      const ids = box && Array.isArray(box.libraryIds) ? box.libraryIds.slice().sort().join(',') : '*'
      return [String(s.activeLibraryId || ''), String(idx), ids, this.onlineSourceId || 'local'].join('|')
    },
    // 切库后列表 / 数量 / 选中态 / 分页 / 筛选 / 文件夹树全部按新库重建。
    // ★最关键的一步:_libLoadSeq +1 让所有在途的 loadBookList / loadCollectionList /
    //   geneFolderTree / scan-batch 回调失效(它们捕获的是旧库的数组)。
    resetLibraryViewState () {
      this._libLoadSeq = (this._libLoadSeq || 0) + 1
      this._libSwitchSeq = (this._libSwitchSeq || 0) + 1
      if (this._scanBatchTimer) { clearTimeout(this._scanBatchTimer); this._scanBatchTimer = null }
      this.bookList = []
      this.displayBookList = []
      this.chunkDisplayBookList = []
      this.collectionList = []
      this.openCollectionBookList = []
      this.collectionDrawerList = []
      this.drawerVisibleCollection = false
      this.collectionPickerVisible = false
      this.folderTreeData = []
      // displayBookCount 完全由 displayBookList 推导,不清空它就会一直显示旧库数量。
      // 直接写 currentPage_:此刻列表是空的,currentPage 的 setter 会把页码夹成 0。
      this.currentPage_ = 1
      this.renderedCount = this.renderBatchSize
      this.searchString = ''
      this.searchTyping = ''
      this.filterAppliedKeyword = ''
      // 切库了:搜索状态(含取消搜索用的快照)属于旧库,必须一起清掉 ——
      // 否则在新库按 X 会把旧库那一屏贴回来。
      this.searchAppliedKeyword = ''
      this.searchPrevState = null
      // 在线库切走:清掉游标与条目,免得把上一个来源的列表当成新库先摆出来
      // (回到同一个来源时仍有 sessionStorage 缓存兜底,不会重新打网络)
      this.onlineItems = []
      this.onlineCursors = [null]
      this.onlinePagesFetched = 0
      this.onlineHasMore = true
      this.wnacgPage = 0
      this.wnacgNextUrl = ''
      this._wnacgGuessedUrl = ''
      this._wnacgEmptyStreak = 0
      this.onlineQuery = ''
      this.manageView = false
      this.exitBookEditMode()
      try { this.scrollMainPageTop() } catch (e) { /* 书架区域还没挂载 */ }
      try { if (this.$refs.EditViewRef) this.$refs.EditViewRef.selectBookList = [] } catch (e) { /* 组件可能未挂载 */ }
      try { if (this.$refs.FolderTreeRef) this.$refs.FolderTreeRef.resetSelect() } catch (e) { /* 同上 */ }
    },
    // 后端是「当前库」的权威来源:切库失败后用它的快照把界面拉回一致,
    // 不再像以前那样盲目回滚前端 index(后端可能其实已经切成功了)。
    applyLibrarySnapshot (res) {
      if (!res || typeof res !== 'object') return
      if (Number.isInteger(res.activeBoxIndex)) this.setting.activeBoxIndex = res.activeBoxIndex
      if (res.activeLibraryId) this.setting.activeLibraryId = res.activeLibraryId
      if (res.library !== undefined) this.setting.library = res.library
      if (Array.isArray(res.switchBoxes)) {
        this.setting.switchBoxes = res.switchBoxes.map(b => ({
          id: b.id,
          libraryIds: Array.isArray(b.libraryIds) ? [...b.libraryIds] : []
        }))
      }
    },
    async syncLibraryStateFromBackend () {
      try {
        const res = await ipcRenderer.invoke('get-libraries')
        this.applyLibrarySnapshot(res)
      } catch (e) { /* 只读账户/离线:保留界面回滚后的状态,不打断使用 */ }
    },
    // 设置页增删库 / 改切换框 / 重建某个库之后:统一走这里重建书架
    onLibraryChanged () {
      this.resetLibraryViewState()
      this.loadBookList()
    },
    async switchBox () {
      const boxes = this.switchBoxes
      const n = boxes.length
      // 处理一次切库响应(带序号保护:连点时旧响应不许改界面)
      const settle = (res, prevIndex, seq) => {
        if (seq !== this._libSwitchSeq) return true
        if (res && res.ok) {
          this.applyLibrarySnapshot(res)
          this.loadBookList()
        } else {
          if (Number.isInteger(prevIndex)) this.setting.activeBoxIndex = prevIndex
          this.$message.error((res && res.error) || this.$t('m.librarySaveFailed'))
        }
        return !!(res && res.ok)
      }
      // 没被勾进任何框的在线库:接在切换循环末尾当「临时站」(EH在线 → 紳士漫畫)
      const tailStops = []
      if (this.ehOnlineAvailable && !this.boxOnlineIds.has(EH_ONLINE_ID)) tailStops.push(EH_ONLINE_ID)
      if (this.wnacgAvailable && !this.boxOnlineIds.has(WNACG_ONLINE_ID)) tailStops.push(WNACG_ONLINE_ID)
      // ① 在线库已经勾进某个切换框:完全按框循环
      if (this.boxOnlineIds.size) {
        if (n <= 1) { this.$message.info(this.$t('m.switchBoxNeedMore')); return }
        const next = ((this.activeBoxIndex + 1) % n + n) % n
        const prev = this.activeBoxIndex
        this.setting.activeBoxIndex = next
        this.resetLibraryViewState()
        const seq = this._libSwitchSeq
        let ok = false
        try {
          // ★删掉了原来的 Promise.race「12 秒兜底」:后端切库早已不等扫描停止,
          //   那个「超时就回滚前端」的分支会让后端已切成功、前端却退回旧框,
          //   下一次读书架拿到的是另一个库 —— 数量/库名全错,连点几次会累积错位。
          //   现在一律以后端响应为准,慢就由 loadBookList 显示 loading,不再制造分叉。
          const res = await ipcRenderer.invoke('set-active-box', { index: next })
          ok = settle(res, prev, seq)
        } catch (e) {
          if (seq === this._libSwitchSeq) {
            this.setting.activeBoxIndex = prev
            this.$message.error(String((e && e.message) || e))
          }
        }
        if (!ok && seq === this._libSwitchSeq) {
          await this.syncLibraryStateFromBackend()
          this.loadBookList()
        }
        return
      }
      // ② 当前停在「临时站」:先去下一个临时站(换来源要清空列表),没有就切回第 0 框
      if (this.onlineActive) {
        const at = tailStops.indexOf(this.onlineSourceId)
        if (at >= 0 && at < tailStops.length - 1) {
          this.resetLibraryViewState()
          this.onlineStopActive = tailStops[at + 1]
          this.buttonLoadBookListLoading = false
          this.loadBookList()
          return
        }
        this.onlineStopActive = ''
        this.resetLibraryViewState()
        const seq = this._libSwitchSeq
        if (n) {
          try {
            const res = await ipcRenderer.invoke('set-active-box', { index: 0 })
            if (seq === this._libSwitchSeq) {
              if (res && res.ok) this.applyLibrarySnapshot(res)
              else await this.syncLibraryStateFromBackend()
            }
          } catch (e) {
            if (seq === this._libSwitchSeq) await this.syncLibraryStateFromBackend()
          }
        }
        if (seq === this._libSwitchSeq) this.loadBookList()
        return
      }
      // ③ 最后一站的下一站是第一个临时站(纯前端站位,不动后端运行时)
      if (tailStops.length && (n === 0 || this.activeBoxIndex + 1 >= n)) {
        this.resetLibraryViewState()
        this.onlineStopActive = tailStops[0]
        this.buttonLoadBookListLoading = false
        this.loadBookList()
        return
      }
      if (n <= 1) { this.$message.info(this.$t('m.switchBoxNeedMore')); return }
      // ④ 普通切框:序号由前端算好再传给后端
      const next = ((this.activeBoxIndex + 1) % n + n) % n
      const prev = this.activeBoxIndex
      this.setting.activeBoxIndex = next
      this.resetLibraryViewState()
      const seq = this._libSwitchSeq
      let ok = false
      try {
        const res = await ipcRenderer.invoke('set-active-box', { index: next })
        ok = settle(res, prev, seq)
      } catch (e) {
        if (seq === this._libSwitchSeq) {
          this.setting.activeBoxIndex = prev
          this.$message.error(String((e && e.message) || e))
        }
      }
      if (!ok && seq === this._libSwitchSeq) {
        await this.syncLibraryStateFromBackend()
        this.loadBookList()
      }
    },
    async loadBookList (scan) {
      // 在线库:没有本地书可扫,数据改成从站点取,然后照样塞进书架原本的数据流
      if (this.onlineActive) {
        // 历史视图是本地记录,不拉站点(否则刷新页面/切回来源会白打一次版块请求)
        if (this.sortValue === 'recentRead') {
          this.buttonLoadBookListLoading = false
          this.handleSortChange('recentRead', this.bookList)
          return
        }
        if (scan) this.$message.info(this.wnacgActive ? this.$t('m.wnacgScanUnsupported') : this.$t('m.ehOnlineScanUnsupported'))
        // scan(工具栏「重新加载」)= 真的重拉;切库/切界面回来 = 用手上这份(见 loadOnlineList)
        this.loadAllTags()
        await this.loadOnlineList(!!scan)
        // ⚠ 在线分支也要把 loading 收掉:否则切到在线库后按钮一直转圈
        this.buttonLoadBookListLoading = false
        return
      }
      // 顺带刷新全局标签列表(设置 → 标签 用)
      this.loadAllTags()
      // ★ 竞态序号 + 库标识:连点两次切库时,先发的那次可能后回来,把新库的数据覆盖掉;
      //   扫描完成 / scan-batch 触发的刷新也可能在切库之后落回来。
      //   每次进来取一个新序号并记下当前库,await 回来后任一对不上就直接丢弃。
      const seq = (this._libLoadSeq || 0) + 1
      this._libLoadSeq = seq
      const token = this.libraryToken()
      const isFresh = () => seq === this._libLoadSeq && token === this.libraryToken()
      try {
        this.buttonLoadBookListLoading = true
        if (scan) this.scanning = true
        const res = await ipcRenderer.invoke('load-book-list', scan)
        // ⚠ 过期响应要**先复位 loading 再 return**:
        //   以前这里直接 return,loading 永远停在 true → 工具栏一直转圈。
        //   (连点两次切库、或切库时又点了重新加载,都会走到这里)
        if (!isFresh()) {
          this.buttonLoadBookListLoading = false
          return
        }
        const bookList = this.prepareBookList(res)
        // ★ 首屏立刻出:以前这里还要 await 两件事(拉整份收藏、算 1.4 万条的文件夹树),
        //   等于切库额外多两次 IPC 往返 + 一棵大树。它们不影响首屏显示,挪到 $nextTick 后台跑。
        this.bookList = bookList
        this.buttonLoadBookListLoading = false
        // 词库比书先到(启动时 loadTagTranslation 是并行的):列表就绪后再补一次标签名称,
        // 否则第一次启动时 bookList 还是空的,一条名字都写不进去
        if (this.resolvedTranslation && Object.keys(this.resolvedTranslation).length) this.backfillLibraryTagNames()
        this.$nextTick(async () => {
          // ★切库之后这个 $nextTick 可能才轮到:它捕获的是**发起时那个库**的 bookList。
          //   放它继续跑会把旧库的合集卡 / 文件夹树写进新库界面(数量与内容全错)。
          if (!isFresh()) return
          try {
            await this.loadCollectionList(bookList)
            if (!isFresh()) return
            await this.$refs.FolderTreeRef.geneFolderTree()
            if (!isFresh()) return
            this.$refs.FolderTreeRef.resetSelect()
            this.$refs.EditViewRef.selectBookList = []
          } catch (e) { /* 后台这两步失败不打扰:首屏已经出来了 */ }
        })
      } catch (error) {
        // 只在「本次刷新仍然有效」时收 loading,免得把新一次加载的 loading 提前清掉
        if (seq === this._libLoadSeq) this.buttonLoadBookListLoading = false
        console.error(error)
      }
      // 扫描已后台化:扫描完成由 'Scan complete' 消息触发刷新与提示
    },
    // 扫描进行中:新书每批入库后轻刷列表(900ms 节流合并),实现"边扫边显示";
    // 不重建文件夹树/不重置选中,避免打断浏览,整轮完成后会再完整刷新一次
    queueScanBatchLoad () {
      if (this._scanBatchTimer) return
      // ★记下发起时的库:扫描现在允许「边扫边切库」,这批刷新若在切库后才回来,
      //   直接 this.bookList = list 就会用旧库结果盖掉新库列表。
      const seq = this._libLoadSeq
      const token = this.libraryToken()
      const isFresh = () => seq === this._libLoadSeq && token === this.libraryToken()
      this._scanBatchTimer = setTimeout(async () => {
        this._scanBatchTimer = null
        if (!this.scanning) return // 扫描已完成,最终刷新会接管
        if (!isFresh()) return
        try {
          const res = await ipcRenderer.invoke('load-book-list', false)
          if (!this.scanning || !res || !isFresh()) return
          const list = this.prepareBookList(res)
          // ★ 这批新书是「裸」的:没有合集聚合条目、成员书上也没有 collectionHide。
          //   直接 this.bookList = list 的话,watch 重排后合集卡整批消失、被收进合集的
          //   成员书又跑回书架 —— 扫描中每 900ms 闪一次,扫完也一样(用户截图)。
          //   套一次聚合再上交:collectionList 是内存里现成的,不额外 IPC;
          //   重排/重分页交给下面这次赋值的 watch 去做(和整库加载同一条路)。
          this.applyCollectionAggregates(list)
          // bookList 变更会触发 watch → 自动重排序/重绘
          this.bookList = list
          if (Number.isFinite(this.renderedCount) && list.length < this.renderedCount) {
            this.renderedCount = list.length
          }
        } catch (e) {
          console.error(e)
        }
      }, 900)
    },
    // 增量扫描:只对目录指纹变化的子树做 diff,无快照时服务端自动退化为全量扫描
    async incrementalScan () {
      try {
        this.buttonLoadBookListLoading = true
        this.scanning = true
        await ipcRenderer.invoke('incremental-scan')
      } catch (e) {
        this.scanning = false
        this.printMessage('error', String(e?.message || e))
        console.error(e)
      } finally {
        this.buttonLoadBookListLoading = false
      }
      // 扫描已后台化:扫描完成由 'Scan complete' 消息触发刷新与提示
    },
    prepareBookList (bookList) {
      // ★ 2026-11:主进程在离线 / 报错路径上可能返回非数组(以前这里直接 .forEach 会抛 TypeError,
      //   异常被 loadBookList 的 catch 吞掉 → 书架永远是上一次的内容,看起来像「白屏/卡住」)。
      //   这里按「不是数组就当空书架」处理,保证界面总能落到一个确定状态。
      if (!Array.isArray(bookList)) {
        console.warn('[booklist] load-book-list 返回的不是数组,按空书架处理:', bookList)
        return []
      }
      bookList.forEach(book => {
        if (!book) return
        if (Number.isInteger(book.filecount) && Number.isInteger(book.pageCount) && Math.abs(book.filecount - book.pageCount) > 5) book.pageDiff = true
      })
      return bookList
    },
    updateWindowTitle (book) {
      const title = this.getDisplayTitle(book)
      ipcRenderer.invoke('update-window-title', title)
    },

    // home header
    async getBookListMetadata () {
      try {
        this.buttonGetMetadatasLoading = true
        // 2026-11:设置里那两个开关(「同时批量获取 tag-failed 漫画的元数据」/「仅获取选中文件夹的元数据」)
        // 已按用户要求删除。工具栏「批量元数据」的语义回到最简单的一种:只处理还没拿到元数据的书
        // (status = non-tag)。要重试失败的那批,走详细界面的单本「重新获取」即可。
        const bookList = this.bookList.filter(book => book.status === 'non-tag')
        await this.$refs.SearchDialogRef.getBooksMetadata(bookList, this.setting.requireGap || 10000)
        this.buttonGetMetadatasLoading = false
      } catch (error) {
        this.buttonGetMetadatasLoading = false
        console.error(error)
      }
    },
    shuffleBook () {
      this.sortValue = 'shuffle'
      this.displayBookList = _.shuffle(this.displayBookList)
      this.chunkList()
    },
    // 基础排序值 + 方向 → 内部完整 sortValue
    combineSortValue (base) {
      if (['', 'mark', 'collection', 'hidden', 'recentRead', 'shuffle'].includes(base)) return base
      const map = {
        addTime: ['addAscend', 'addDescend'],
        mtime: ['mtimeAscend', 'mtimeDescend'],
        postTime: ['postAscend', 'postDescend'],
        rating: ['scoreAscend', 'scoreDescend'],
        readCount: ['readCountAscend', 'readCountDescend'],
        artist: ['artistAscend', 'artistDescend'],
        title: ['titleAscend', 'titleDescend'],
        page: ['pageAscend', 'pageDescend'],
      }
      const pair = map[base]
      if (!pair) return base
      return this.sortDirection === 'asc' ? pair[0] : pair[1]
    },
    // 排序记忆的键:按来源各存一份(C-04)
    sortStateKey (key) {
      return key ? 'emmSortState:' + key : ''
    },
    // 存排序:旧全局键继续双写当兜底初值,同时写当前来源的槽。
    // 槽里存「下拉值域」而不是内部 sortValue —— 绅士漫画的版块名只活在下拉值里,
    // 存 postDescend 就还原不出是哪个版块了。
    saveSortState () {
      const dir = this.sortDirection_
      try { localStorage.setItem('sortDirection', dir) } catch (e) { /* 忽略 */ }
      try { localStorage.setItem('sortValue', this.sortValue || '') } catch (e) { /* 忽略 */ }
      const k = this.sortStateKey(this.filterLibKey)
      if (!k) return
      try {
        localStorage.setItem(k, JSON.stringify({ sortValue: this.sortBaseValue || '', sortDirection: dir }))
      } catch (e) { /* 忽略 */ }
    },
    // 切到某个来源时按它的记忆恢复;没有记忆:首次升级沿用当前值,运行期用来源默认值
    restoreSortState (isStartup) {
      const k = this.sortStateKey(this.filterLibKey)
      let saved = null
      if (k) {
        try { saved = JSON.parse(localStorage.getItem(k) || 'null') } catch (e) { saved = null }
      }
      const v = String((saved && saved.sortValue) || '')
      if (v.startsWith('wnacg:')) {
        const sec = v.slice(6)
        // 历史是视图不是版块(D-07),其余才是站点版块;脏值回「更新」
        if (sec === 'history') { this.sortValue = 'recentRead'; return }
        const known = WNACG_SECTIONS.some(s => s.id === sec || (s.children || []).some(c => c.id === sec)) || wnacgIsRankSection(sec)
        this.wnacgSection = known ? sec : 'update'
        this.sortValue = 'postDescend'
        return
      }
      if (v) {
        this.sortDirection_ = (saved && saved.sortDirection) === 'asc' ? 'asc' : 'desc'
        if (v === 'recentRead') { this.sortValue = 'recentRead'; return }
        // 记忆里的值对当前来源不合法(如绅士漫画槽里存了本地排序)→ 回来源默认,不白屏
        if (this.wnacgActive) { this.wnacgSection = 'update'; this.sortValue = 'postDescend'; return }
        // 「仅收藏」在 EH 在线是换数据源,不是纯排序:恢复时必须把数据源一起切回来
        // (显式赋布尔:只置 true 不置 false 会让退出「仅收藏」后仍停在收藏页)
        this.onlineFavOnly = (v === 'mark' && this.onlineSource === 'eh')
        this.sortValue = this.combineSortValue(v)
        return
      }
      if (this.wnacgActive) {
        if (!isStartup) { this.wnacgSection = 'update'; this.sortValue = 'postDescend'; this.sortDirection_ = 'desc' }
        this.saveSortState()
        return
      }
      if (!isStartup) { this.sortValue = 'addDescend'; this.sortDirection_ = 'desc' }
      this.saveSortState()
    },
    // 切来源后按「当前来源支持什么」清洗排序值。EH 在线的记忆里可能存着已下线的项
    // (仅合集 / 入库·修改·发布时间 / 阅读次数):下拉里已经没有它们,留在 sortValue 里
    // 就成了「下拉空白、列表却仍按它排」的僵尸状态 → 回落站点原序,并立刻重排 +
    // 经 saveSortState 把规范化后的值写回该来源的槽(下次启动不再重复回退)。
    sanitizeSortForSource () {
      if (!this.ehOnlineActive) return
      if (!EH_ONLINE_HIDDEN_SORTS.includes(String(this.sortBaseValue || ''))) return
      this.handleSortChange('', this.bookList)
    },
    // 点击箭头切换排序方向
    toggleSortDirection () {
      const base = this.sortBaseValue
      // 绅士漫画的「值」是站点版块,不是排序字段:翻转方向没有意义
      if (String(base).startsWith('wnacg:')) return
      if (['', 'mark', 'collection', 'hidden', 'recentRead', 'shuffle'].includes(base)) return
      this.sortDirection = this.sortDirection === 'asc' ? 'desc' : 'asc'
      this.handleSortChange(this.combineSortValue(base), this.displayBookList)
    },
    handleSortChange (val, bookList) {
      // ★ 取消搜索的还原过程中,屏蔽自动重排:
      //   那时 displayBookList / chunkDisplayBookList 刚被贴回快照,
      //   如果再重排一次会把「渲染量/顺序」改掉,还原就白做了。
      if (this._restoringSearchSnap) return
      if (!bookList) bookList = this.displayBookList
      // ★ 2026-11 兜底:排序/筛选期间任何一个分支抛错(Vue 的 watch/computed 里也会把异常
      //   变成「渲染失败 → 整块区域空白」),这里统一兜住并回落到「完整书架」,
      //   不再让一次筛选把界面搞成白屏。
      try {
        this.handleSortChangeInner(val, bookList)
      } catch (e) {
        console.error('[sort/filter] 重排失败,回落到完整书架:', e)
        // 搜索生效时也别把整库铺出来:至少仍然只显示搜索结果
        this.displayBookList = this.searchResultList(Array.isArray(this.bookList) ? this.bookList.slice() : [])
        try { this.chunkList(true) } catch (_) { /* 已经尽力 */ }
      }
    },
    handleSortChangeInner (val, bookList) {
      // ★ 空值归一:下拉的 X(clear)给的是 undefined,原样塞进 sortValue 会被
      //   localStorage 存成字符串 "undefined"(下次启动排序就废了)。
      if (val === undefined || val === null) val = ''
      // ★ 先把排序状态写进 store,**再**重排。
      //   displayBookCount / customChunk / isCountedBook 全是看 sortValue 的
      //   (「隐藏」视图只认 hiddenBook)。以前这句放在 switch 之后,于是:
      //   · 切进「仅隐藏」→ 分页用旧口径(isVisibleBook)→ 隐藏书一个都不算 → 整页空白;
      //   · 点 X 清除     → 分页还用 hidden 口径 → 只剩那几本隐藏书排进页内,
      //     随后 shouldRenderCard 又不认它们 → 界面卡住不切换(用户反馈)。
      this.sortValue = val
      this.saveSortState()
      // ★ 2026-12 搜索生效时,任何「重排」都必须先过一遍搜索条件。
      //   这里是最关键的收口:bookList watcher(增删改/扫描批次/重读库)、合集聚合对齐、
      //   加合集、筛选确定 …… 全部最终都走到 handleSortChange(this.sortValue, this.bookList)。
      //   以前它们传的是整库,displayBookList 当场变回整库 —— 用户看到的就是
      //   「做点操作就退出搜索回到主界面」。searchResultList 幂等,已被筛过的列表再过一次不变。
      // 「筛选」生效时,所有列表路径都在这里被就地过滤一次(没设筛选时等于原样返回)
      bookList = this.searchResultList(this.applyEhFilter(bookList))
      const allBooks = this.searchResultList(this.applyEhFilter(this.bookList))
      switch(val){
        case 'mark':
          // EH在线 的「仅收藏」已经在取数据时换成了账号收藏页,这里不能再按本地 mark 过滤(会全空)
          this.displayBookList = this.onlineActive ? allBooks : _.filter(allBooks, 'mark')
          this.chunkList(true)
          break
        case 'collection':
          this.displayBookList = _.filter(allBooks, 'isCollection')
          this.chunkList(true)
          break
        case 'hidden':
          this.displayBookList = _.filter(allBooks, 'hiddenBook')
          this.chunkList(true)
          break
        case 'recentRead': {
          // 历史(JHenTai 的做法):记录里存了画廊快照,所以**不在当前库里也能显示**
          // (换了库、文件被删、在线画廊只取过一页 —— 都能在历史里看到并点开)
          const inLibrary = new Map(this.bookList.map(b => [b.id, b]))
          // 历史按站点隔离:EH 在线 / 绅士漫画 / 本地各看各的。
          // 以前只按 online 布尔二分,两个在线站互相串(记录里现在有 site,旧记录由 readRecordSite 推导)
          const wantSite = this.wnacgActive ? 'wnacg' : (this.onlineActive ? 'eh' : 'local')
          const records = fetchRecentReadRecords().filter(rec => readRecordSite(rec) === wantSite)
          this.displayBookList = this.applyEhFilter(_.uniqBy(records.map(rec => {
            const local = inLibrary.get(rec.id)
            if (local) return { ...local, site: wantSite, historyTime: rec.read_time }
            const snap = rec.snap
            if (!snap) return null
            return { ...snap, id: rec.id, site: wantSite, historyTime: rec.read_time, fromHistory: true }
          }).filter(Boolean), 'id'))
          // ⚠️ 这里必须自己 chunkList():上面几个 case 各自都调了,这一个是花括号块,
          //    漏掉就整块显示不出来(历史列表看着「点了没反应」就是这里漏的)
          this.chunkList(true)
          break
        }
        case 'shuffle':
          this.displayBookList = _.shuffle(bookList)
          this.chunkList(true)
          break
        case 'addAscend':
          this.displayBookList = bookList.toSorted(this.sortList('date')).toReversed()
          this.chunkList(true)
          break
        case 'addDescend':
          this.displayBookList = bookList.toSorted(this.sortList('date'))
          this.chunkList(true)
          break
        case 'mtimeAscend':
          this.displayBookList = bookList.toSorted(this.sortList('mtime')).toReversed()
          this.chunkList(true)
          break
        case 'mtimeDescend':
          this.displayBookList = bookList.toSorted(this.sortList('mtime'))
          this.chunkList(true)
          break
        case 'postAscend':
          this.displayBookList = bookList.toSorted(this.sortList('posted')).toReversed()
          this.chunkList(true)
          break
        case 'postDescend':
          this.displayBookList = bookList.toSorted(this.sortList('posted'))
          this.chunkList(true)
          break
        case 'scoreAscend':
          this.displayBookList = bookList.toSorted(this.sortList('rating')).toReversed()
          this.chunkList(true)
          break
        case 'scoreDescend':
          this.displayBookList = bookList.toSorted(this.sortList('rating'))
          this.chunkList(true)
          break
        case 'readCountAscend':
          this.displayBookList = bookList.toSorted(this.sortList('readCount')).toReversed()
          this.chunkList(true)
          break
        case 'readCountDescend':
          this.displayBookList = bookList.toSorted(this.sortList('readCount'))
          this.chunkList(true)
          break
        case 'artistAscend':
          this.displayBookList = bookList.toSorted(this.sortList('tags.artist')).toReversed()
          this.chunkList(true)
          break
        case 'artistDescend':
          this.displayBookList = bookList.toSorted(this.sortList('tags.artist'))
          this.chunkList(true)
          break
        case 'titleAscend':
          this.displayBookList = bookList.toSorted((a, b) => this.getDisplayTitle(b).localeCompare(this.getDisplayTitle(a), undefined, {numeric: true, sensitivity: 'base'})).toReversed()
          this.chunkList(true)
          break
        case 'titleDescend':
          this.displayBookList = bookList.toSorted((a, b) => this.getDisplayTitle(b).localeCompare(this.getDisplayTitle(a), undefined, {numeric: true, sensitivity: 'base'}))
          this.chunkList(true)
          break
        case 'pageAscend':
          this.displayBookList = bookList.toSorted(this.sortList('pageCount')).toReversed()
          this.chunkList(true)
          break
        case 'pageDescend':
          this.displayBookList = bookList.toSorted(this.sortList('pageCount'))
          this.chunkList(true)
          break
        default:
          this.displayBookList = allBooks
          this.chunkList(true)
          break
      }
      // 排序状态已在方法开头写入(先写状态再分页,见上面的注释)
    },
    querySearch (queryString, callback) {
      // 用自己记的实时输入值:el-autocomplete 聚焦时喂进来的是「上次搜索的值」,不是正在敲的内容
      const typed = String(this.searchTyping || queryString || '')
      let result = []
      const options = this.customOptions.concat(this.tagList)
      if (queryString) {
        const keywords = [...queryString.matchAll(/\s+(?=(?:[^\'"]*[\'"][^\'"]*[\'"])*[^\'"]*$)/g)]
        if (!_.isEmpty(keywords)) {
          const nextKeyword = queryString.replace(/(~|-)?[\p{L}\d]+:"[- ._()\p{L}\d]+"\$/gu, '').trim()
          if (nextKeyword[0] === '-' || nextKeyword[0] === '~') {
            result = _.filter(options, (str) => {
              return _.includes(str.value.toLowerCase(), nextKeyword.slice(1).toLowerCase())
              || _.includes(str.label.toLowerCase(), nextKeyword.slice(1).toLowerCase())
            })
          } else {
            result = _.filter(options, (str) => {
              return _.includes(str.value.toLowerCase(), nextKeyword.toLowerCase())
              || _.includes(str.label.toLowerCase(), nextKeyword.toLowerCase())
            })
          }
        } else {
          if (queryString[0] === '-' || queryString[0] === '~') {
            result = _.filter(options, (str) => {
              return _.includes(str.value.toLowerCase(), queryString.slice(1).toLowerCase())
              || _.includes(str.label.toLowerCase(), queryString.slice(1).toLowerCase())
            })
          } else {
            result = _.filter(options, (str) => {
              return _.includes(str.value.toLowerCase(), queryString.toLowerCase())
              || _.includes(str.label.toLowerCase(), queryString.toLowerCase())
            })
          }
        }
      } else {
        // 空框:不列全部标签(那是几千条),改成像 JHenTai 那样只列「搜索历史」
        result = []
      }
      // 搜索历史不进这个竖向列表(它在弹层底部的横排里,见 .search-history-panel)。
      // 但 el-autocomplete 的弹层只有「建议列表非空」时才显示,历史面板挂在它的 footer 上,
      // 所以列表为空时补一条提示项把弹层撑出来。
      // 有历史时就一定补(否则一聚焦看不到历史);没历史时只在敲了字、又没有标签匹配时补。
      const q0 = typed.trim()
      const hasHistory = (this.searchHistory || []).length > 0
      if (!result.length && hasHistory) {
        // 只为让弹层弹出来(Element 建议列表为空就不弹),这一行在样式里被隐藏、不显示任何文字
        result = [{ value: '', label: '', isHistoryPlaceholder: true }]
      }
      callback(result)
    },
    // 记住搜索词(搜索框下方那一横排历史,只存本机)
    // 下拉里现在只剩标签建议,选中即写进搜索框
    onSearchSuggestSelect (item) {
      if (!item || item.isHistoryPlaceholder) return
      if (item.value) this.searchString = String(item.value)
    },
    // 弹层宽度跟搜索框对齐(Element 默认只保证「不小于」输入框宽度,这里强制等宽)
    // 注意:$el 本身就是 .search-input,querySelector 查不到自己,要单独判断
    syncSearchPopperWidth () {
      const root = this.$refs.searchInputRef
      const el = Array.isArray(root) ? root[0]?.$el : root?.$el
      const box = (el && el.matches && el.matches('.search-input'))
        ? el
        : (el?.querySelector?.('.search-input') || document.querySelector('.search-input'))
      const w = box ? Math.round(box.getBoundingClientRect().width) : 0
      if (w && w !== this.searchPopperWidth) this.searchPopperWidth = w
    },
    // 窗口/布局变化时跟着重算弹层宽度。
    // 说明:弹层开着时把宽度改掉,Element 的定位器不会自己重排,所以要「先量、再下一帧量」各来一次。
    scheduleSyncSearchPopperWidth () {
      if (this._searchPopperRaf) cancelAnimationFrame(this._searchPopperRaf)
      this._searchPopperRaf = requestAnimationFrame(() => {
        this._searchPopperRaf = null
        this.syncSearchPopperWidth()
      })
      clearTimeout(this._searchPopperTimer)
      this._searchPopperTimer = setTimeout(() => this.syncSearchPopperWidth(), 120)
    },
    // 直接盯住搜索框自身的尺寸变化:窗口缩放、工具栏按钮增减、侧栏拖宽都会触发,
    // 比监听 window resize 更可靠(有些变化不会派发 resize 事件)。
    observeSearchBox () {
      const root = this.$refs.searchInputRef
      const el = Array.isArray(root) ? root[0]?.$el : root?.$el
      const box = (el && el.matches && el.matches('.search-input'))
        ? el
        : (el?.querySelector?.('.search-input') || document.querySelector('.search-input'))
      if (!box || this._searchBoxObserver) return
      this._searchBoxObserver = new ResizeObserver(() => this.scheduleSyncSearchPopperWidth())
      this._searchBoxObserver.observe(box)
      this.syncSearchPopperWidth()
    },
    // ---------- 搜索历史横排(在下拉弹层底部):点芯片直接搜 ----------
    // 点历史芯片 = 直接搜(JHenTai 点历史芯片就是这个动作)
    applySearchHistory (s) {
      this.searchString = String(s || '')
      this.searchTyping = this.searchString
      this.searchBook()
      this.closeSearchPopper()
    },
    // 收起搜索建议弹层。
    // 不能只靠失焦:芯片就在弹层里,点它焦点仍在弹层内容中,Element 判定「焦点还在浮层内」就不会关。
    // 搜索框写在 v-for 里,ref 会被收集成数组,这里两种都兼容。
    closeSearchPopper () {
      const refs = this.$refs.searchInputRef
      const comp = Array.isArray(refs) ? refs[0] : refs
      try { comp?.close?.() } catch (e) { /* 忽略 */ }
      const input = this.$el?.querySelector?.('.search-input input')
      if (input) input.blur()
    },
    // 删掉一条搜索历史(芯片右侧的 ✕)
    removeSearchHistory (s) {
      this.searchHistory = (this.searchHistory || []).filter(x => x !== s)
      try { localStorage.setItem('emmSearchHistory', JSON.stringify(this.searchHistory)) } catch (e) { /* 忽略 */ }
    },
    clearSearchHistory () {
      this.searchHistory = []
      try { localStorage.removeItem('emmSearchHistory') } catch (e) { /* 忽略 */ }
      this.printMessage('success', this.$t('m.searchHistoryCleared'))
    },
    rememberSearch (s) {
      const v = String(s || '').trim()
      if (!v) return
      // 最多留 500 条(去重后最新的排最前)
      this.searchHistory = [v, ...(this.searchHistory || []).filter(x => x !== v)].slice(0, 500)
      try { localStorage.setItem('emmSearchHistory', JSON.stringify(this.searchHistory)) } catch (e) { /* 忽略 */ }
    },
    // 搜索框内容变化(含用户点 X 清空)。
    // ========================================================================
    // 搜索框内容变化(含用户点 X 清空)
    //
    // 用户要求:取消搜索后,主界面必须**原封不动**地回来。
    //
    // 实现原则:**贴回快照,不做任何重算/重拉**。
    //   以前的写法会走 handleSortChange / loadOnlineList 重新算或重新请求,
    //   于是:① 在线库会重新发网络请求,页面跳一下;
    //        ② 重排后 chunkDisplayBookList 的渲染量变了,滚动位置对不上;
    //        ③ 有时序问题(异步回填赶不上)。
    //   现在直接把 searchBook 入口存下的整套列表状态贴回去 —— 零计算、零请求、零闪烁。
    // ========================================================================
    handleSearchStringChange (val) {
      this.searchTyping = String(val || '')
      if (val) return
      this.searchString = ''
      // 取消搜索:已生效的搜索词一起清掉,后续刷新才会回到整库口径
      this.searchAppliedKeyword = ''
      const snap = this.searchPrevState
      this.searchPrevState = null
      // 没有快照(用户没搜过就清空):什么都不用做
      if (!snap) return

      // ---- 0) 屏蔽「还原过程中触发的自动重排” ----
      //   贴回 displayBookList 会触发 bookList/displayBookList 相关 watcher →
      //   handleSortChange → chunkList,把 chunkDisplayBookList 重新算一遍
      //   (渲染量 42 变 36、顺序也变),看起来就是「没回到原界面」。
      //   用标志把这一次重排挡掉,贴完再放开。
      this._restoringSearchSnap = true
      // ---- 1) 同步贴回所有列表状态 ----
      //
      // ⚠ 千万不要给 bookList 重新赋值!
      //   App.vue 里有个 watcher:
      //       bookList (newList, oldList) { this.handleSortChange(this.sortValue, this.bookList) }
      //   只要 bookList 的引用变了就会重排整个列表(chunkDisplayBookList 被重算),
      //   结果就是「取消搜索后卡片数量/顺序变了、滚动位置对不上」。
      //   而搜索本身**从不修改 bookList**(它只过滤出 displayBookList),所以这里不用还原它。
      if (Array.isArray(snap.displayBookList)) this.displayBookList = snap.displayBookList
      if (Array.isArray(snap.chunkDisplayBookList)) this.chunkDisplayBookList = snap.chunkDisplayBookList
      if (snap.renderedCount != null) this.renderedCount = snap.renderedCount
      if (snap.currentPage != null) this.currentPage_ = snap.currentPage
      if (snap.sortValue !== undefined && snap.sortValue !== null) {
        this.sortValue = snap.sortValue
        try { localStorage.setItem('sortValue', snap.sortValue) } catch (e) { /* 忽略 */ }
      }
      // 在线库:把搜索前的列表与游标一并贴回(不重新请求)
      if (this.onlineActive) {
        if (Array.isArray(snap.onlineItems)) this.onlineItems = snap.onlineItems
        if (snap.onlineQuery !== undefined) this.onlineQuery = snap.onlineQuery
        if (snap.onlineHasMore !== undefined) this.onlineHasMore = snap.onlineHasMore
        if (snap.wnacgPage !== undefined) this.wnacgPage = snap.wnacgPage
        if (snap.wnacgNextUrl !== undefined) this.wnacgNextUrl = snap.wnacgNextUrl
      }

      // ---- 2) 让 Vue 把这次改动渲染完,然后再贴一次 + 还原滚动 ----
      //   为什么还要「再贴一次」:即使有 _restoringSearchSnap 挡着,
      //   仍然可能有别的路径(集合聚合、在线补页等)在下一个 tick 里改写这两个数组。
      //   等它们都跑完,最后再强制贴回快照 —— 保证用户看到的绝对是搜索前那一屏。
      this.$nextTick(() => {
        if (Array.isArray(snap.displayBookList)) this.displayBookList = snap.displayBookList
        if (Array.isArray(snap.chunkDisplayBookList)) this.chunkDisplayBookList = snap.chunkDisplayBookList
        if (snap.renderedCount != null) this.renderedCount = snap.renderedCount
        if (snap.currentPage != null) this.currentPage_ = snap.currentPage
        this.$nextTick(() => {
          this._restoringSearchSnap = false
          try {
            const el = document.querySelector('.book-card-area')
            if (!el) return
            const prev = el.style.scrollBehavior
            el.style.scrollBehavior = 'auto'
            el.scrollTop = Math.max(0, Number(snap.scrollTop) || 0)
            requestAnimationFrame(() => { el.style.scrollBehavior = prev || '' })
          } catch (e) { /* 忽略 */ }
        })
      })
    },

    handleInput (val) {
      this.searchTyping = String(val || '')
      this.syncSearchPopperWidth()
      try {
        if (/^[\p{L}\d]+:"[- ._()\p{L}\d]+"\$$/u.test(val)
            && this.searchString.trim() !== val.trim()) {
          const keywords = [...this.searchString.trim().matchAll(/\s+(?=(?:[^\'"]*[\'"][^\'"]*[\'"])*[^\'"]*$)/g)]
          if (!_.isEmpty(keywords)) {
            const keyword = this.searchString.replace(/(~|-)?[\p{L}\d]+:"[- ._()\p{L}\d]+"\$/gu, '').trim()
            const matches = this.searchString.match(/(~|-)?[\p{L}\d]+:"[- ._()\p{L}\d]+"\$/gu)
            if (keyword[0] === '-') {
              this.searchString = matches.concat([`-${val}`]).join(' ')
            } else if (keyword[0] === '~') {
              this.searchString = matches.concat([`~${val}`]).join(' ')
            } else {
              this.searchString = matches.concat([val]).join(' ')
            }
          } else {
            const keyword = this.searchString.trim()
            if (keyword[0] === '-') {
              this.searchString = `-${val}`
            } else if (keyword[0] === '~') {
              this.searchString = `~${val}`
            } else {
              this.searchString = val
            }
          }
        } else {
          this.searchString = val
          this.searchString = this.searchString.replace(/\|{3}/, ' ')
        }
      } catch {
        this.searchString = val
      }
    },
    searchBook (addToHistory = true) {
      // ======================================================================
      // 「搜索前快照」——用户要求:取消搜索(点 X)后,主界面必须**原封不动**地回来。
      //
      // 做法:不做任何「重新加载 / 重新计算」,直接把搜索前的整套列表状态存下来,
      // 取消时原样贴回去。这样无论本地库还是在线库、无论排序/页码/滚动/筛选,
      // 都保证和搜索前一模一样 —— 不依赖任何 async 回填,也就没有时序问题。
      //
      // 为什么必须存「列表本身」而不只是页码:
      //   搜索会改 displayBookList(过滤后的结果),取消时如果靠 handleSortChange
      //   或 loadOnlineList 重新算/重新拉:① 在线库会重新发网络请求,页面会跳;
      //   ② 本地库重排后 chunkDisplayBookList 的渲染量也会变,滚动位置对不上。
      //   存下来再贴回去 = 零计算、零请求、零闪烁。
      // ======================================================================
      const kw = String(this.searchString || '').trim()
      const hasQuery = !!kw
      if (!this.searchPrevState && hasQuery) {
        this.searchPrevState = {
          currentPage: this.currentPage,
          sortValue: this.sortValue,
          // 列表状态(贴回去用)。注意**不存 bookList**:
          // 搜索不改它,而给它重新赋值会触发 bookList watcher 重排整个列表。
          displayBookList: this.displayBookList,
          chunkDisplayBookList: this.chunkDisplayBookList,
          renderedCount: this.renderedCount,
          // 在线库相关
          onlineItems: this.onlineItems,
          onlineQuery: this.onlineQuery,
          onlineHasMore: this.onlineHasMore,
          wnacgPage: this.wnacgPage,
          wnacgNextUrl: this.wnacgNextUrl,
          scrollTop: (() => {
            try {
              const el = document.querySelector('.book-card-area')
              return el ? el.scrollTop : 0
            } catch (e) { return 0 }
          })()
        }
      }
      this.rememberSearch(this.searchString)
      // EH在线:搜索框就是「去 EH 上找」,结果照样进书架原本的数据流
      if (this.onlineActive) {
        this.onlineQuery = this.searchString
        this.currentPage = 1
        // 先清空再取:旧结果留在屏幕上等新结果,看起来就是「点了没反应/卡死」
        this.clearOnlineListForReload()
        this.loadOnlineList(true)
        if (addToHistory) this.actionHistory.push({type: 'search', value: this.searchString})
        return
      }
      // ★ 2026-12 搜索的两处修复都靠这一句起步:
      //   ① 记下「已生效的搜索词」。以前只有 searchString 一个字段 —— 它跟着输入框实时变,
      //      没法区分「正在输入」和「已经搜过」,所以任何刷新路径都只能按整库重排,
      //      搜索就退掉了。searchAppliedKeyword 是**真正生效**的那份词。
      //   ② 结果列表统一交给 searchResultList():它顺带把「已收进合集的成员书」从结果里去掉
      //      (合集卡里已经有了,再单独列一张就是同一本漫画重复显示)。
      this.searchAppliedKeyword = kw
      if (!this.sortValue || ['mark', 'hidden', 'collection'].includes(this.sortValue)) this.sortValue = 'addDescend'
      this.displayBookList = this.searchResultList(this.bookList)
      this.handleSortChange(this.sortValue, this.displayBookList)
      if (this.currentUI() === 'edit-manage') {
        this.$refs.EditViewRef.selectBookList = []
        // 清「全量」bookList:被搜索条件挡在 visible 之外的书如果留着 selected=true,
        // 卡片会显示 ✓ 但不在 selectBookList 里,计数偏小且批量操作漏书、还取消不掉。
        this.bookList.forEach(book => book.selected = false)
      } else if (addToHistory) {
        this.actionHistory.push({type: 'search', value: this.searchString})
      }
    },
    // ---------- 搜索条件(可复用) ----------
    // 一本书的「可搜索文本」:标题/日文标题/状态/路径/URL/全部标签/类别。
    // 抽出来是为了让「搜索结果」和「刷新后重新套用搜索」走同一套口径,不会两处不一致。
    bookmarkSearchText (book) {
      if (!book) return ''
      try {
        return JSON.stringify(
          _.assign(
            {},
            _.pick(book, ['title', 'title_jpn', 'status', 'filepath', 'url', 'pageDiff']),
            {
              tags: _.map(book.tags, (tags, cat) => {
                const letter = this.cat2letter[cat] ? this.cat2letter[cat] : cat
                return _.map(tags, (tag) => `${letter}:${tag}`).concat(_.map(tags, (tag) => `${cat}:${tag}`))
              }),
              category: `cat:${book.category}`,
            }
          )
        ).toLowerCase()
      } catch (e) {
        // tags 被外部写坏(不是对象)时不要让整次搜索炸掉
        return JSON.stringify({ title: book.title, title_jpn: book.title_jpn }).toLowerCase()
      }
    },
    // 搜索语法:空格分词、~ 为或条件、- 为排除、:mtime/:atime/:ptime/:count 比较、
    // 词尾 $ 代表带空格的标签。与原来 searchBook 里那段完全同一套实现(只是搬了个家)。
    matchSearchKeyword (book, keyword) {
      const kw = String(keyword == null ? '' : keyword)
      if (!kw.trim()) return true
      const bookString = this.bookmarkSearchText(book)
      const bookInfo = {
        mtime: new Date(book.mtime),
        atime: new Date(book.date),
        ptime: new Date(book.posted * 1000),
        count: book.readCount
      }
      const checkCondition = (str0) => {
        try {
          if (_.startsWith(str0, ':')) {
            const type = str0.slice(1, 6)
            if (str0[6] === '>') {
              switch (type) {
                case 'mtime':
                case 'atime':
                case 'ptime':
                  return bookInfo[type] >= new Date(str0.slice(7))
                case 'count':
                  return bookInfo[type] > parseInt(str0.slice(7), 10)
              }
            } else if (str0[6] === '<') {
              switch (type) {
                case 'mtime':
                case 'atime':
                case 'ptime':
                  return bookInfo[type] <= new Date(str0.slice(7))
                case 'count':
                  return bookInfo[type] < parseInt(str0.slice(7), 10)
              }
            } else if (str0[6] === '=') {
              switch (type) {
                case 'mtime':
                case 'atime':
                case 'ptime':
                  return bookInfo[type].toLocaleDateString() === new Date(str0.slice(7)).toLocaleDateString()
                case 'count':
                  return bookInfo[type] === parseInt(str0.slice(7), 10)
              }
            } else {
              return false
            }
          } else if (_.startsWith(str0, '-')) {
            return !bookString.includes(str0.slice(1).replace(/["']/g, '').replace(/[$]/g, '"').toLowerCase())
          } else {
            return bookString.includes(str0.replace(/["']/g, '').replace(/[$]/g, '"').toLowerCase())
          }
        } catch (e) {
          return false
        }
        return false
      }
      const parts = kw.split(/\s+(?=(?:[^\'"]*[\'"][^\'"]*[\'"])*[^\'"]*$)/)
      const orCondition = _.filter(parts, (str) => str.startsWith('~'))
      const andCondition = _.filter(parts, (str) => !str.startsWith('~'))
      return _.some([andCondition, ...orCondition], (condition) => {
        if (_.isArray(condition)) return _.every(condition, checkCondition)
        return bookString.includes(condition.slice(1).replace(/["']/g, '').replace(/[$]/g, '"').toLowerCase())
      })
    },
    // 搜索结果里去掉「已经被合集卡代表」的成员书。
    // ★ 用户反馈「搜索时重复显示已在合集的漫画」:合集卡本身就在结果里,
    //   成员书再单独列一张,同一本漫画就出现两次(合集卡点开还是它)。
    //   这里不看 collectionHide 标志(那个标志在某些刷新时序下可能是过期的),
    //   直接按「结果里这些合集卡包含哪些成员」现算一遍 —— 只有合集卡真的在结果里才隐藏成员,
    //   合集卡不在(关键词只命中某本成员)时成员照常显示,不会把书藏没了。
    stripCollectionMembersInResults (list) {
      if (!Array.isArray(list) || list.length < 2) return list
      const cards = list.filter(book => book && book.isCollection)
      if (!cards.length) return list
      const covered = new Set()
      for (const card of cards) {
        let keys = Array.isArray(card._memberKeys) && card._memberKeys.length ? card._memberKeys : null
        if (!keys) keys = Array.isArray(card.ids) && card.ids.length ? card.ids : (Array.isArray(card.list) ? card.list : [])
        for (const k of keys) { if (k != null && String(k) !== '') covered.add(String(k)) }
        // 聚合条目挂的实时成员也一起算上(老数据可能只有 _members)
        if (Array.isArray(card._members)) {
          for (const m of card._members) for (const k of collectionMemberKeys(m)) covered.add(String(k))
        }
      }
      if (!covered.size) return list
      return list.filter(book => {
        if (!book || book.isCollection) return true
        const keys = collectionMemberKeys(book)
        return !keys.some(k => covered.has(String(k)))
      })
    },
    // 按「已生效的搜索词」筛一遍,再去掉被合集卡代表的成员。
    // 搜索词为空 → 原样返回(等于没搜索)// 幂等:对已经筛过的列表再调一次结果不变。
    searchResultList (list) {
      if (!Array.isArray(list)) return list
      const kw = String(this.searchAppliedKeyword || '').trim()
      if (!kw) return list
      const matched = list.filter(book => book && this.matchSearchKeyword(book, kw))
      return this.stripCollectionMembersInResults(matched)
    },
    handleSearchString (string) {
      this.$refs.BookDetailDialogRef.dialogVisibleBookDetail = false
      this.drawerVisibleCollection = false
      this.searchString = string
      this.searchBook()
    },
    revertAction () {
      let action = this.actionHistory.pop()
      switch (action?.type) {
        case 'search':
          if (action?.value === this.searchString && this.currentUI() === 'home') {
            this.revertAction()
            return
          }
          if (action?.value !== undefined) {
            this.$refs.BookDetailDialogRef.dialogVisibleBookDetail = false
            this.drawerVisibleCollection = false
            this.searchString = action.value
            this.searchBook(false)
          }
          break
        case 'openBook':
          if (action?.value === this.bookDetail?.id && this.currentUI() === 'bookdetail') {
            this.revertAction()
            return
          }
          if (action?.value !== undefined) {
            const book = this.bookList.find(b => b.id === action.value)
            if (book) this.$refs.BookDetailDialogRef.openBookDetail(book, false)
          }
          break
        default:
          this.$refs.BookDetailDialogRef.dialogVisibleBookDetail = false
          this.handleSearchStringChange()
          this.printMessage('info', this.$t('c.noMoreActionHistory'))
          break
      }
    },
    // ---------- 标签快速编辑(长按卡片标签) ----------
    openQuickTagEdit ({ tag, book } = {}) {
      if (!tag) return
      // 只读账户:直接退化为按标签筛选,不提供写操作
      if (this.viewerRole) {
        this.searchFromTag(tag.tag, tag.cat)
        return
      }
      this.quickTag = tag
      this.quickTagBook = book
      this.quickTagNewName = tag.tag
      const rec = (this.setting.tagNameLangs || {})[tag.cat + '::' + tag.tag] || {}
      this.quickTagLangs = { 'default': rec['default'] || '', 'zh-CN': rec['zh-CN'] || '', 'zh-TW': rec['zh-TW'] || '', ja: rec.ja || '', en: rec.en || '' }
      this.quickTagDialogVisible = true
    },
    quickTagFilter () {
      this.quickTagDialogVisible = false
      if (this.quickTag) this.searchFromTag(this.quickTag.tag, this.quickTag.cat)
    },
    quickTagCopy () {
      if (this.quickTag) ipcRenderer.invoke('copy-text-to-clipboard', this.quickTag.tag)
    },
    // 保存标签的多语言名称(中/日/英),按「目标语言标签」显示
    async quickTagSaveLangs () {
      const { cat, tag } = this.quickTag || {}
      if (!cat || !tag) return
      if (!this.setting.tagNameLangs) this.setting.tagNameLangs = {}
      const key = cat + '::' + tag
      const rec = this.setting.tagNameLangs[key] || {}
      const lang = { 'default': (this.quickTagLangs['default'] || '').trim(), 'zh-CN': (this.quickTagLangs['zh-CN'] || '').trim(), 'zh-TW': (this.quickTagLangs['zh-TW'] || '').trim(), ja: (this.quickTagLangs.ja || '').trim(), en: (this.quickTagLangs.en || '').trim() }
      if (!lang['default'] && !lang['zh-CN'] && !lang['zh-TW'] && !lang.ja && !lang.en) delete this.setting.tagNameLangs[key]
      else this.setting.tagNameLangs[key] = { ...rec, ...lang }
      await ipcRenderer.invoke('save-setting', JSON.parse(JSON.stringify(this.setting)))
      this.printMessage('success', this.$t('m.saveTagNamesDone'))
      this.quickTagDialogVisible = false
    },
    async quickTagRename () {
      const { cat, tag } = this.quickTag || {}
      const newName = (this.quickTagNewName || '').trim()
      if (!cat || !tag || !newName || newName === tag) return
      const res = await ipcRenderer.invoke('rename-tag', { cat, oldName: tag, newName })
      if (res?.ok) {
        this.printMessage('success', this.$t('m.renameTagDone', { n: res.count ?? 0 }))
        this.quickTagDialogVisible = false
        await this.loadBookList(false)
      } else {
        this.printMessage('error', res?.error || this.$t('m.renameTagFailed'))
      }
    },
    async quickTagRemoveFromBook () {
      const { cat, tag } = this.quickTag || {}
      const book = this.quickTagBook
      if (book && cat && Array.isArray(book.tags?.[cat])) {
        book.tags[cat] = book.tags[cat].filter(t => t !== tag)
        await this.saveBook(book)
        this.printMessage('success', this.$t('m.tagRemoved'))
      }
      this.quickTagDialogVisible = false
    },
    async quickTagDelete () {
      const { cat, tag } = this.quickTag || {}
      if (!cat || !tag) return
      const ok = window.confirm(this.$t('m.deleteTagGlobal') + ': ' + tag + ' ?')
      if (!ok) return
      const res = await ipcRenderer.invoke('delete-tag', { cat, name: tag })
      if (res?.ok) {
        this.printMessage('success', this.$t('m.deleteTagDone', { n: res.count ?? 0 }))
        this.quickTagDialogVisible = false
        await this.loadBookList(false)
      } else {
        this.printMessage('error', res?.error || this.$t('m.deleteTagFailed'))
      }
    },
    searchFromTag (tag, cat) {
      this.$refs.BookDetailDialogRef.dialogVisibleBookDetail = false
      this.drawerVisibleCollection = false
      if (cat === 'category') {
        // 在线画廊的「所属类别」:直接拿类别名去搜
        this.searchString = String(tag)
        this.searchBook()
        return
      }
      // 搜索语法里也不再用 f:/m:/a: 这种字母前缀(用户要求):直接按标签名精确匹配
      // ★ `"标签"$` 是 **EH 专属**的「精确匹配」语法。
      //   绅士漫画的搜索框只做普通关键词匹配,把 `"…"$` 原样丢过去会被当成
      //   字面字符去搜,于是永远 0 结果(用户报的就是这个)。
      //   所以按当前来源分别生成:EH 保留精确语法,绅士漫画只送标签名本身。
      this.searchString = this.wnacgActive ? String(tag) : `"${tag}"$`
      this.searchBook()
    },
    // ---------- 可配置点击策略(设置 → 高级设置):详细界面 / 内容界面 / 缩略图 ----------
    runClickAction (action, book) {
      if (!book) return
      // 侧边详细信息开着时,「详细界面」临时变成「侧边详细信息」—— 关掉面板就自动恢复
      // (不改设置里存的值,只是当前生效行为切换)
      if (action === 'detail' && this.detailPanelVisible) action = 'sideDetail'
      // ★绅士漫画的合集(多话作品)必须**排在 online 分支之前**:
      //   它的 online 也是 true,放进下面那个 if 就永远进不来。
      // ★只有「内容/缩略图/封面」这类 action 进合集抽屉;**点标题照旧走详细弹窗**
      //   (用户明确要求改回来:封面 → 抽屉,标题 → 详情)。
      if (book.isSeries && book.site === 'wnacg') {
        if (action === 'none') return
        // ★ 这里必须分开判 detail / sideDetail:
        //   上面已经把「侧栏开着时的 detail」改写成 sideDetail 了 —— 以前把两个动作
        //   合在同一个分支里都送去详细弹窗,于是「侧边详细信息展开时点合集标题」
        //   进的是全屏详细界面,而不是侧栏(用户报的就是这个)。
        if (action === 'detail') {
          this.$refs.BookDetailDialogRef.openBookDetail(book)
          return
        }
        if (action === 'sideDetail') {
          this.openSideDetail(book)
          return
        }
        // 内容 / 缩略图 / 封面 → 合集抽屉
        this.openWnacgSeriesDrawer(book)
        return
      }
      // EH在线:不是本地书 —— 「缩略图」没有意义,所以 内容/缩略图 都走在线阅读;详细界面照旧
      if (book.online) {
        if (action === 'none') return
        if (action === 'detail') this.$refs.BookDetailDialogRef.openBookDetail(book)
        else if (action === 'sideDetail') this.openSideDetail(book)
        else this.openContentView(book)
        return
      }
      // 合集:既不是磁盘文件、也没有缩略图 ——
      //   内容/缩略图 → 打开合集抽屉(看里面的书);详细界面 → 合集详情;侧栏 → 侧边详细信息。
      // 以前合集卡片把 @open-collection 写死成 openCollection(),根本不走这里,
      // 于是「点击封面 = 侧边详细信息」对合集恒等于没反应(用户报的就是这个)。
      if (book.isCollection) {
        switch (action) {
          case 'none':
            return
          case 'sideDetail':
            this.openSideDetail(book)
            break
          case 'detail':
            this.$refs.BookDetailDialogRef.openBookDetail(book, false)
            break
          default:
            this.openCollection(book)
            break
        }
        return
      }
      switch (action) {
        case 'none':
          // 「无效果」:点了什么都不做
          return
        case 'content':
          this.openContentView(book)
          break
        case 'thumbnail':
          this.openThumbnailView(book)
          break
        case 'sideDetail':
          this.openSideDetail(book)
          break
        default:
          this.$refs.BookDetailDialogRef.openBookDetail(book)
          break
      }
    },
    // 打开侧边详细信息(点击策略 / 面板自身的入口都走这)
    openSideDetail (book) {
      if (!book) return
      // 打开新书时清空返回栈(除非是从侧栏内部跳进来的 —— 那个走 onSideDetailOpenInPanel)
      this._sideDetailNavStack = []
      this.sideDetailNavDepth = 0
      this.bookDetail = book
      this.detailPanelVisible = true
    },
    // ★ 侧栏内部跳转(点合集成员 / 点合集里的一话):**留在侧栏**切换到那本书,
    //   并把「上一本」压进返回栈 —— 用户可以点返回退回合集。
    //   用户要求:侧栏里点合集预览图应进侧栏;只有详情弹窗里点才进那本书的详情。
    onSideDetailOpenInPanel (book) {
      if (!book) return
      const cur = this.bookDetail
      if (cur && cur.id !== book.id) {
        if (!Array.isArray(this._sideDetailNavStack)) this._sideDetailNavStack = []
        // 最多记 20 层,防止连点把栈撑爆
        this._sideDetailNavStack.push(cur)
        if (this._sideDetailNavStack.length > 20) this._sideDetailNavStack.shift()
        this.sideDetailNavDepth = this._sideDetailNavStack.length
      }
      this.bookDetail = book
      this.detailPanelVisible = true
    },
    // 侧栏「返回」:退回上一本(通常是合集)
    onSideDetailNavigateBack () {
      const stack = this._sideDetailNavStack
      if (!Array.isArray(stack) || !stack.length) return false
      const prev = stack.pop()
      if (prev) this.bookDetail = prev
      this.sideDetailNavDepth = stack.length
      return true
    },
    // 侧边详情里的「查看详情」:合集走合集详情(不写阅读历史),普通书照旧
    onSideDetailOpenDetail (b) {
      if (!b) return
      if (b.isCollection) return this.openCollectionDetail(b)
      this.$refs.BookDetailDialogRef.openBookDetail(b)
    },
    onCoverClick (book) { this.runClickAction(this.setting.clickCoverAction || 'content', book) },
    onTitleClick (book) { this.runClickAction(this.setting.clickTitleAction || 'detail', book) },
    onYueClick (book) { this.runClickAction(this.setting.clickYueAction || 'content', book) },
    onDuClick (book) { this.runClickAction(this.setting.clickDuAction || 'content', book) },
    onPageCountClick (book) { this.runClickAction(this.setting.clickPageCountAction || 'thumbnail', book) },
    onCoverDblClick (book) { this.runClickAction(this.setting.dblClickCoverAction || 'content', book) },
    // home main(兼容旧入口:未配置点击策略时沿用「单击封面进入」设置)
    handleClickCover (book) {
      if (this.setting.clickCoverAction) {
        this.runClickAction(this.setting.clickCoverAction, book)
        return
      }
      switch (this.setting.directEnter) {
        case 'internalViewer':
          this.$refs.InternalViewerRef.viewManga(book)
          break
        case 'externalViewer':
          this.$refs.BookDetailDialogRef.openLocalBook(book)
          break
        default:
          this.$refs.BookDetailDialogRef.openBookDetail(book)
          break
      }
    },
    addBookToHistory (id) {
      if (id) this.actionHistory.push({type: 'openBook', value: id})
    },
    jumpBookByTabindex (step, container) {
      try {
        const activeElement = document.activeElement
        if (!document.querySelector(container).contains(activeElement)) {
          throw new Error('active element not in container')
        }
        const tabIndexNow = activeElement.getAttribute('tabindex')
        const tabIndexNext = parseInt(tabIndexNow, 10) + step
        if (!(tabIndexNext >= 1)) throw new Error('detect illegal tabindex')
        document.querySelector(`${container} div[tabindex="${tabIndexNext}"]`).focus()
      } catch (error) {
        console.log(error)
        document.querySelector(`${container} div[tabindex="1"]`).focus()
      }
    },
    loadBookCardContent (id) {},
    unloadBookCardContent (id) {},
    // 首屏必须**真的填满**:以前只「补一批」就收手 —— 二号样式一行能放十几张、卡片又矮,
    // 24 张常常连一屏都铺不满 → 内容不溢出 → 没有滚动条,也滚不出下一批(加载数量就是 24)。
    // 这里循环补,直到内容高于可视区(或已到底)为止。
    ensureRenderFilled (maxRounds = 12) {
      const step = (round) => {
        if (round <= 0) return
        const total = this.chunkDisplayBookList.length
        if (!total || this.renderedCount >= total) return
        const area = document.querySelector('.book-card-area')
        if (!area) return
        // 已经比可视区高了(留 4px 容差)→ 有滚动条了,停手
        if (area.scrollHeight > area.clientHeight + 4) return
        this.renderedCount = Math.min(total, this.renderedCount + this.renderBatchSize)
        this.$nextTick(() => step(round - 1))
      }
      this.$nextTick(() => step(maxRounds))
    },
    // 卡片样式 / 尺寸 / 页面数量改了:重新铺一次首屏(不然样式一换,旧的一批可能连一屏都不满)
    onCoverStyleChange () {
      this.ensureRenderFilled()
    },
    // 重排「当前页」的卡片。
    // keepPage=true 时沿用现在的页码与滚动位置(排序/筛选/数据变长都属于这一类:
    // 用户正停在第 3 页,不该被弹回第 1 页顶部 —— 那是本轮要修的 bug);
    // keepPage=false 才回第 1 页(切库、换搜索词这种「换了整个列表」的操作)。
    chunkList (keepPage = false) {
      // EH在线 追加下一页:保住当前页与已渲染数量,不回顶(见上面 watcher 里的置位)
      const keepScroll = this.keepScrollOnNextChunk
      this.keepScrollOnNextChunk = false
      if (keepScroll) {
        this.chunkDisplayBookList = this.customChunk(this.displayBookList, this.setting.pageSize, this.currentPage - 1)
        // 新到的这批渲染出来(逐排淡入,用的是原有的出现动画),已渲染的数量只增不减
        this.renderedCount = Math.min(this.chunkDisplayBookList.length, this.renderedCount + this.renderBatchSize)
        this.$nextTick(() => {
          this.ensureRenderFilled()
          this.ensurePageNotEmpty()
        })
        return
      }
      if (keepPage) {
        // 页码按新的总数重新夹一次(筛选后变短时,原来的第 9 页可能已经不存在)
        const pageLimit = Math.max(1, Math.ceil((this.displayBookCount || 0) / (Number(this.setting.pageSize) || 42)))
        const page = Math.min(Math.max(1, Number(this.currentPage) || 1), pageLimit)
        if (page !== this.currentPage) this.currentPage_ = page
        const area = document.querySelector('.book-card-area')
        const keepTop = area ? area.scrollTop : 0
        // ★ 已渲染的卡片数量也要留着:
        //   以前重排一律缩回 24 张,内容瞬间变矮 → 下面那行 scrollTop 恢复被
        //   Math.min(keepTop, maxScroll) 夹到 0 —— 删除合集 / 刷新列表后就「回到顶部」了。
        //   先把 chunk 算出来,再按新长度补回原来的渲染量(不够就先保持 24)。
        this.chunkDisplayBookList = this.customChunk(this.displayBookList, this.setting.pageSize, page - 1)
        const keepRendered = Math.max(Number(this.renderBatchSize) || 24, Number(this.renderedCount) || 0)
        this.renderedCount = Math.min(keepRendered, this.chunkDisplayBookList.length || this.renderBatchSize)
        // 排序/筛选变了但页码没变:滚动位置也留着,别跳一下
        this.$nextTick(() => {
          const el = document.querySelector('.book-card-area')
          if (el && keepTop) el.scrollTop = Math.min(keepTop, Math.max(0, el.scrollHeight - el.clientHeight))
          this.ensureRenderFilled()
          this.ensurePageNotEmpty()
        })
        return
      }
      this.currentPage = 1
      this.renderedCount = this.renderBatchSize
      this.chunkDisplayBookList = this.customChunk(this.displayBookList, this.setting.pageSize, 0)
      this.scrollMainPageTop()
      // 首屏若没排满,继续加载直到填满可视区域
      this.$nextTick(() => {
        this.ensureRenderFilled()
        this.ensurePageNotEmpty()
      })
    },
    // 页码夹紧:总页数按「真实会铺出来的格子数」算(与 customChunk 同一个 isCountedBook 口径)。
    // ★ 只做一件事:页码越界时收回有效范围。页数算对之后本来就不会有空页,
    //   以前那套「重算 + 退回第 1 页」只是在掩盖 total 与切页口径不一致的根因。
    ensurePageNotEmpty () {
      const size = Number(this.setting.pageSize) || 42
      const pageLimit = Math.max(1, Math.ceil((this.displayBookCount || 0) / size))
      const page = Math.min(Math.max(1, Number(this.currentPage) || 1), pageLimit)
      if (page === this.currentPage) return
      this.currentPage_ = page
      this.renderedCount = this.renderBatchSize
      this.chunkDisplayBookList = this.customChunk(this.displayBookList, size, page - 1)
    },
    handleSizeChange () {
      this.chunkList()
      this.$refs.SettingRef.saveSetting()
      this.scrollMainPageTop()
      // EH在线:每页数量改了,按需再补几页 EH 数据。
      // ⚠ 改页数量时列表很短(或刚好在底部),「滚到底自动加载」的判定会一直成立 ——
      //   补一页 → 重排回顶 → 又判定到底 → 再补一页,就成了「一直加载个不停」。
      //   所以这一小段时间里先关掉自动补页,只做一次有上限的补齐。
      if (this.onlineActive) {
        this.suppressOnlineAppend = true
        Promise.resolve(this.loadOnlineList()).finally(() => {
          setTimeout(() => { this.suppressOnlineAppend = false }, 1200)
        })
      }
    },
    handleCurrentPageChange (currentPage) {
      this.renderedCount = this.renderBatchSize
      this.chunkDisplayBookList = this.customChunk(this.displayBookList, this.setting.pageSize, currentPage - 1)
      this.scrollMainPageTop()
      // 页码越界 / 数据还没就绪时算出来是空页:下一帧自动纠正,别留白屏
      this.$nextTick(() => {
        this.ensurePageNotEmpty()
        // 一页的卡片可能比一屏少(二号样式 42 张也才三排):铺不满就继续补到有滚动条
        this.ensureRenderFilled()
      })
      // EH在线:翻到后面时把对应的 EH 页补齐(抄 JHenTai 的逐页加载)
      if (this.onlineActive) this.loadOnlineList()
    },
    scrollMainPageTop () {
      document.getElementsByClassName('book-card-area')[0].scrollTop = 0
    },

    async getMetadataFromClipboardLink (book) {
      const text = await ipcRenderer.invoke('read-text-from-clipboard')
      const url = text.trim()
      if (url) {
        book.url = url
        this.$refs.SearchDialogRef.getBookInfo(book)
      }
    },
    // 封面右键:恢复本书目录里所有 .bak 备份(超分出错时回滚;没有备份的图片不动)
    async restoreBookBakFiles (book) {
      try {
        await ElMessageBox.confirm(this.$t('c.restoreBookBakConfirm'), this.$t('c.restoreBookBak'), { type: 'warning' })
      } catch (e) { return } // 用户取消
      try {
        // 只传纯对象:Vue 响应式对象没法结构化克隆(会报 An object could not be cloned)
        const res = await ipcRenderer.invoke('restore-book-bak-files', { filepath: book.filepath, id: book.id })
        if (res && res.ok) {
          if (res.restored > 0) this.printMessage('success', this.$t('c.restoreBookBakDone', { n: res.restored }))
          else this.printMessage('info', this.$t('c.restoreBookBakNone'))
        } else {
          this.printMessage('error', (res && res.error) || this.$t('c.restoreBookBakFail'))
        }
      } catch (err) {
        this.printMessage('error', this.$t('c.restoreBookBakFail') + ': ' + ((err && err.message) || err))
      }
    },

    // 封面右键:删除本书目录里的 .bak 备份(这个入口一直只写在菜单配置里,没接上处理函数)
    async deleteBookBakFiles (book) {
      try {
        await ElMessageBox.confirm(this.$t('c.deleteBookBakConfirm'), this.$t('c.deleteBookBak'), { type: 'warning' })
      } catch (e) { return }
      try {
        const res = await ipcRenderer.invoke('delete-book-bak-files', { filepath: book.filepath, id: book.id })
        if (res && res.ok) this.printMessage('success', this.$t('c.deleteBookBakDone', { n: res.count || 0 }))
        else this.printMessage('error', (res && res.error) || this.$t('c.restoreBookBakFail'))
      } catch (err) {
        this.printMessage('error', this.$t('c.restoreBookBakFail') + ': ' + ((err && err.message) || err))
      }
    },

    onBookContextMenu (e, book) {
      e.preventDefault()
      // 历史条目:只有「从历史中移除」一个动作(JHenTai 历史页长按卡片也就是这一个)。
      // 单独走一条路,因为这类条目可能已经不在当前库里(在线画廊、换了库、文件被删),
      // 本地那套菜单(移动/删除/获取元数据…)对它要么没意义、要么会出错;
      // 而且它不在「设置 → 高级 → 右键菜单」的可配置项里,不能过那道开关。
      if (book.historyTime) {
        this.$contextmenu({
          x: e.x,
          y: e.y,
          items: [{
            id: 'removeHistory',
            label: this.$t('m.historyRemove'),
            onClick: () => {
              removeReadRecord(book.id)
              this.printMessage('success', this.$t('m.historyRemoved'))
              this.handleSortChange(this.sortValue, this.bookList)
            }
          }]
        })
        return
      }
      // EH在线 卡片:菜单跟本地「一样弹出来」,但只放对在线画廊有意义的项 ——
      // 移动文件/删除文件/打开所在目录/超分/上色/翻译/粘贴标签/获取元数据 这些是本地文件与本地库操作,
      // 对一个在线画廊要么没意义、要么会写坏本地元数据(在线书没有 hash,写 Metadata 表会炸)。
      // ★只读账户(viewerRole):下载=写盘 + 写库,服务端会 403,所以直接不给看。
      if (book.online) {
        const wnacg = isWnacgUrl(book.url)
        this.$contextmenu({
          x: e.x,
          y: e.y,
          items: [
            // 绅士漫画:右键里也给「收藏 / 取消收藏」(等于站点自己的「加入書架」)
            { id: 'wnacgFavorite', label: book.favcat != null ? this.$t('m.favoriteRemoveOption') : this.$t('m.favorite'), onClick: () => this.onOnlineFavorite(book) },
            // 绅士漫画:三种下载 —— 阅读(下拉阅读逐页图)/ Server1 / Server2(站点下载页的两条线路)
            // ⚠ 下载项**按书类型分开**,不要一律对待:
            //   · 普通单本:原来的三个(阅读 / Server 1 / Server 2),保持原样;
            //   · 合集(多话作品):只给一个「下载」,点开弹多选(选哪几话 + 线路)。
            { id: 'wnacgDlRead', label: this.$t('m.wnacgDlRead'), onClick: () => this.startWnacgDownload(book, 'read') },
            { id: 'wnacgDlS1', label: this.$t('m.wnacgDlServer1'), onClick: () => this.startWnacgDownload(book, 'server1') },
            { id: 'wnacgDlS2', label: this.$t('m.wnacgDlServer2'), onClick: () => this.startWnacgDownload(book, 'server2') },
            {
              id: 'wnacgDlSeries',
              label: this.$t('m.download'),
              onClick: () => this.openSeriesDownloadPickFromBook(book)
            },
            // EH 在线的下载器/种子入口(紳士漫畫没接入,不给)
            { id: 'downloadGallery', label: this.$t('m.downloadGallery'), onClick: () => this.openDownloadDialog(book) },
            { id: 'downloadGalleryOriginal', label: this.$t('m.downloadGalleryOriginal'), onClick: () => this.startGalleryDownload(book, true) },
            { id: 'torrents', label: this.$t('m.torrent'), onClick: () => this.openTorrentDialog(book) },
            { id: 'copyTag', label: this.$t('m.copyTagClipboard'), onClick: () => this.copyTagClipboard(book) },
            { id: 'copyLink', label: this.$t('c.copyLinkToClipboard'), onClick: () => ipcRenderer.invoke('copy-text-to-clipboard', book.url) },
            { id: 'openInBrowser', label: this.$t('m.openInBrowser'), onClick: () => ipcRenderer.invoke('open-url', book.url) }
          ].filter(item => {
            if (!wnacg && ['wnacgFavorite', 'wnacgDlRead', 'wnacgDlS1', 'wnacgDlS2', 'wnacgDlSeries'].includes(item.id)) return false
            // 绅士漫画:EH 下载器/种子不适用;「复制标签信息」复制的是 EH 结构 JSON,对在线书没意义,一并去掉
            if (wnacg && ['downloadGallery', 'downloadGalleryOriginal', 'torrents', 'copyTag'].includes(item.id)) return false
            // ★合集只留「下载」(多选);普通单本只留三个固定线路,不显示多选项
            if (item.id === 'wnacgDlSeries' && !book.isSeries) return false
            if (['wnacgDlRead', 'wnacgDlS1', 'wnacgDlS2'].includes(item.id) && book.isSeries) return false
            return !(this.viewerRole && ONLINE_VIEWER_WRITE_IDS.has(item.id))
          })
        })
        return
      }
      // 只读账户:隐藏封面右键菜单中的写操作(获取/重置元数据、移动、删除、隐藏、粘贴标签、
      // 翻译/超分/上色、任务暂停继续中止、.bak 删除还原等,见文件顶部 LOCAL_VIEWER_WRITE_IDS)
      const viewerWriteIds = LOCAL_VIEWER_WRITE_IDS
      const items = [
        {
          id: 'getMetadata',
          label: this.$t('m.getMetadata'),
          onClick: () => {
            this.$refs.SearchDialogRef.openSearchDialog(book)
          }
        },
        {
          id: 'regenerateCover',
          label: this.$t('m.regenerateCover'),
          onClick: () => { this.regenerateBookCover(book) }
        },
        {
          id: 'resetMetadata',
          label: this.$t('m.resetMetadata'),
          onClick: () => {
            this.resetMetadata(book)
          }
        },
        {
          id: 'openFileLocation',
          label: this.$t('m.openMangaFileLocation'),
          onClick: () => {
            this.$refs.BookDetailDialogRef.showFile(book.filepath)
          }
        },
        {
          id: 'moveFile',
          label: this.$t('m.moveFile'),
          onClick: () => {
            this.handleMoveFile(book)
          }
        },
        {
          id: 'deleteFile',
          label: this.$t('m.deleteFile'),
          onClick: () => {
            this.$refs.BookDetailDialogRef.deleteLocalBook(book)
          }
        },
        {
          id: 'toggleHidden',
          label: this.$t('m.hideManga') + "/" + this.$t('m.showManga'),
          onClick: () => {
            this.$refs.BookDetailDialogRef.triggerHiddenBook(book)
          }
        },
        {
          id: 'copyTag',
          label: this.$t('m.copyTagClipboard'),
          onClick: () => {
            this.copyTagClipboard(book)
          }
        },
        {
          id: 'pasteTag',
          label: this.$t('m.pasteTagClipboard'),
          onClick: () => {
            this.pasteTagClipboard(book)
          }
        },
        {
          id: 'getMetadataFromLink',
          label: this.$t('m.getMetadataFromClipboardLink'),
          onClick: () => {
            this.getMetadataFromClipboardLink(book)
          }
        },
        {
          id: 'translateBook',
          label: this.$t('m.translateBook'),
          onClick: () => { this.runBookTask(book, 'translate') }
        },
        {
          id: 'pauseTask',
          label: this.$t('m.pauseTask'),
          onClick: () => { this.pauseBookTask(book.id) }
        },
        {
          id: 'resumeTask',
          label: this.$t('m.resumeTask'),
          onClick: () => { this.resumeBookTask(book.id) }
        },
        {
          id: 'abortTask',
          label: this.$t('m.abortTask'),
          onClick: () => { this.abortBookTask(book.id) }
        },
        {
          id: 'upscaleBook',
          label: this.$t('m.upscaleBook'),
          onClick: () => { this.runBookTask(book, 'upscale') }
        },
        {
          id: 'deleteBookBak',
          label: this.$t('c.deleteBookBak'),
          onClick: () => { this.deleteBookBakFiles(book) }
        },
        {
          id: 'restoreBookBak',
          label: this.$t('c.restoreBookBak'),
          onClick: () => { this.restoreBookBakFiles(book) }
        },
        {
          id: 'colorizeBook',
          label: this.$t('m.colorizeBook'),
          onClick: () => { this.runBookTask(book, 'colorize') }
        },
      ].map(item => {
        // ★ 2026-12:这本书已有任务在跑时,把「再启动一个任务」的项标成禁用,
        //   让用户一眼看出为什么点不动(以前是能点,点了才发现被拦 —— 现在直接置灰)。
        const taskRunning = !!(this.bookTasks && this.bookTasks[book.id])
        const STARTERS = ['translateBook', 'upscaleBook', 'colorizeBook']
        if (taskRunning && STARTERS.includes(item.id)) {
          return { ...item, disabled: true, label: item.label + ' · ' + this.$t('m.taskBusyShort') }
        }
        return item
      }).filter(item => {
        // ★只读账户:写操作一律不显示(点了服务端也会 403,不如不给看)。
        //   放在最前面,才能连 pause/resume/abort 这些「按任务状态判断」的项一起挡掉。
        if (this.viewerRole && viewerWriteIds.has(item.id)) return false
        const taskRunning = !!(this.bookTasks && this.bookTasks[book.id])
        if (item.id === 'pauseTask') return taskRunning && !this.isBookTaskPaused(book.id)
        if (item.id === 'resumeTask') return taskRunning && this.isBookTaskPaused(book.id)
        if (item.id === 'abortTask') return taskRunning
        return isContextMenuItemEnabled(this.setting, 'cover', item.id)
      })
      // 全部项都被取消勾选时不弹出空白菜单
      if (items.length === 0) return
      // 顺序按设置里的「右键菜单」完整顺序(拖动排序后立即生效)
      this.$contextmenu({ x: e.x, y: e.y, items: sortContextMenuItems(this.setting, 'cover', items) })
    },

    // ---------- UI 模式适配(自动/手机/平板/电脑) ----------
    applyUiMode () {
      const mobile = this.isMobile
      const tablet = this.isTablet
      document.body.classList.toggle('emm-mobile', mobile)
      document.body.classList.toggle('emm-phone', mobile && !tablet)
      document.body.classList.toggle('emm-tablet', mobile && tablet)
    },
    onResize () {
      // 窗口宽度进响应式系统:isMobile/isTablet 依赖它,缩放后 auto 模式才能正确翻转手机/桌面布局
      this.windowW = window.innerWidth
      this.applyUiMode()
      // 窗口大小变了,搜索框宽度也会变 → 下拉弹层要跟着变
      this.scheduleSyncSearchPopperWidth()
      // 一行能放几张变了:拉宽后原来的卡片可能连一屏都铺不满(没有滚动条也滚不动)→ 补满
      clearTimeout(this.resizeFillTimer)
      this.resizeFillTimer = setTimeout(() => this.ensureRenderFilled(), 180)
    },
    switchUiMode () {
      // 循环:自动 → 手机 → 平板 → 电脑 → 自动
      const order = ['auto', 'phone', 'tablet', 'desktop']
      this.uiMode = order[(order.indexOf(this.uiMode) + 1) % order.length]
      localStorage.setItem('emmUiMode', this.uiMode)
      this.applyUiMode()
      this.printMessage('info', `${this.$t('m.switchUiMode')}: ${this.$t(this.uiModeLabelKey)}`)
    },
    // ---------- 工具栏上下文按钮 ----------
    // 本地模式:打开漫画库文件夹
    openLibraryFolder () {
      ipcRenderer.invoke('open-library-folder')
    },

    handleMoveFile (book) {
      this.moveFileTargetBook = book
      this.moveFileTargetFolder = null
      this.moveFileDialogVisible = true
    },
    async confirmMoveFile () {
      if (!this.moveFileTargetBook || !this.moveFileTargetFolder) {
        this.printMessage('error', this.$t('c.moveError'))
        return
      }
      try {
        const newFilePath = await ipcRenderer.invoke(
          'move-local-book',
          this.moveFileTargetBook.filepath,
          _.cloneDeep(this.moveFileTargetFolder),
          this.moveFileTargetBook.id
        )
        if (newFilePath && newFilePath.error === 'task-busy') {
          // 任务在跑:主进程拒绝了移动,把它的话原样转给用户(里面写了怎么办)
          this.printMessage('warning', newFilePath.message || this.$t('m.moveBlockedByTask'))
        } else if (newFilePath) {
          this.moveFileTargetBook.filepath = newFilePath
          await this.saveBook(this.moveFileTargetBook)
        }
      } catch (e) {
        console.error(e)
      }
      this.moveFileDialogVisible = false
      this.moveFileTargetBook = null
      this.moveFileTargetFolder = null
    },

    // collection view function
    async loadCollectionList (bookList = null) {
      // ★陈旧回调防护:切库会 +1 _libLoadSeq。聚合条目 / syncShelfAfterCollectionAggregate
      //   会把传进来的(旧库)数组重排进 displayBookList —— 一旦放行,数量就是旧库的。
      const seq = this._libLoadSeq
      const token = this.libraryToken()
      if (!bookList) bookList = this.bookList
      let list = null
      try { list = await ipcRenderer.invoke('load-collection-list') } catch (e) { list = null }
      if (seq !== this._libLoadSeq || token !== this.libraryToken()) return
      this.collectionList = Array.isArray(list) ? list : []
      this.applyCollectionAggregates(bookList)
      // 聚合条目是异步补进来的,补完必须让书架与新数据对齐(见下面那个方法)
      this.syncShelfAfterCollectionAggregate(bookList)
    },
    // 把内存里的 collectionList(磁盘原件)套到当前 bookList 上:
    //   · 成员书打 collectionHide(从书架上收进合集卡里)
    //   · 生成 isCollection 聚合条目(评分/阅读数/页数等按**可见成员**算)
    // 初始加载(loadBookList 的 $nextTick)与扫描批次刷新(queueScanBatchLoad)都走这里。
    // 幂等:对同一份 bookList 重复调用不会攒出重复合集卡(先摘旧条目再重建)。
    applyCollectionAggregates (bookList) {
      // ⚠ 增删必须**就地**做:无筛选时 applyEhFilter 原样返回,displayBookList 与
      //    bookList 是同一个数组引用 —— 用 filter 重建一份会让两边彻底分家,
      //   书架这边永远看不到合集卡(本轮要修的核心 bug 之一)。
      for (let i = bookList.length - 1; i >= 0; i--) {
        const book = bookList[i]
        if (book && book.isCollection) {
          bookList.splice(i, 1)        // 撤掉上一次的聚合条目,下面按现状重建
        } else if (book) {
          book.collectionHide = false  // 成员隐藏标记一并复位:上次的合集可能已删/已改
        }
      }
      // 创建查找映射表，避免重复遍历。
      // ★ 必须同时登记 hash 与 id,并且**跳过空键**:
      //   在线书没有 hash,以前 flatMap 会往 Map 里塞 [undefined, book],
      //   后一本覆盖前一本 —— 所有在线成员都指向同一本书(或直接查不到)。
      const bookMap = new Map()
      for (const book of bookList) {
        if (!book) continue
        for (const k of collectionMemberKeys(book)) {
          if (!bookMap.has(k)) bookMap.set(k, book)
        }
      }

      _.forEach(this.collectionList, collection => {
        // ⚠ 老数据 / 被外部写坏的合集可能没有 list 字段:直接 .map 会抛错,
        //   而调用方那个 catch 是「后台任务失败不打扰」的静默 catch —— 一崩就等于
        //   所有合集的聚合条目都生成不出来,「仅合集」视图整片空白。
        const memberKeys = Array.isArray(collection.list) ? collection.list : []
        // 同一本书可能同时以 hash 和 id 两种键留在 list 里(老数据):按书去重,
        // 否则阅读数/页数被双算,ids 也重复。
        // ★ 在线成员可能不在当前 bookList 里(切到本地库 / 刷新后在线列表没了),
        //   这时用合集自己存的 _online 快照把它补回来 —— 否则合集卡上的成员数、封面、
        //   页数全按 0 算,点开也是空的(用户说的「融合不好」的核心表现之一)。
        const onlineSnap = (collection._online && typeof collection._online === 'object') ? collection._online : {}
        const collectBook = _.uniqBy(_.compact(_.flatten(memberKeys.map(hash_id => {
          const k = String(hash_id == null ? '' : hash_id)
          if (!k) return null
          return bookMap.get(k) || onlineSnap[k] || null
        }))), book => collectionMemberKey(book))
        // ★ 不再就地重写 collection.list。后端 collectionList 是全局一份、不按库隔离,
        //   多库/书被移走时按当前库找不到的成员会被从 list 里删掉,而保存是整份写盘 ——
        //   截断一次,成员就永久丢失(用户反馈「合集里的书莫名其妙少了」)。
        //   磁盘原件留在 collection.list 里只作保存用;展示/抽屉/统计一律用可见成员。
        // 本地书:收进合集卡(书架上不再单独占一格)—— 这是合集的本意。
        // ★在线书例外:它们不在本地书架上,collectionHide 只会把它们从**在线列表**里藏掉;
        //   而在线列表是站点分页结果,少一张卡就少一本书,用户会以为站点丢了内容。
        //   在线成员照常显示在列表里,同时也能在合集卡里被看到(用户要求两边一致)。
        collectBook.forEach(book => { if (!book.online) book.collectionHide = true })
        // 当前库一本成员都没有:不出聚合卡(出了也是一张空白角标的空卡)
        if (_.isEmpty(collectBook)) return
        // 以下聚合字段全部按「可见成员」算,并对空集合/缺字段兜底:
        // _.last([]) 是 undefined,直接写进卡片就是空白角标(用户截图里的空小方块)。
        const date = _.last(_.compact(_.sortBy(collectBook.map(book => book.date)))) || ''
        const posted = _.last(_.compact(_.sortBy(collectBook.map(book => book.posted)))) || ''
        const mtime = _.last(_.compact(_.sortBy(collectBook.map(book => book.mtime)))) || ''
        // 评分 = 只统计**真的评过分**的成员(rating>0)的均值,与详情页
        // collectionAvgRating 同一口径(以前取最大值,卡片和详情页两个数对不上)。
        const rated = collectBook.filter(book => Number(book.rating) > 0)
        const rating = rated.length
          ? Math.round(rated.reduce((sum, book) => sum + Number(book.rating), 0) / rated.length * 10) / 10
          : 0
        const mark = _.some(collectBook, 'mark')
        const pageDiff = _.some(collectBook, 'pageDiff') ? true : undefined
        // 阅读次数 / 页数 = 成员**合计**。卡片与详情页都直接读这两个字段,
        // 所以口径只在这里定义一次(详情页 collectionTotalReads 也是求和)。
        const readCount = _.sum(collectBook.map(book => Number(book.readCount) || 0))
        const pageCount = _.sum(collectBook.map(book => Number(book.pageCount) || 0))
        const tags = _.mergeWith({}, ...collectBook.map(book => book.tags), (obj, src) => {
          if (_.isArray(obj) && _.isArray(src)) {
            return [...new Set(obj.concat(src))]
          } else {
            return src
          }
        })
        const ids = collectBook.map(book => book.id)
        const title_jpn = collectBook.map(book => book.title+book.title_jpn).join(',')
        const filepath = collectBook.map(book => book.filepath).join(',')
        const category = [...new Set(collectBook.map(book => book.category))].join(',')
        const status = [...new Set(collectBook.map(book => book.status))].join(',')
        // 合集封面:手动指定过(collection.cover = 成员的 hash/id)就优先用它;
        // 没指定 / 指定那本恰好没封面时,退回「第一本有封面的」。
        // 以前死取第一本 —— 第一本没封面时整张合集卡就是空白(用户截图里的「合集没有封面」)。
        const coverKey = collection.cover || ''
        const pickedCover = coverKey
          ? collectBook.find(b => b && collectionMemberKeys(b).includes(String(coverKey)) && b.coverPath)
          : null
        const coverBook = pickedCover || collectBook.find(b => b && b.coverPath) || null
        bookList.push({
          title: collection.title,
          id: collection.id,
          // 合集自身被「隐藏漫画」标记过(collection.hidden)→ 聚合条目跟着隐藏。
          // 成员们同时也都带 hiddenBook,「隐藏」视图里才能把它整体捞回来。
          hiddenBook: !!collection.hidden,
          coverPath: (coverBook || {}).coverPath || '',
          // 卡片/详情页用它判断「封面来自哪一本」,手动指定过才非空
          coverKey,
          date, posted, rating, mtime, mark, tags, title_jpn, category, status, pageDiff, readCount, pageCount,
          // 卡片查成员用的键:统一走 collectionMemberKey(本地=hash,在线=id)。
          // 以前这里写的是 book.hash —— 在线成员全是 undefined,卡片自然一个都解析不出来。
          list: collectBook.map(book => collectionMemberKey(book)),
          filepath,
          isCollection: true,
          // 合集大小(角标上的 n)= **可见成员数**:以前取磁盘 list 长度,
          // 成员被移走时角标还显示老数字,点开却是空的。
          chapterCount: collectBook.length,
          ids,
          // 卡片查成员用的**实时成员数组**:元素就是上面 bookMap 里那些书的引用,
          // 成员重新生成封面/改元数据后卡片立刻能看到(每次聚合都会重建,不会陈旧)。
          // ★ 为什么挂数组而不是让卡片自己按 ids 扫 bookList:一屏几十张合集卡
          //   × 上万个成员 = 每次渲染千万级 find,滚动/重排时主线程被拖死。
          //   BookCardCollection 优先用它,拿不到才回退扫描(老数据兼容)。
          _members: collectBook,
          // 成员「全部可能键」的并集(含 id):在线成员没有 hash 时,卡片靠它去匹配
          _memberKeys: [...new Set(collectBook.flatMap(b => collectionMemberKeys(b)))],
          // 在线成员快照透传一份:详情页 / 抽屉在在线列表已经消失时还能渲染成员卡
          _online: (collection._online && typeof collection._online === 'object') ? collection._online : {},
        })
      })
    },
    // 聚合条目补完之后,让书架(chunkDisplayBookList)与新数据对齐。
    // ★ 为什么必须做:聚合条目是**异步**补进 bookList 的 —— loadBookList 在 $nextTick 里
    //   才调 loadCollectionList,而 bookList 的 watch 那次排序早就跑完了,算
    //   chunkDisplayBookList 时 bookList 里还没有 isCollection 条目。补完不重算,
    //   合集卡永远不出现,而成员的 collectionHide 已经生效 → 书架上的卡凭空少一截
    //   (实测:4 本书 + 1 个两人合集 → DOM 只剩 2 张卡,要手动重排才恢复)。
    //   重启后时好时坏,就是这个先后顺序的抖动。
    syncShelfAfterCollectionAggregate (bookList) {
      // ★ 搜索生效时,对齐的基准只能是「搜索结果」这一份 —— 拿整库对齐会把搜索退掉
      //   (加合集 / 删合集 / 扫描批次刷新都会走到这里)。
      const base = this.searchResultList(bookList)
      if (this.sortValue === 'shuffle') {
        // shuffle 的 displayBookList 是洗牌副本:整表重洗一遍,用户会看到顺序乱跳。
        // 增量对齐:① 上一轮的聚合条目按 id 找到本轮的新对象**原位替换**
        //   (合集卡不跳位置,数据却是最新的);② bookList 里没有对应对象的过期条目直接丢掉;
        //   ③ 真正新进来的合集条目按现有顺序追加到末尾。最后 keepPage 重算当前页,不回顶。
        //   ⚠ 用 Map 按 id 找新对象:库里上万本书时不能用 find 逐个捞(O(n²))。
        const freshById = new Map()
        for (const book of base) {
          if (book && book.isCollection) freshById.set(book.id, book)
        }
        const current = new Set(base)
        const rebuilt = []
        for (const book of this.displayBookList) {
          if (current.has(book)) {
            rebuilt.push(book)
          } else if (book && book.isCollection) {
            const fresh = freshById.get(book.id)
            if (fresh) rebuilt.push(fresh)
          }
        }
        const shown = new Set(rebuilt)
        const added = base.filter(book => !shown.has(book))
        this.displayBookList = rebuilt.concat(added)
        this.chunkList(true)
        return
      }
      // 其余排序:按完整 bookList 重排一次。合集条目带着 date/rating 等聚合字段,
      // 会插在它该在的位置;各分支末尾的 chunkList(true) 保证不回顶、不跳页。
      // 「仅合集」视图的行为不变(以前就是在这里重排的)。
      this.handleSortChange(this.sortValue, base)
    },
    // 一个 frame 里两个分支都可能不渲染(例如已收进合集的普通书 collectionHide=true),
    // 但 v-for 已经占了位 → 书架出现空白卡片位。把条件提到 frame 上,不渲染就不占位。
    shouldRenderCard (book) {
      if (!book) return false
      // 合集也认 hiddenBook:详情页的「隐藏漫画」会给整组合集打上隐藏标记
      // (成员各自 hiddenBook + 合集记录 hidden),之后只有在「隐藏」视图里才看得到它。
      if (book.isCollection) return !book.folderHide && (this.sortValue === 'hidden' || !book.hiddenBook)
      return !book.collectionHide && (this.sortValue === 'hidden' || !book.hiddenBook) && !book.folderHide
    },
    openCollection (collection) {
      if (!collection) return
      // 打开本地合集 = 退出「绅士漫画合集」模式(那边的增删按钮要回来)
      this.seriesDrawerMode = false
      // 绅士漫画那边的加载态可能还挂着(用户中途去点了本地合集),必须一起清掉
      this.collectionDrawerLoading = false
      this.drawerVisibleCollection = true
      this.recordPanelOpen('collection')
      // 老数据 / 被外部写坏的合集可能没有 list 字段:直接 .map 会抛错,
      // 与 loadCollectionList 里的防御口径保持一致(那边也是 (collection.list || []))
      const memberKeys = Array.isArray(collection.list) ? collection.list : []
      // ★ 用 collectionMemberKeys 而不是手写 id/hash 比较:在线成员只有 id、本地只有 hash,
      //   合并成一组键再比,两种都能命中(以前在线成员一个都解析不出来)。
      this.openCollectionBookList = _.compact(_.flatten(memberKeys.map(hash_id => {
        return _.filter(this.bookList, book => collectionMemberKeys(book).includes(String(hash_id)))
      })))
      this.openCollectionTitle = collection.title
      this.openCollectionId = collection.id
      // 底部抽屉的副本:浅拷贝数组即可 —— 排序/拖拽只调顺序,不改书对象本身
      this.collectionDrawerList = [...this.openCollectionBookList]
      // ★ 打开就按「上次设定的排序」显示:以前要手动点一下排序按钮才生效,
      //   没点之前看到的是 collection.list 里存的老顺序(用户反馈的第 4.1 条)。
      //   只重排内存、不写盘 —— 恢复显示不等于用户改动了顺序。
      this.sortCollectionDrawerList()
      this.openCollectionBookList = [...this.collectionDrawerList]
      this.$refs.EditViewRef.selectCollection = collection.id
    },
    // 合集详情:直接复用普通漫画那套 fullscreen 详情界面(BookDetailDialog 里有 isCollection 分支),
    // 不再维护一个只给合集用的专用弹窗。合集不写阅读历史(第二参 false)。
    openCollectionDetail (collection) {
      if (!collection) return
      this.$refs.BookDetailDialogRef.openBookDetail(collection, false)
    },
    // ---------- 添加漫画到合集(抽屉 / 合集详情共用同一个选择弹窗) ----------
    openCollectionMemberPicker (collectionId) {
      if (!collectionId) return
      this.collectionPickerId = collectionId
      this.collectionPickerVisible = true
    },
    async confirmCollectionMembers (keys) {
      const id = this.collectionPickerId
      if (!id || !Array.isArray(keys) || !keys.length) return
      await this.addCollectionMembers(id, keys)
    },
    // 把选中的书加进合集:写盘 → 成员打 collectionHide → **就地**更新聚合条目
    // (不整库重载,详情页 / 侧栏手里的引用不会过期)。
    async addCollectionMembers (collectionId, keys) {
      const rec = this.findCollectionRecord(collectionId)
      if (!rec) return
      const list = Array.isArray(rec.list) ? rec.list.slice() : []
      const exist = new Set(list.map(String))
      const addedKeys = keys.map(String).filter(k => k && !exist.has(k))
      if (!addedKeys.length) return
      rec.list = list.concat(addedKeys)
      await this.persistCollectionList()

      // ★ 在线成员也要能加进来:它们没有 hash,键是 id(wnacg:xxx)。
      //   以前只查 bookList —— 而 bookletList 里是在线书也行(applyOnlineList 会把它们放进去),
      //   但下面 agg.list 用的是 b.hash,在线成员一律变成 undefined。
      const added = _.compact(addedKeys.map(k => this.bookList.find(b => b && !b.isCollection &&
        collectionMemberKeys(b).includes(String(k)))))
      // 在线书不该被「收进合集卡」隐藏掉 —— 它们不在本地书架上,
      // collectionHide 对我们没意义,而且会让在线列表少一张卡(用户会以为书没了)。
      added.forEach(b => { if (!b.online) b.collectionHide = true })

      // ★ 在线成员存一份精简快照:切到本地库 / 刷新后在线列表没了,
      //   合集就靠它还原成员卡(否则合集变成空壳,用户以为「加进去的书丢了」)。
      if (added.some(b => b && b.online)) {
        if (!rec._online || typeof rec._online !== 'object') rec._online = {}
        for (const b of added) {
          if (!b || !b.online) continue
          const k = collectionMemberKey(b)
          if (!k) continue
          rec._online[k] = {
            id: b.id, online: true, url: b.url, type: b.type || 'online',
            title: b.title || '', title_jpn: b.title_jpn || '', title_cn: b.title_cn || '',
            category: b.category || '', coverPath: b.coverPath || '',
            pageCount: b.pageCount || null, filecount: b.filecount || null,
            site: b.site || '', posted: b.posted || '', status: b.status || 'tagged',
            filepath: b.filepath || b.url || '',
            rating: Number(b.rating) || 0, mark: !!b.mark, readCount: Number(b.readCount) || 0,
            tags: (b.tags && typeof b.tags === 'object') ? b.tags : {},
          }
        }
      }

      const agg = (this.bookList || []).find(b => b && b.isCollection && b.id === collectionId)
      if (agg) {
        const members = _.uniqBy([...(Array.isArray(agg._members) ? agg._members : []), ...added], b => b && collectionMemberKey(b))
        agg._members = members
        agg.list = members.map(b => collectionMemberKey(b))
        agg.ids = members.map(b => b.id)
        agg._memberKeys = [...new Set(members.flatMap(b => collectionMemberKeys(b)))]
        agg.chapterCount = members.length
        agg.pageCount = _.sumBy(members, b => Number(b && b.pageCount) || 0)
        agg.readCount = _.sumBy(members, b => Number(b && b.readCount) || 0)
        const rated = members.filter(b => b && Number(b.rating) > 0)
        agg.rating = rated.length
          ? Math.round(rated.reduce((sum, b) => sum + Number(b.rating), 0) / rated.length * 10) / 10
          : 0
        agg.mark = members.some(b => b && b.mark)
        if (!agg.coverPath) {
          const cb = members.find(b => b && b.coverPath)
          agg.coverPath = (cb && cb.coverPath) || ''
        }
        agg.tags = _.mergeWith({}, ...members.map(b => (b && b.tags) || {}), (obj, src) => {
          if (_.isArray(obj) && _.isArray(src)) return [...new Set(obj.concat(src))]
          return src
        })
      }

      // ★ 聚合条目不存在时(新建合集刚加第一批成员 / 切库后还没聚合)就地补建一张。
      //   以前只在「已有 agg」时更新:新建合集加完成员,卡片要等下次整库刷新才出现,
      //   这期间点「查看合集」是空的(用户说的「加了看不见」)。
      if (!agg) {
        const membersNow = _.uniqBy(added, b => b && collectionMemberKey(b))
        if (membersNow.length) {
          const ratedNow = membersNow.filter(b => b && Number(b.rating) > 0)
          const coverBookNow = membersNow.find(b => b && b.coverPath) || null
          this.bookList.push({
            title: rec.title,
            id: collectionId,
            hiddenBook: !!rec.hidden,
            coverPath: (coverBookNow && coverBookNow.coverPath) || '',
            coverKey: rec.cover || '',
            date: '', posted: '', mtime: '',
            rating: ratedNow.length
              ? Math.round(ratedNow.reduce((s, b) => s + Number(b.rating), 0) / ratedNow.length * 10) / 10
              : 0,
            mark: membersNow.some(b => b && b.mark),
            tags: _.mergeWith({}, ...membersNow.map(b => (b && b.tags) || {}), (obj, src) => {
              if (_.isArray(obj) && _.isArray(src)) return [...new Set(obj.concat(src))]
              return src
            }),
            title_jpn: membersNow.map(b => (b.title || '') + (b.title_jpn || '')).join(','),
            category: [...new Set(membersNow.map(b => b && b.category).filter(Boolean))].join(','),
            status: [...new Set(membersNow.map(b => b && b.status).filter(Boolean))].join(','),
            pageCount: _.sumBy(membersNow, b => Number(b && b.pageCount) || 0),
            readCount: _.sumBy(membersNow, b => Number(b && b.readCount) || 0),
            list: membersNow.map(b => collectionMemberKey(b)),
            ids: membersNow.map(b => b.id),
            _memberKeys: [...new Set(membersNow.flatMap(b => collectionMemberKeys(b)))],
            filepath: membersNow.map(b => b && b.filepath).filter(Boolean).join(','),
            isCollection: true,
            chapterCount: membersNow.length,
            _members: membersNow,
          })
          this.syncShelfAfterCollectionAggregate(this.bookList)
        }
      }

      // 抽屉正开着这个合集:成员列表立即补上(按记录重算,顺序照旧走抽屉的排序设置)
      if (this.openCollectionId === collectionId) {
        const memberKeys = Array.isArray(rec.list) ? rec.list : []
        this.openCollectionBookList = _.compact(_.flatten(memberKeys.map(k => {
          return _.filter(this.bookList, b => b && !b.isCollection && collectionMemberKeys(b).includes(String(k)))
        })))
        this.collectionDrawerList = [...this.openCollectionBookList]
        this.sortCollectionDrawerList()
        this.openCollectionBookList = [...this.collectionDrawerList]
      }
      // 新成员已经 collectionHide:分页/当前页跟着重算一次
      this.syncShelfAfterCollectionAggregate(this.bookList)
      this.printMessage('success', this.$t('c.collectionMembersAdded', { n: added.length }))
    },
    // 合集详情里的「删除合集 / 删除文件」:
    //   withFiles=false → 只把合集从 collectionList 摘掉,成员书全部留在库里;
    //   withFiles=true  → 先把成员文件逐个移入回收站,再摘掉合集。
    // 两件事都做完才刷新,避免「书删了、合集还在」这种中间态。
    async deleteCollectionFromDetail ({ collection, withFiles } = {}) {
      const c = collection || this.bookDetail
      if (!c || !c.id) return
      const keys = Array.isArray(c.ids) && c.ids.length ? c.ids : (Array.isArray(c.list) ? c.list : [])
      const members = _.compact(keys.map(k => this.bookList.find(b => b && (b.id === k || b.hash === k))))
      if (withFiles) {
        let ok = 0
        for (const b of members) {
          if (!b || !b.filepath) continue
          try {
            const r = await ipcRenderer.invoke('delete-local-book', b.filepath)
            if (r && r.ok) ok += 1
          } catch (e) { /* 单本失败不影响其余,最后按成功数提示 */ }
        }
        this.printMessage('success', this.$t('c.movedToTrash', { name: this.$t('c.collection') + ' ×' + members.length + '（成功 ' + ok + '/' + members.length + '）' }))
      }
      this.collectionList = _.filter(this.collectionList, x => x && x.id !== c.id)
      try {
        await ipcRenderer.invoke('save-collection-list', _.cloneDeep(this.collectionList))
      } catch (e) { /* 写盘失败不影响界面,下次保存会再写 */ }
      if (this.$refs.BookDetailDialogRef) this.$refs.BookDetailDialogRef.dialogVisibleBookDetail = false
      // 侧边详情正显示着这个合集时一起收起,否则会留一个「已经不存在」的合集在右栏
      if (this.detailPanelVisible && this.bookDetail && this.bookDetail.id === c.id) this.detailPanelVisible = false
      // 重读书库:成员上的 collectionHide 会跟着复位,合集聚合条目也会重建
      // (loadBookList 自己会在 $nextTick 里调 loadCollectionList,这里不要再调一次,否则聚合条目会重复入队)
      this.loadBookList(false)
    },
    // ================= 合集详情的内联编辑 =================
    // 合集不是一个 DB 里的「书」:名称/成员/封面在 collectionList 那条记录上,
    // 标签则落在每个成员身上。四个动作各写各的地方,但都遵循同一条纪律:
    //   · 先改内存里的 collectionList 并写盘(写失败不影响界面)
    //   · 再把**当前打开的那个聚合条目**就地改掉,让详情页立刻反映
    //     (绝不整库重载 —— 重载会重建聚合对象,详情页手里的引用就过期了)
    persistCollectionList () {
      return ipcRenderer.invoke('save-collection-list', _.cloneDeep(this.collectionList))
        .catch(() => { /* 写盘失败不阻塞界面,下次保存会再写 */ })
    },
    findCollectionRecord (id) {
      return (this.collectionList || []).find(x => x && x.id === id) || null
    },
    // 合集改名
    async collectionRename ({ collection, title } = {}) {
      if (!collection || !collection.id || !title) return
      const rec = this.findCollectionRecord(collection.id)
      if (rec) rec.title = title
      await this.persistCollectionList()
      // 就地同步聚合条目(书架卡片标题) + 抽屉标题
      collection.title = title
      const agg = this.bookList.find(b => b && b.isCollection && b.id === collection.id)
      if (agg) agg.title = title
      if (this.openCollectionId === collection.id) this.openCollectionTitle = title
      this.printMessage('success', this.$t('c.collectionRenamed'))
    },
    // 合集标签:差量下发到**全部成员**
    // 删掉的标签 → 每个成员都删掉;新增的 → 每个成员都加上(已有的不重复加)
    async collectionTagsChange ({ collection, add, remove } = {}) {
      const members = (collection && Array.isArray(collection._members)) ? collection._members.slice() : []
      if (!members.length) return
      let changed = 0
      for (const m of members) {
        if (!m || m.online) continue
        const tags = m.tags || (m.tags = {})
        let dirty = false
        for (const cat in (remove || {})) {
          const list = Array.isArray(tags[cat]) ? tags[cat] : null
          if (!list) continue
          const keep = list.filter(tg => !remove[cat].includes(tg))
          if (keep.length === list.length) continue
          dirty = true
          if (keep.length) tags[cat] = keep
          else delete tags[cat]
        }
        for (const cat in (add || {})) {
          if (!Array.isArray(tags[cat])) tags[cat] = []
          for (const tg of add[cat]) {
            if (!tags[cat].includes(tg)) { tags[cat].push(tg); dirty = true }
          }
        }
        if (!dirty) continue
        try { await this.saveBook(m); changed += 1 } catch (e) { /* 单本失败不阻塞其余 */ }
      }
      if (changed) this.printMessage('success', this.$t('c.collectionTagApplied', { n: changed }))
    },
    // 合集成员(优先用聚合条目挂的实时数组,老数据退回 ids/list 去 bookList 里查)
    // ★在线书(绅士漫画 / EH 在线)也要能进合集:它们不在 bookList 里(那是本地库的书),
    //   只按 bookList 查会全部丢掉 —— 表现就是「合集里加了在线漫画,打开合集却看不见」。
    //   这里多找两处:① 当前在线列表 onlineItems ② 合集记录里缓存的成员快照(collection._online)。
    collectionMemberBooks (collection) {
      if (!collection) return []
      if (Array.isArray(collection._members) && collection._members.length) return collection._members
      const keys = Array.isArray(collection.ids) && collection.ids.length
        ? collection.ids
        : (Array.isArray(collection.list) ? collection.list : [])
      if (!keys.length) return []
      // 在线成员快照:加进合集时把书对象整份存下来,刷新后也能还原(在线列表不在时就靠它)
      const onlineCache = (collection._online && typeof collection._online === 'object') ? collection._online : {}
      const onlinePool = new Map()
      for (const b of (this.onlineItems || [])) {
        if (b && b.id) onlinePool.set(b.id, b)
      }
      for (const k of Object.keys(onlineCache)) {
        if (!onlinePool.has(k)) onlinePool.set(k, onlineCache[k])
      }
      const out = []
      for (const k of keys) {
        const local = this.bookList.find(b => b && (b.id === k || b.hash === k))
        if (local) { out.push(local); continue }
        const online = onlinePool.get(k) || onlineCache[k]
        if (online) out.push(online)
      }
      return out
    },
    // 合集「隐藏漫画」:整组一起藏 —— 每个成员 hiddenBook = true(书不会单独冒出来,
    // 它们本来就被 collectionHide 收在合集卡里),合集记录再打一个 collection.hidden,
    // 聚合条目同步 hiddenBook。之后只有「隐藏」视图能看到这张合集卡,取消隐藏也走同一个按钮。
    async collectionHiddenChange ({ collection, hidden } = {}) {
      if (!collection || !collection.id) return
      const value = !!hidden
      const rec = this.findCollectionRecord(collection.id)
      if (rec) rec.hidden = value
      await this.persistCollectionList()
      // 就地同步详情页手里的聚合条目(不整库重载,否则详情页引用会过期)
      collection.hidden = value
      collection.hiddenBook = value
      const agg = this.bookList.find(b => b && b.isCollection && b.id === collection.id)
      if (agg) agg.hiddenBook = value
      const members = this.collectionMemberBooks(collection)
      let changed = 0
      for (const m of members) {
        if (!m || m.online || !!m.hiddenBook === value) continue
        m.hiddenBook = value
        try { await this.saveBook(m); changed += 1 } catch (e) { /* 单本失败不阻塞其余 */ }
      }
      // 「隐藏」视图的 displayBookList 是按 hiddenBook 过滤出来的快照,改完必须重算,
      // 否则刚取消隐藏的合集还赖在列表里(shouldRenderCard 在那个视图下不看 hiddenBook)。
      if (this.sortValue === 'hidden') this.handleSortChange('hidden')
      this.printMessage('success', value
        ? this.$t('c.collectionHidden', { n: members.length })
        : this.$t('c.collectionShown', { n: members.length }))
    },
    // 合集「获取元数据」:把成员交给搜索弹窗那套批量抓取(逐本按 URL / 文件名匹配,
    // 与工具栏「批量元数据」同一个实现,只是范围换成这组合集成员)
    async getCollectionMetadata ({ collection } = {}) {
      if (this.buttonGetMetadatasLoading) return
      const members = this.collectionMemberBooks(collection)
      if (!members.length) return
      this.buttonGetMetadatasLoading = true
      try {
        await this.$refs.SearchDialogRef.getBooksMetadata(members, this.setting.requireGap || 10000)
      } catch (e) {
        console.error('[collection] 获取元数据失败:', e)
        this.printMessage('error', String((e && e.message) || e))
      } finally {
        this.buttonGetMetadatasLoading = false
      }
    },
    // 把一本成员移出合集(deleteFile=true 时顺带把文件移入回收站)
    async collectionRemoveMember ({ collection, member, deleteFile } = {}) {
      if (!collection || !collection.id || !member) return
      const hash = member.hash
      const id = member.id
      // ★ 事件里带过来的可能是原始对象,而 bookList / _members 里是响应式代理
      //   (代理与原对象互不 ===)。先按 id/hash 找回书库里**那一本**,后面改标记才生效。
      const book = this.bookList.find(b => b && !b.isCollection &&
        (b === member || (id != null && b.id === id) || (hash != null && b.hash === hash))) || member
      const rec = this.findCollectionRecord(collection.id)
      // ★ 从 list 里摘掉**这本书的所有可能键**(hash / id):在线成员只有 id,
      //   以前只比 hash && id 的原始值,键是字符串化存的就漏删,成员永远移不出去。
      const bookKeys = collectionMemberKeys(book)
      const oldKeys = collectionMemberKeys(member)
      const dropKeys = new Set([...bookKeys, ...oldKeys].map(String))
      if (rec && Array.isArray(rec.list)) {
        rec.list = rec.list.filter(k => !dropKeys.has(String(k)))
        await this.persistCollectionList()
      }
      if (deleteFile && book.filepath) {
        try { await ipcRenderer.invoke('delete-local-book', book.filepath) } catch (e) { /* 忽略单本失败 */ }
      }
      // 就地更新聚合条目:数组是响应式的,详情页的成员网格会立刻少一格
      const arr = Array.isArray(collection._members) ? collection._members : null
      if (arr) {
        const i = arr.findIndex(x => x === book || (x && ((id != null && x.id === id) || (hash != null && x.hash === hash))))
        if (i >= 0) arr.splice(i, 1)
      }
      if (Array.isArray(collection.ids)) collection.ids = collection.ids.filter(x => x !== id)
      if (Array.isArray(collection.list)) collection.list = collection.list.filter(x => !dropKeys.has(String(x)))
      // 在线成员快照也要清掉,否则刷新后它又从 _online 里"复活"
      if (collection._online && typeof collection._online === 'object') {
        for (const k of dropKeys) { if (collection._online[k]) delete collection._online[k] }
      }
      collection.chapterCount = Math.max(0, Number(collection.chapterCount || 0) - 1)
      // 被移出的书要回到书架(聚合时被打上了 collectionHide)
      book.collectionHide = false
      // 最后一本也走了:合集只剩个空壳,直接从书架摘掉并关掉详情
      // (聚合时「成员为空就不出卡」,这里不主动摘会留一张点开是空的卡)
      if (!collection.chapterCount) {
        const i = this.bookList.indexOf(collection)
        if (i >= 0) this.bookList.splice(i, 1)
        if (this.$refs.BookDetailDialogRef) this.$refs.BookDetailDialogRef.dialogVisibleBookDetail = false
        if (this.drawerVisibleCollection) this.drawerVisibleCollection = false
      }
      if (deleteFile) {
        // ★ 文件已删:直接从内存里摘掉这本书,**不再整库重读**(用户要求别刷新)。
        //   数据库那边 delete-local-book 已经删了行,列表里去掉即可。
        this.bookList = this.bookList.filter(b => b && b !== book && !(id != null && b.id === id))
        this.displayBookList = (this.displayBookList || []).filter(b => b && b !== book && !(id != null && b.id === id))
        this.chunkDisplayBookList = (this.chunkDisplayBookList || []).filter(b => b && b !== book && !(id != null && b.id === id))
        // 详情页当前显示的就是这本书时,直接关掉弹窗(否则会停在一个已删除的书上)
        if (this.$refs.BookDetailDialogRef && this.$refs.BookDetailDialogRef.bookDetail &&
            this.$refs.BookDetailDialogRef.bookDetail.id === id) {
          this.$refs.BookDetailDialogRef.dialogVisibleBookDetail = false
        }
        this.syncShelfAfterCollectionAggregate(this.bookList)
        this.$nextTick(() => { if (typeof this.ensureRenderFilled === 'function') this.ensureRenderFilled() })
      } else {
        this.syncShelfAfterCollectionAggregate(this.bookList)
      }
      this.printMessage('success', deleteFile ? this.$t('c.collectionMemberDeleted') : this.$t('c.collectionMemberRemoved'))
    },
    // 手动指定合集封面(记成员的 hash/id,聚合时优先取它)
    async collectionSetCover ({ collection, member } = {}) {
      if (!collection || !collection.id || !member) return
      const key = collectionMemberKey(member)
      const rec = this.findCollectionRecord(collection.id)
      if (rec) rec.cover = key
      await this.persistCollectionList()
      collection.coverKey = key
      if (member.coverPath) collection.coverPath = member.coverPath
      this.printMessage('success', this.$t('c.collectionCoverSet'))
    },
    // 合集详情里的「编辑合集」:关掉详情 → 在管理面板里选中这个合集并停在合集分区。
    // 与抽屉里的「编辑」走同一条入口(selectCollection 由 EditView 暴露)。
    editCollectionFromDetail (collection) {
      const c = collection || this.bookDetail
      if (this.$refs.BookDetailDialogRef) this.$refs.BookDetailDialogRef.dialogVisibleBookDetail = false
      if (c && c.id) this.$refs.EditViewRef.selectCollection = c.id
      this.$refs.EditViewRef.enterManageView('collection')
    },
    // 合集卡右键「编辑合集」:先把这个合集选进管理界面,再进去 ——
    // 不然 enterManageView 会停在「上次选中的合集」上,用户点了 A 却编辑到 B。
    editCollectionFromCard (collection) {
      if (!collection || !collection.id) return
      const ref = this.$refs.EditViewRef
      if (!ref) return
      this.drawerVisibleCollection = false
      ref.selectCollection = collection.id
      if (typeof ref.handleSelectCollectionChange === 'function') ref.handleSelectCollectionChange(collection.id)
      ref.enterManageView('collection')
    },
    // 抽屉里的「编辑合集」:打开这个合集的详情界面并直接进编辑态 ——
    // 与合集详情里的「编辑合集」是同一套界面(用户要求),不再跳去管理面板。
    editCurrentCollection () {
      // 详情界面认的是「聚合后的合集条目」(带 isCollection / 成员列表 / 标签并集),
      // 不能把 collectionList 里那条原始记录传进去 —— 那样会被当成普通书渲染。
      const agg = (this.bookList || []).find(b => b && b.isCollection && b.id === this.openCollectionId)
      const collection = agg || this.findCollectionRecord(this.openCollectionId)
      if (!collection) return
      this.drawerVisibleCollection = false
      this.$refs.BookDetailDialogRef.openCollectionEdit(collection)
    },
    openBookDetailAfterRead () {
      // 「阅读完成后 → 打开详情」:先关阅读器,再打开这本书的详情
      const book = this.bookDetail
      if (this.$refs.InternalViewerRef) this.$refs.InternalViewerRef.drawerVisibleViewer = false
      setTimeout(() => { if (book) this.$refs.BookDetailDialogRef.openBookDetail(book) }, 360)
    },
    previewManga (book) {
      this.$refs.InternalViewerRef.showThumbnail = true
      this.$refs.InternalViewerRef.viewManga(book, '83%')
    },

    // bookDetailView
    jumpMangeDetail (step) {
      const activeBookList = this.drawerVisibleCollection ? this.openCollectionBookList : _.filter(this.displayBookList, book => this.isBook(book) && this.isVisibleBook(book))
      const indexNow = _.findIndex(activeBookList, {id: this.bookDetail.id})
      const indexNext = indexNow + step
      if (indexNext >= 0 && indexNext < activeBookList.length) {
        this.$refs.BookDetailDialogRef.openBookDetail(activeBookList[indexNext])
      } else {
        this.printMessage('info', this.$t('c.outOfRange'))
      }
    },
    jumpMangeDetailRandom () {
      const activeBookList = this.drawerVisibleCollection ? this.openCollectionBookList : _.filter(this.displayBookList, book => this.isBook(book) && this.isVisibleBook(book))
      this.$refs.BookDetailDialogRef.openBookDetail(_.sample(activeBookList))
    },
    // EH在线:点标签/类别要搜时,写进**原本的搜索栏**再搜(不再另开一个搜索框)
    onOnlineSearch (q) {
      this.searchString = String(q || '')
      this.searchBook(false)
    },
    // 「筛选」(JHenTai 那个筛选对话框)在列表上的就地过滤 —— 分类 / 语言 / 页数 / 最低评分。
    // 没设筛选时原样返回,所以选排序、搜索、翻页这些老路径一点都不受影响。
    applyEhFilter (list) {
      if (!Array.isArray(list) || !list.length) return list
      if (!ehFilterIsActive(this.ehFilter)) return list
      // ★ 合集条目不能拿自身去匹配分类:它的 category 是成员分类拼出来的串
      //   (如 "Doujinshi,Manga"),而 ehFilterMatch 在「有分类被关掉」时要求
      //   book.category 精确等于某个 enabled 分类 —— 拼接串永远不中。
      //   结果就是筛选一开:合集卡被过滤掉、成员书又因 collectionHide 被 shouldRenderCard 跳过,
      //   这批书在筛选视图里彻底不可达。改成按「成员里有没有一本满足全部筛选条件」判定:
      //   命中任意一本就保留合集卡,全不命中才隐藏(不能无条件保留,否则筛选里会出空壳合集卡)。
      //   语言/页数/最低评分/黑名单等条件一律沿用 ehFilterMatch,不做特殊处理。
      //   成员优先取聚合条目挂的 _members(实时书对象);老数据/异常时按 ids(优先)或 list(hash)
      //   回退到 this.bookList 查。Map 懒建且一次调用内复用:普通书架(没有合集条目)不付这份成本,
      //   也不会每张卡都线性扫全库。
      let memberMap = null
      const resolveMembers = (book) => {
        const own = Array.isArray(book._members) ? book._members : null
        if (own && own.length) return own
        const keys = Array.isArray(book.ids) && book.ids.length ? book.ids : (Array.isArray(book.list) ? book.list : [])
        if (!keys.length) return null
        if (!memberMap) {
          memberMap = new Map()
          for (const b of this.bookList) {
            if (!b || b.isCollection) continue
            if (b.hash) memberMap.set(b.hash, b)
            if (b.id) memberMap.set(b.id, b)
          }
        }
        return _.compact(keys.map(key => memberMap.get(key)))
      }
      // ★ 2026-11 防空:ehFilterMatch 会读 book.tags / pageCount / rating 等字段,
      //   被外部写坏的书(如 tags 是字符串)会让它抛错;以前这个异常冲出 filter 回调,
      //   整个列表计算炸掉 → 书架整块白屏。现在逐本兜住:单本判定失败就当成「不匹配」,
      //   其它书正常显示,并且只在控制台留一条警告。
      return list.filter(book => {
        try {
          if (!book || !book.isCollection) return ehFilterMatch(this.ehFilter, book)
          const members = resolveMembers(book)
          // 一个成员都解析不出来(老数据/外部写坏的条目):退回按条目自身判定,别无条件放行
          if (!members || !members.length) return ehFilterMatch(this.ehFilter, book)
          return members.some(member => ehFilterMatch(this.ehFilter, member))
        } catch (e) {
          console.warn('[filter] 跳过一本无法判定的书:', (book && (book.id || book.title)) || book, e)
          return false
        }
      })
    },
    // 筛选对话框点「确定」:存下来 → 就地过滤 → EH在线 时把条件也交给 EH 重新取一遍
    // 标签右键「加入黑名单」之后:ehFilter 是启动时的快照,必须重读 localStorage 再刷,
    // 否则新加的黑名单对当前列表/当前 EH 查询都不生效(用户看到的"点了没反应")。
    refreshAfterFilterChange () {
      this.ehFilter = loadEhFilter()
      this.currentPage = 1
      this.handleSortChange(this.sortValue, this.bookList)
      if (this.onlineActive) this.loadOnlineList(true)
    },
    // 类别键只保留「当前来源真实存在」的那几个:本地库用库里真实的 category 原值,
    // EH在线 用 EH 的 10 类。别的来源留下的类别键读时丢弃(不写回),否则切库后
    // 会带着一个当前列表里根本不存在的类别「未勾选」状态 —— 表现为列表莫名空了。
    // 当前来源的合法类别键(空集 = 类别信息还没加载出来)
    sourceCategoryKeys () {
      const s = new Set()
      if (this.onlineActive) {
        for (const c of EH_FILTER_CATEGORIES) { s.add(c.key.toLowerCase()); s.add(String(c.name).toLowerCase()) }
      } else {
        for (const v of (useAppStore().localCategoryValues || [])) s.add(String(v).toLowerCase())
      }
      return s
    },
    sanitizeCategoryKeys (f) {
      const allowed = this.sourceCategoryKeys()
      // ★「未知」不等于「全都不合法」:启动首帧 allTags 还没加载,localCategoryValues 是空的,
      //   这时裁剪会把用户真实的本地类别勾选状态全删掉(下次写快照还会永久落盘)。
      if (!allowed.size) return { ...f }
      const RESERVED = new Set(['keyword', 'language', 'pageAtLeast', 'pageAtMost', 'minimumRating', 'expunged', 'torrents', 'blacklist', 'blacklistEnabled'])
      const out = { ...f }
      for (const k of Object.keys(out)) {
        if (RESERVED.has(k)) continue
        if (EH_FILTER_CATEGORIES.some(c => c.key === k)) continue
        if (typeof out[k] !== 'boolean') continue
        if (!allowed.has(String(k).toLowerCase())) delete out[k]   // 当前来源没有这个类别 → 视为未设置
      }
      return out
    },
    applyEhFilterAndRefresh (filter) {
      this.ehFilter = this.sanitizeCategoryKeys(normalizeEhFilter(filter))
      saveEhFilter(this.ehFilter)
      // 按库保存:换库回来还是这一套筛选
      try { if (this.filterLibKey) localStorage.setItem('emmEhFilter:' + this.filterLibKey, JSON.stringify(this.ehFilter)) } catch (e) { /* 忽略 */ }
      // 刚写的就是当前来源的快照 → 记下归属,切库时才允许把这份内存筛选写回该来源
      this._ehFilterFor = this.filterLibKey || null
      // 关键词走软件原本的搜索栏(本地按本地语法解析,EH在线 就是 EH 的 f_search)。
      // ⚠ 联动必须是**双向**的:以前只有「填了词」才同步搜索栏,于是在筛选里把关键词清空后
      //   主界面搜索框还挂着旧词,列表继续被它过滤 —— 用户看到的就是「重置没生效」。
      const kw = String(this.ehFilter.keyword || '').trim()
      const lastKw = String(this.filterAppliedKeyword || '')
      if (kw) {
        // ① 有词:搜索栏是唯一的搜索入口,写进去再搜;词没变就只重排一次
        if (kw !== this.searchString) {
          this.searchString = kw
          this.searchBook(false)   // 收尾自己会 chunkList,不用再补
        } else {
          this.currentPage = 1
          this.handleSortChange(this.sortValue, this.bookList)
        }
        this.filterAppliedKeyword = kw
      } else if (lastKw && this.searchString === lastKw) {
        // ② 词被清空,而且搜索框里挂的正是上次筛选写进去的那个词 → 一起清掉并重搜
        this.searchString = ''
        this.filterAppliedKeyword = ''
        this.searchBook(false)
      } else {
        // ③ 搜索框里是用户自己手打的词(不是筛选写进去的)→ 不动它,只按新筛选重排
        this.filterAppliedKeyword = ''
        if (this.onlineActive) {
          // EH在线:回到第 1 页 → 先在当前列表上就地过滤(点确定立刻见效)→ 再去 EH 重新取一遍
          this.currentPage = 1
          this.handleSortChange(this.sortValue, this.bookList)
          this.loadOnlineList(true)
        } else {
          // 本地:回到第 1 页 + 用**完整** bookList 重算 displayBookList。
          // ⚠ 不传 this.displayBookList:那会把「已过滤过的子集」当成全集再排一次。
          // ⚠ 不再单独调 chunkList:handleSortChange 的每个分支末尾都会 chunkList(true)。
          this.currentPage = 1
          this.handleSortChange(this.sortValue, this.bookList)
        }
      }
      this.printMessage('success', this.$t('m.filterApplied'))
    },
    // 空列表里的「重新加载」
    //  · 在线库:重新拉第一页(EH / 紳士漫畫)
    //  · 本地库:重新搜索一次 —— 重读一次列表(不扫盘),再按当前关键词重跑一遍搜索。
    //    ★ 2026-12 按用户要求改:以前传 true = 重新扫描漫画目录 —— 明明只是「搜索没结果」
    //      却去把整个库重扫一遍,大库上要等好几分钟(界面上还是空的,看着像卡死)。
    //      现在不扫盘:这次只负责「再搜一次」,库里的新文件走正常的刷新/扫描。
    async reloadFromEmpty () {
      if (this.onlineActive) { this.reloadOnline(); return }
      // loadBookList(false) = 只读数据库里已有的列表,不触发扫描
      await this.loadBookList(false)
      if (!String(this.searchString || '').trim()) return
      // loadBookList 的重排会把 displayBookList 还原成整库 → 等这一轮渲染跑完再重搜
      await this.$nextTick()
      this.searchBook(false)
    },
    // ---------- 下载(第 13 轮)----------
    // 记一下「这条记录已经删了」:之后任何迟到的 progress / done / 记录拉取都不许把它塞回来。
    // 只保留最近 500 条痕迹(按删除时间),避免长时间挂着应用把对象撑大。
    markDownloadRemoved (id) {
      if (!id) return
      const next = { ...(this.downloadTombstones || {}), [id]: Date.now() }
      const keys = Object.keys(next)
      if (keys.length > 500) {
        keys.sort((a, b) => (next[a] || 0) - (next[b] || 0))
        for (const k of keys.slice(0, keys.length - 500)) delete next[k]
      }
      this.downloadTombstones = next
    },
    isDownloadRemoved (id) {
      if (!id) return false
      return !!(this.downloadTombstones && this.downloadTombstones[id])
    },
    // 一条记录能不能显示:没被删过,并且不是「清空记录」之前就存在的旧记录
    isDownloadRecordVisible (task) {
      if (!task || !task.id) return false
      if (this.isDownloadRemoved(task.id)) return false
      const createdAt = Number(task.createdAt) || 0
      if (this.downloadClearedAt && createdAt && createdAt <= this.downloadClearedAt) return false
      return true
    },
    // 主进程广播「这条记录已删除」:打墓碑 + 从列表里摘掉
    removeDownloadRecord (id) {
      if (!id) return
      this.markDownloadRemoved(id)
      this.downloadRecords = (this.downloadRecords || []).filter(t => t && t.id !== id)
      if (this.previewTask && this.previewTask.id === id) this.closeDownloadPreview()
    },
    // 主进程广播「记录已整体清空」:清列表 + 记时间戳(之后的拉取按 createdAt 过滤)
    clearDownloadRecordsLocal () {
      this.downloadClearedAt = Date.now()
      this.downloadRecords = []
      if (this.previewTask) this.closeDownloadPreview()
    },
    // 记录列表:主进程是唯一真源(内存 + downloads.json),前端只做展示
    async refreshDownloadRecords () {
      try {
        const r = await ipcRenderer.invoke('eh-download-records')
        if (r && r.ok) {
          // 拉回来的记录也过一遍墓碑 / 清空时间过滤:主进程可能还没来得及收尾,
          // 或者它的 downloads.json 里还留着被删掉的旧记录。
          this.downloadRecords = (r.tasks || []).filter(t => this.isDownloadRecordVisible(t))
          // 记录里已有标签的,顺手把词库里的中文名写进「标签名称」(只写缺的那些)
          for (const t of this.downloadRecords) if (t && t.tags) this.writeTagTranslations(t.tags)
          // 重新拉记录(打开面板/移动作完)时把「封面失败」标记清掉:网络恢复了就该重新出图
          this.failedCovers = {}
          // 老记录(下载那会儿还没存标签)现拉一次详情补上,一次最多 3 条,别一下打爆 EH
          this.backfillDownloadTags()
        }
      } catch (e) { /* 忽略 */ }
    },
    // 给「没有标签」的下载记录补标签:拉一次画廊详情 → 存回主进程的记录里(downloads.json)
    async backfillDownloadTags () {
      if (this.backfillTagsRunning) return
      this.backfillTagsRunning = true
      try {
        // 绅士漫画记录没有 EH 标签,也绝不能拿它的 url 去解析 EH 画廊详情
        const todo = (this.downloadRecords || []).filter(t =>
          t && t.source !== 'wnacg' && t.url && (!t.tags || !Object.keys(t.tags || {}).length)
        ).slice(0, 3)
        for (const task of todo) {
          try {
            const host = String(task.url).replace(/^https?:\/\//i, '').split('/')[0] || EX_HOST
            const detail = parseGalleryDetail(await this.fetchExHtml(task.url), host)
            if (detail && detail.ok) {
              const r = await ipcRenderer.invoke('eh-download-set-tags', {
                id: task.id,
                // 同上:detail.tags 也可能带 Proxy,先转纯对象再跨进程传
                tags: JSON.parse(JSON.stringify(detail.tags || {})),
                category: detail.category || '',
                titleJpn: detail.titleJpn || '',
                rating: Number(detail.rating) || 0
              })
              if (r && r.ok && r.task) {
                this.writeTagTranslations(r.task.tags)
                this.upsertDownloadRecord(r.task)
              }
            }
          } catch (e) { /* 代理/网络不通就下次再说 */ }
        }
      } finally {
        this.backfillTagsRunning = false
      }
    },
    // 拖右栏左边缘调宽度(拖完记在本机;书架宽度变了工具栏会自己重算)
    startDownloadPanelResize (e) {      e.preventDefault()
      const startX = e.clientX
      const startW = this.downloadPanelWidth
      const onMove = (ev) => {
        const next = startW + (startX - ev.clientX)
        this.downloadPanelWidth = Math.max(240, Math.min(next, Math.max(320, window.innerWidth - 420)))
      }
      const onUp = () => {
        window.removeEventListener('mousemove', onMove)
        window.removeEventListener('mouseup', onUp)
        try { localStorage.setItem('emmDownloadPanelWidth', String(this.downloadPanelWidth)) } catch (err) { /* 忽略 */ }
        this.recomputeToolbarWidth()
      }
      window.addEventListener('mousemove', onMove)
      window.addEventListener('mouseup', onUp)
    },
    // 通用面板拖宽（T04+）：合集面板 / 文件夹树共用。key = data 里的宽度字段名。
    // dir=1 向右拖变宽（右侧面板），dir=-1 向右拖变窄（左侧面板）。
    startDockResize (e, key, min, dir) {
      e.preventDefault()
      const startX = e.clientX
      const startW = this[key]
      const d = dir || 1
      const onMove = (ev) => {
        const next = startW + d * (startX - ev.clientX)
        this[key] = Math.max(min, Math.min(next, Math.max(min + 80, window.innerWidth - 420)))
      }
      const onUp = () => {
        window.removeEventListener('mousemove', onMove)
        window.removeEventListener('mouseup', onUp)
        try { localStorage.setItem('emm' + key.charAt(0).toUpperCase() + key.slice(1), String(this[key])) } catch (err) { /* 忽略 */ }
        this.recomputeToolbarWidth()
      }
      window.addEventListener('mousemove', onMove)
      window.addEventListener('mouseup', onUp)
    },
    // 拖底部抽屉的上边缘调高度(往上拖变高)。范围 200 ~ 70vh,拖完记在本机。
    startCollectionDrawerResize (e) {
      e.preventDefault()
      const startY = e.clientY
      const startH = this.collectionDrawerHeight
      const maxH = () => Math.max(200, Math.round(window.innerHeight * 0.7))
      const onMove = (ev) => {
        const next = startH + (startY - ev.clientY)
        this.collectionDrawerHeight = Math.max(200, Math.min(next, maxH()))
      }
      const onUp = () => {
        window.removeEventListener('mousemove', onMove)
        window.removeEventListener('mouseup', onUp)
        try { localStorage.setItem('emmCollectionDrawerHeight', String(Math.round(this.collectionDrawerHeight))) } catch (err) { /* 忽略 */ }
        this.recomputeToolbarWidth()
      }
      window.addEventListener('mousemove', onMove)
      window.addEventListener('mouseup', onUp)
    },
    // 合集抽屉排序:点同一个字段 = 切换升降序,点别的字段 = 换字段
    // 默认方向:名称顺排(A→Z),时间/页数/评分倒排(新的、多的、高的在前)。
    // silent=true 时只重排、不写盘(打开抽屉时恢复上次排序用,没必要为一次「复原」写集合列表)
    applyCollectionSort (key, silent) {
      if (!this.collectionDrawerList.length) return
      if (key === this.collectionSortKey) {
        this.collectionSortAsc = !this.collectionSortAsc
      } else {
        this.collectionSortKey = key
        this.collectionSortAsc = key === 'title'
      }
      this.persistCollectionSortPref()
      this.sortCollectionDrawerList()
      // 排完立刻写回 collection.list —— 关掉抽屉再打开、重启客户端都保持这个顺序
      if (!silent) this.saveCollectionDrawerOrder(true)
    },
    // 把当前排序字段/方向记到 localStorage(下次启动直接沿用)
    persistCollectionSortPref () {
      try {
        localStorage.setItem('emmCollectionSortKey', this.collectionSortKey || '')
        localStorage.setItem('emmCollectionSortAsc', this.collectionSortAsc ? '1' : '0')
      } catch (e) { /* 隐私模式等场景忽略 */ }
    },
    // 按 collectionSortKey/collectionSortAsc 重排抽屉列表(名称走自然序,见 utils.compareCollectionBooks)
    sortCollectionDrawerList () {
      const key = this.collectionSortKey
      if (!key) return
      const asc = this.collectionSortAsc
      const titleOf = (b) => this.getDisplayTitle(b)
      this.collectionDrawerList = [...this.collectionDrawerList]
        .sort((a, b) => compareCollectionBooks(a, b, key, asc, titleOf))
    },
    // P2-8 合集内排序落盘:
    // 把抽屉里的新顺序写回 collectionList(和 collection.list 同一种键,老数据可能只有 id),
    // 再整份 invoke('save-collection-list')。界面立刻用新顺序刷新(不等磁盘)。
    // silent=true 时不弹「顺序已保存」—— 排序按钮可能被连点,每次都弹太吵。
    async saveCollectionDrawerOrder (silent) {
      const id = this.openCollectionId
      if (id === undefined || id === null) return
      const keys = this.collectionDrawerList.map(book => collectionMemberKey(book)).filter(Boolean)
      const target = (this.collectionList || []).find(c => c && c.id === id)
      if (!target) return
      // ★ 只写顺序,不回写成员。collectionList 是全局一份、不按库隔离,以前这里拿
      //   抽屉里的**可见成员**整份替换 list,当前库找不到的成员就被静默删掉,
      //   一次保存永久丢失(书挪去别的库/暂时移走时就中招)。
      //   原始 list 里当前库看不见的成员保留下来(排在可见成员之后),书回来了合集还是完整的。
      //   老数据可能用 id 存键、新操作用 hash:先把键解析成当前书的规范键再比对,
      //   否则同一本书会以两种键各存一份,下次聚合时阅读数/页数被双算。
      const bookMap = new Map(this.bookList.flatMap(book => [[book.hash, book], [book.id, book]]))
      const canonical = (key) => {
        const book = bookMap.get(key)
        return book ? collectionMemberKey(book) : key
      }
      const visibleKeys = keys.map(canonical)
      const visibleSet = new Set(visibleKeys)
      const rawKeys = Array.isArray(target.list) ? target.list : []
      target.list = [...visibleKeys, ...rawKeys.map(canonical).filter(key => !visibleSet.has(key))]
      // 抽屉打开时主界面用的就是 openCollectionBookList,同步过去才算「界面立即反映」
      this.openCollectionBookList = [...this.collectionDrawerList]
      try {
        await ipcRenderer.invoke('save-collection-list', _.cloneDeep(this.collectionList))
        if (!silent) this.printMessage('success', this.$t('m.collectionOrderSaved'))
      } catch (e) {
        this.printMessage('error', String((e && e.message) || e))
      }
    },
    onFolderTreeWidthChange (w) {
      this.folderTreePanelWidth = Math.min(600, Math.max(220, Number(w) || 300))
      try { localStorage.setItem('emmFolderTreePanelWidth', String(this.folderTreePanelWidth)) } catch (e) { /* 忽略 */ }
    },
    // ⑤ 一条命令把「已暂停 / 失败 / 等待中」的任务全部继续
    // 「全部继续」:EH 与绅士漫画都要能被控制。
    // 以前这里用 `t.source !== 'wnacg'` 把绅士漫画整个排除掉了 ——
    // 它们的暂停/继续本身是支持的(wnacg-download-action 的 resume 分支),
    // 只是这个批量按钮从没把它们算进去。
    // ★ 通道要按 source 分开:绅士漫画的 id 丢给 eh-download-action 只会回 notFound。
    async resumeAllDownloads () {
      const list = (this.downloadRecords || []).filter(t =>
        !t.movedTo && ['paused', 'failed', 'waiting'].includes(t.status))
      if (!list.length) return
      let ok = 0
      for (const t of list) {
        try {
          const channel = t.source === 'wnacg' ? 'wnacg-download-action' : 'eh-download-action'
          const r = await ipcRenderer.invoke(channel, { id: t.id, action: 'resume' })
          if (r && r.ok) ok += 1
        } catch (e) { /* 单条失败不影响其它 */ }
      }
      this.refreshDownloadRecords()
      if (ok) this.printMessage('success', this.$t('m.downloadResumedAll', { n: ok }))
    },
    // ③ 点封面 → 在右栏里预览这个任务已经下好的页
    // 任务刚建好时还没解析出目录(dir 为空),这时也先进预览 —— 目录一到会自动补上(见 schedulePreviewRefresh)
    async openDownloadPreview (task) {
      if (!task) return
      this.previewTask = task
      // 换了一本:上一本的「重下中」标记跟着清掉(结果事件是按 id 回来的,别串台)
      this.previewPageBusy = {}
      // 先把「整本有多少页」摆出来(哪怕一张都还没下、目录还没解析出来),
      // 之后每次刷新只替换内容,格子数量不变 —— 这就是「全部图片都在位」。
      this.downloadPreviewFiles = Array.from({ length: Math.max(0, Number(task.total) || 0) }, () => null)
      if (task.dir) await this.refreshDownloadPreview()
    },
    closeDownloadPreview () {
      this.previewTask = null
      this.downloadPreviewFiles = []
      this.previewPageBusy = {}
    },
    async refreshDownloadPreview () {
      const t = this.previewTask
      if (!t) return
      try {
        const r = await ipcRenderer.invoke('eh-download-files', {
          dir: t.dir || '', total: t.total || 0, id: t.id
        })
        // 用户可能已经切走/关掉预览了,回来别把旧的糊上去
        if (!this.previewTask || this.previewTask.id !== t.id) return
        // 后端会把「任务已知的总页数」一起带回来 —— 以它为准重建定长数组,
        // 没下好的页就是 null,前端照样给它留一格(不再凭空少一块)。
        // 「重新下载」刚把计数归零(total=0)的那一下也按当前格子数兜底,
        // 免得整页格子突然全消失,等页链接收回来再自然变多。
        const files = (r && Array.isArray(r.files)) ? r.files : []
        const expect = Math.max(
          Number(r && r.total) || 0,
          Number(t.total) || 0,
          files.length,
          (this.downloadPreviewFiles || []).length
        )
        const out = files.slice(0, Math.max(expect, files.length))
        while (out.length < expect) out.push(null)
        this.downloadPreviewFiles = out
        // 顺带把这条任务的最新状态并回列表(目录是后端解析出来的)
        if (r && r.task) {
          this.upsertDownloadRecord(r.task)
          if (this.previewTask && this.previewTask.id === r.task.id) this.previewTask = r.task
        }
      } catch (e) { /* 忽略 */ }
    },
    // 预览格子的状态:已下好 / 失败 / 下载中 / 未开始
    previewPageState (index) {
      if ((this.downloadPreviewFiles || [])[index]) return 'done'
      // 正在单页重下:优先显示「下载中」,不要把用户点过的那一格继续标成失败
      if (this.previewPageBusy && this.previewPageBusy[index]) return 'waiting'
      if ((this.previewFailedIndexes || []).includes(index)) return 'failed'
      const status = this.previewTask && this.previewTask.status
      if (status === 'downloading') return 'waiting'
      if (status === 'failed' || status === 'done') return 'failed'
      return 'pending'
    },
    // 占位格下面那行字:告诉用户这一页是在等、在下,还是已经判失败了
    previewPageStateText (index) {
      const state = this.previewPageState(index)
      if (state === 'failed') return this.$t('m.downloadStatusFailed')
      if (state === 'waiting') {
        // 用户刚点过「重新下载」的那一格:说清楚是「重下中」,而不是笼统的「下载中」
        if (this.previewPageBusy && this.previewPageBusy[index]) return this.$t('m.previewRedownloading')
        return this.$t('m.downloadStatusDownloading')
      }
      if (state === 'pending') {
        const status = this.previewTask && this.previewTask.status
        return status === 'paused' ? this.$t('m.downloadStatusPaused') : this.$t('m.downloadStatusWaiting')
      }
      return ''
    },
    // 下载中时预览要「自己长出来」:进度事件到了就节流刷一次;
    // 另外「目录刚从空变成有」的那一次也要刷(那时才知道去哪里找文件)
    schedulePreviewRefresh (task) {
      if (!this.previewTask || !task || this.previewTask.id !== task.id) return
      const dirJustArrived = !this.previewTask.dir && !!task.dir
      if (task.status !== 'downloading' && !dirJustArrived) return
      clearTimeout(this.previewRefreshTimer)
      this.previewRefreshTimer = setTimeout(() => this.refreshDownloadPreview(), 1200)
    },
    // 类别本地化:Options API 的模板拿不到 import,必须过一层 method
    galleryCategoryName (cat) {
      return galleryCategoryNameOf(cat, this.$t)
    },
    // 把库里全部书的标签名称补齐(词库加载完后调用;只落盘一次)
    backfillLibraryTagNames () {
      let changed = false
      for (const b of (this.bookList || [])) {
        if (b && b.tags && this.writeTagTranslations(b.tags, false)) changed = true
      }
      if (changed) ipcRenderer.invoke('save-setting', JSON.parse(JSON.stringify(this.setting)))
      return changed
    },
    // 下载任务的标签到手后,把词库里的名字自动写进「标签名称」里(键:分类::标签)。
    // 这样标签语言下拉切到哪个语言,任务记录/卡片/详情就都显示那个语言(词库只有中文,其它语言回退原名)。
    writeTagTranslations (tags, save = true) {
      const tr = this.resolvedTranslation || {}
      if (!tags || typeof tags !== 'object') return
      if (!this.setting.tagNameLangs) this.setting.tagNameLangs = {}
      let changed = false
      for (const [ns, arr] of Object.entries(tags)) {
        if (!Array.isArray(arr)) continue
        const rec = tr[ns] || {}
        for (const t of arr) {
          const name = String(t || '').trim()
          if (!name) continue
          const hit = rec[name]
          const zh = hit && hit.name
          if (!zh) continue
          const key = ns + '::' + name
          const cur = this.setting.tagNameLangs[key] || {}
          if (cur['zh-CN']) continue
          this.setting.tagNameLangs[key] = { ...cur, 'zh-CN': zh }
          changed = true
        }
      }
      if (changed && save) ipcRenderer.invoke('save-setting', JSON.parse(JSON.stringify(this.setting)))
      return changed
    },
    upsertDownloadRecord (task) {
      if (!task || !task.id) return
      // 墓碑过滤:这条记录已经被删了(删除事件先到、进度事件后到),直接丢弃,不许 unshift 回来
      if (!this.isDownloadRecordVisible(task)) return
      if (task.tags) this.writeTagTranslations(task.tags)
      // 封面文件后到(抓取是后台异步的):清掉失败标记,让 img 重新加载
      const prev = this.downloadRecords.find(t => t.id === task.id)
      if (task.coverPath && (!prev || prev.coverPath !== task.coverPath)) {
        const next = { ...this.failedCovers }
        delete next[task.id]
        this.failedCovers = next
      }
      const list = this.downloadRecords.slice()
      const i = list.findIndex(t => t.id === task.id)
      if (i >= 0) list.splice(i, 1, task)
      else list.unshift(task)
      this.downloadRecords = list
      // 正在预览这条任务时,让它边下边长出来
      this.schedulePreviewRefresh(task)
      if (this.previewTask && this.previewTask.id === task.id) this.previewTask = task
    },
    // 工具栏「下载记录」:点开 ⇄ 收起(再点一次收回)
    toggleDownloadDrawer () {
      this.downloadPanelVisible = !this.downloadPanelVisible
      if (this.downloadPanelVisible) this.refreshDownloadRecords()
    },
    // 记录右栏打开顺序(先开的在左,后开的在右;每次打开都排到最右)
    recordPanelOpen (name) {
      this.panelSeq += 1
      this.panelOpenSeq = { ...this.panelOpenSeq, [name]: this.panelSeq }
    },
    // 下载记录标题点击:与主界面点标题同一个详情界面(用任务里的画廊 url 现成一个在线书对象;
    // 详情会自动补拉上传者/语言/大小等信息)。addToHistory=false:只是看看,不算「读过」。
    openDownloadTaskDetail (task) {
      if (!task) return
      // ★ 绅士漫画任务:用户要求点标题也能打开详细信息。
      //   它不能当 EH 在线画廊去解析(那是按 e-hentai 的 /g/<id>/<token> 解析的),
      //   但记录里已经有 title / url / cover / tags / total —— 直接构造成 site='wnacg'
      //   的书对象,详细界面就会走绅士漫画那一套渲染(分类/编号/收藏/页预览)。
      if (task.source === 'wnacg') {
        const isDirReady = task.status === 'done' && !!task.dir
        this.$refs.BookDetailDialogRef.openBookDetail({
          id: task.id,
          // 下完了并且有目录 → 当本地书(能直接读);否则仍是在线条目(走站点解析)
          online: !isDirReady,
          site: 'wnacg',
          type: isDirReady ? 'folder' : 'online',
          filepath: isDirReady ? task.dir : (task.url || ''),
          url: task.url || '',
          title: task.title || '',
          title_jpn: task.titleJpn || '',
          title_cn: '',
          category: task.category || '',
          fullCategory: task.category || '',
          coverPath: task.cover ? ehImageSrc(task.cover) : '',
          pageCount: task.total || null,
          filecount: task.total || null,
          rating: Number(task.rating) || 0,
          tags: (task.tags && typeof task.tags === 'object') ? task.tags : {},
          status: 'tagged',
          readCount: 0,
          mark: false,
          movedTo: task.movedTo || ''
        }, false)
        return
      }
      // 已经下完(并且能定位到目录):当**本地书**打开 —— 不再跑去解析 EH 链接。
      // 这里给出的 filepath 就是下载目录里的漫画文件夹,详情/阅读/标签都按本地书走。
      if (task.status === 'done' && task.dir) {
        this.$refs.BookDetailDialogRef.openBookDetail({
          id: task.id,
          online: false,
          type: 'folder',
          filepath: task.dir,
          title: task.title || '',
          title_jpn: task.titleJpn || '',
          category: task.category || '',
          url: task.url || '',
          coverPath: task.cover ? ehImageSrc(task.cover) : '',
          pageCount: task.total || null,
          filecount: task.total || null,
          rating: Number(task.rating) || 0,
          tags: (task.tags && typeof task.tags === 'object') ? task.tags : {},
          status: 'tagged',
          readCount: 0,
          mark: false,
          movedTo: task.movedTo || ''
        }, false)
        return
      }
      if (!task.url) return
      this.$refs.BookDetailDialogRef.openBookDetail({
        id: task.id,
        online: true,
        type: 'online',
        url: task.url,
        filepath: task.url,
        title: task.title || '',
        // cover 可能是原始 EH 地址、也可能是已经代理过的 /api/ex-image?url=...
        // ehImageSrc 对已经是代理地址的相对 URL 原样返回,两种都安全
        coverPath: task.cover ? ehImageSrc(task.cover) : '',
        pageCount: task.total || null,
        filecount: task.total || null,
        tags: (task.tags && typeof task.tags === 'object') ? task.tags : {},
        readCount: 0
      }, false)
    },
    // 封面地址(下载记录面板)。coverPath 可能是本地绝对路径,也可能已经是
    // /api/file?path=... 的 URL(web-ipc 会把本地路径改写成 URL):已经是 URL 就原样用,
    // 再 encodeURIComponent 一次会变成 %252F —— 直接 404,整排封面变灰。
    //
    // 三级换源,解决「下载完成但封面是空白」:
    //   第 0 次 → 本地 coverPath(第一页 / zip 里取的图)
    //   第 1 次 → 远端 cover(本地那张是半截文件 / 坏响应时才有意义)
    //   第 2 次 → 放弃,画灰底占位(由 failedCovers 控制)
    // ★ nonce:同一个地址失败过一次之后,Chromium 会把结果记住,不换 URL 就永远是破图,
    //   所以重试时带 ?r=N;同时模板上的 :key 绑 coverSrc,保证 <img> 真的重新发请求。
    downloadCoverSrc (task) {
      if (!task) return ''
      const tried = Number(this.downloadCoverRetry[task.id] || 0)
      const local = String(task.coverPath || '')
      const remote = String(task.cover || '')
      // 第 0 次优先本地;之后换远端;远端也没有就继续用本地(重试一次,可能是写盘还没完)
      const raw = tried === 0 ? (local || remote) : (remote || local)
      if (!raw) return ''
      const abs = /^(https?:|data:|blob:|\/api\/)/i.test(raw) ? raw : this.assetUrl(raw)
      // file:// 的本地图不参与 nonce 重试(拼参数会让路径失效),换 source 就够了
      if (!tried || !/^(https?:|\/api\/)/i.test(abs)) return abs
      return abs + (abs.includes('?') ? '&' : '?') + 'r=' + tried
    },
    // 封面加载失败:先换源重试(本地 → 远端 → nonce 重拉),两次都失败才退回灰底占位。
    onDownloadCoverError (task) {
      if (!task || !task.id) return
      const tried = Number(this.downloadCoverRetry[task.id] || 0)
      if (tried >= 2) {
        this.failedCovers = { ...this.failedCovers, [task.id]: true }
        return
      }
      this.downloadCoverRetry = { ...this.downloadCoverRetry, [task.id]: tried + 1 }
    },
    // 下载记录里显示的漫画标签(下载时存下来的画廊 tags):
    // 拍平成 [{ text, full, ns }],text 给 chip 显示、full 是「命名空间:标签」用于悬浮提示、
    // ns 用于点击时按命名空间搜索(和其它界面点标签一样)。
    downloadTaskTags (task) {
      const tags = task && task.tags
      if (!tags || typeof tags !== 'object') return []
      const out = []
      for (const [ns, arr] of Object.entries(tags)) {
        if (!Array.isArray(arr)) continue
        for (const t of arr) {
          const name = String(t || '').trim()
          if (!name) continue
          // 按「标签设置」里选的语言显示(和卡片/详细信息同一套规则),命名空间放进悬浮提示
          const shown = tagDisplayName(this.setting, this.resolvedTranslation, ns, name) || name
          out.push({ text: shown, raw: name, full: ns + ':' + name, ns, color: tagColorOf(this.setting, ns, name) })
        }
      }
      return out
    },
    // 点任务记录里的标签:和别的界面一样「按这个标签搜索」,顺手收起任务面板看结果
    onDownloadTagClick (tg) {
      if (!tg || !tg.text) return
      this.downloadPanelVisible = false
      // 搜索用原始标签名(翻译后的显示名是给眼睛看的,EH/本地搜索都认原名)
      this.searchFromTag(tg.raw || tg.text, tg.ns)
    },
    // 绅士漫画下载记录在右栏里的小标签:标明来源站点和线路(阅读 / Server 1 / Server 2)
    wnacgTaskTag (task) {
      if (!task || task.source !== 'wnacg') return ''
      // 一律用 task.mode 现算:记录上的 modeLabel 是建任务时写死的中文,
      // 「切换源重新下载」换了线路之后它会过期,标签就会显示成旧线路。
      return '绅士漫画 · ' + this.wnacgModeLabel(task.mode)
    },
    // 能不能「移动」:只有**下载完成**的任务才给移(暂停/失败/下载中的都不动)。
    // 绅士漫画的逐页图是目录、Server1/2 是单个 zip,两者都能移进本地库(走 wnacg-download-move)。
    canMoveDownload (task) {
      // ★ 有效状态:没真正下完的不许「移动」(会把缺页的目录搬进书库)
      if (!task || this.downloadEffectiveStatus(task) !== 'done' || task.movedTo) return false
      if (task.source === 'wnacg') return !!(task.dir || task.filePath)
      return !!task.dir
    },
    // 头部「移动」:全部已完成的任务 → 目标文件夹(设置里填了默认移动路径就直接用,不再弹选择)
    async moveAllCompletedDownloads () {
      const ids = (this.downloadRecords || []).filter(t => this.canMoveDownload(t)).map(t => t.id)
      if (!ids.length) { this.printMessage('warning', this.$t('m.downloadMoveNone')); return }
      const target = this.resolveMoveTarget('all')
      if (target) { await this.runMoveDownloads(ids, target); return }
      // 没有默认路径:弹「本地库文件夹」选择器(只能选已有库的目录及其子目录)
      this.moveDialog = { visible: true, ids, target: '' }
    },
    // 单本「移动」:该记录 → 目标文件夹(单本移动路径优先)
    async moveOneDownload (task) {
      if (!this.canMoveDownload(task)) return
      const target = this.resolveMoveTarget('single')
      if (target) { await this.runMoveDownloads([task.id], target); return }
      this.moveDialog = { visible: true, ids: [task.id], target: '' }
    },
    confirmMoveDialog () {
      const { ids, target } = this.moveDialog
      this.moveDialog.visible = false
      if (ids.length && target) this.runMoveDownloads(ids, target)
    },
    // 默认目标:设置里填的默认移动路径(启用时)/ 单本移动路径
    resolveMoveTarget (kind) {
      const s = this.setting || {}
      if (kind === 'all' && s.moveDefaultPath && (s.moveDefaultPathEnabled !== false)) return String(s.moveDefaultPath).trim()
      if (kind === 'single' && s.moveSinglePath) return String(s.moveSinglePath).trim()
      return ''
    },
    // 移动失败的说明文案:后端给的是错误码,这里翻成人话,并按原因分组 + 带上书名。
    // 以前直接把代码 join 起来("noDir, noDir, noDir"),用户根本不知道发生了什么,
    // 也不知道是「文件没了」还是「路径没记」。
    moveFailureText (badList) {
      const reasonOf = (code) => {
        const c = String(code || '')
        if (c === 'srcMissing' || c === 'noDir') return this.$t('m.moveErrSrcMissing')
        if (c === 'noRecordDir' || c === 'noPath') return this.$t('m.moveErrNoPath')
        if (c === 'notFound') return this.$t('m.moveErrNotFound')
        if (c === 'downloading') return this.$t('m.moveErrDownloading')
        if (c === 'alreadyMoved') return this.$t('m.downloadAlreadyMoved')
        if (c === 'noTarget') return this.$t('m.moveErrNoTarget')
        if (c === 'libraryOffline') return this.$t('m.errLibraryOffline')
        if (c === 'permissionDenied') return this.$t('m.moveErrPermission')
        if (c === 'noSpace') return this.$t('m.moveErrNoSpace')
        if (c === 'fileBusy') return this.$t('m.moveErrBusy')
        if (c === 'badDest') return this.$t('m.moveErrBadDest')
        if (c.startsWith('moveFailed:')) return this.$t('m.moveErrFailed') + c.slice(11).trim().slice(0, 80)
        return this.downloadErrorText(c) || c
      }
      const groups = []
      for (const x of badList || []) {
        const reason = reasonOf(x && x.error)
        let g = groups.find(v => v.reason === reason)
        if (!g) { g = { reason, names: [] }; groups.push(g) }
        // 书名优先后端随结果带回来的(记录已被删掉时也能说清是哪本)
        const rec = this.downloadRecords.find(t => t.id === (x && x.id))
        const raw = String((x && x.title) || (rec && rec.title) || '').trim()
        const name = raw.length > 16 ? raw.slice(0, 16) + '…' : raw
        if (name) g.names.push(name)
      }
      return groups.map(g => {
        const shown = g.names.slice(0, 3).map(n => '《' + n + '》').join('')
        const more = g.names.length > 3 ? this.$t('m.moveErrMore', { n: g.names.length - 3 }) : ''
        return g.reason + (shown ? ' —— ' + shown + more : '')
      }).join(';')
    },
    // 真正执行移动(后端:搬文件 + 在目标库登记书 + 生成封面)
    async runMoveDownloads (ids, target) {
      try {
        // 绅士漫画记录和 EH 记录存在两个 Map 里,后端也分成两条通道:
        // id 是 wnacg 生成的('wnacg-<aid>-<线路>-<时间戳>'),按前缀分流即可。
        const all = [...(ids || [])].map(String)
        const wnacgIds = all.filter(id => id.startsWith('wnacg-'))
        const ehIds = all.filter(id => !id.startsWith('wnacg-'))
        let r = null
        if (ehIds.length) {
          // ids 来自 this.moveDialog(reactive 数组):直接传会 structural-clone 失败
          // 「An object could not be cloned」,展开成普通数组再跨进程
          r = await ipcRenderer.invoke('move-downloads', { ids: ehIds, target: String(target || '') })
        }
        if (wnacgIds.length) {
          const r2 = await ipcRenderer.invoke('wnacg-download-move', { ids: wnacgIds, target: String(target || '') })
          if (r && r.ok && r2 && r2.ok) r = { ok: true, results: [...(r.results || []), ...(r2.results || [])] }
          else if (!r) r = r2
          else r = { ok: false, error: (r && r.error) || (r2 && r2.error) || 'failed', results: [...((r && r.results) || []), ...((r2 && r2.results) || [])] }
        }
        if (!r) r = { ok: false, error: 'noIds' }
        if (!r || !r.ok) {
          // 顶部错误也要翻译:以前直接拼 r.error("libraryOffline" / "noTarget" 这种)
          const text = this.downloadErrorText(r && r.error)
          this.printMessage('error', text ? this.$t('m.downloadMoveFailed') + ':' + text : this.$t('m.downloadMoveFailed'))
          return
        }
        const okList = (r.results || []).filter(x => x.ok)
        const badList = (r.results || []).filter(x => !x.ok)
        for (const x of okList) {
          if (x.removed) {
            // 「移动完成后移除记录」:后端已经把记录摘掉了,这里同步去掉(否则要等下一次刷新)
            // 同时打墓碑,防止它之前发出来的进度事件又把它加回来
            this.removeDownloadRecord(x.id)
            continue
          }
          const rec = this.downloadRecords.find(t => t.id === x.id)
          if (rec) { rec.movedTo = x.dest; rec.dir = x.dest }
        }
        this.downloadRecords = this.downloadRecords.slice()
        if (okList.length) {
          this.printMessage('success', this.$t('m.downloadMoveDone', { n: okList.length }))
          // 移进本地库了:刷新书架(不用等整库扫描,后端已经登记好了)
          if (okList.some(x => x.inLibrary)) this.loadBookList(false)
        }
        if (badList.length) {
          this.printMessage('warning', this.$t('m.downloadMovePartial', { n: badList.length, err: this.moveFailureText(badList) }))
        }
        this.refreshDownloadRecords()
      } catch (e) {
        this.printMessage('error', this.$t('m.downloadMoveFailed') + ': ' + this.ipcErrorText(e))
      }
    },
    // 记录上的时间(开始下载的时间;已完成的显示完成时间)。用户要年月日时分秒
    // 已下载尺寸说人话(B / KB / MB / GB)
    downloadSizeText (bytes) {
      const n = Number(bytes) || 0
      if (!n) return ''
      if (n < 1024) return n + ' B'
      if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB'
      if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB'
      return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB'
    },
    downloadTimeText (task) {
      const ts = Number((task.status === 'done' && task.finishedAt) ? task.finishedAt : task.createdAt) || 0
      if (!ts) return ''
      const d = new Date(ts)
      const p = (n) => String(n).padStart(2, '0')
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
    },
    // 感叹号上的错误弹出:悬浮显示,点击钉住(再点一次取消)
    hoverDownloadWarn (id) {
      if (!this.downloadWarn.pinned) this.downloadWarn = { id, pinned: false }
    },
    leaveDownloadWarn () {
      if (!this.downloadWarn.pinned) this.downloadWarn = { id: '', pinned: false }
    },
    toggleDownloadWarn (id) {
      const cur = this.downloadWarn
      this.downloadWarn = (cur.id === id && cur.pinned) ? { id: '', pinned: false } : { id, pinned: true }
    },
    // ---------- 下载预览图片的加载重试 ----------
    // 预览图加载失败多半是「文件刚下完还在写」:换 URL 重拉 3 次,再不行给可点的重试占位
    previewImgSrc (f, i) {
      const base = this.assetUrl(f && f.path)
      const n = this.previewImgNonce[i]
      if (!base || !n) return base
      return base + (base.includes('?') ? '&' : '?') + 'r=' + n
    },
    onPreviewImgError (e, index) {
      const n = ((this.previewImgRetry || {})[index] || 0) + 1
      this.previewImgRetry = { ...this.previewImgRetry, [index]: n }
      if (n > 3) {
        this.previewImgFailed = { ...this.previewImgFailed, [index]: true }
        return
      }
      const f = (this.downloadPreviewFiles || [])[index]
      if (!f) return
      // 越重试间隔越长(400/800/1200ms),给写入留时间
      setTimeout(() => {
        this.previewImgNonce = { ...this.previewImgNonce, [index]: Date.now() }
      }, 400 * n)
    },
    retryPreviewImg (index) {
      this.previewImgRetry = { ...this.previewImgRetry, [index]: 0 }
      this.previewImgFailed = { ...this.previewImgFailed, [index]: false }
      this.previewImgNonce = { ...this.previewImgNonce, [index]: Date.now() }
      this.refreshDownloadPreview()
    },
    // 模板里不能直接用 import 进来的 toAssetUrl(Options API 不会把它挂到 this 上,渲染会报错),
    // 所以包一层 method
    assetUrl (path) {
      return toAssetUrl(path)
    },
    // ---------- 下载预览页的右键菜单:继续下载 / 重新下载 ----------
    // (「进入阅读」不放在右键里 —— 左键点图就是进入阅读,从第 N 页开始读)
    onPreviewContextMenu (e, index) {
      e.preventDefault()
      const task = this.previewTask
      if (!task) return
      // 已移到库里的记录不给「继续下载」(见 resumableDownloadCount 的注释)
      const resumable = !task.movedTo && ['paused', 'failed', 'waiting'].includes(task.status)
      // 绅士漫画:支持整本暂停/继续,但**没有**「重下这一页」(站点是按整本的图片列表下的,
      // 单页重下走的是 EH 的 eh-download-page-by-index,套不到这里)
      if (task.source === 'wnacg') {
        const items = []
        if (resumable) {
          items.push({
            id: 'resume',
            label: this.$t('m.previewContinueDownload'),
            onClick: () => this.downloadAction(task, 'resume')
          })
        }
        if (!items.length) return
        this.$contextmenu({ x: e.x, y: e.y, items })
        return
      }
      const items = []
      // 「继续下载」只对暂停/失败/等待中的任务有意义
      if (resumable) {
        items.push({
          id: 'resume',
          label: this.$t('m.previewContinueDownload'),
          onClick: () => this.downloadAction(task, 'resume')
        })
      }
      // 只保留「重新下载(这一页)」—— 整本重下只放在确认框之外的地方,这里不要
      items.push({
        id: 'redownloadPage',
        label: this.$t('m.previewRedownloadPage'),
        onClick: () => this.redownloadPreviewPage(task, index)
      })
      this.$contextmenu({ x: e.x, y: e.y, items })
    },
    // ---------- 任务记录行右键菜单 ----------
    // 只有右键到**某一条记录**才出菜单;空白处不弹(没有明确的操作对象)。
    // 菜单按「有效状态 + 下载源」拼:
    //   未完成(下载中/暂停/失败/等待) → 继续下载·暂停下载 / 重新下载 / 切换源重新下载
    //   已完成                        → 重新下载 / 切换源重新下载 / 移动至
    // ⚠ 用「有效状态」而不是原始 status:后端标了 done 但磁盘缺页的记录要按未完成处理,
    //   否则会给出「移动至」(把缺页目录搬进书库)。
    onTaskContextMenu (e, task) {
      if (!task) return
      const status = this.downloadEffectiveStatus(task)
      const done = status === 'done'
      const running = status === 'downloading'
      const items = []
      if (!done) {
        items.push({
          id: 'toggle',
          // 用户口径:这一条就是「继续下载 / 暂停下载」,按当前状态二选一
          label: running ? this.$t('m.pauseDownload') : this.$t('m.resumeDownload'),
          onClick: () => this.downloadAction(task, running ? 'pause' : 'resume')
        })
      }
      items.push({
        id: 'restart',
        label: this.$t('m.downloadRestartMenu'),
        onClick: () => this.confirmRestartDownload(task)
      })
      const srcItems = this.downloadSourceMenuItems(task)
      if (srcItems.length) {
        items.push({
          id: 'switchSource',
          label: this.$t('m.downloadSwitchSource'),
          children: srcItems
        })
      }
      // 「移动至」跟着设置走:有默认移动路径就直接移,没有就弹本地库文件夹选择器
      //(moveOneDownload 里已经是这套逻辑,这里只管把入口摆出来)
      if (done && this.canMoveDownload(task)) {
        items.push({
          id: 'move',
          label: this.$t('m.downloadMoveTo'),
          onClick: () => this.moveOneDownload(task)
        })
      }
      this.$contextmenu({ x: e.x, y: e.y, items })
    },
    // 「切换源重新下载」的子菜单
    //   EH:普通图 / 原图 / H@H 归档(服务端打包的 zip,分辨率、体积、GP 在弹窗里选)
    //   绅士漫画:另外两条线路(阅读 / Server 1 / Server 2)
    downloadSourceMenuItems (task) {
      if (!task) return []
      if (task.source === 'wnacg') {
        const cur = String(task.mode || 'read')
        return ['read', 'server1', 'server2']
          .filter(m => m !== cur)
          .map(m => ({
            id: 'src-' + m,
            label: this.wnacgModeLabel(m),
            onClick: () => this.confirmRestartDownload(task, { mode: m })
          }))
      }
      const items = [
        {
          id: 'src-normal',
          label: this.$t('m.downloadSourceNormal'),
          checked: !task.original,
          // 点当前源不再重复确认(重下会清空文件,误点代价太大)
          onClick: () => { if (task.original) this.confirmRestartDownload(task, { original: false }) }
        },
        {
          id: 'src-original',
          label: this.$t('m.downloadSourceOriginal'),
          checked: !!task.original,
          onClick: () => { if (!task.original) this.confirmRestartDownload(task, { original: true }) }
        }
      ]
      // H@H 归档要读 EH 的 archiver 页(只读账户没这个通道):与详情页那颗 H@H 按钮同一口径
      if (!this.viewerRole) {
        items.push({
          id: 'src-hh',
          label: this.$t('m.downloadSourceHH'),
          // 只要上边那条分隔线(divided:true 会**上下都画**,最后一项就会在菜单底部
          // 多出一条线 + 一段空白 —— 用户截图里那块空白就是它)
          divided: 'up',
          onClick: () => this.openHhForTask(task)
        })
      }
      return items
    },
    // 线路文案(阅读 / Server 1 / Server 2):下载入口、记录标签、右键菜单共用一套
    wnacgModeLabel (mode) {
      return {
        read: this.$t('m.seriesDlModeRead'),
        server1: 'Server 1',
        server2: 'Server 2'
      }[mode] || String(mode || '')
    },
    // 下载记录 → H@H 归档:记录里只有画廊 URL,归档页链接(archiver.php)要现解析
    //(与「详情页 H@H 按钮」同一个弹窗,只是入口不同)
    async openHhForTask (task) {
      if (!task) return
      let url = String(task.archivePageUrl || '').trim()
      if (!url) {
        this.printMessage('info', this.$t('m.hhLoading'))
        try {
          const host = String(task.url || '').replace(/^https?:\/\//i, '').split('/')[0] || EX_HOST
          const detail = parseGalleryDetail(await this.fetchExHtml(task.url), host)
          url = String((detail && detail.archivePageUrl) || '').trim()
        } catch (e) { url = '' }
      }
      if (!url) { this.printMessage('warning', this.$t('m.hhNoArchive')); return }
      this.hhDialogUrl = url
      this.hhDialogVisible = true
    },
    // 单页重新下载:只重下这一页(覆盖同名文件),其它页不动。
    // ★后端已改成「立刻返回、后台下载」:这里只负责入队 + 打上「重下中」标记,
    //   最终成败由 eh-download-page-result 推回来(见 onPageRedownloadResult)。
    //   旧实现要等一次「收全本页链接」,站点一慢就是几分钟没有任何反馈 —— 用户以为按钮坏了。
    async redownloadPreviewPage (task, index) {
      if (!task || index == null) return
      if (this.previewPageBusy[index]) return
      this.printMessage('info', this.$t('m.previewRedownloadPageRunning', { n: index + 1 }))
      const stamp = Date.now()
      this.previewPageBusy = { ...this.previewPageBusy, [index]: stamp }
      // 兜底:后端进程重启/事件丢了,3 分钟后自己把转圈收掉,不能永远转
      setTimeout(() => {
        if (this.previewPageBusy[index] !== stamp) return
        const next = { ...this.previewPageBusy }
        delete next[index]
        this.previewPageBusy = next
      }, 180000)
      try {
        const r = await ipcRenderer.invoke('eh-download-page-by-index', { id: task.id, index })
        if (r && r.ok) return // 已入队(可能被合并):等结果事件
        const next = { ...this.previewPageBusy }
        delete next[index]
        this.previewPageBusy = next
        this.handleDownloadError(r)
      } catch (e) {
        const next = { ...this.previewPageBusy }
        delete next[index]
        this.previewPageBusy = next
        this.printMessage('error', this.ipcErrorText(e))
      }
    },
    // 单页重下的最终结果(后端后台跑完推过来)
    onPageRedownloadResult (res) {
      if (!res || !res.id || res.index == null) return
      const idx = Number(res.index)
      if (idx in this.previewPageBusy) {
        const next = { ...this.previewPageBusy }
        delete next[idx]
        this.previewPageBusy = next
      }
      const inPreview = !!(this.previewTask && this.previewTask.id === res.id)
      if (res.ok) {
        this.printMessage('success', this.$t('m.previewRedownloadPageDone', { n: idx + 1 }))
        if (inPreview) {
          // 预览图是按文件路径缓存的:换个 nonce 强制重新加载这一格
          this.previewImgNonce = { ...this.previewImgNonce, [idx]: Date.now() }
          this.previewImgFailed = { ...this.previewImgFailed, [idx]: false }
          this.refreshDownloadPreview()
        }
      } else {
        const reason = this.downloadErrorText(res.error) || String(res.error || '')
        this.printMessage('error', this.$t('m.previewRedownloadPageFailed', { n: idx + 1 }) + (reason ? ': ' + reason : ''))
      }
      // 后端已按磁盘重数过这条记录(✗ / done / missing 都变了):拉一次最新状态
      this.refreshDownloadRecords()
    },
    // 整本重新下载:先确认(会删掉已经下好的文件从头下),再走对应通道的 restart。
    // opts.original(EH 换图源:原图/普通图)/ opts.mode(绅士漫画换线路:read/server1/server2)
    // —— 「切换源重新下载」复用这一条,只是换了确认文案与额外参数。
    async confirmRestartDownload (task, opts = {}) {
      if (!task) return
      const extra = {}
      let srcLabel = ''
      if (typeof opts.original === 'boolean') {
        extra.original = opts.original
        srcLabel = opts.original ? this.$t('m.downloadSourceOriginal') : this.$t('m.downloadSourceNormal')
      } else if (opts.mode) {
        extra.mode = opts.mode
        srcLabel = this.wnacgModeLabel(opts.mode)
      }
      const switching = !!srcLabel
      // 设置里「取消重新下载的提示」默认启用:开启时直接重下,不弹确认框。
      // 只有用户主动关掉这个开关(改成 false)才确认 —— 老设置文件读出来是 undefined 时按默认(true)走。
      if (this.setting && this.setting.downloadSkipRestartConfirm === false) {
        try {
          await ElMessageBox.confirm(
            switching
              ? this.$t('m.downloadSwitchSourceConfirm', { src: srcLabel })
              : this.$t('m.downloadRestartConfirm'),
            switching ? this.$t('m.downloadSwitchSource') : this.$t('m.previewRedownloadAll'),
            { type: 'warning' }
          )
        } catch (err) { return }
      }
      let r = null
      try {
        // 绅士漫画任务的「重下」走自己的通道(会先删掉已下好的那一件,再从头下)
        r = await ipcRenderer.invoke(
          task && task.source === 'wnacg' ? 'wnacg-download-action' : 'eh-download-action',
          { id: task.id, action: 'restart', ...extra }
        )
      } catch (e) {
        this.printMessage('error', this.$t('m.downloadFailed') + ': ' + this.ipcErrorText(e))
        return
      }
      if (r && r.ok) {
        this.printMessage('success', switching
          ? this.$t('m.downloadSourceSwitched', { src: srcLabel })
          : this.$t('m.downloadRestarted'))
        this.refreshDownloadRecords()
        // 预览还停在这条任务上:进度归零了,就地重刷一次
        if (this.previewTask && this.previewTask.id === task.id) this.refreshDownloadPreview()
      } else {
        this.handleDownloadError(r)
      }
    },
    // 把这条任务已经下好的页当一本书翻开,第 pageIndex 页就是当前页。
    // 这本书是临时构造的、不在任何库里:所以跳过阅读历史与 saveBook(见 viewManga 的 opts)
    openDownloadPageInReader (task, pageIndex) {
      const dir = task && task.dir
      if (!dir) { this.printMessage('warning', this.$t('m.downloadPreviewNoDir')); return }
      const viewer = this.$refs.InternalViewerRef
      if (!viewer || typeof viewer.viewManga !== 'function') {
        this.printMessage('warning', this.$t('m.viewerUnavailable'))
        return
      }
      viewer.showThumbnail = false
      viewer.viewManga({
        id: 'dl:' + task.id,
        title: task.title || '',
        title_jpn: '',
        filepath: dir,
        type: 'folder',
        coverPath: task.cover || '',
        pageCount: Number(task.total) || 0,
        filecount: Number(task.total) || 0,
        rating: 0,
        readCount: 0,
        tags: {},
        category: '',
        online: false
      }, '100%', pageIndex, { skipHistory: true, skipSave: true })
    },
    // ---------- 侧边详细信息面板 ----------
    onDetailPanelWidthChange (w) {
      this.detailPanelWidth = Math.min(900, Math.max(240, Number(w) || 340))
      try { localStorage.setItem('emmDetailPanelWidth', String(this.detailPanelWidth)) } catch (e) { /* 忽略 */ }
    },
    // 面板里的「阅读」:与点封面同一个点击策略(在线 → 在线阅读,本地 → 内置阅读器)
    // 侧边详细点预览图:带上页码,直接从那一页开始读
    // H@H 归档下载:打开弹窗(EH 服务端按分辨率打包);详情与侧边详情两个入口共用
    openHhDownloadDialog (book) {
      const url = String((book && book.archivePageUrl) || '').trim()
      if (!url) { this.printMessage('warning', this.$t('m.hhNoArchive')); return }
      this.hhDialogUrl = url
      this.hhDialogVisible = true
    },
    // 评论里的 EH 画廊链接:用软件内部流程打开(先拉详情,再决定进详情/阅读器)
    // 预览图右键:在本机默认看图程序里打开这一页
    onSideDetailOpenImage (raw) {
      if (!raw) return
      // 走现有的 open-local-book(它会交给系统默认程序);失败退回到「打开所在目录」
      ipcRenderer.invoke('open-local-book', raw).catch(() => {
        const dir = String(raw).replace(/[\\/][^\\/]*$/, '')
        ipcRenderer.invoke('open-path', dir)
      })
    },
    // 预览图右键:打开这一页所在的文件夹
    onSideDetailOpenPath (dir) {
      if (!dir) return
      ipcRenderer.invoke('open-path', String(dir))
    },
    async onSideDetailOpenGalleryUrl (url) {
      const u = String(url || '')
      if (!u) return
      try {
        const book = await this.openOnlineBookByUrl(u)
        if (book) this.$refs.BookDetailDialogRef.openBookDetail(book)
      } catch (e) {
        // 拉不到详情就退回系统浏览器
        try { await ipcRenderer.invoke('open-url', u) } catch (err) { /* 忽略 */ }
      }
    },
    // 按 URL 现拉一本在线书的详情(评论里的链接跳转用)
    async openOnlineBookByUrl (url) {
      const host = (String(url).match(/^https?:\/\/([^/]+)/i) || [])[1] || EX_HOST
      const detail = await this.fetchExHtml(url)
      const parsed = parseGalleryDetail(detail, host)
      if (!parsed || !parsed.ok) return null
      const book = galleryToBook({
        id: 'eh:' + url, url,
        title: parsed.title, title_jpn: parsed.titleJpn,
        category: parsed.category, cover: parsed.cover,
        pageCount: parsed.pageCount, rating: parsed.rating,
        uploader: parsed.uploader, posted: parsed.posted,
        language: parsed.language, size: parsed.size, tags: parsed.tags
      })
      if (!book) return null
      book.archivePageUrl = parsed.archivePageUrl || ''
      book.thumbnails = parsed.thumbnails || []
      this.bookDetail = book
      return book
    },
    // 右键「重新生成封面」:让主进程按当前文件重新解一帧封面(不动元数据)。
    // 成功后换掉 coverPath 并刷新 nonce,让 <img> 立刻重新加载(否则浏览器还在用旧图)。
    async regenerateBookCover (book) {
      if (!book || !book.id) return
      try {
        const r = await ipcRenderer.invoke('regenerate-cover', book.id)
        if (r && r.ok) {
          // 解除「封面加载不出来」的放弃标记,让卡片/详情重新显示新封面
          retryBookCover(book)
          book.coverPath = r.coverPath
          book._coverNonce = Date.now()
          this.printMessage('success', this.$t('m.regenerateCoverDone'))
        } else {
          this.printMessage('error', this.$t('m.regenerateCoverFail'))
        }
      } catch (e) {
        this.printMessage('error', this.$t('m.regenerateCoverFail') + ':' + this.ipcErrorText(e))
      }
    },
    // 切库 / 切到 EH 在线:退出「编辑信息」模式。
    // 编辑态是 BookDetailDialog 内部的一个 ref,以前切库从不复位 —— 用户切过去还停在编辑态,
    // 一保存就把 A 库的改动写进 B 库。方法由 BookDetailDialog 提供,不存在就跳过(不报错)。
    exitBookEditMode () {
      const ref = this.$refs.BookDetailDialogRef
      if (ref && typeof ref.exitEditMode === 'function') {
        try { ref.exitEditMode() } catch (e) { /* 弹窗没挂载也不影响切库 */ }
      }
    },
    // 右键「编辑标签」:走设置页那个完整编辑器(带配色/分类/关联/删除)。
    // 卡片与 EditView 里的长按仍然走 openQuickTagEdit(快速改名),只有菜单里这项换。
    // 全软件统一的「增加标签」:直接弹「编辑标签」弹窗(新增模式),不再跳设置页
    openAddTag (cat) {
      if (this.viewerRole) return
      const r = this.$refs.TagEditorRef
      if (r && typeof r.openNew === 'function') r.openNew(cat || '')
    },
    // 打开 设置 → 标签 界面(整页);某些入口仍然用它
    openTagSettings () {
      const r = this.$refs.SettingRef
      if (r && typeof r.openTagPanel === 'function') r.openTagPanel()
    },
    openFullTagEdit ({ tag } = {}) {
      if (!tag) return
      if (this.viewerRole) return
      const r = this.$refs.SettingRef
      if (r && typeof r.openTagNameEditor === 'function') r.openTagNameEditor(tag)
    },
    onSideDetailRead (book, startIndex = null) {
      if (!book) return
      // ★「阅读」是明确动作,不参与「点击封面策略」:
      //   以前这里走 runClickAction(setting.clickCoverAction),策略选 detail 且侧栏开着时
      //   会被改写成 sideDetail(再点一次侧栏 = 什么都不发生),选 none 直接 return ——
      //   用户点了「阅读」却打不开,是已证实的缺陷。这里强制开内容界面。
      //   点封面/点标题那些入口仍然按策略走,不受影响。
      this.openContentView(book, startIndex)
    },
    // 侧边详情·合集「阅读」:从第一本成员开读(与合集详情里的「阅读」同一行为)
    onSideCollectionRead (collection) {
      const members = this.collectionMemberBooks(collection)
      if (!members.length) return
      this.openContentView(members[0])
    },
    // 侧边详情·合集「重扫」:逐本重新解析本地文件(页数/大小/封面)再落库
    async onSideCollectionRescan (collection) {
      if (this._collectionRescanning) return
      const members = this.collectionMemberBooks(collection).filter(m => m && !m.online)
      if (!members.length) return
      this._collectionRescanning = true
      let ok = 0
      try {
        for (const m of members) {
          try {
            const info = await ipcRenderer.invoke('patch-local-metadata-by-book', _.cloneDeep(m))
            if (!info) continue
            _.assign(m, info)
            await this.saveBook(m)
            ok += 1
          } catch (e) { /* 单本失败不阻塞其余,最后按成功数提示 */ }
        }
        this.printMessage('success', this.$t('c.rescanSuccess') + ' (' + ok + '/' + members.length + ')')
      } finally {
        this._collectionRescanning = false
      }
    },
    // 侧边详情「全部评论」:以前 emit 的是空标签,App 拼成 ""$ 精确搜索 → 必然 0 结果。
    // 现在打开详细界面并把这一本的评论拉出来(大弹窗里那块就是「本书全部评论」)。
    // 侧边详情改了评分:直接沿用 App 现有的 saveBook(会写库 + 刷新列表状态)
    onSideDetailSaveBook (book) {
      if (!book || !book.id) return
      try { this.saveBook(book) } catch (e) { /* 写库失败不影响界面上的即时反馈 */ }
    },
    onSideDetailAllComments (book) {
      const b = book || this.bookDetail
      if (!b || !b.id) return
      const ref = this.$refs.BookDetailDialogRef
      if (!ref) return
      // ★ 2026-11 修:以前这里只 openBookDetail + getComments,
      //   而大弹窗里的评论栏是 v-if="setting.showComment" ——
      //   用户关过「显示评论」的话,点「全部评论」就是「什么也没发生」。
      //   现在直接打开独立的「全部评论」弹窗(照 JHenTai 的 EHComment 页):
      //   完整列表 + 总数 + 分页加载,不受 showComment 开关影响。
      if (typeof ref.openAllComments === 'function') {
        try { ref.openAllComments(b); return } catch (e) { /* 退化到旧路径 */ }
      }
      if (typeof ref.openBookDetail === 'function') ref.openBookDetail(b)
      if (typeof ref.getComments === 'function') {
        try { ref.getComments(b) } catch (e) { /* 拉评论失败不影响打开详情 */ }
      }
    },
    // 侧边详情的「本地库」操作:与详细界面完全同一套（直接复用大弹窗里的实现，
    // 避免两处各写一遍、行为慢慢跑偏）
    onSideDetailToggleHidden (book) {
      const ref = this.$refs.BookDetailDialogRef
      if (ref && typeof ref.triggerHiddenBook === 'function') return ref.triggerHiddenBook(book)
      // 兜底:大弹窗没挂载时自己改并保存
      book.hiddenBook = !book.hiddenBook
      this.saveBook(book)
    },
    onSideDetailRescan (book) {
      const ref = this.$refs.BookDetailDialogRef
      if (ref && typeof ref.rescanBook === 'function') return ref.rescanBook(book)
    },
    onSideDetailDelete (book) {
      const ref = this.$refs.BookDetailDialogRef
      if (ref && typeof ref.deleteLocalBook === 'function') return ref.deleteLocalBook(book)
    },
    downloadPercent (task) {
      if (!task) return 0
      // ★「done 但页数不够」的记录一律不显示 100%:
      //   截图里的「已完成 + 20/75」就是这种自相矛盾的状态(老记录 / 后端判定漏网)。
      //   进度只认真实下好的页,失败页**不算进度**(以前 done+failed 一起算,
      //   75 页里 20 页好、55 页坏,进度条照样 100% 且是绿的)。
      const total = Number(task.total) || 0
      const done = Number(task.done) || 0
      // 「算不算没下完」只认后端按磁盘算出来的 missing:
      // 拿 done 与 total 的差值判会误伤(total 可能被旧 pageCount 撑大)。
      const short = (task.missing | 0) > 0
      // 绅士漫画:逐页图按页、Server1/2 按已收字节,主进程直接给 percent
      if (task.source === 'wnacg') {
        if (task.status === 'done' && !short) return 100
        const p = Number(task.percent) || 0
        if (total > 0) return Math.min(short ? 99 : 100, Math.round((done / total) * 100))
        if (p > 0) return Math.min(short ? 99 : 100, p)
        return task.status === 'done' && !short ? 100 : 0
      }
      if (!total) return task.status === 'done' ? 100 : 0
      // 失败页不算进度(以前 done+failed 一起算,满页坏也显示 100%)
      const pct = Math.round((done / total) * 100)
      return Math.min(short ? 99 : 100, pct)
    },
    // 界面上该显示的状态:后端标了 done、但磁盘页数确实不够时,按「未完成」显示。
    // 只认后端算出来的 missing(它以磁盘上的真实页数为准),不看 done 与 total 的差值 ——
    // total 可能被前端传的旧 pageCount 撑大,拿它做差会凭空判出一堆「缺页」。
    downloadEffectiveStatus (task) {
      if (!task) return 'downloading'
      if (task.status !== 'done') return task.status
      if ((task.missing | 0) > 0) return 'failed'
      return 'done'
    },
    // 失败原因说人话(noPages 这种内部代号用户看不懂)。
    // ⚠️ 下载记录界面以前把原始错误(英文的网络报错)直接铺在界面上,用户看不懂 ——
    //    现在所有提示统一走中文映射(见 networkErrorText),原始的只留在悬浮 title 里。
    // IPC / 运行时异常 → 中文提示。
    // 为什么必须全映射:Electron 抛的是英文原文(典型:「An object could not be cloned」),
    // 以前直接拼进 printMessage 弹给中文用户,等于把内部报错糊到脸上。
    // 任何分支都不返回英文原文。
    ipcErrorText (errOrCode) {
      const s = String((errOrCode && errOrCode.message) || errOrCode || '')
      if (!s) return this.$t('m.errUnknown')
      if (/could not be cloned|not cloneable|could not be cloned\./i.test(s)) return this.$t('m.errIpcClone')
      if (/ENOENT|no such file|not exist/i.test(s)) return this.$t('m.errFileNotFound')
      if (/EPERM|EACCES|permission denied|operation not permitted/i.test(s)) return this.$t('m.errPermission')
      if (/ETIMEDOUT|timed?\s?out|timeout|超时|504/i.test(s)) return this.$t('m.errTimeout')
      return this.$t('m.errUnknown')
    },
    downloadErrorText (err) {
      const e = String(err || '')
      if (!e) return ''
      // ★ 绅士漫画的「下载配额用完」:站点对每个 IP 限制 24h 内 100 个文件。
      //   以前这类页面里找不到 FILE_KEY,于是报成 noServer1,再被翻成
      //   「请求被 EH 限速:等一会儿再点继续」—— 既不是 EH、也不是等一会儿就好。
      if (e === 'wnacgQuota') return this.$t('m.wnacgQuotaExhausted')
      // 原图被 EH 挡下(需要 GP):任务停在等待中,等额度恢复点「继续」接着下
      if (e === 'gp') return this.$t('m.downloadErrGpShort')
      // 取页链接一条都没收到:EH 限速 / 网络不通 —— 先说清原因,别让用户以为画廊没了
      if (e.startsWith('linksFailed')) return this.$t('m.downloadErrLinksFailed') + ' ' + e.replace(/^linksFailed:\s*/, '').slice(0, 100)
      // 单页重下时没解析到这一页的缩略图(EH 限速 / 页面结构变化 / 页号越界)
      if (e.startsWith('noThumbs')) return this.$t('m.downloadErrNoThumbs')
      if (e.startsWith('notImage')) return this.$t('m.downloadErrNotImage') + ' ' + e.replace(/^notImage:\s*/, '').slice(0, 120)
      // 后端返回的都是「代码」,这里必须一个不漏地翻成中文,绝不能把代码原样透出去。
      // 代码清单来自 index.js 的 eh-download-* 处理分支(见报告)。
      const map = {
        noPages: 'm.downloadErrNoPages',
        noPage: 'm.downloadErrNoPages',
        noUrl: 'm.downloadErrNoUrl',
        noImageUrl: 'm.downloadErrNoUrl',
        noPath: 'm.downloadNeedPath',
        noDir: 'm.downloadNeedPath',
        // 移动/重下时的两种「找不到」:分开说,别再一律甩「请先设置下载目录」
        noRecordDir: 'm.moveErrNoPath',
        srcMissing: 'm.moveErrSrcMissing',
        notLoggedIn: 'm.favoriteLoginNeeded',
        needLogin: 'm.favoriteLoginNeeded',
        alreadyMoved: 'm.downloadAlreadyMoved',
        timeout: 'm.downloadErrTimeout',
        network: 'm.errNetwork',
        notFound: 'm.errDownloadNotFound',
        foreignPath: 'm.errForeignPath',
        outsideDownloadPath: 'm.errForeignPath',
        libraryOffline: 'm.errLibraryOffline',
        badAction: 'm.errBadArgs',
        badArgs: 'm.errBadArgs',
        noIds: 'm.errBadArgs',
        noTarget: 'm.errBadArgs',
        badUrl: 'm.errBadUrl',
        // ---- 绅士漫画(Server1 / Server2)自己的错误码 ----
        // 以前这些码没有映射,会原样透出去变成「下载失败: noServer1」这种英文串,
        // 用户完全看不懂。现在逐个翻成具体原因。
        noServer1: 'm.wnacgErrNoServer1',
        noServer2: 'm.wnacgErrNoServer2',
        noWorkerApi: 'm.wnacgErrNoWorkerApi',
        noImages: 'm.wnacgErrNoImages',
        busy: 'm.errBusy',
        downloading: 'm.errBusy',
        canceled: 'm.errCanceled',
        empty: 'm.errEmpty',
        webMode: 'm.errWebMode'
      }
      const key = map[e]
      if (key) return this.$t(key)
      // Node/网络层的英文报错 → 中文
      const net = this.networkErrorText(e)
      if (net) return net
      // 实在认不出来:给一句中文,原始错误截短跟在后面(至少看得懂「下载出错了」)
      return this.$t('m.downloadErrGeneric', { detail: e.slice(0, 120) })
    },
    // 网络层错误的中文映射(node-fetch / undici 的报错都是英文)
    networkErrorText (e) {
      const s = String(e || '')
      if (!s) return ''
      if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(s)) return this.$t('m.downloadErrDns')
      if (/ETIMEDOUT|ESOCKETTIMEDOUT|timed?\s?out|timeout/i.test(s)) return this.$t('m.downloadErrTimeout')
      if (/ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|aborted/i.test(s)) return this.$t('m.downloadErrReset')
      if (/429|too many requests|rate.?limit/i.test(s)) return this.$t('m.downloadErrRateLimit')
      if (/403|forbidden/i.test(s)) return this.$t('m.downloadErrForbidden')
      if (/\b(5\d{2})\b/.test(s)) {
        const code = (/\b(5\d{2})\b/.exec(s) || [])[1] || '5xx'
        return this.$t('m.downloadErrServer', { code })
      }
      if (/certificate|SSL|TLS/i.test(s)) return this.$t('m.downloadErrSsl')
      return ''
    },
    // 下载记录每一行的「提示」:显示在状态(下载中/失败/…)右边,全中文
    downloadHintText (task) {
      if (!task) return ''
      // 收页链接阶段:左边那一格已经在显示「正在收集页链接:N 页…」,不重复
      if (task.phase === 'links' && task.status === 'downloading') return ''
      if ((task.fallback | 0) > 0) return this.$t('m.downloadFallback', { n: task.fallback | 0 })
      if (task.status === 'waiting' && task.error === 'gp') return this.$t('m.downloadErrGpShort')
      // ★★这一格是「失败原因」:真实原因永远优先。
      //   以前把缺页统计(「还缺 2 页(21-22),点「继续」补齐」)塞在最前面,
      //   把所有真实原因都盖掉了 —— 用户看到的就只剩一句页数统计。
      // 站点级封禁/IP 限速:照 JHenTai 的 pause 语义停在「等待中」,文案要说清「不是坏了,是等解封」
      if (task.status === 'waiting' && task.error === 'banned') return this.$t('m.downloadErrBannedShort')
      if (task.status === 'waiting' && task.error === 'imageLimit') return this.$t('m.downloadErrImageLimitShort')
      if (task.error) return this.downloadErrorText(task.error)
      // 没拿到任何具体原因时才兜底说缺口(至少让用户知道点「继续」能补齐)。
      // 缺口本身由封面圆环 / 进度条 / 页数体现,不需要再抢失败原因的位。
      if ((task.missing | 0) > 0) {
        return this.$t('m.downloadMissingShort', {
          n: task.missing | 0,
          ranges: task.missingRanges || ''
        })
      }
      return ''
    },
    downloadStatusText (status) {
      return this.$t({
        downloading: 'm.downloadStatusDownloading',
        paused: 'm.downloadStatusPaused',
        done: 'm.downloadStatusDone',
        failed: 'm.downloadStatusFailed',
        waiting: 'm.downloadStatusWaiting'
      }[status] || 'm.downloadStatusDownloading')
    },
    // 「删除记录和文件」要确认一下(会真删盘上的文件);「仅删除记录」不删文件,不问
    async deleteDownloadWithFiles (task) {
      try {
        await ElMessageBox.confirm(this.$t('m.downloadDeleteWithFilesConfirm'), this.$t('m.downloadDeleteRecordAndFiles'), { type: 'warning' })
      } catch (e) { return }
      this.downloadAction(task, 'deleteWithFiles')
    },
    async downloadAction (task, action) {
      // 绅士漫画任务的暂停 / 继续 / 重下 / 删除都走自己的通道(wancg-download-action),
      // 不能丢给 eh-download-action —— 它不认这个 id,只会报 notFound。
      if (task && task.source === 'wnacg') {
        if (!['pause', 'resume', 'restart', 'delete', 'deleteWithFiles'].includes(action)) return
        let rx = null
        try {
          rx = await ipcRenderer.invoke('wnacg-download-action', { id: task.id, action })
        } catch (e) {
          this.printMessage('error', this.$t('m.downloadFailed') + ': ' + this.ipcErrorText(e))
          return
        }
        if (!rx || !rx.ok) {
          if (rx && rx.error === 'notFound') this.refreshDownloadRecords()
          else if (rx && rx.error === 'alreadyMoved') this.printMessage('warning', this.$t('m.downloadAlreadyMoved'))
          else if (rx && rx.error !== 'badAction') this.handleDownloadError(rx)
          return
        }
        if (action === 'delete' || action === 'deleteWithFiles') this.removeDownloadRecord(task.id)
        else if (rx.task) this.upsertDownloadRecord(rx.task)
        else this.refreshDownloadRecords()
        return
      }
      let r = null
      try {
        r = await ipcRenderer.invoke('eh-download-action', { id: task.id, action })
      } catch (e) {
        // IPC 层抛的是英文原文(如 could not be cloned),统一翻成中文再提示
        this.printMessage('error', this.$t('m.downloadFailed') + ': ' + this.ipcErrorText(e))
        return
      }
      if (!r || !r.ok) {
        if (r && r.error === 'notFound') this.refreshDownloadRecords()
        // 已移到库里的记录不能续传:说清楚,并刷新列表(它的按钮状态也该变了)
        else if (r && r.error === 'alreadyMoved') {
          this.printMessage('warning', this.$t('m.downloadAlreadyMoved'))
          this.refreshDownloadRecords()
        } else this.handleDownloadError(r)
        return
      }
      if (action === 'delete' || action === 'deleteWithFiles') {
        // 打墓碑 + 摘记录:主进程随后还会广播 eh-download-removed(同一个方法,幂等)
        this.removeDownloadRecord(task.id)
      } else {
        this.refreshDownloadRecords()
      }
    },
    async clearDownloadRecords () {
      try {
        await ElMessageBox.confirm(this.$t('m.downloadClearConfirm'), this.$t('m.downloadClear'), { type: 'warning' })
      } catch (e) { return }
      await ipcRenderer.invoke('eh-download-clear')
      // 本地清空也要记时间戳(主进程的 eh-download-cleared 会再来一次,幂等)
      this.clearDownloadRecordsLocal()
      this.printMessage('success', this.$t('m.downloadCleared'))
    },
    // 「上次下载于 {time}」里的时间:下载记录表存的是 createdAt(ms),统一按本地短格式显示
    historyTimeText (rec) {
      const t = Number(rec && rec.createdAt)
      return t > 0 ? new Date(t).toLocaleString() : ''
    },
    // 下载通道失败的统一处理(主进程 B 线新增了 { hint, action, settingKey }):
    //   · hint   —— 已经翻成中文、说清「该干什么」的一句话,优先显示它
    //   · action —— 'open-setting' 时顺手把用户带到设置里的下载目录(noPath / foreignPath)
    handleDownloadError (r, fallbackKey = 'm.downloadFailed') {
      if (!r) { this.printMessage('error', this.$t(fallbackKey)); return }
      const text = r.hint
        || this.downloadErrorText(r.error)
        || (r.error ? this.$t(fallbackKey) + ': ' + r.error : this.$t(fallbackKey))
      this.printMessage('error', text)
      if (r.action === 'open-setting') this.openDownloadSetting(r.settingKey || 'downloadPath')
    },
    // 打开设置面板并定位到「下载目录」。
    // 下载设置的实际位置:设置 → 功能设置(tab name = 'translation') → 左侧「下载」子页。
    // 子页由 Setting.vue 的 activeFeature 控制,已随本次改动一起 defineExpose 出来,
    // 这里赋值 'download' 就能直接落到「下载」子页(不用再让用户自己点)。
    openDownloadSetting (settingKey = 'downloadPath') {
      const ref = this.$refs.SettingRef
      if (!ref) return
      try {
        ref.dialogVisibleSetting = true
        ref.activeSettingPanel = 'translation'
        // activeFeature 是 ref,经 expose proxy 赋值会被 proxyRefs 解包 → 等价于 .value = 'download'
        ref.activeFeature = 'download'
      } catch (e) { /* 只读账户没有这个面板时忽略 */ }
      if (settingKey !== 'downloadPath') {
        // 目前只有下载目录一个落点,留个显式分支方便以后扩展
        console.warn('[download] 未知的设置落点:' + String(settingKey))
      }
    },
    async openDownloadFolder () {
      const dir = String(this.setting.downloadPath || '').trim()
      if (!dir) {
        this.printMessage('warning', this.$t('m.downloadNeedPath'))
        this.openDownloadSetting('downloadPath')
        return
      }
      try {
        const r = await ipcRenderer.invoke('open-path', dir)
        if (!r || !r.ok) this.printMessage('info', this.$t('m.downloadOpenFolderManual') + ': ' + dir)
      } catch (e) { this.printMessage('info', this.$t('m.downloadOpenFolderManual') + ': ' + dir) }
    },
    // 整本下载(original = 是否下原图)。没设下载目录时先提示去设置里选。
    // 打开下载弹窗(位置/名称/原图);确定后回到 startGalleryDownload
    openDownloadDialog (book) {
      if (!book) return
      // 设置里勾了「使用默认下载地址和名称」:不弹窗,直接按设置里的目录 + 默认名称下载
      if (this.setting.downloadUseDefault) {
        this.startGalleryDownload(book, false, { title: this.defaultDownloadName(book), saveDir: '' })
        return
      }
      this.$refs.DownloadDialogRef.open(book)
    },
    // 默认下载名称:按界面语言挑标题(中文→中文名,日文→日文名,其它→原名),没有再依次退
    defaultDownloadName (book) {
      const b = book || {}
      const cn = String(b.title_cn || '').trim()
      const jp = String(b.title_jpn || '').trim()
      const raw = String(b.title || '').trim()
      const lang = String((this.setting && this.setting.language) || '').toLowerCase()
      if (lang.startsWith('zh')) return cn || jp || raw
      if (lang.startsWith('ja')) return jp || cn || raw
      return raw || jp || cn
    },
    startGalleryDownloadFromDialog ({ book, original, title, saveDir }) {
      this.startGalleryDownload(book, original, { title, saveDir })
    },
    async startGalleryDownload (book, original, opts = {}) {
      const wantDir = String(opts.saveDir || '').trim() || String(this.setting.downloadPath || '').trim()
      if (!wantDir) {
        this.printMessage('warning', this.$t('m.downloadNeedPath'))
        this.openDownloadSetting('downloadPath')
        return
      }
      // 发起前先查下载记录表(与绅士漫画同口径):主进程也会查(那是权威),
      // 这里提前查只是为了不让「已开始下载」和「重复」两条提示互相打架。
      let ignoreHistory = !!(opts && opts.ignoreHistory)
      if (!ignoreHistory) {
        try {
          const pre = await ipcRenderer.invoke('download-history-check', { url: book && book.url })
          if (pre && pre.hit) {
            if (this.setting.downloadHistorySkipDup) {
              this.printMessage('info', this.$t('m.dlHistorySkipTip', { title: this.getDisplayTitle(book) }))
              return
            }
            if (this.setting.downloadHistoryWarnOnDup) {
              try {
                await ElMessageBox.confirm(
                  this.$t('m.dlHistoryDupConfirm', { title: this.getDisplayTitle(book), time: this.historyTimeText(pre && pre.hit) }),
                  this.$t('m.dlHistoryDupTitle'),
                  { type: 'warning', confirmButtonText: this.$t('m.dlHistoryStillDownload'), cancelButtonText: this.$t('m.cancel') }
                )
              } catch (e) { return }
              ignoreHistory = true
            }
          }
        } catch (e) { /* 查重失败就当没重复,不阻断下载 */ }
      }
      try {
        // 下载时把**画廊标签一起带上**(下载记录要显示、移到本地库时写进书库)。
        // 手上没有标签(从阅读器/别的入口进来)就现拉一次详情页解析出来。
        let tags = (book && book.tags && Object.keys(book.tags).length) ? book.tags : null
        let category = (book && book.category) || ''
        let titleJpn = (book && book.title_jpn) || ''
        let rating = Number(book && book.rating) || 0
        if (!tags && book && book.url) {
          try {
            const host = String(book.url).replace(/^https?:\/\//i, '').split('/')[0] || EX_HOST
            const detail = parseGalleryDetail(await this.fetchExHtml(book.url), host)
            if (detail && detail.ok) {
              if (detail.tags && Object.keys(detail.tags).length) tags = detail.tags
              if (!category) category = detail.category || ''
              if (!titleJpn) titleJpn = detail.titleJpn || ''
              if (!rating) rating = Number(detail.rating) || 0
            }
          } catch (e) { /* 标签拿不到也不影响下载 */ }
        }
        const r = await ipcRenderer.invoke('eh-download-gallery', {
          url: book.url,
          // 下载弹窗里改过的名字优先(它同时决定文件夹名);没给就按老规矩
          title: String((opts && opts.title) || '').trim() || book.title || book.title_jpn || '',
          cover: book.coverPath || '', original: !!original,
          saveDir: String((opts && opts.saveDir) || '').trim(),
          // ⚠ 必须转成纯对象:tags 来自 book.tags(Vue 响应式 Proxy)/ detail.tags,
          //   直接传给 ipcRenderer.invoke 会 structural-clone 失败 →「An object could not be cloned」
          tags: JSON.parse(JSON.stringify(tags || {})), category, titleJpn, rating,
          // EH 标注的页数:links 收集不全时后端用它兜底 total(否则封面会显示 235/218)
          pageCount: Number(book && book.pageCount) || Number(book && book.filecount) || 0,
          ignoreHistory
        })
        const title = this.getDisplayTitle(book)
        // 后端兜底的两条:记录表命中(前端预查漏了 / 内存任务之外的历史)
        if (r && r.skippedDuplicate) {
          this.printMessage('info', this.$t('m.dlHistorySkipTip', { title }))
          return
        }
        if (r && r.duplicateInHistory) {
          try {
            await ElMessageBox.confirm(
              this.$t('m.dlHistoryDupConfirm', { title, time: this.historyTimeText(r.history) }),
              this.$t('m.dlHistoryDupTitle'),
              { type: 'warning', confirmButtonText: this.$t('m.dlHistoryStillDownload'), cancelButtonText: this.$t('m.cancel') }
            )
          } catch (e) { return }
          // 只重入一次:重入时带 ignoreHistory,后端不会再拦
          return this.startGalleryDownload(book, original, { ...opts, ignoreHistory: true })
        }
        if (!r || !r.ok) { this.handleDownloadError(r); return }
        // 同一本画廊已经有任务:不新建记录,只刷新那条的进度 + 说清为什么没新建
        if (r.duplicate) {
          if (r.task) this.upsertDownloadRecord(r.task)
          if (r.duplicateReason === 'running') this.printMessage('info', this.$t('m.ehDlDupRunning', { title }))
          else if (r.duplicateReason === 'done') this.printMessage('info', this.$t('m.ehDlDupDone', { title }))
          else this.printMessage('success', this.$t('m.ehDlDupResumed', { title }))
          return
        }
        this.upsertDownloadRecord(r.task)
        this.printMessage('success', this.$t('m.downloadStarted'))
        // 用户要求:添加下载后**不要**自动弹出任务记录面板,任务在记录里看得到
      } catch (e) {
        this.printMessage('error', this.$t('m.downloadFailed') + ':' + this.ipcErrorText(e))
      }
    },
    // 阅读器里「下载本页 / 本页原图」:地址由阅读器传过来(它已经解析过这一页)
    async downloadCurrentPage ({ url, originalUrl, pageUrl, original, name }) {
      if (!String(this.setting.downloadPath || '').trim()) {
        this.printMessage('warning', this.$t('m.downloadNeedPath'))
        this.openDownloadSetting('downloadPath')
        return
      }
      try {
        const r = await ipcRenderer.invoke('eh-download-page', { url, originalUrl, pageUrl, original: !!original, name })
        if (r && r.ok) this.printMessage('success', this.$t('m.downloadSaved') + ': ' + r.path)
        else this.handleDownloadError(r)
      } catch (e) {
        this.printMessage('error', this.$t('m.downloadFailed') + ': ' + this.ipcErrorText(e))
      }
    },

    // ---------- 卡片右下角「种子」按钮:只查有种子没种子 ----------
    // EH 的列表页不带种子信息,只能挨个问 gallerytorrents.php。所以:
    //   ①只查当前渲染出来的在线卡片 ②并发 2、每次间隔 500ms,别把 EH 打急
    //   ③结果缓存在本机 localStorage(7 天内不再重复问)
    readTorrentCache () {
      try { return JSON.parse(localStorage.getItem('emmTorrentCounts') || '{}') } catch (e) { return {} }
    },
    writeTorrentCache (url, n) {
      try {
        const cache = this.readTorrentCache()
        cache[url] = { n, t: Date.now() }
        // 顺手清掉 30 天前的,免得这个键无限长
        const now = Date.now()
        for (const k of Object.keys(cache)) if (now - (cache[k].t || 0) > 30 * 86400000) delete cache[k]
        localStorage.setItem('emmTorrentCounts', JSON.stringify(cache))
      } catch (e) { /* 隐私模式等写不了就算了 */ }
    },
    applyTorrentCount (url, n) {
      for (const b of this.bookList) {
        if (b && b.online && b.url === url && b.torrentCount !== n) b.torrentCount = n
      }
    },
    queueTorrentChecks () {
      if (!this.onlineActive) return
      const cache = this.readTorrentCache()
      const now = Date.now()
      for (const book of this.visibleRenderedBookList) {
        if (!book || !book.online || !book.url || book.torrentCount !== undefined) continue
        if (this.torrentPending.has(book.url) || this.torrentQueue.includes(book.url)) continue
        const hit = cache[book.url]
        // 缓存命中(7 天内)直接用,不再请求
        if (hit && hit.n !== undefined && now - (hit.t || 0) < 7 * 86400000) {
          book.torrentCount = hit.n | 0
          continue
        }
        this.torrentPending.add(book.url)
        this.torrentQueue.push(book.url)
      }
      this.drainTorrentQueue()
    },
    drainTorrentQueue () {
      while (this.torrentRunning < 2 && this.torrentQueue.length) {
        const url = this.torrentQueue.shift()
        this.torrentRunning += 1
        ipcRenderer.invoke('eh-torrent-count', { url })
          .then(r => {
            const n = (r && r.ok) ? (r.count | 0) : 0
            this.writeTorrentCache(url, n)
            this.applyTorrentCount(url, n)
          })
          .catch(() => { this.applyTorrentCount(url, 0) })
          .finally(() => {
            this.torrentPending.delete(url)
            this.torrentRunning -= 1
            setTimeout(() => this.drainTorrentQueue(), 500)
          })
      }
    },

    // ---------- 种子(JHenTai EHGalleryTorrentsDialog)----------
    async openTorrentDialog (book) {
      this.torrentDialogVisible = true
      this.torrentLoading = true
      this.torrentList = []
      try {
        const r = await ipcRenderer.invoke('eh-torrents', { url: book.url })
        this.torrentList = (r && r.torrents) || []
        if (!this.torrentList.length) this.printMessage('info', this.$t('m.torrentNone'))
      } catch (e) {
        this.printMessage('error', this.$t('m.torrentFailed'))
      } finally {
        this.torrentLoading = false
      }
    },
    // 用种子下载:交给系统默认 BT 客户端。
    // ⚠ 用**磁力链接**而不是 .torrent 直链:磁力链接交给 BT 客户端能直接开始,
    //   直链还要走一次 HTTP 下载再交出去(而且 ehtracker 的直链带一次性 token,容易失效)。
    async openTorrent (tr) {
      if (!tr) return
      const target = tr.magnet || tr.url
      if (!target) return
      if (window.__WEB_MODE__) { window.open(target, '_blank', 'noopener'); return }
      const r = await ipcRenderer.invoke('open-url', target).catch(() => ({ ok: false }))
      if (!r || !r.ok) {
        try { window.open(target, '_blank', 'noopener') } catch (e) { this.printMessage('error', this.$t('m.openFailed')) }
      }
    },
    // 种子标题点击:**用浏览器打开磁力链接**(相当于在地址栏输入 magnet:?xt=urn:btih:...)。
    // ⚠ 以前这里是打开 tr.url(.torrent 直链)—— 与要求不符。
    //   用户要的是磁力链接本身,浏览器/外部工具按 magnet: 协议接手。
    async openTorrentInBrowser (tr) {
      if (!tr) return
      const target = tr.magnet || tr.url
      if (!target) return
      // 网页版/容器:没有桌面壳,直接让浏览器打开 magnet(浏览器会弹"交给 BT 客户端")
      if (window.__WEB_MODE__) { window.open(target, '_blank', 'noopener'); return }
      // 桌面版:交系统外壳。失败(没装 BT 客户端 / 协议未注册)时退回浏览器打开,
      // 至少不会"点了没反应"。
      const r = await ipcRenderer.invoke('open-url', target).catch(() => ({ ok: false }))
      if (!r || !r.ok) {
        try { window.open(target, '_blank', 'noopener') } catch (e) { this.printMessage('error', this.$t('m.openFailed')) }
      }
    },
    async copyTorrentMagnet (tr) {
      if (!tr || !tr.magnet) return
      // 网页版(局域网 http)不是安全上下文,复制要靠 textarea 兜底;失败时明确告诉用户
      const ok = await ipcRenderer.invoke('copy-text-to-clipboard', tr.magnet).catch(() => false)
      if (ok === false) this.printMessage('error', this.$t('m.copyFailed'))
      else if (tr.url) this.printMessage('success', this.$t('m.torrentCopied'))
      else this.printMessage('success', this.$t('m.torrentCopied'))
    },

    // ---------- EH 账号收藏 ----------
    // 点卡片上的收藏星:已收藏 → 取消;没收藏 → 打开收藏夹选择
    async onOnlineFavorite (book) {
      // 绅士漫画:星标 = 站点自己的「加入書架」,点一下开、再点一下关,没有 EH 那套收藏夹分类
      if (book && isWnacgUrl(book.url)) return this.toggleWnacgShelf(book)
      if (book.favcat != null) {
        const ok = await this.setOnlineFavorite(book, 0, true)
        if (ok) {
          book.favcat = null
          this.printMessage('success', this.$t('m.favoriteRemoved'))
        }
        return
      }
      this.openFavoritePicker(book)
    },
    // ---------- 绅士漫画:下载(阅读 = 下拉阅读逐页图;Server1/2 = 站点下载页两条线路) ----------
    // 保存目录只认设置里的「下载文件夹」:判定放在主进程(它读的是刚保存的最新设置)。
    // 这里不做前端预判 —— App 的 this.setting 只在启动时加载一次,用户在设置里填完路径后
    // 并不会同步过来,前端预判会把「明明填好了」误报成没填。
    // 进度由主进程广播 eh-download-progress 直接进「下载记录」右栏,这里只处理最终结果。
    // opts.ignoreHistory = true 时跳过「下载记录表」查重(用户确认「仍要下载」后重入)
    async startWnacgDownload (book, mode, opts = {}) {
      // ★「添加下载任务」的提示放在发起之前。
      //   为什么不能等返回值:主进程的 wnacg-download 会**等整本跑完才 resolve**
      //   (它是长作业),等它回来再说「已开始」等于任务都结束了才提示。
      //   这里先给一句「已加入队列」,后续进度/成败全部由右侧任务记录呈现。
      const modeLabel = { read: '阅读', server1: 'Server 1', server2: 'Server 2' }[mode] || mode
      // opts.quiet:批量下载(合集多话)时用 —— 不再逐条提示「已加入队列」,
      // 也不再逐条弹「重复下载?」确认框(几话就弹几次没法用);查重仍由主进程把关。
      const quiet = !!(opts && opts.quiet)
      // ★ 先自动查一次下载记录表(明文提示放在真正发起之前,避免「提示已加入」之后才说重复)。
      //   主进程也会查(那是权威),这里提前查只是为了不让「已加入队列」和「重复」提示互相打架。
      if (!quiet && !(opts && opts.ignoreHistory)) {
        try {
          const pre = await ipcRenderer.invoke('download-history-check', { url: book && book.url })
          if (pre && pre.hit) {
            let skip = false
            if (this.setting.downloadHistorySkipDup) {
              skip = true
              this.printMessage('info', this.$t('m.dlHistorySkipTip', { title: this.getDisplayTitle(book) }))
            } else if (this.setting.downloadHistoryWarnOnDup) {
              try {
                await ElMessageBox.confirm(
                  this.$t('m.dlHistoryDupConfirm', { title: this.getDisplayTitle(book), time: this.historyTimeText(pre && pre.hit) }),
                  this.$t('m.dlHistoryDupTitle'),
                  { type: 'warning', confirmButtonText: this.$t('m.dlHistoryStillDownload'), cancelButtonText: this.$t('m.cancel') }
                )
              } catch (e) { skip = true }
            }
            if (skip) return
          }
        } catch (e) { /* 查重失败就当没重复,不阻断下载 */ }
      }
      if (!quiet) this.printMessage('success', this.$t('m.wnacgDlQueued', { mode: modeLabel }))
      try {
        const res = await ipcRenderer.invoke('wnacg-download', {
          book: {
            id: book.id,
            url: book.url,
            title: this.getDisplayTitle(book),
            cover: book.coverPath || book.cover || '',
            // 手上已经解析过的标签先带过去(列表页没有、详情页有):
            // 主进程还会自己抓一次详情页补齐,这里只是不让它一条标签都没有。
            // ⚠ 必须转成纯对象再跨进程:book.tags 是响应式 Proxy,直接传会 structural-clone 失败。
            tags: JSON.parse(JSON.stringify(book.tags || {})),
            category: book.category || '',
            categoryName: book.categoryName || ''
          },
          mode,
          ignoreHistory: !!(opts && opts.ignoreHistory)
        })
        // 广播可能因为 SSE 掉线漏掉一两条:最终状态用返回值再兜底写一次
        if (res && res.task) this.upsertDownloadRecord(res.task)
        // ★用户要求:下载**完成**不弹提示(进度和结果都在右侧「任务记录」里看),
        //   改成「添加任务的这一刻」给一句反馈 —— 点了下载立刻知道它进了队列。
        //   注意:wnacg-download 是「跑完整本才返回」的(IPC 会等到作业结束),
        //   所以这里的 res 其实是**最终结果**;要提示「已加入」只能在调用前就说。
        if (res && res.ok) {
          // 成功不再提示
        } else if (res && res.error === 'needPath') {
          // 没填「下载文件夹」:不发任何网络请求,只提示去设置里填
          this.printMessage('error', this.$t('m.wnacgDlNeedPath'))
        } else if (res && res.error === 'canceled') {
          // 用户取消了目录选择:不打扰
        } else {
          // 后端回的是代码(noServer1 / noImages / badUrl …):翻成人话再显示,
          // 以前是「下载失败: noServer1」这种英文串
          const text = this.downloadErrorText(res && res.error)
          this.printMessage('error', text ? this.$t('m.wnacgDlFail') + ':' + text : this.$t('m.wnacgDlFail'))
        }
      } catch (e) {
        this.printMessage('error', this.$t('m.wnacgDlFail') + ': ' + String((e && e.message) || e))
      }
    },
    // ---------- 绅士漫画合集:多选下载 / 阅读某一话 ----------
    // ★ 合集里的多话要「**依次加入队列**」,而不是等着前一本下完才加下一本。
    //   以前是这样:
    //       for (const c of list) { await this.startWnacgDownload(...) }
    //   而 startWnacgDownload 内部 await 的是 wnacg-download ——
    //   那是个**长作业 IPC,要等整本 zip 下完才 resolve**(本文件里到处都有这条注释)。
    //   于是「选了 5 话」实际表现成:下完第 1 话才开始下第 2 话,
    //   用户看到任务记录里永远只有一条,还以为「只下载了合集里的一个」。
    //   现在:并发地把所有话都**先建好任务**(主进程的 wnacgZipSlot 本来就保证
    //   zip 下载串行执行,后加的任务会自然排队,不会真的并发打站点)。
    //   ⚠ 用 Promise.allSettled 而不是 await 循环:一次把请求都发出去,
    //     每个请求各自立刻建记录 + 广播 → 任务记录里立刻能看到全部 N 条「排队中」。
    async startSeriesDownload (chapters, mode) {
      const list = Array.isArray(chapters) ? chapters.filter(c => c && c.url) : []
      if (!list.length) return
      const m = ['read', 'server1', 'server2'].includes(mode) ? mode : 'read'
      // 先提示一次总数(避免每话都弹一条「已加入队列」刷屏)
      const modeLabel = { read: '阅读', server1: 'Server 1', server2: 'Server 2' }[m] || m
      this.printMessage('success', this.$t('m.seriesDlQueued', { n: list.length, mode: modeLabel }))
      // 逐条发起(不 await 结果):让主进程自己按 wnacgZipSlot 串行排队
      const jobs = list.map(c => this.startWnacgDownload(
        { id: 'wnacg:' + (c.chid || Date.now() + Math.random()), url: c.url, title: c.title, cover: '', tags: {} },
        m,
        { quiet: true }
      ))
      await Promise.allSettled(jobs)
    },
    // ---------- 绅士漫画合集:打开「和本地合集一样的抽屉」 ----------
    // 抽屉本身复用 collection-bottom-drawer + BookCard 那套渲染,这里只是把
    // 「每一话」映射成一张卡(cover/title/页数齐了,BookCard 直接就能画)。
    async openWnacgSeriesDrawer (book) {
      if (!book || !book.url) return
      if (this._seriesDrawerBusy) return
      this._seriesDrawerBusy = true
      // ★ 先弹抽屉、再加载(用户要求):
      //   以前要等「抓合集页 → 解析章节 → 逐话补封面」全做完才 setVisible,
      //   绅士漫画那边站点慢的时候就是几秒没反应,像点了没生效。
      //   现在点下去的这一刻先把空抽屉 + 标题摆出来(带 loading),数据回来再填。
      this.seriesDrawerMode = true
      this.openCollectionTitle = book.title || ''
      this.openCollectionId = book.id || ''
      this.openCollectionBookList = []
      this.collectionDrawerList = []
      this.collectionDrawerLoading = true
      this.drawerVisibleCollection = true
      try {
        const host = String(book.url).replace(/^https?:\/\//i, '').split('/')[0] || 'www.wnacg.com'
        let html = await ipcRenderer.invoke('get-ex-webpage', { url: book.url, cookie: String(this.setting.wnacgCookie || '') })
        if (!html || wnacgHtmlLooksBroken(html)) {
          try { html = await ipcRenderer.invoke('get-ex-webpage', { url: book.url, cookie: '' }) } catch (e) { /* 忽略 */ }
        }
        const detail = parseWnacgDetail(html || '', host)
        const chapters = (detail.series && detail.series.chapters) || []
        if (chapters.length < 2) {
          // 解析完才发现只有一话(不是合集):收起抽屉,按普通在线书打开
          this.drawerVisibleCollection = false
          this.seriesDrawerMode = false
          this.openContentView(book)
          return
        }
        // 每话映射成一张「书」卡:字段和本地书同口径,BookCard 不用改
        // ★ 先不补封面就把卡片铺出来(标题/话号/链接都已经有),封面在后台慢慢补 ——
        //   卡片是同一批对象引用,补到 coverPath 时界面就地更新,不用整块重建。
        const cards = chapters.map((c, i) => ({
          id: 'wnacg-ch:' + (c.chid || i),
          online: true,
          site: 'wnacg',
          url: c.url,
          type: 'online',
          filepath: c.url,
          title: c.title || (c.order || ''),
          title_jpn: '',
          title_cn: '',
          // 卡片左下角那颗角标显示话号(「第1話」),一眼看得出顺序
          category: c.order || '',
          coverPath: c.coverPath || '',
          pageCount: c.pageCount || null,
          filecount: c.pageCount || null,
          rating: 0,
          readCount: 0,
          tags: {},
          status: 'tagged',
          mark: false,
        }))
        this.openCollectionBookList = cards
        this.collectionDrawerList = cards.slice()
        this.collectionDrawerLoading = false
        // 封面/页数(每话一页,并发 3):回来以后就地补到卡片上。
        // ⚠ 封面失败不能连累已经铺好的卡片 —— 单独兜住,吞掉错误。
        try {
          const views = await this.buildSeriesViews(chapters)
          const byUrl = new Map((views || []).map(v => [v && v.url, v]))
          for (const card of cards) {
            const v = byUrl.get(card.url)
            if (!v) continue
            if (v.coverPath) card.coverPath = v.coverPath
            if (v.pageCount) {
              card.pageCount = v.pageCount
              card.filecount = v.pageCount
            }
          }
          this.collectionDrawerList = cards.slice()
        } catch (e) { /* 封面补不上就空着,不打扰 */ }
      } catch (e) {
        // 抓页面失败:抽屉收起来(别留一个永远转圈的壳),照旧给错误提示
        this.drawerVisibleCollection = false
        this.seriesDrawerMode = false
        this.printMessage('error', this.$t('m.wnacgFailed') + ': ' + String((e && e.message) || e))
      } finally {
        this.collectionDrawerLoading = false
        this._seriesDrawerBusy = false
      }
    },
    // 卡片右键「下载」:合集要先抓章节列表(列表页不带章节),再弹多选
    async openSeriesDownloadPickFromBook (book) {
      if (!book || !book.url) return
      try {
        const host = String(book.url).replace(/^https?:\/\//i, '').split('/')[0] || 'www.wnacg.com'
        let html = await ipcRenderer.invoke('get-ex-webpage', { url: book.url, cookie: String(this.setting.wnacgCookie || '') })
        if (!html || wnacgHtmlLooksBroken(html)) {
          try { html = await ipcRenderer.invoke('get-ex-webpage', { url: book.url, cookie: '' }) } catch (e) { /* 忽略 */ }
        }
        const detail = parseWnacgDetail(html || '', host)
        const chapters = (detail.series && detail.series.chapters) || []
        if (chapters.length < 2) {
          // 不是合集:退回直接下载
          this.startWnacgDownload(book, 'read')
          return
        }
        // 顺手把封面也备上(多选弹窗要显示预览图)
        const views = await this.buildSeriesViews(chapters)
        this.seriesPicker = { visible: true, chapters: views, preset: [], mode: 'read' }
      } catch (e) {
        this.printMessage('error', this.$t('m.wnacgFailed') + ': ' + String((e && e.message) || e))
      }
    },
    // 给章节列表补封面(并发 3,和界面里那条路径同一套)
    async buildSeriesViews (chapters) {
      const list = Array.isArray(chapters) ? chapters.filter(c => c && c.url) : []
      const covers = {}
      const queue = list.slice()
      const worker = async () => {
        for (;;) {
          const c = queue.shift()
          if (!c) return
          try {
            const host = String(c.url).replace(/^https?:\/\//i, '').split('/')[0] || 'www.wnacg.com'
            const html = await ipcRenderer.invoke('get-ex-webpage', { url: c.url, cookie: String(this.setting.wnacgCookie || '') })
            const cover = parseWnacgChapterCover(html || '', host)
            if (cover) covers[c.chid] = cover
          } catch (e) { /* 单话失败不影响其它 */ }
        }
      }
      await Promise.all([worker(), worker(), worker()])
      return list.map(c => ({ ...c, coverPath: covers[c.chid] || '' }))
    },
    // 多选下载弹窗(详情大弹窗里那颗下载按钮用)
    openSeriesDownloadPick (chapters, mode, preset) {
      this.seriesPicker = {
        visible: true,
        chapters: Array.isArray(chapters) ? chapters.slice() : [],
        // 右键某一话时预选那一话;从按钮进来则默认全选
        preset: Array.isArray(preset) ? preset.slice() : [],
        mode: ['read', 'server1', 'server2'].includes(mode) ? mode : 'read',
      }
    },
    confirmSeriesDownloadPick ({ chapters, mode }) {
      this.seriesPicker.visible = false
      this.startSeriesDownload(chapters, mode)
    },
    // 在应用内的在线阅读器里打开某一话(合集里的章节)
    // 在应用内阅读器里打开绅士漫画某一话。
    // ★阅读器取的是 **作品页** 的 aid(它去 /photos-item-aid-<aid>.html 拉整本图片列表);
    //   传阅读页(photos-slide-aid-<chid>-sid-...)会解析不出 aid → badUrl,阅读器打不开。
    openWnacgChapterInReader (url, title) {
      if (!url) return
      const link = String(url)
      // 阅读页 -> 作品页:/photos-slide-aid-<chid>-sid-<sid>.html  =>  /photos-index-aid-<chid>.html
      const slide = /photos-slide-aid-(\d+)-sid-\d+\.html/i.exec(link)
      const idx = /photos-index-aid-(\d+)\.html/i.exec(link)
      const aid = (slide && slide[1]) || (idx && idx[1]) || ''
      const host = link.replace(/^https?:\/\//i, '').split('/')[0] || String(this.setting.wnacgHost || 'www.wnacg.com')
      const target = aid ? ('https://' + host + '/photos-index-aid-' + aid + '.html') : link
      try {
        const viewer = this.$refs.InternalViewerRef
        const book = { id: 'wnacg-ch:' + aid, online: true, url: target, type: 'online', filepath: target, title: title || '', site: 'wnacg' }
        if (viewer && typeof viewer.viewManga === 'function') {
          viewer.viewManga(book, '100%', 0, { skipHistory: true, skipSave: true })
          return
        }
      } catch (e) { /* 退回浏览器 */ }
      ipcRenderer.invoke('open-url', link)
    },

    // ---------- 绅士漫画:加入 / 移除「我的书架」 ----------
    // 站点没有可以直接调的接口:入口是一个弹窗页 /users-addfav-id-<aid>.html,
    // 登录后里面是 form(可能带「收藏夹分类」下拉)。这里把弹窗页取回来解析,
    // 再让主进程按它自己的 action / 字段提交 —— 站点改字段时不用改代码。
    async toggleWnacgShelf (book) {
      const cookie = String(this.setting.wnacgCookie || '')
      if (!cookie) {
        this.printMessage('error', this.$t('m.wnacgShelfNeedLogin'))
        return
      }
      const host = wnacgHost(this.setting)
      const aid = wnacgAidOf(book.url)
      if (!aid) {
        this.printMessage('error', this.$t('m.wnacgShelfFailed'))
        return
      }
      const dialogUrl = 'https://' + host + '/users-addfav-id-' + aid + '.html'
      const html = await this.fetchWnacgHtml(dialogUrl)
      if (!html) { this.reportWnacgError(); return }
      const dlg = parseWnacgFavDialog(html, host)
      if (dlg.needLogin) {
        this.printMessage('error', this.$t('m.wnacgShelfNeedLogin'))
        return
      }
      // 已在书架(站点回「你已經收藏過了」,或弹窗带「移除」入口):这一下就是取消。
      // 移除只认 fav_del-id(收藏记录 id),所以要去书架第一页按 aid 找一遍。
      if (dlg.already || dlg.removeUrl) {
        let delUrl = dlg.removeUrl || ''
        if (!delUrl) {
          const shelfHtml = await this.fetchWnacgHtml('https://' + host + '/users-users_fav.html')
          if (shelfHtml) delUrl = findWnacgFavDel(shelfHtml, aid, host)
        }
        if (!delUrl) {
          book.favcat = 0
          book.inShelf = true
          this.printMessage('info', this.$t('m.wnacgShelfAlready'))
          return
        }
        const r = await ipcRenderer.invoke('post-ex-form', {
          url: delUrl, method: 'GET', cookie, referer: book.url
        })
        if (r && !/失敗|失败|錯誤|错误/.test(String(r))) {
          book.favcat = null
          book.inShelf = false
          this.printMessage('success', this.$t('m.wnacgShelfRemoved'))
          this.refreshWnacgShelfIfActive()
        } else {
          this.printMessage('error', this.$t('m.wnacgShelfFailed'))
        }
        return
      }
      if (!dlg.form) {
        this.printMessage('error', this.$t('m.wnacgShelfFailed'))
        return
      }
      const res = await ipcRenderer.invoke('post-ex-form', {
        url: dlg.form.action || dialogUrl,
        method: dlg.form.method,
        fields: dlg.form.fields,
        cookie,
        referer: dialogUrl
      })
      if (!res) {
        this.printMessage('error', this.$t('m.wnacgShelfFailed'))
        return
      }
      const text = String(res)
      // 站点回的内容不统一:只认「明确失败」的字样,其余当作成功
      if (/請選擇收藏分類|请选择收藏分类/.test(text)) {
        this.printMessage('error', this.$t('m.wnacgShelfNeedCategory'))
        return
      }
      if (/失敗|失败|錯誤|错误|請先登錄|请先登录/.test(text)) {
        this.printMessage('error', this.$t('m.wnacgShelfFailed'))
        return
      }
      book.favcat = 0
      book.inShelf = true
      this.printMessage('success', this.$t('m.wnacgShelfAdded'))
      this.refreshWnacgShelfIfActive()
    },
    // 正停在「我的书架」时,加/删完要重新拉一次,否则列表要等手动刷新
    refreshWnacgShelfIfActive () {
      if (!this.wnacgActive || this.wnacgSection !== 'shelf') return
      this.clearOnlineListForReload()
      this.loadOnlineList(true)
    },
    async openFavoritePicker (book) {
      this.favoritePickerBook = book
      this.favoritePickerVisible = true
      this.favoriteCategoryLoading = true
      try {
        const r = await ipcRenderer.invoke('eh-favorite-categories')
        this.favoriteCategoryList = (r && r.categories) || []
        if (!this.favoriteCategoryList.length) {
          // 拿不到分类(没登录 / 网络不通)就退化成「收藏夹 1」,至少能收藏
          this.favoriteCategoryList = Array.from({ length: 10 }, (_, i) => ({ index: i, name: 'Favorite ' + i, count: -1 }))
        }
      } catch (e) {
        this.favoriteCategoryList = Array.from({ length: 10 }, (_, i) => ({ index: i, name: 'Favorite ' + i, count: -1 }))
      } finally {
        this.favoriteCategoryLoading = false
      }
    },
    setOnlineFavorite (book, favcat, remove) {
      return ipcRenderer.invoke('eh-set-favorite', { url: book.url, favcat, remove }).then(r => {
        if (!r || !r.ok) {
          this.printMessage('error', (r && r.error === 'notLoggedIn') ? this.$t('m.favoriteLoginNeeded') : ((r && r.error) || this.$t('m.favoriteFailed')))
          return false
        }
        return true
      }).catch(() => {
        this.printMessage('error', this.$t('m.favoriteFailed'))
        return false
      })
    },
    async pickFavorite (index) {
      const book = this.favoritePickerBook
      this.favoritePickerVisible = false
      if (!book) return
      if (await this.setOnlineFavorite(book, index, false)) {
        book.favcat = index
        this.printMessage('success', this.$t('m.favoriteAdded'))
      }
    },
    async removeFavoriteFromPicker () {
      const book = this.favoritePickerBook
      this.favoritePickerVisible = false
      if (!book) return
      if (await this.setOnlineFavorite(book, 0, true)) {
        book.favcat = null
        this.printMessage('success', this.$t('m.favoriteRemoved'))
      }
    },

    // 清空历史(带确认):只清当前来源,别的站点的历史不受影响
    async clearHistory () {
      const site = this.wnacgActive ? 'wnacg' : (this.onlineActive ? 'eh' : 'local')
      try {
        await ElMessageBox.confirm(
          this.$t('m.historyClearConfirmSite', { site: this.boxLabel || this.$t('m.recentReadOnly') }),
          this.$t('m.historyClear'), { type: 'warning' })
      } catch (e) {
        return
      }
      clearReadRecords(site)
      this.printMessage('success', this.$t('m.historyCleared'))
      this.handleSortChange(this.sortValue, this.bookList)
    },
    // 在线库:工具栏的「重新加载」(在线模式下扫描按钮就是它)
    // ★用户反馈「点了要卡半天才刷新,像卡死」:以前 loadOnlineList(true) 会先打 EH 请求,
    //   期间旧列表原样不动、也没有任何「正在加载」的反馈。
    //   现在:立刻清空 + 显示骨架/加载态,再去取第一页,拿到一批就填一批。
    reloadOnline () {
      this.clearOnlineListForReload()
      this.loadOnlineList(true)
    },
    // 清空在线列表并进入「正在加载」态(排序/搜索/重新加载都走这里)
    clearOnlineListForReload () {
      // 代次 +1:作废还在路上的旧版块翻页请求(否则旧数据会拼进新列表)
      this._wnacgGen = (this._wnacgGen || 0) + 1
      // 换版块 = 站内换了一页:广告跟着重新请求一次
      this.scheduleWnacgAdRefresh()
      this.onlineItems = []
      this.onlineCursors = [null]
      this.onlinePagesFetched = 0
      this.onlineHasMore = true
      this.wnacgPage = 0
      this.wnacgNextUrl = ''
      this._wnacgGuessedUrl = ''
      this._wnacgEmptyStreak = 0
      this.bookList = []
      this.displayBookList = []
      this.chunkDisplayBookList = []
      this.currentPage = 1
      this.renderedCount = this.renderBatchSize
      this.onlineReloading = true
      // onlineLoading 由 loadOnlineList 自己置位 —— 这里不要抢着设成 true,
      // 否则 loadOnlineList 一进来就判定「已经在加载」,整次重拉被跳过,骨架永远不消失。
      try {
        sessionStorage.removeItem('emmOnlineCache')
        sessionStorage.removeItem('emmWnacgCache')
      } catch (e) { /* 忽略 */ }
      // 兜底:网络卡住(EH 不可达 / 代理没通)时,最多 15 秒也要收拾掉骨架,
      // 不能让界面永远停在骨架屏上(那和「卡死」没区别)。
      clearTimeout(this._onlineReloadGuard)
      this._onlineReloadGuard = setTimeout(() => {
        if (this.onlineReloading) {
          this.onlineReloading = false
          this.onlineLoading = false
          if (!this.onlineItems.length) this.printMessage('error', this.$t(this.wnacgActive ? 'm.wnacgTimeout' : 'm.ehOnlineTimeout'))
        }
      }, 8000)
      this.$nextTick(() => this.scrollMainPageTop())
    },
    // 带 Cookie + 超时地取一个 EH 页面(桌面与网页版都走 get-ex-webpage 通道)
    async fetchExHtml (url) {
      const cookie = ['igneous', 'ipb_pass_hash', 'ipb_member_id', 'star']
        .map(k => k + '=' + (this.setting[k] == null ? '' : this.setting[k]))
        .join('; ')
      const invoke = ipcRenderer.invoke('get-ex-webpage', { url, cookie })
      let html = null
      let thrown = ''
      try {
        html = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('timeout')), 20000)
          invoke.then(
            (v) => { clearTimeout(timer); resolve(v) },
            (e) => { clearTimeout(timer); reject(e) }
          )
        })
      } catch (e) {
        thrown = String((e && e.message) || e)
        html = null
      }
      // ★主进程的 get-ex-webpage 失败时**不再抛**,而是返回 null(原因记在 eh-webpage-last-error)。
      //   以前拿到 null 会一路静默往下走:在线列表空、详情空、评论空,用户完全不知道发生了什么。
      //   这里统一提示一次(带具体原因),调用方照旧按「空 html」走自己的失败分支。
      if (!html) await this.reportEhHtmlError(thrown)
      return html
    },
    // 取 EH 页面失败的统一提示:原因来自 B 线新增的只读通道 eh-webpage-last-error。
    // 4 秒内同一条原因只提示一次 —— 列表加载会连着试 EX 主机和 EH 兜底主机,不该弹两个 toast。
    async reportEhHtmlError (thrown) {
      let why = null
      try { why = await ipcRenderer.invoke('eh-webpage-last-error') } catch (e) { why = null }
      const detail = String((why && why.error) || thrown || '')
      const msg = this.$t('m.ehOnlineFailed') + (detail ? ': ' + detail : '')
      const now = Date.now()
      if (this._lastEhHtmlMsg === msg && now - (this._lastEhHtmlAt || 0) < 4000) return msg
      this._lastEhHtmlMsg = msg
      this._lastEhHtmlAt = now
      this.printMessage('error', msg)
      return msg
    },
    // 在线库:把已取到的条目映射成「书」塞进书架原本的数据流(按来源选解析器)
    applyOnlineList () {
      // ★ 2026-12 修「快速切库时,在线库的漫画跑到本地库的卡片上」:
      //   在线列表的取数据是异步的(拉页面 → 补页 → 再 apply),而切到本地库只是同步改状态;
      //   在途的那次 applyOnlineList 回来时 onlineActive 已经 false,却照样 this.bookList = list
      //   —— 本地书架上于是冒出整页在线库的画廊卡(点进去还没有本地文件)。
      //   所有「写书架」的在线路径都必须经过这里,所以闸门放在唯一的出口上。
      if (!this.onlineActive) return
      const mapper = this.wnacgActive ? wnacgToBook : galleryToBook
      const fresh = this.onlineItems.map(mapper).filter(Boolean)
      // ★ 重建前先把详情补过的东西接回去 —— 否则「加入黑名单」永远不生效(见函数注释)
      const list = this.prepareBookList(this.carryOnlineEnhancements(fresh))
      // ★合集必须也套进来(用户要求:绅士漫画的合集要和本地一样)。
      //   以前这里只赋值、不聚合 —— 在线视图里**永远看不到合集卡**,
      //   而本地书架走的是 loadBookList → applyCollectionAggregates 那条路。
      //   现在两条路同口径:聚合条目照样生成,成员照样收进合集卡。
      this.applyCollectionAggregates(list)
      this.bookList = list
      this.syncShelfAfterCollectionAggregate(list)
      this.saveOnlineCache()
    },
    // ★ 在线列表重建时,把「详情页补进来的东西」接回去。
    //
    // 背景(用户反馈:「EH在线里把标签加入黑名单,漫画还在;重新勾选黑名单只闪一下,还是不消失」):
    //   EH 列表页每行只带很少的标签(.gt / .gtl / .gtw 那几枚),**页数/语言/角色/女性向**这些
    //   绝大多数标签只有打开详情页才拿得到。详情页的结果被合并后是往**书对象**上写的
    //   (mergeDetailIntoBook 把 book.tags 换成详情页的全量标签)。
    //   而 applyOnlineList 每次都从 onlineItems **重新映射成全新的书对象** ——
    //   onlineItems 里还是列表页那一点标签,于是:
    //     ① 用户右键加黑名单 → refreshAfterFilterChange → loadOnlineList(true)
    //        → applyOnlineList 重建 → 标签又变回「只有列表页那几个」→ 命中不了黑名单;
    //     ② 用户重新勾「启用黑名单」→ 只闪一下 = 重建后立刻又恢复原样。
    //   本地库没这问题(标签在数据库里),所以只有 EH 在线会出现。
    //
    // 现在:重建前按 id 把上一轮书对象上的「详情结论」接回来,过滤正则看到的就是全量标签。
    carryOnlineEnhancements (fresh) {
      const prev = Array.isArray(this.bookList) ? this.bookList : []
      if (!prev.length || !Array.isArray(fresh)) return fresh
      const byId = new Map()
      for (const b of prev) {
        if (b && b.id) byId.set(String(b.id), b)
      }
      if (!byId.size) return fresh
      for (const b of fresh) {
        if (!b || !b.id) continue
        const old = byId.get(String(b.id))
        if (!old) continue
        // 标签:详情页拿到的更全,列表页的反而更少 → 以「更全的那份」为准
        const oldCount = this.countTagValues(old.tags)
        const newCount = this.countTagValues(b.tags)
        if (oldCount > newCount) b.tags = old.tags
        // 页数 / 评分:详情页更准
        if (Number(old.pageCount) > Number(b.pageCount || 0)) b.pageCount = old.pageCount
        if (Number(old.rating) > Number(b.rating || 0)) b.rating = old.rating
        // 分类:列表页可能有中文名,详情页是原始分类 —— 有就用列表页的(它在列表里更准)
        if (!b.category && old.category) b.category = old.category
        // 缩略图缓存 / 游标 / 归档页:挂回新对象,侧栏与弹窗就不用重拉一遍
        if (Array.isArray(old.thumbnails) && old.thumbnails.length) {
          b.thumbnails = old.thumbnails
          b.thumbsOwnerId = old.thumbsOwnerId || b.id
          b.thumbPageCursor = old.thumbPageCursor
          b.thumbsNextUrl = old.thumbsNextUrl
        }
        if (old.archivePageUrl) b.archivePageUrl = old.archivePageUrl
        // 收藏状态与种子数也是详情/后台查过的
        if (old.favcat !== undefined && old.favcat !== null && (b.favcat === null || b.favcat === undefined)) b.favcat = old.favcat
        if (old.torrentCount !== undefined) b.torrentCount = old.torrentCount
        // ★ 详情里带的原始英文分类(在线书的 category 是中文名,黑名单里的英文分类名要比它)
        if (old.categoryEn) b.categoryEn = old.categoryEn
      }
      return fresh
    },
    // 标签对象里一共挂了多少条标签(只数数组,脏数据当 0)
    countTagValues (tags) {
      if (!tags || typeof tags !== 'object') return 0
      let n = 0
      for (const k of Object.keys(tags)) {
        const arr = tags[k]
        if (Array.isArray(arr)) n += arr.length
      }
      return n
    },
    // ---------- 在线库 列表缓存 ----------
    // 用户要求:切界面 / 切库回来不要重新加载,只有「关掉软件或网页」才失效。
    // 用 sessionStorage:刷新页面还在,关掉标签页/客户端就没了 —— 正好是这个语义。
    // 两个来源各存一份(切来源时不会互相覆盖,也不会被对方的搜索词判成"另一份列表")。
    saveOnlineCache () {
      try {
        if (this.wnacgActive) {
          sessionStorage.setItem('emmWnacgCache', JSON.stringify({
            section: this.wnacgSection,
            query: this.onlineQuery || '',
            page: this.wnacgPage,
            nextUrl: this.wnacgNextUrl,
            // 「下一页是按页码推出来的」也要存:恢复后若那一页是空的,要按「真到底」收尾,
            // 不能当成抓取失败(否则会对着不存在的页码反复重试)
            guessedUrl: this._wnacgGuessedUrl || '',
            hasMore: !!this.onlineHasMore,
            items: this.onlineItems.slice(-600),
            savedAt: Date.now()
          }))
          return
        }
        sessionStorage.setItem('emmOnlineCache', JSON.stringify({
          query: this.onlineQuery || '',
          favOnly: !!this.onlineFavOnly,
          cursors: this.onlineCursors.slice(-40),
          pagesFetched: this.onlinePagesFetched,
          hasMore: !!this.onlineHasMore,
          // 只留最近 600 条,免得把 sessionStorage 撑爆(超额时下面 catch 掉,顶多下次重拉)
          items: this.onlineItems.slice(-600),
          savedAt: Date.now()
        }))
      } catch (e) { /* 写不了就算了 */ }
    },
    restoreOnlineCache () {
      try {
        if (this.wnacgActive) {
          const raw = sessionStorage.getItem('emmWnacgCache')
          if (!raw) return false
          const c = JSON.parse(raw)
          if (!c || !Array.isArray(c.items) || !c.items.length) return false
          // 版块 / 搜索词变了就不是同一份列表
          if (String(c.section || '') !== String(this.wnacgSection || '')) return false
          if (String(c.query || '') !== String(this.onlineQuery || '')) return false
          this.onlineItems = c.items
          this.wnacgPage = Number(c.page) || 0
          this.wnacgNextUrl = String(c.nextUrl || '')
          this._wnacgGuessedUrl = String(c.guessedUrl || '')
          this.onlineHasMore = c.hasMore !== false
          return true
        }
        const raw = sessionStorage.getItem('emmOnlineCache')
        if (!raw) return false
        const c = JSON.parse(raw)
        if (!c || !Array.isArray(c.items) || !c.items.length) return false
        // 搜索词 / 来源变了就不复用(那是另一份列表)
        if (String(c.query || '') !== String(this.onlineQuery || '')) return false
        if (!!c.favOnly !== !!this.onlineFavOnly) return false
        this.onlineItems = c.items
        this.onlineCursors = (Array.isArray(c.cursors) && c.cursors.length) ? c.cursors : [null]
        this.onlinePagesFetched = Number(c.pagesFetched) || 0
        this.onlineHasMore = c.hasMore !== false
        return true
      } catch (e) { return false }
    },
    // 取「下一个 EH 页」并追加(20 条;EX 拿不到退回 EH)。返回本次追加条数。
    async appendEhPage (src) {
      // ★切库代次:切库(resetLibraryViewState)会 +1。网页请求可能几百毫秒才回来,
      //   回来时若已经切到别的库,条目就不许再拼进(已被清空的)onlineItems ——
      //   否则「切到本地库 → 再切回在线库」会看到上一轮残留的条目。
      const libSeq = this._libSwitchSeq || 0
      const stale = () => libSeq !== (this._libSwitchSeq || 0) || !this.onlineActive
      // 来源优先级:「仅收藏」→ 账号收藏页;有搜索词 → 搜索;否则首页
      const source = src || (this.onlineFavOnly ? 'favorites' : (String(this.onlineQuery || '').trim() ? 'search' : 'front'))
      const cursor = this.onlineCursors[this.onlinePagesFetched] || null
      // 「筛选」里的分类/语言/页数/评分也翻译成 EH 的 f_* 参数交给 EH 自己筛(和 JHenTai 一样)
      const filter = ehFilterParams(this.ehFilter)
      let host = ehHost(this.setting)
      let parsed = parseGalleryList(await this.fetchExHtml(ehListUrl(this.setting, { source, query: this.onlineQuery, cursor, host, filter })), host)
      if (stale()) return 0
      if (host === EX_HOST && !parsed.galleries.length) {
        host = EH_HOST
        parsed = parseGalleryList(await this.fetchExHtml(ehListUrl(this.setting, { source, query: this.onlineQuery, cursor, host, filter })), host)
        if (stale()) return 0
      }
      if (!parsed.galleries.length) {
        this.onlineHasMore = false
        // 空内容不再弹提示(用户嫌那句子蠢):主界面中间会显示「无内容」+「重新加载」。
        // 只有真的被 EH 封 IP 才提示 —— 那个必须让用户知道,不是换个来源能解决的。
        if (!this.onlinePagesFetched && parsed.error === 'ipBanned') {
          this.printMessage('warning', this.$t('m.ehOnlineIpBanned'))
        }
        return 0
      }
      // ⚠ 去重后再追加:EH 的游标偶尔会失效(尤其带筛选时),同一页会被反复返回,
      //   表现就是「拉到底无限加载」——列表越来越长但全是重复的卡片。
      //   新页里一半以上是已存在的画廊 = 到底了,不再追加。
      const existIds = new Set((this.onlineItems || []).map(g => g.id))
      const fresh = parsed.galleries.filter(g => !existIds.has(g.id))
      if (!fresh.length || fresh.length < Math.ceil(parsed.galleries.length / 2)) {
        this.onlineHasMore = false
        return 0
      }
      this.onlineItems = this.onlineItems.concat(fresh)
      if (parsed.nextGid) this.onlineCursors = [...this.onlineCursors, parsed.nextGid]
      this.onlinePagesFetched += 1
      this.onlineHasMore = !!parsed.nextGid
      this.onlineLoadFailed = false
      return fresh.length
    },
    // 补到至少 need 条(单次最多补 8 页,避免一口气连打二十几个请求)
    // ★ 2026-12 修正「按 onlineItems.length 判断够不够」这个口径(用户反馈:
    //   "EH在线黑名单筛选会令显示漫画减少,无法进入下一页")。
    //   以前 need 是按「EH 原始条目数」算的,而黑名单在**本地**二次过滤(见 ehFilterMatch),
    //   站点不知道这些条目会被丢掉 → 40 条里被筛剩 5 条也算"够了",
    //   于是分页器只剩第 1 页,永远翻不到下一页。
    //   现在改成按「过完本地筛选后还剩多少条」算:不够就继续翻 EH 页。
    async fillOnlineUpTo (need) {
      let guard = 0
      // 补页前先算一次已可见条数作为基线(不重复算:每轮只算新增的那部分)
      while (this.onlineVisibleCount() < need && this.onlineHasMore && guard < 8) {
        const n = await this.appendEhPage()
        guard += 1
        if (!n) break
      }
    },
    // 「过完本地筛选后,实际上能铺成卡片的有多少条」——
    // EH在线 分页的唯一口径。黑名单/语言/页数/评分这些本地条件会砍掉一部分条目,
    // 所以不能拿 onlineItems.length 当"够不够填满这一页"的依据。
    // ★ 带缓存:分页器 / 补页循环 / 滚动判定会反复问,而每问一次都要把整页
    //   (最多 600 条)重新映射成书对象再跑一遍 ehFilterMatch —— 那是 O(n²)。
    //   缓存键 = 「筛选对象的引用 + 条目数组的引用 + 长度」:
    //   筛选变了(saveEhFilter 产生新对象)或列表变长了(appendEhPage 换新数组)就自然失效。
    onlineVisibleCount () {
      const items = this.onlineItems || []
      if (!items.length) return 0
      if (!ehFilterIsActive(this.ehFilter)) return items.length
      const f = this.ehFilter
      const c = this._onlineVisCache
      if (c && c.filter === f && c.items === items && c.len === items.length) return c.n
      // 在线条目没有 isCollection,直接用 ehFilterMatch 判;异常条目算作可见(不误杀)
      let n = 0
      for (const it of items) {
        try {
          if (ehFilterMatch(f, galleryToBook(it))) n += 1
        } catch (e) { n += 1 }
      }
      this._onlineVisCache = { filter: f, items, len: items.length, n }
      return n
    },
    // 排行模式开关:下拉换成站点收藏榜的分类,并从「全部分类」重新拉
    // (sortBaseValue 的 setter 会负责清列表、重新加载)
    toggleWnacgRankMode () {
      // 历史视图在排行模式下没有选中项,且周期切换会去拉站点 → 先退出历史
      if (this.sortValue === 'recentRead') this.handleSortChange('postDescend', this.bookList)
      this.wnacgRankMode = !this.wnacgRankMode
      try { localStorage.setItem('emmWnacgRankMode', this.wnacgRankMode ? '1' : '0') } catch (e) { /* 忽略 */ }
      this.sortBaseValue = 'wnacg:' + (this.wnacgRankMode ? 'rank-all' : 'update')
    },
    // 排行榜周期:今日/本週/本月/今年
    setWnacgRankPeriod (p) {
      if (!['day', 'week', 'month', 'year'].includes(p) || p === this.wnacgRankPeriod) return
      // 历史视图下换周期毫无意义:直接忽略,不能因为拼不出 rank 地址去打站点
      if (this.sortValue === 'recentRead') return
      this.wnacgRankPeriod = p
      try { localStorage.setItem('emmWnacgRankPeriod', p) } catch (e) { /* 忽略 */ }
      this.clearOnlineListForReload()
      this.loadOnlineList(true)
    },
    // 拉账号的书架分类(登录后书架页顶部那排)
    async fetchWnacgFavClasses () {
      const host = wnacgHost(this.setting)
      const html = await this.fetchWnacgHtml('https://' + host + '/users-users_fav.html')
      if (html) {
        const list = extractWnacgFavClasses(html)
        if (list.length) this.wnacgFavClasses = list
      }
    },
    // 「+」新增书架分类:网页版走代理(会话里有登录 Cookie),桌面版走 post-ex-form
    async addWnacgFavClass () {
      const cookie = String(this.setting.wnacgCookie || '')
      if (!cookie) {
        this.printMessage('error', this.$t('m.wnacgShelfNeedLogin'))
        return
      }
      let name = ''
      try {
        const { value } = await ElMessageBox.prompt(
          this.$t('m.wnacgShelfClassName'), this.$t('m.wnacgAddShelfClass'),
          { confirmButtonText: this.$t('m.apply'), cancelButtonText: this.$t('m.cancel') }
        )
        name = String(value || '').trim()
      } catch (e) {
        return // 用户取消
      }
      if (!name) return
      const host = wnacgHost(this.setting)
      try {
        if (this.isWebMode) {
          await fetch('/wnacg-proxy/users-favc_save-id.html', {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' },
            body: new URLSearchParams({ favc_name: name, submit: '保存' }).toString()
          })
        } else {
          await ipcRenderer.invoke('post-ex-form', {
            url: 'https://' + host + '/users-favc_save-id.html',
            method: 'POST',
            fields: { favc_name: name, submit: '保存' },
            cookie,
            referer: 'https://' + host + '/'
          })
        }
        this._wnacgFavClassesFetched = false
        await this.fetchWnacgFavClasses()
        ElMessageBox.alert(this.$t('m.wnacgShelfClassOk'), '', { confirmButtonText: this.$t('m.apply') }).catch(() => {})
      } catch (e) {
        this.printMessage('error', this.$t('m.wnacgShelfFailed'))
      }
    },
    // 详情里点上传者 → 主界面切到他的投稿列表
    openWnacgUploader (book) {
      const m = /albums-user-uid-(\d+)/.exec(String((book && book.uploaderUrl) || ''))
      if (!m) return
      const id = 'user-' + m[1]
      if (!this.wnacgUserSections.some(x => x.id === id)) {
        this.wnacgUserSections.push({ id, label: (book && book.uploader) || ('UID ' + m[1]) })
      }
      this.sortBaseValue = 'wnacg:' + id
    },
    // 广告脚本靠 currentScript 上的 data-site-id 识别站点、再扫 [data-adxad-v3] 找位置。
    // 所以 iframe 里放三样东西:base(相对地址能落到站点)、广告位 div、带 data-site-id 的脚本。
    // 换版块/翻页时只换 key → iframe 重建 → 广告重新请求(和原站换页一样)。
    scheduleWnacgAdRefresh () {
      if (!this.wnacgActive || this.setting.wnacgDisableAds || !this.wnacgAdSlot) return
      clearTimeout(this._wnacgAdTimer)
      this._wnacgAdTimer = setTimeout(() => {
        if (!this.wnacgActive || this.setting.wnacgDisableAds) return
        // 重新请求广告前清掉「空填充」标记,让 iframe 重新走一次检测
        this.wnacgAdEmpty = false
        this.wnacgAdKey += 1
      }, 400)
    },
    // 取一个紳士漫畫页面。**只带 wnacg 自己的 Cookie**(EH 的登录凭据绝不能带给第三方站点)。
    // 失败时把原因记下来(代理不通 / 超时 / 站点拒绝),由 wnacgErrorText() 拼进提示 ——
    // 只说「连接失败」等于让用户猜,实测最常见的根因就是「设置 → 代理」填了个不通的地址。
    async fetchWnacgHtml (url) {
      const raw = (ck) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout')), 20000)
        ipcRenderer.invoke('get-ex-webpage', { url, cookie: ck }).then(
          (v) => { clearTimeout(timer); resolve(v) },
          (e) => { clearTimeout(timer); reject(e) }
        )
      })
      const cookie = String(this.setting.wnacgCookie || '')
      try {
        let html = await raw(cookie)
        // Cookie 失效时站点回一个没正文的壳页:匿名重试一次(列表/详情页游客也能看;
        // 书架匿名必是「您沒有權限」,parseWnacgShelf 会把它认成未登录,提示更准)。
        if (html && cookie && wnacgHtmlLooksBroken(html)) {
          html = await raw('')
        }
        return html
      } catch (e) {
        this._lastWnacgFetchError = String((e && e.message) || e || '')
        // 主进程那边有更具体的原因(例如 ECONNREFUSED 192.168.1.10:7890)
        try {
          const why = await ipcRenderer.invoke('eh-webpage-last-error')
          if (why && why.error) this._lastWnacgFetchError = String(why.error)
        } catch (_) { /* 拿不到就用上面的 message */ }
        return null
      }
    },
    // 失败提示:统一带上最后一条原因(4 秒内同一条只弹一次)
    wnacgErrorText () {
      const detail = String(this._lastWnacgFetchError || '')
      return this.$t('m.wnacgFailed') + (detail ? ': ' + detail : '')
    },
    reportWnacgError () {
      const msg = this.wnacgErrorText()
      const now = Date.now()
      if (this._lastWnacgMsg === msg && now - (this._lastWnacgMsgAt || 0) < 4000) return msg
      this._lastWnacgMsg = msg
      this._lastWnacgMsgAt = now
      this.printMessage('error', msg)
      return msg
    },
    // 取「下一批」紳士漫畫相册并追加。翻页地址优先用上一页的「後頁」链接;
    // 站点没给「後頁」时按当前页地址推一页(见 wnacgGuessNextPageUrl)。
    async appendWnacgPage () {
      if (!this.onlineHasMore) return 0
      // 代次令牌:换版块/重新加载会把 _wnacgGen +1;旧请求回来后直接丢弃,不污染新列表
      const gen = this._wnacgGen || 0
      const host = wnacgHost(this.setting)
      const url = this.wnacgPage === 0
        ? wnacgSectionUrl(this.setting, this.wnacgSection, this.onlineQuery, this.wnacgRankPeriod)
        : this.wnacgNextUrl
      if (!url) { this.onlineHasMore = false; return 0 }
      // 这一页是不是「按页码推出来的」:推出来的地址若回空页,说明确实没有下一页了,
      // 不能当抓取失败(否则会对着一个不存在的页码无限重试)。
      const guessed = !!this._wnacgGuessedUrl && String(this._wnacgGuessedUrl) === String(url)
      // ★ 抓页面 + 解析,空页重试一次。
      //   以前空页(限速壳页 / 一次性令牌过期 / 站点换模板)直接判「到底了」:
      //   AI图集这类深分页版块一旦某一页回壳页,列表就永久停在那一页,底部显示「没有更多了」,
      //   而且 onlineLoadFailed 还是 false —— 用户看到的是「真的没有了」,连重试入口都没有。
      let html = null
      let parsed = null
      for (let attempt = 0; attempt < 2; attempt += 1) {
        html = await this.fetchWnacgHtml(url)
        if ((this._wnacgGen || 0) !== gen) return 0
        if (!html) break
        parsed = this.wnacgSection === 'shelf' ? parseWnacgShelf(html, host) : parseWnacgList(html, host)
        // 未登录 / 有内容都算「拿到了结果」,不必再重试
        if (parsed.needLogin || parsed.items.length) break
        // 空页:等 400ms 再打一次(站点抖动/限速多半是一次性的)
        if (!attempt) await new Promise(r => setTimeout(r, 400))
      }
      // ★ 取列表页失败(网络/代理/站点抖动):以前直接静默 return,
      //   外层把 onlineHasMore 当成「到底了」→ 底部显示「没有更多了」,
      //   用户再怎么滚也加载不出新漫画,还以为真的没有了。
      //   现在打上失败标记,底部改成「加载失败,点击重试」,点一下能重新拉。
      if (!html) {
        this.onlineLoadFailed = true
        this.onlineHasMore = true   // 保持「还有更多」,才能重试
        return 0
      }
      // 账号的书架分类(我的书架下拉用):进绅士漫画后拉一次,加过分类会重拉
      if (!this._wnacgFavClassesFetched && String(this.setting.wnacgCookie || '')) {
        this._wnacgFavClassesFetched = true
        this.fetchWnacgFavClasses()
      }
      // 顺手记下站点的两条广告(同一个 spot 全站通用,拿一次就够)
      if (html) {
        const ad = extractWnacgAdSlot(html)
        if (ad) {
          if (!this.wnacgAdSlot) {
            this.wnacgAdSlot = ad
            this.wnacgAdBanner = ad.banner || ''
            this.wnacgAdEmpty = false
          } else if (ad.banner && ad.banner !== this.wnacgAdBanner) {
            // 静态广告每条不一样:翻页时跟着换,和原站一致
            this.wnacgAdBanner = ad.banner
          }
        }
      }
      // 我的书架是站点收藏夹:行结构不同,而且必须带 Cookie(未登录站点只回登录框)
      if (parsed.needLogin) {
        this.onlineHasMore = false
        this._lastWnacgFetchError = ''
        // 标记一下:外层别再加一条「取列表失败」,同一件事弹两次很吵
        this._wnacgShelfNeedLogin = true
        this.printMessage('error', this.$t('m.wnacgShelfNeedLogin'))
        return 0
      }
      // 排行榜分类页:卡片本身不带分类标记(pic_box 没有 cate-N 类),
      // 整页都是同一个类目 —— 把版块对应的顶层分类填给每一条(角标显示「单行本」而不是 tagged)
      const rkm = /^rank-cate-(\d+)$/.exec(String(this.wnacgSection || ''))
      if (rkm) {
        const cname = wnacgParentCategory(WNACG_CATE_BADGE[Number(rkm[1])] || '')
        if (cname) for (const it of parsed.items) if (!it.category) it.category = cname
      }
      if ((this._wnacgGen || 0) !== gen) return 0
      // ★ 空页 ≠ 到底(见上面重试那段的说明)。
      //   只有「按页码推出来的地址」回空页,才说明站点确实没有这一页了。
      if (!parsed.items.length) {
        if (guessed) {
          this.onlineHasMore = false
          this.onlineLoadFailed = false
          this._wnacgGuessedUrl = ''
          return 0
        }
        this.onlineLoadFailed = true
        this.onlineHasMore = true
        return 0
      }
      this.onlineLoadFailed = false
      // ⚠ 去重:站点分类偶尔会在一页里重复同一条(合集带子条目时),重复卡会让「到底了」永远判不出来
      const exist = new Set(this.onlineItems.map(it => it.id))
      const fresh = parsed.items.filter(it => !exist.has(it.id))
      // ★ 关键修复:本页全是重复条目 ≠ 已经到底了。
      //   站点分类页确实会整页都是已出现过的条目(合集/分页边界重复),
      //   以前这里直接 onlineHasMore=false —— 于是「明明原站还能翻下一页,我们却显示没有更多了」。
      //   现在:只要**站点还给了下一页地址**,就继续翻。
      // ⚠ 但「有 nextUrl」不能无限信:站点把越界页夹回最后一页时(常见于深分页),
      //   那一页仍然会渲染「後頁」指向更深的页码,于是形成
      //   「同一个 nextUrl → 同一批条目 → fresh=0 → 但还是有 nextUrl → 再翻一次」的死循环,
      //   onlineHasMore 永远是 true,底部永远不显示「没有更多了」,每滚到底都白打一次请求。
      //   所以这里补一道「连续空页」闸门:本页一条新增都没有就计数,连续 2 次直接收尾。
      if (!fresh.length) {
        this._wnacgEmptyStreak = (this._wnacgEmptyStreak || 0) + 1
        // 站点没给下一页地址:一次空页就够判断到底了
        // 给了下一页地址:容忍 1 次(可能是真的分页边界重复),连续 2 次仍然全空就认定到底
        const limit = parsed.nextUrl ? 2 : 1
        if (this._wnacgEmptyStreak >= limit) {
          this.onlineHasMore = false
          this._wnacgGuessedUrl = ''
          this._wnacgEmptyStreak = 0
          return 0
        }
        // 还没到上限:继续翻(保留 nextUrl,下一轮再看)
        if (parsed.nextUrl) {
          this.wnacgNextUrl = parsed.nextUrl
          this._wnacgGuessedUrl = ''
          this.wnacgPage += 1
          this.onlineHasMore = true
          return 0
        }
        this.onlineHasMore = false
        this._wnacgGuessedUrl = ''
        this._wnacgEmptyStreak = 0
        return 0
      }
      this._wnacgEmptyStreak = 0
      this.onlineItems = this.onlineItems.concat(fresh)
      this.wnacgPage += 1
      // 站点没给「後頁」:按当前页地址推下一页(本页有新增才走到这里,见上面的闸门)
      const guessNext = wnacgGuessNextPageUrl(url, parsed.thisPage || this.wnacgPage)
      // 下一页地址:优先站点给的(带一次性令牌,必须原样用);站点没给就按页码推一页。
      // ★ AI图集/深分页的页面上「後頁」链接会换写法甚至消失,只靠站点给 = 翻到那一页就断,
      //   表现正是「加载到一定数量就再也加载不出来」。推出来的地址记下来,空页时按「真到底」收尾。
      if (parsed.nextUrl) {
        this.wnacgNextUrl = parsed.nextUrl
        this._wnacgGuessedUrl = ''
      } else if (guessNext) {
        this.wnacgNextUrl = guessNext
        this._wnacgGuessedUrl = guessNext
      } else {
        this.wnacgNextUrl = ''
      }
      this.onlineHasMore = !!this.wnacgNextUrl
      this.onlineLoadFailed = false
      // 翻页也像原站那样换一次广告(首页由首次注入负责,这里只管第 2 页起)
      if (this.wnacgPage > 1) this.scheduleWnacgAdRefresh()
      return fresh.length
    },
    // 补到至少 need 条(单次最多补 8 页,避免一口气连打二十几个请求)
    async fillWnacgUpTo (need) {
      let guard = 0
      // ★ 连续空页计数:站点偶尔会有整页都是重复条目的情况(合集/分页边界)。
      //   现在 appendWnacgPage 遇到这种情况会「继续翻」而不是判定到底 ——
      //   所以这里必须允许它返回 0 后继续下一轮,否则又变回原来的「一页空就停」。
      //   但连续 3 页都没有新内容是异常(可能卡在同一个 nextUrl 上),此时才放弃。
      let emptyRuns = 0
      while (this.onlineItems.length < need && this.onlineHasMore && guard < 8) {
        const n = await this.appendWnacgPage()
        guard += 1
        if (n > 0) { emptyRuns = 0; continue }
        if (!this.onlineHasMore) break        // 站点确实没有下一页了
        // 这一页没抓到(壳页/断流):已经标成「加载失败」,不要再连着打 3 轮同样的请求
        if (this.onlineLoadFailed) break
        emptyRuns += 1
        if (emptyRuns >= 3) break             // 连续 3 页无新内容:认为异常,停止
      }
    },
    // 紳士漫畫:取列表 → 映射成书 → 交给书架原本的数据流(卡片/分页/排序/详情全是原版)
    // 结构与 loadOnlineList(EH)一一对应,差别只有「翻页用下一页地址而不是 gid 游标」。
    async loadWnacgList (reset = false) {
      // ★切库代次(同 loadOnlineList):切走之后这次加载的结果一律丢弃
      const libSeq = this._libSwitchSeq || 0
      const stale = () => libSeq !== (this._libSwitchSeq || 0) || !this.onlineActive
      this._wnacgShelfNeedLogin = false
      // 我的书架就是站点的收藏夹:没登录(没 Cookie)连请求都不用发
      if (this.wnacgSection === 'shelf' && !String(this.setting.wnacgCookie || '')) {
        this.onlineItems = []
        this.bookList = []
        this.displayBookList = []
        this.chunkDisplayBookList = []
        this.onlineHasMore = false
        this.onlineLoading = false
        this.onlineReloading = false
        clearTimeout(this._onlineReloadGuard)
        this.printMessage('error', this.$t('m.wnacgShelfNeedLogin'))
        return
      }
      if (this.onlineLoading) {
        if (!reset) return
        for (let i = 0; i < 100 && this.onlineLoading; i++) await new Promise(r => setTimeout(r, 100))
        if (stale()) return
      }
      if (!reset) {
        if (this.onlineItems.length) {
          this.applyOnlineList()
          if (stale()) { this.onlineReloading = false; return }
          try {
            const before = this.onlineItems.length
            await this.fillWnacgUpTo((Number(this.currentPage) || 1) * (Number(this.setting.pageSize) || 42))
            if (stale()) { this.onlineReloading = false; return }
            if (this.onlineItems.length > before) this.applyOnlineList()
          } catch (e) { /* 补页失败不影响已显示的内容 */ }
          this.onlineReloading = false
          return
        }
        if (this.restoreOnlineCache()) {
          this.applyOnlineList()
          this.onlineReloading = false
          return
        }
      }
      this.onlineLoading = true
      try {
        // 手上没有条目(上次失败/刚从别的库切来)= 从第一页重来
        if (reset || !this.onlineItems.length) {
          this.onlineItems = []
          this.wnacgPage = 0
          this.wnacgNextUrl = ''
          this._wnacgGuessedUrl = ''
          this._wnacgEmptyStreak = 0
          this.onlineHasMore = true
        }
        if (!this.onlineItems.length) {
          await this.appendWnacgPage()
          if (stale()) return
        }
        // 第一屏要铺满:站内一页 20 条,按「每页数量」再补几页
        await this.fillWnacgUpTo((Number(this.currentPage) || 1) * (Number(this.setting.pageSize) || 42))
        if (stale()) return
        this.applyOnlineList()
        // 一条都没取到:提示里带上具体原因(最常见的是代理不通)。
        // 书架未登录已经提示过了,这里不再重复。
        if (!this.onlineItems.length && !this._wnacgShelfNeedLogin) this.reportWnacgError()
      } catch (e) {
        console.error(e)
        if (!stale() && !this.onlineItems.length) this.reportWnacgError()
      } finally {
        this.onlineLoading = false
        this.onlineReloading = false
        clearTimeout(this._onlineReloadGuard)
      }
    },
    // 滚到底 / 翻页时再补下一页(在线「无限往下看」)
    // 点「没有更多了」/「加载失败,点击重试」:重新尝试拉下一批。
    // ★ 用户要求:加载失败后不能卡在「没有更多了」死循环,要能点了再试。
    //   做法:清掉失败标记、把 hasMore 重新置 true,然后强推一次补页。
    async retryLoadMoreOnline () {
      if (!this.onlineActive) return
      if (this.onlineLoading) return
      this.onlineLoadFailed = false
      this.onlineHasMore = true
      try {
        await this.appendOnlinePageIfNeeded(true)
      } catch (e) {
        this.onlineLoadFailed = true
      }
      // 补完之后如果还是没有新内容,说明确实到头了(或仍然失败)
      if (!this.onlineHasMore) this.onlineLoadFailed = false
    },
    async appendOnlinePageIfNeeded (force = false) {
      if (!this.onlineActive || this.onlineLoading || !this.onlineHasMore) return
      // ★必须翻到**分页器的最后一页**才拉下一批 EH 数据:
      //   EH在线是按「每页数量」分页的(底部 1/2/3… 页码)。以前不管翻到第几页,
      //   只要往下滚就去拉数据 —— 第 1 页就无限加载,看起来"没有边界"。
      //   现在只有当前页 == 分页器最后一页、并且滚到该页底部,才补下一页数据。
      if (!force) {
        const pageSize = Math.max(1, Number(this.setting.pageSize) || 42)
        // 同上:总页数按「筛选后可见条数」算,否则有黑名单时永远算不出"已经在最后一页"
        const totalPages = Math.max(1, Math.ceil(this.onlineVisibleCount() / pageSize))
        if ((Number(this.currentPage) || 1) < totalPages) return
      }
      // 改「每页数量」等操作期间先压住自动补页(见 handleSizeChange)
      if (!force && this.suppressOnlineAppend) return
      // 两次自动补页至少隔 600ms:滚动事件连发时不要连着打 EH(会看起来「一直加载」)
      if (!force) {
        const now = Date.now()
        if (now - (this.onlineLastAppendAt || 0) < 600) return
      }
      if (!force && this.renderedCount < this.visibleChunkDisplayBookList.length) return
      // ★必须是**真正的滚动到底**:以前滚动监听在距底 600px 时就一路触发,
      //   renderedCount 涨完之后每次滚动事件都会补一页 —— 看起来就是「拉到底无限加载」。
      //   现在补一页后列表变长,除非用户**再次滚到底部 150px 内**,否则不再补。
      if (!force) {
        const area = document.querySelector('.book-card-area')
        if (area) {
          // 距底 ≤100px 才算「浏览到底部」:补一页后列表变长,不继续滚就不会再触发
          const toBottom = area.scrollHeight - area.scrollTop - area.clientHeight
          if (toBottom > 100) return
        }
      }
      this.onlineLoading = true
      this.onlineLastAppendAt = Date.now()
      try {
        const n = this.wnacgActive ? await this.appendWnacgPage() : await this.appendEhPage()
        if (n) this.applyOnlineList()
      } catch (e) {
        console.error(e)
      } finally {
        this.onlineLoading = false
      }
    },
    // EH在线:取列表 → 映射成「书」→ 交给书架原本的数据流(卡片/分页/排序/详情/阅读器全是原版)
    //  · EH 列表每页固定 20 条,所以按需拼几页(一次最多补 8 页,避免「每页 500 条」时连打二十几个请求)
    //  · 翻页时再补一批,保证往后翻总有新内容
    async loadOnlineList (reset = false) {
      // ★切库代次(见 applyOnlineList 的说明):这一次加载属于发起时那个库;
      //   期间切走了(切到本地库/另一站在线库)就立刻收手,别再把数据写进新界面。
      const libSeq = this._libSwitchSeq || 0
      const stale = () => libSeq !== (this._libSwitchSeq || 0) || !this.onlineActive
      // 历史是纯本地视图:任何「重拉列表」的结果都会被 case 'recentRead' 丢弃
      // → 直接就地重渲染,不打站点(否则关键词/筛选在历史里点了没反应,还会白打请求)
      if (this.sortValue === 'recentRead') {
        this.handleSortChange('recentRead', this.bookList)
        // 只收「骨架/重载中」:onlineLoading 不在这里强置 —— 清掉会让下面「排队等 in-flight」
        // 失效(在途请求自己会在 finally 里收自己的标记)
        this.onlineReloading = false
        return
      }
      // 紳士漫畫与 EH 共用同一套在线书架,只是取数据的方式不同
      if (this.wnacgActive) return this.loadWnacgList(reset)
      // ⚠ 这里以前是「已经在加载就直接 return」—— 但「重新加载」会先把 onlineReloading 打开,
      //   如果这时刚好有一次自动补页在跑,这个 return 就把 reload 整个吞掉,
      //   骨架屏从此再也不消失(实测:清空后卡在骨架 6 秒以上还不恢复)。
      //   现在:重拉请求一律排队等正在跑的那次结束,而不是被丢掉。
      if (this.onlineLoading) {
        if (!reset) return
        for (let i = 0; i < 100 && this.onlineLoading; i++) await new Promise(r => setTimeout(r, 100))
      }
      // ★没要求重拉:手上这份就够用(切库/切界面回来不该重来);手上没有再看会话缓存
      if (!reset) {
        if (this.onlineItems.length) {
          this.applyOnlineList()
          if (stale()) { this.onlineReloading = false; return }
          try {
            // ★ 用「筛选后可见条数」判断够不够(见 fillOnlineUpTo 的说明):
            //   带黑名单时 onlineItems 可能有 40 条却只剩 5 条能显示,按条数算会永远停在第一页。
            const before = this.onlineVisibleCount()
            await this.fillOnlineUpTo((Number(this.currentPage) || 1) * (Number(this.setting.pageSize) || 42))
            if (stale()) { this.onlineReloading = false; return }
            // 补到了新内容才再 apply 一次,不然新取到的条目在界面上看不到(要等下次滚动)
            if (this.onlineVisibleCount() > before) this.applyOnlineList()
          } catch (e) { /* 补页失败不影响已显示的内容 */ }
          this.onlineReloading = false
          return
        }
        if (this.restoreOnlineCache()) {
          this.applyOnlineList()
          this.onlineReloading = false
          return
        }
      }
      this.onlineLoading = true
      const EH_PAGE = 20
      try {
        // 来源与 appendEhPage 保持同一套判断(「仅收藏」优先)
        const source = this.onlineFavOnly ? 'favorites' : (String(this.onlineQuery || '').trim() ? 'search' : 'front')
        if (reset) {
          this.onlineItems = []
          this.onlineCursors = [null]
          this.onlinePagesFetched = 0
          this.onlineHasMore = true
        }
        // 抄 JHenTai 的做法:不预先囤一堆,而是**一次取一页**(EH 每页 20 条,翻页用 gid 游标);
        // 滚到底 / 翻到后面时再追加下一页,所以能一直往下看,没有「只能加载 N 条」的上限。
        if (!this.onlineItems.length) {
          await this.appendEhPage(source)
          if (stale()) return
        }
        // 初始也要把「当前页」填满(每页数量):只拉 EH 一页(20 条)时不足一屏,
        // 用户滚到底就触发补页 —— 看起来又是「无限制加载」。
        await this.fillOnlineUpTo((Number(this.currentPage) || 1) * (Number(this.setting.pageSize) || 42))
        if (stale()) return
        this.applyOnlineList()
      } catch (e) {
        console.error(e)
        // 已经拉到过内容:保持现状,别把用户正在看的列表用一条错误提示盖掉
        if (!stale() && !this.onlineItems.length) {
          this.printMessage('error', (e && e.message === 'timeout') ? this.$t('m.ehOnlineTimeout') : this.$t('m.ehOnlineFailed'))
        }
      } finally {
        this.onlineLoading = false
        this.onlineReloading = false
        clearTimeout(this._onlineReloadGuard)
      }
    },
    // startIndex:从第几页开始翻(0 基);点预览缩略图时传页面序号
    openContentView (book, startIndex = null) {
      // 合集没有文件可读:直接打开合集抽屉(看里面有哪些书)。
      // 侧边详情的封面点击 / 「阅读」按钮 / 点击策略都汇到这里,不拦就会把合集丢给阅读器,什么都打不开。
      if (book && book.isCollection) { this.openCollection(book); return }
      // 绅士漫画:内置阅读器已支持(图片源 = 站点下拉阅读的整页列表),封面/阅读按钮直达
      const viewer = this.$refs.InternalViewerRef
      if (!viewer || typeof viewer.viewManga !== 'function') {
        // 阅读器未就绪(或纯网页模式)时兜底:打开详细界面,避免"双击没反应"
        this.printMessage('warning', this.$t('m.viewerUnavailable') || 'viewer unavailable')
        this.$refs.BookDetailDialogRef.openBookDetail(book)
        return
      }
      viewer.showThumbnail = false
      viewer.viewManga(book, '100%', startIndex)
    },
    openThumbnailView (book) {
      this.$refs.InternalViewerRef.showThumbnail = true
      this.$refs.InternalViewerRef.viewManga(book)
    },
    handleRemoveBookDisplay () {
      this.chunkDisplayBookList = this.customChunk(this.displayBookList, this.setting.pageSize, this.currentPage - 1)
    },

    // internal viewer
    // 「打开下一本」1 秒冷却:新打开的书若也处于「已读完」(阅读进度带过去的),
    // 会立刻再次触发下一本,不加限制会一连切掉好几本
    canSwitchManga () {
      const now = Date.now()
      if (this.lastMangaSwitchAt && now - this.lastMangaSwitchAt < 1000) return false
      this.lastMangaSwitchAt = now
      return true
    },
    toNextManga (step) {
      if (!this.canSwitchManga()) return
      this.$refs.InternalViewerRef.handleStopReadManga()
      const activeBookList = this.drawerVisibleCollection ? this.openCollectionBookList : _.filter(this.displayBookList, book => this.isBook(book) && this.isVisibleBook(book))
      const indexNow = _.findIndex(activeBookList, {id: this.bookDetail.id})
      const indexNext = indexNow + step
      if (indexNext >= 0 && indexNext < activeBookList.length) {
        const selectBook = activeBookList[indexNext]
        setTimeout(() => {
          // 阅读器换书 = 离开「侧栏内部导航」那条链:返回栈作废,否则箭头会一直挂着
          this._sideDetailNavStack = []
          this.sideDetailNavDepth = 0
          this.bookDetail = selectBook
          this.$refs.InternalViewerRef.viewManga(selectBook)
          this.comments = []
          if (this.setting.showComment) this.getComments(selectBook.url)
        }, 500)
      } else {
        this.printMessage('info', this.$t('c.outOfRange'))
      }
    },
    toNextMangaRandom () {
      if (!this.canSwitchManga()) return
      this.$refs.InternalViewerRef.handleStopReadManga()
      const activeBookList = this.drawerVisibleCollection ? this.openCollectionBookList : _.filter(this.displayBookList, book => this.isBook(book) && this.isVisibleBook(book))
      const selectBook = _.sample(activeBookList)
      setTimeout(() => {
        // 同上:随机跳一本也把侧栏返回栈清掉
        this._sideDetailNavStack = []
        this.sideDetailNavDepth = 0
        this.bookDetail = selectBook
        this.$refs.InternalViewerRef.viewManga(selectBook)
        this.comments = []
        if (this.setting.showComment) this.getComments(selectBook.url)
      }, 500)
    },
  }
})
</script>
<style lang='stylus'>
body
  margin: auto
  width: calc(100vw - 20px)
  // 主界面自己滚(见 .book-card-area 的 overflow-y),窗口不再滚 ——
  // 以前窗口滚,滚动条挂在浏览器最右边,下载记录栏一开就被隔在主界面外面,
  // 看着像「主界面的滚动条和主界面分割开了」;而且惯性滚动/无限滚动/回到顶部
  // 这些本来挂在 .book-card-area 上的逻辑也一直没真正生效(容器不可滚,写 scrollTop 无效)。
  overflow: hidden
#app
  font-family: Avenir, Helvetica, Arial, sans-serif
  text-align: center
  margin-top: 20px

@keyframes striped-flow
  0%
    background-position: -100%
  to
    background-position: 100%

.pop-enter-active, .pop-leave-active
  transition: opacity .2s ease

// 卡片逐个淡入:一页 500 张一次渲染时,给前 41 张依次加一点延迟,
// 观感是"一张张出现"而不是整片同时弹出(超过 40 张不再延迟,免得等太久)。
// 延迟值由 App.vue 的 v-for 通过 --emm-in-delay 传进来。
.pop-enter-active
  transition-delay: var(--emm-in-delay, 0ms)

.pop-enter-from
  opacity: 0
  transform: translateY(8px)

.pop-leave-to
  opacity: 0

// ---------- 全局动画微调(更丝滑) ----------
:root
  --el-transition-duration: .25s
  --el-transition-duration-fast: .18s

// 页面级滚动平滑
html
  scroll-behavior: smooth

// 按钮按下的轻反馈
.el-button:not(.is-disabled):not(.is-loading):active
  transform: scale(.96)

// 开关、标签等过渡更柔和
.el-switch
  transition: opacity .2s ease

// 滚动条细一点,更现代
::-webkit-scrollbar
  width: 8px
  height: 8px
::-webkit-scrollbar-thumb
  background-color: var(--el-border-color-darker, #c0c4cc)
  border-radius: 4px
  &:hover
    background-color: var(--el-text-color-placeholder, #a8abb2)
::-webkit-scrollbar-track
  background-color: transparent

// ---------- 滚动容器丝滑 ----------
.book-card-area
  scroll-behavior: smooth
  overscroll-behavior: contain
  -webkit-overflow-scrolling: touch
  will-change: scroll-position
  // 主界面的滚动容器:卡片区自己滚,滚动条贴在这一栏的右缘(紧挨下载记录栏),
  // 不再漂到浏览器窗口最右边。高度由里层 .book-card-list 的行内样式给定(100vh-96/134)。
  overflow-y: auto
  // ⚠ el-row 的 gutter 是「行负 margin + 列正 padding」做的:这一行因此比主界面宽 20px,
  //    右侧那 10px 正好探到下载记录/侧边详细栏底下 —— 滚动条就画在这 10px 里,
  //    一开右栏就被盖住(用户反馈「滚动条消失」)。把负 margin 收回来、列的内边距也归零,
  //    卡片位置与原来完全一致,但滚动条落在主界面自己的框里,永远露在右栏左边。
  margin-left: 0 !important
  margin-right: 0 !important
  > .book-card-list
    padding-left: 0 !important
    padding-right: 0 !important
  // 卡片跳过屏外渲染,大幅降低滚动掉帧(尺寸跟随封面设置)
  // ★ 2026-12 修「滚动时主界面上下抖」的根因:
  //   contain-intrinsic-size 是「屏外元素的高度估算」。以前这里写死
  //   `cover-size * 1.72 + 30`,而 --emm-cover-size 是**宽度**:用户默认 220 宽、
  //   卡片高 360 → 估算成 220*1.72+30 = 408px,实测真实卡片只有 368px,**每行高估 40px**。
  //   后果:浏览器按 408/张 算 scrollHeight(比实际大),滚到那些元素进入视口、
  //   content-visibility 换成真实 368 时,scrollHeight 突然变小 → scrollTop 被夹回
  //   → 视觉上就是「内容往回跳一下」的抖动,越往下滚越明显(误差逐行累积)。
  //   现在估算直接用真实设置值:宽 = 卡片宽 + 左右 gap,高 = 卡片高 + 上下 gap。
  //   ⚠ 这两个变量由 utils.js 的 applyCoverStyle 写入(:root),缺省值兜住老数据。
  .book-card-frame
    content-visibility: auto
    contain-intrinsic-size: calc(var(--emm-card-width, var(--emm-cover-size, 220px)) + var(--emm-card-gap-h, 6px) * 2) calc(var(--emm-card-height, 360px) + var(--emm-card-gap-v, 6px) * 2)
  // 三号条状:屏外占位按条高 + 纵向间距,不能再用竖卡的 cover-size×1.72
  // (否则滚动条长度按 400px 算、实际只有 96px,滚起来一跳一跳)
  .card-style-3 .book-card-frame
    contain-intrinsic-size: auto calc(var(--style3-row-h, 96px) + var(--style3-gap-v, 8px))

// el-scrollbar 内部滚动(阅读器缩略图、标签列表等)
.el-scrollbar__wrap
  scroll-behavior: smooth
  overscroll-behavior: contain
  -webkit-overflow-scrolling: touch

#progressbar
  position: fixed
  top: 0
  left: 0
  height: 6px
  background-color: #67C23A
  background-image: linear-gradient(45deg,rgba(0,0,0,.1) 25%,transparent 25%,transparent 50%,rgba(0,0,0,.1) 50%,rgba(0,0,0,.1) 75%,transparent 75%,transparent)
  background-size: 2em 2em
  animation: striped-flow 3s linear infinite
  animation-duration: 30s
  border-radius: 2px
  transition: width 0.5s linear

// 扫描枚举阶段(进度未知):条左右滑动的不确定进度动画
#progressbar.indeterminate
  width: 35% !important
  animation: scan-slide 1.2s ease-in-out infinite

// ============================================================
// 移动端/平板适配:body.emm-mobile 由「界面模式切换按钮」控制
// (auto 模式随窗口宽度 <768px 自动生效,或手动强制移动/桌面布局)
// ============================================================
body.emm-mobile
  // 卡片自适应列数:手机 2 列,平板 3-5 列
  // 注意:el-row 的 gutter 会为卡片列加上左右内边距(共约 20px),
  // 所以列宽要按「内容可用宽 = 100vw - 卡片区留白 - gutter 内边距」反推,
  // 否则算出来的列宽实际放不下 N 列,flex 会把每行折成 1 列(手机出现"单列大图")。
  // 只能用纯 calc(sass 会把 min()/clamp() 提前折叠成常数,导致列宽公式失效)
  // 卡片宽度:用户调过就用他的值(--emm-card-width),没调过才按屏宽自适应列宽。
  // 以前这里直接写死列宽(还带 !important),设置里的宽/高在手机、平板上完全无效。
  --emm-cover-size: var(--emm-card-width, calc((100vw - 70px) / 2))
  @media (min-width: 600px)
    --emm-cover-size: var(--emm-card-width, calc((100vw - 100px) / 3))
  @media (min-width: 900px)
    --emm-cover-size: var(--emm-card-width, calc((100vw - 130px) / 4))
  @media (min-width: 1200px)
    --emm-cover-size: var(--emm-card-width, calc((100vw - 170px) / 5))
  // 手动指定模式:手机 2 列,平板 3 列
  &.emm-phone
    --emm-cover-size: var(--emm-card-width, calc((100vw - 70px) / 2)) !important
  &.emm-tablet
    --emm-cover-size: var(--emm-card-width, calc((100vw - 100px) / 3)) !important
  // 卡片高度、卡片间距都不再覆盖 —— 设置里调多少就是多少
  // 工具栏:搜索框独占一行,按钮自动换行
  .book-search-bar
    padding: 0 8px
  .toolbar-flex
    flex-wrap: wrap
    width: auto !important
    gap: 6px
    padding: 8px 0
    .search-input
      flex: 1 1 100%
      min-width: 0
    .sort-select-wrap
      .sort-select
        max-width: 150px
  // 卡片区贴边 + 居中
  .book-card-area
    padding: 0 6px
  .book-card-list
    text-align: center
  // EH在线 重新加载时的骨架卡:与真实卡片同尺寸,避免「空一下再突然冒出整片」
  .online-skeleton
    display: flex
    flex-wrap: wrap
    gap: 12px
    align-content: flex-start
    justify-content: flex-start
    padding: 4px
  .online-skeleton-card
    width: calc(var(--emm-cover-size, 220px))
    border-radius: 6px
    padding: 6px
    background: var(--el-fill-color-light)
    box-sizing: border-box
    .online-skeleton-cover
      width: 100%
      aspect-ratio: 3 / 4
      border-radius: 4px
      background: var(--el-fill-color-dark)
      animation: emm-skeleton-pulse 1.2s ease-in-out infinite
    .online-skeleton-line
      height: 10px
      margin-top: 8px
      border-radius: 4px
      background: var(--el-fill-color-dark)
      animation: emm-skeleton-pulse 1.2s ease-in-out infinite
      &.short
        width: 60%
  @keyframes emm-skeleton-pulse
    0%, 100%
      opacity: .55
    50%
      opacity: 1
  // 对话框全屏(设置/详情/搜索等)
  .el-dialog
    width: 100vw !important
    max-width: 100vw !important
    margin: 0 !important
    height: 100dvh
    max-height: 100dvh
    display: flex
    flex-direction: column
    border-radius: 0
    .el-dialog__header
      flex: 0 0 auto
    .el-dialog__body
      flex: 1
      overflow: auto
  // 大屏专用按钮隐藏
  .fullscreen-button
    display: none
  // 阅读器工具条:允许换行,按钮紧凑
  .viewer-drawer
    .viewer-mode-setting
      flex-wrap: wrap
      gap: 4px
    .next-manga-button
      flex-wrap: wrap
      .el-button
        margin-left: 0
        padding: 6px 10px
  // 详情页封面与信息在窄屏下自然堆叠
  .book-detail-cover
    max-width: 100%
  // 分页条:窄屏下允许换行,禁止把整页撑出横向滚动(内容按 100vw 排布)
  .pagination-bar
    justify-content: center
    .el-pagination
      flex-wrap: wrap
      row-gap: 4px
      max-width: 100%
      justify-content: center
  // 设置弹窗窄屏:内边距收紧、顶部分类标签可横向滑动
  .setting-dialog
    .el-dialog__body
      padding: 8px 10px
    .el-tabs__header
      margin-bottom: 6px
    .el-tabs__nav-wrap
      overflow-x: auto

@keyframes scan-slide
  0%
    transform: translateX(-120%)
  100%
    transform: translateX(420%)


.fullscreen-button
  position: absolute
  top: 39px
  left: calc(50vw - 22px)
  border-width: 0
  opacity: 0
  z-index: 3000!important
  .el-icon
    width: 20px
    svg
      height: 20px
      width: 20px
.fullscreen-button:hover
  opacity: 1
  background-color: #ffffff66

.search-input,
.function-button
  width: 100%
// 工具栏:固定一行,搜索栏随按钮数量伸缩,宽度与卡片行对齐并居中
// ⋯ 溢出收纳下拉里的图标:与工具栏按钮的图标同尺寸
.emm-overflow-icon
  width: 14px
  height: 14px
  margin-right: 8px
  vertical-align: -2px

.toolbar-flex
  display: flex
  align-items: center
  justify-content: flex-start
  flex-wrap: nowrap
  gap: 8px
  margin: 0 auto
  transition: width .3s ease
  overflow: hidden
  .search-input
    flex: 1 1 auto
    min-width: 120px
  .sort-select
    width: 150px
    flex: 0 0 150px
  .sort-select-wrap
    display: inline-flex
    gap: 4px
    align-items: center
    flex: 0 0 auto
    .sort-dir-btn
      width: 24px
      padding: 0
      margin: 0
      font-size: 13px
    // 绅士漫画的「排行」按钮:是文字不是箭头,给个合适的宽度
    .wnacg-rank-btn
      width: auto
      padding: 0 10px
      margin: 0
      font-size: 12px
  // ★ 2026-11:.edit-btn-group 已删 —— 那排功能按钮挪进了右侧面板头部
  //   (EditView.vue 的 .emm-manage-actions),工具栏上不再需要这组样式。

// 像素风格自带字体:缝合像素字体 Fusion Pixel 12px(OFL-1.1,许可证见 src/assets/fonts/OFL-fusion-pixel.txt)
// 自带字体文件,不依赖用户本机安装。方舟像素(Ark Pixel)对中文/日文覆盖不全,改用缝合像素:
// 汉字覆盖面更广,且日文假名单独一段 unicode-range,所以中文、日文都能像素化。
// 简体 / 繁体是两个字体族,由 applyPixelTheme 按界面语言切换。
@font-face
  font-family: 'EmmPixel'
  font-style: normal
  font-weight: 100 900
  font-display: swap
  src: url('./assets/fonts/fusion-pixel-12px-proportional-latin.woff2') format('woff2')
  unicode-range: U+0000-024F, U+1E00-1EFF, U+2000-206F, U+20A0-20CF, U+2100-214F, U+2190-21FF, U+2200-22FF, U+25A0-25FF
@font-face
  font-family: 'EmmPixel'
  font-style: normal
  font-weight: 100 900
  font-display: swap
  src: url('./assets/fonts/fusion-pixel-12px-proportional-ja.woff2') format('woff2')
  unicode-range: U+3040-30FF, U+31F0-31FF, U+FF66-FF9F
@font-face
  font-family: 'EmmPixel'
  font-style: normal
  font-weight: 100 900
  font-display: swap
  src: url('./assets/fonts/fusion-pixel-12px-proportional-zh_hans.woff2') format('woff2')
  unicode-range: U+2E80-2EFF, U+3000-303F, U+31C0-31EF, U+3200-32FF, U+3400-4DBF, U+4E00-9FFF, U+F900-FAFF, U+FE30-FE4F, U+FF00-FF65, U+FFA0-FFEF
@font-face
  font-family: 'EmmPixelHant'
  font-style: normal
  font-weight: 100 900
  font-display: swap
  src: url('./assets/fonts/fusion-pixel-12px-proportional-latin.woff2') format('woff2')
  unicode-range: U+0000-024F, U+1E00-1EFF, U+2000-206F, U+20A0-20CF, U+2100-214F, U+2190-21FF, U+2200-22FF, U+25A0-25FF
@font-face
  font-family: 'EmmPixelHant'
  font-style: normal
  font-weight: 100 900
  font-display: swap
  src: url('./assets/fonts/fusion-pixel-12px-proportional-ja.woff2') format('woff2')
  unicode-range: U+3040-30FF, U+31F0-31FF, U+FF66-FF9F
@font-face
  font-family: 'EmmPixelHant'
  font-style: normal
  font-weight: 100 900
  font-display: swap
  src: url('./assets/fonts/fusion-pixel-12px-proportional-zh_hant.woff2') format('woff2')
  unicode-range: U+2E80-2EFF, U+3000-303F, U+31C0-31EF, U+3200-32FF, U+3400-4DBF, U+4E00-9FFF, U+F900-FAFF, U+FE30-FE4F, U+FF00-FF65, U+FFA0-FFEF

// 主界面防复制:卡片区/工具栏/随机标签不可选中,输入框(含搜索框)保持可选
.book-card-area, .book-card-area *, .random-tags, .random-tags *, .toolbar-flex .el-button
  user-select: none
  -webkit-user-drag: none
.toolbar-flex .search-input, .toolbar-flex .el-input, .toolbar-flex .el-input__inner, .book-card-area input, .book-card-area textarea
  user-select: text !important

// 像素风格(高级主题):自带像素字体、方角硬边、图片真像素化(降采样)、方块动画
html.theme-pixel
  --emm-pixel-border: 2px solid var(--el-border-color-darker, #606266)
  // 像素风给按钮/输入框加了 2px 硬边框,尺寸会略微变大,容易把内容顶出横向滚动条
  overflow-x: hidden
  body
    overflow-x: hidden
  .el-icon svg
    shape-rendering: crispEdges
  // 全部图片 / 缩略图 / Canvas 像素化(封面、阅读器图片、侧栏与底部缩略图都走这条)
  img, canvas, video
    image-rendering: pixelated
  // 全部字体像素化:直接盖在 body 上 —— 设置对话框、选择器浮层、右键菜单都是 teleport 到 body 的,
  // 只写 #app 会漏掉一大半(设置里那些字就是这么漏的)
  body, body *
    font-family: var(--emm-pixel-font, 'EmmPixel'), 'EmmPixelHant', ui-monospace, monospace !important
    -webkit-font-smoothing: none
    font-smooth: never
  *, *::before, *::after
    border-radius: 0 !important
    box-shadow: none !important
    text-shadow: none !important
    transition: none !important
    // 动画改成「方块跳帧」:所有缓动都换成 steps,不再有平滑过渡
    transition-timing-function: steps(4, end) !important
    animation-timing-function: steps(6, end) !important
  // 加载/任务转圈:圆环变方块
  .book-task-ring, .book-task-mask, .el-loading-spinner .circular, .el-loading-spinner .path
    border-radius: 0 !important
  // 封面像素化交给「真降采样」:渲染端 Canvas,失败时走主进程 nativeImage(pixelate-cover)。
  // ⚠️ 不再用 CSS 缩放:transform: scale(4) 会撑出可视溢出(页面多出滚动条),
  //    而给 book-cover-frame 加 overflow: hidden 又会把右上角的收藏按钮裁掉。
  .book-card-list img, .book-cover, .book-cover-fill
    image-rendering: pixelated
  // 按钮:粗像素风(2px 硬边框 + 左上亮/右下暗的内阴影,像老游戏按钮)
  .el-button
    box-sizing: border-box !important
    border-width: 2px !important
    border-style: solid !important
    box-shadow: inset 2px 2px 0 0 rgba(255, 255, 255, .28), inset -2px -2px 0 0 rgba(0, 0, 0, .35) !important
    &:active
      transform: translate(2px, 2px)
      box-shadow: inset -2px -2px 0 0 rgba(255, 255, 255, .28), inset 2px 2px 0 0 rgba(0, 0, 0, .35) !important
  // ---------- 方块的「贪吃蛇」动画 ----------
  // 顶部扫描进度:一个小方块从左跳到右,像蛇头
  #progressbar
    transition: none !important
  #progressbar.indeterminate
    width: 14px !important
    animation: pixel-jump 1.6s steps(12, end) infinite !important
  // 加载遮罩:方块绕着方形路径跑一圈
  .el-loading-spinner
    position: relative
    width: 26px
    height: 26px
    .circular
      display: none !important
    &::after
      content: ''
      position: absolute
      top: 0
      left: 0
      width: 8px
      height: 8px
      background-color: var(--el-color-primary)
      animation: pixel-chase 1.4s steps(8, end) infinite
  // 收藏按钮:像素风小方块 + 像素心(mask),原书签 SVG 变透明占位
  .book-card-mark
    right: 3px !important
    top: 3px !important
  .book-card-mark, .fill-mark
    width: 22px
    height: 22px
    padding: 0
    box-sizing: border-box
    border: 2px solid var(--el-border-color-darker, #606266) !important
    // 半透明深色底:填充封面布局的白色心形、经典布局的橙/灰心形都能看清
    background-color: rgba(0, 0, 0, .45) !important
    svg
      opacity: 0 !important
    &::after
      content: ''
      position: absolute
      inset: 3px
      background-color: currentColor
      -webkit-mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 7 7'%3E%3Cg fill='black'%3E%3Crect x='1' y='0' width='2' height='1'/%3E%3Crect x='4' y='0' width='2' height='1'/%3E%3Crect x='0' y='1' width='7' height='3'/%3E%3Crect x='1' y='4' width='5' height='1'/%3E%3Crect x='2' y='5' width='3' height='1'/%3E%3Crect x='3' y='6' width='1' height='1'/%3E%3C/g%3E%3C/svg%3E") center / contain no-repeat
      mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 7 7'%3E%3Cg fill='black'%3E%3Crect x='1' y='0' width='2' height='1'/%3E%3Crect x='4' y='0' width='2' height='1'/%3E%3Crect x='0' y='1' width='7' height='3'/%3E%3Crect x='1' y='4' width='5' height='1'/%3E%3Crect x='2' y='5' width='3' height='1'/%3E%3Crect x='3' y='6' width='1' height='1'/%3E%3C/g%3E%3C/svg%3E") center / contain no-repeat
  // 阅读器里看漫画时不做像素化(用户要求:看图保持原样)
  .viewer-drawer .drawer-image-content img,
  .viewer-drawer .viewer-image-frame img,
  .viewer-drawer .viewer-horizontal-item img,
  .viewer-drawer .image-frame img
    image-rendering: auto !important
  // 评分星星:用 SVG 蒙版换成像素方块星。
  // ⚠️ 原 SVG 不能 display:none —— 那样点击区域与半星的 50% 宽度都会塌掉;
  //    现在它只是透明占位,形状交给 mask(蒙版固定 14px,半星时只露左半)
  .el-rate__icon
    width: 18px
    height: 18px
    display: inline-block
  .el-rate__icon, .el-rate__decimal
    background-color: currentColor
    -webkit-mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 7 7'%3E%3Cg fill='black'%3E%3Crect x='3' y='0' width='1' height='2'/%3E%3Crect x='2' y='2' width='3' height='1'/%3E%3Crect x='0' y='3' width='7' height='2'/%3E%3Crect x='1' y='5' width='5' height='1'/%3E%3Crect x='2' y='6' width='1' height='1'/%3E%3Crect x='4' y='6' width='1' height='1'/%3E%3C/g%3E%3C/svg%3E") center / 14px 14px no-repeat
    mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 7 7'%3E%3Cg fill='black'%3E%3Crect x='3' y='0' width='1' height='2'/%3E%3Crect x='2' y='2' width='3' height='1'/%3E%3Crect x='0' y='3' width='7' height='2'/%3E%3Crect x='1' y='5' width='5' height='1'/%3E%3Crect x='2' y='6' width='1' height='1'/%3E%3Crect x='4' y='6' width='1' height='1'/%3E%3C/g%3E%3C/svg%3E") center / 14px 14px no-repeat
    svg
      opacity: 0 !important
  .el-button, .el-input__wrapper, .el-select__wrapper, .el-textarea__inner, .el-tag, .el-card, .el-checkbox__inner, .el-switch__core
    border: var(--emm-pixel-border) !important
  .el-dialog
    border: 3px solid var(--el-border-color-darker, #606266) !important
  .book-card
    border: 3px solid var(--el-border-color-darker, #606266)
    &:hover
      transform: none
      box-shadow: none

// 自定义主题
html.theme-custom
  background-color: var(--emm-custom-bg, #ffffff)
  background-image: var(--emm-custom-bg-image, none)
  // 注意:不要动 --el-font-size-*,自定义字号只影响正文/卡片文字,
  // 按钮(含框内图标)必须保持原始尺寸
  background-size: cover
  background-position: center
  background-attachment: fixed
  --el-text-color-primary: var(--emm-custom-font-color, #303133)
  --el-text-color-regular: var(--emm-custom-font-color, #606266)
  #app
    font-size: var(--emm-custom-font-size, 14px)
    color: var(--emm-custom-font-color, inherit)
    font-family: var(--emm-custom-font-family, inherit)
    font-weight: var(--emm-custom-font-weight, normal)
    font-style: var(--emm-custom-font-italic, normal)
    text-decoration-line: var(--emm-custom-font-decoration, none)
  // 下划线不会传播到绝对定位的后代(卡片上的浮层文字就是),所以每个元素都显式带上
  #app *
    text-decoration-line: var(--emm-custom-font-decoration, none)
  // 弹层/卡片背景跟随背景色(半透明)增强沉浸感
  .el-dialog, .el-drawer, .el-message-box
    background-color: var(--emm-custom-panel-bg, var(--el-bg-color-overlay))
  .book-card
    background-color: var(--emm-custom-card-bg, var(--el-bg-color-overlay))
  // 按钮框内颜色(未单独设置时按背景色自动混合)
  .el-button.is-plain
    background-color: var(--emm-custom-button-bg, var(--el-fill-color-blank))
  // 工具栏:输入框 / 下拉框 / plain 按钮跟随自定义背景色,否则深色背景下会是一块白
  .toolbar-flex
    // 直接覆盖 Element Plus 变量 —— 工具栏里的界面模式按钮、设置按钮、排序框、搜索框
    // 全部由这些变量驱动,不依赖各控件选择器的优先级(以前界面模式框就是漏在这里)
    --el-fill-color-blank: unquote("color-mix(in srgb, var(--emm-custom-bg, #ffffff) 88%, var(--emm-custom-font-color, #303133) 12%)")
    --el-button-bg-color: unquote("color-mix(in srgb, var(--emm-custom-bg, #ffffff) 88%, var(--emm-custom-font-color, #303133) 12%)")
    --el-button-hover-bg-color: unquote("color-mix(in srgb, var(--emm-custom-bg, #ffffff) 88%, var(--emm-custom-font-color, #303133) 12%)")
    --el-button-active-bg-color: unquote("color-mix(in srgb, var(--emm-custom-bg, #ffffff) 88%, var(--emm-custom-font-color, #303133) 12%)")
    --el-button-disabled-bg-color: unquote("color-mix(in srgb, var(--emm-custom-bg, #ffffff) 88%, var(--emm-custom-font-color, #303133) 12%)")
    // stylus 会把 color-mix(in srgb, ...) 的 in 当语法解析,必须用 unquote 原样输出
    // 搜索框 / 排序框 / plain 按钮统一用「按钮框内颜色」
    .el-input__wrapper, .el-select__wrapper, .el-textarea__inner
      background-color: var(--emm-custom-button-bg, unquote("color-mix(in srgb, var(--emm-custom-bg, #ffffff) 88%, var(--emm-custom-font-color, #303133) 12%)"))
    .el-button.is-plain
      background-color: var(--emm-custom-button-bg, unquote("color-mix(in srgb, var(--emm-custom-bg, #ffffff) 88%, var(--emm-custom-font-color, #303133) 12%)"))
// 像素风格用的两个方块动画(贪吃蛇式)
@keyframes pixel-jump
  0%
    margin-left: 0
  100%
    margin-left: calc(100vw - 14px)

@keyframes pixel-chase
  0%
    left: 0
    top: 0
  25%
    left: calc(100% - 10px)
    top: 0
  50%
    left: calc(100% - 10px)
    top: calc(100% - 10px)
  75%
    left: 0
    top: calc(100% - 10px)
  100%
    left: 0
    top: 0

// 封面像素化进行中:先隐藏原图,换好像素图(data-pixel-done)或处理失败(data-pixel-failed)才显示
// 只在「像素风格开启 + 清晰度 > 0」时生效(清晰度为 0 时不做像素化,封面照常显示)
html.theme-pixel-covers
  .book-card-list img:not([data-pixel-done]):not([data-pixel-failed])
    opacity: 0 !important
  // 显示网格:在封面外层叠一层网格线(行列数由 JS 写进 --pixel-cols/--pixel-rows)
  .book-cover-frame[data-pixel-grid], .book-card[data-pixel-grid]
    position: relative
    &::after
      content: ''
      position: absolute
      inset: 0
      pointer-events: none
      background-image: repeating-linear-gradient(to right, rgba(0, 0, 0, .35) 0 1px, transparent 1px calc(100% / var(--pixel-cols, 60))), repeating-linear-gradient(to bottom, rgba(0, 0, 0, .35) 0 1px, transparent 1px calc(100% / var(--pixel-rows, 80)))

// ============ 音乐律动加载动画(仅像素风格下使用,普通模式保持原生转圈) ============
.emm-eq.pixel-only
  display: none
html.theme-pixel .emm-eq.pixel-only
  display: inline-flex
// 像素模式:原生转圈/旋转环隐藏,换成均衡器
html.theme-pixel .cover-loading .el-icon
  display: none !important
html.theme-pixel .book-task-ring
  display: none !important
.emm-eq
  display: inline-flex
  align-items: flex-end
  justify-content: center
  gap: 3px
  height: 22px
  i
    width: 4px
    background-color: var(--el-color-primary, #409EFF)
    transform-origin: bottom center
    // !important:像素模式里那条「所有动画都用 steps(6)」的规则会覆盖简写里的 timing
    animation: emm-eq 0.9s steps(4, end) infinite !important
    &:nth-child(1)
      height: 34%
      animation-delay: 0s
    &:nth-child(2)
      height: 72%
      animation-delay: .15s
    &:nth-child(3)
      height: 48%
      animation-delay: .3s
    &:nth-child(4)
      height: 92%
      animation-delay: .45s
// 白色浮层上的均衡器(填充封面/任务遮罩)用白柱子,并保证居中
.book-task-mask .emm-eq, .cover-loading .emm-eq
  position: relative
  margin: 0 auto
  flex: 0 0 auto
// 任务遮罩是深色底 → 白柱子
.book-task-mask .emm-eq i
  background-color: #ffffff
// 封面加载遮罩是浅色底(和卡片底色几乎一样)→ 必须用主色,
// 以前两处共用一个「白色」,像素主题下封面加载动画等于完全看不见
.cover-loading .emm-eq i
  background-color: var(--el-color-primary, #409EFF)

@keyframes emm-eq
  0%, 100%
    transform: scaleY(.35)
  50%
    transform: scaleY(1)

// 像素模式:加载中的按钮改成「光点闪烁」
html.theme-pixel
  .el-button.is-loading
    .el-icon
      display: none !important
    &::after
      content: ''
      display: inline-block
      width: 6px
      height: 6px
      background-color: currentColor
      box-shadow: 10px 0 0 currentColor, 20px 0 0 currentColor
      animation: emm-blink 1s steps(3, end) infinite

@keyframes emm-blink
  0%
    opacity: 1
  35%
    opacity: .2
  70%
    opacity: .65
  100%
    opacity: 1

// 自动主题(替代原「混合背景」):按当前显示的漫画封面取色,
// 联动 卡片框背景 / 卡片边框 / 按钮框内颜色 / 按钮内文字颜色 / 主色调
html.theme-auto
  --el-color-primary: var(--emm-auto-primary, #409EFF)
  --el-color-primary-dark-2: var(--emm-auto-primary-dark, #337ecc)
  .book-card
    background-color: var(--emm-auto-card-bg, var(--el-bg-color-overlay)) !important
    border-color: var(--emm-auto-card-border, var(--el-border-color)) !important
    // 浅底色配深色文字,保证看得清
    color: var(--emm-auto-card-text, #1f1f1f) !important
    .book-title, .fill-title, .book-status-tag
      color: var(--emm-auto-card-text, #1f1f1f) !important
  .el-button
    background-color: var(--emm-auto-button-bg, var(--el-button-bg-color)) !important
    border-color: var(--emm-auto-card-border, var(--el-border-color)) !important
    color: var(--emm-auto-button-text, var(--el-button-text-color)) !important

// 像素风格的默认背景图(用户提供的那张);若设了自定义背景图,以自定义为准
// (theme-custom 的规则写在后面,同优先级下后写者胜)
html.theme-pixel
  // 有自定义背景图(--emm-custom-bg-image 只在设了图时才有值)就用自定义的,没有才用内置默认图。
  // ⚠️ 不能直接写死 url(默认图):这条规则在 html.theme-custom 之后,会把自定义背景图盖掉
  // 自定义背景图优先,没设就用内置默认像素图(背景不做像素化处理)
  background-image: var(--emm-custom-bg-image, url('./assets/pixel-default-bg.png')) !important
  background-size: cover
  background-position: center
  background-attachment: fixed
  // body 默认有不透明底色,会把 html 上的背景图盖住 → 让它透明透出来
  body
    background-color: transparent
// 设了自定义背景图时(theme-custom),body 同样透明,由 html 上的自定义背景图接管
html.theme-custom
  body
    background-color: transparent

// ============================================================
// 搜索历史:在搜索建议弹层的**底部**横排成芯片(不再是竖着一行行往下排)
// 弹层结构来自 el-autocomplete:header / 竖向建议列表 / footer,历史就放在 footer 里
// ============================================================
// ⚠️ 这里不要画分隔线:弹层里已经有搜索建议区和历史区两块背景,
//    再加 border 会在毫厘之间多出两根横杠(用户反馈「上下两根横行占位置」)
.search-history-panel
  display: flex
  flex-direction: column
  // 不留上下空白:历史紧贴搜索建议区/弹层底边
  gap: 0
  // padding-top 必须为 0:上面已经没有内容了,留 6px 会让芯片悬空(见 .emm-search-suggest 的注释)
  padding: 0 8px 6px
  background: var(--el-bg-color-overlay)
  font-size: 12px
  line-height: 1
  // 芯片横排:一行放不下就换行;高度按「4 排芯片」截断,再多就在这块里滚动
  // (每排 22px 芯片 + 6px 间距 = 28;4 排 = 22*4 + 6*3 = 106)
  .search-history-chips
    display: flex
    flex-wrap: wrap
    align-items: flex-start
    align-content: flex-start
    gap: 6px
    max-height: 106px
    overflow-y: auto
    overflow-x: hidden
    // 滚动条做成一根极细的线(2px)。
    // ⚠️ 不要写 scrollbar-width: thin —— Windows 上 Chromium 仍按 10px 渲染并吃掉布局宽度,
    //    而且它会优先于 ::-webkit-scrollbar 的宽度设置;显式写 auto 才轮到 webkit 伪元素生效。
    scrollbar-width: auto
    &::-webkit-scrollbar
      width: 2px
      height: 2px
    &::-webkit-scrollbar-track
      background: transparent
    &::-webkit-scrollbar-thumb
      background: var(--el-border-color-lighter)
      border-radius: 1px
    &:hover::-webkit-scrollbar-thumb
      background: var(--el-border-color)
  .search-history-chip
    flex: 0 0 auto
    // 弹层跟搜索框等宽,搜索框窄时芯片也别超出容器(留出 ✕ 的位置)
    max-width: 100%
    cursor: pointer
    user-select: none
    // 芯片文字过长就省略,免得一条历史占掉半行
    .el-tag__content
      overflow: hidden
      text-overflow: ellipsis
      white-space: nowrap
    &:hover
      background: var(--el-color-primary-light-9)
      border-color: var(--el-color-primary-light-5)
    &.is-selected
      background: var(--el-color-primary-light-8)
      border-color: var(--el-color-primary)
      color: var(--el-color-primary)
  // 「清除」是滚动区里的最后一项:占满一整行、居中,记录多时要滑到底才出现
  .search-history-foot
    flex: 0 0 100%
    display: flex
    justify-content: center
    align-items: center
    margin-top: 2px
  .search-history-clear
    padding: 0 2px
    height: auto
    font-size: 12px
    color: var(--el-text-color-secondary)
    &:hover
      color: var(--el-color-danger)

// 搜索建议下拉(竖向列表只剩「标签建议」,历史在同一下拉的底部横排)
// 只作用于搜索框自己的下拉,不影响设置页等其它 autocomplete
.emm-search-suggest
  // 宽度由 popper-style 写死成搜索框宽度;这里再兜一层,防止内部内容把它撑开
  max-width: 100%
  box-sizing: border-box
  overflow-x: hidden
  li
    line-height: 24px
    padding: 0 8px
  // 占位项不显示任何内容(只为撑开弹层):那一行整行隐藏
  // (stylus 不认 :has(),用插值原样输出选择器)
  {unquote('li:has(.autocomplete-placeholder)')}
    display: none
    height: 0
    min-height: 0
    padding: 0
    margin: 0
    overflow: hidden
  // 弹层底部那块历史:贴着底边,去掉 Element 默认的内边距让芯片区自己撑开
  // 历史芯片上方那条 ~17px 纯空白 = 三层叠加:wrap 的 padding-bottom(10px)
  //   + footer 的 border-top(1px) + 历史面板的 padding-top(6px)。
  // 这里把前两层清掉(第三层见 .search-history-panel),芯片就紧贴建议列表。
  .el-autocomplete-suggestion__footer
    padding: 0
    border-top: none
  .el-autocomplete-suggestion__wrap
    max-height: 300px !important
    padding-bottom: 0
  // 弹层里的建议区/历史区都按弹层宽度布局,不允许撑宽。
  // ⚠️ Element 会给 suggestion 写内联 min-width(缓存了弹出那一刻的输入框宽度),
  //    窗口缩小后它还留着旧值,把弹层撑回去 —— 这里必须 !important 覆盖掉。
  .el-autocomplete-suggestion
    width: 100% !important
    min-width: 0 !important
    max-width: 100% !important
    box-sizing: border-box
    overflow-x: hidden

.autocomplete-value
  margin-left: 2em
  float: right

// search-input sort-select
.el-autocomplete-suggestion__wrap, .el-select-dropdown__wrap
  max-height: 490px!important

.book-tag-edit-cascader-popper
  .el-cascader-menu__wrap.el-scrollbar__wrap
    height: 340px

// 历史视图按「本地 / EH在线」筛选后为空时说一句
.book-empty-hint
  padding: 40px 0
  text-align: center
  font-size: 13px
  color: var(--el-text-color-secondary)
// 空列表(无内容):主界面中间一句「无内容」+「重新加载」按钮
// ⚠ .book-card-list 是 flex + wrap:不加 flex-basis 100%,这个块只会挤出 73px 宽贴在左上角。
.main-empty-hint
  flex: 1 0 100%
  width: 100%
  display: flex
  flex-direction: column
  align-items: center
  justify-content: center
  gap: 14px
  min-height: 60vh
  padding: 40px 0
  .main-empty-title
    font-size: 15px

// 主界面 + 下载记录右栏:flex 并排,右栏可以拖宽
.app-body
  display: flex
  align-items: stretch
  width: 100%
.app-main
  flex: 1
  min-width: 0

// 「移动到本地库」弹窗里选中路径的提示
.move-dialog-hint
  margin-top: 8px
  font-size: 12px
  color: var(--el-text-color-secondary)
  word-break: break-all

// 种子列表
.torrent-list
  display: flex
  flex-direction: column
  gap: 8px
  max-height: 60vh
  overflow-y: auto
.torrent-item
  padding: 8px 10px
  border-radius: 8px
  background: var(--el-fill-color-light)
  // 种子界面全部居中
  text-align: center
  &.is-outdated
    opacity: .6
  .torrent-name
    font-size: 13px
    margin-bottom: 4px
    word-break: break-all
    // 点标题 = 用浏览器打开种子页链接
    color: var(--el-color-primary)
    cursor: pointer
    &:hover
      text-decoration: underline
  .torrent-meta
    display: flex
    flex-wrap: wrap
    gap: 8px
    font-size: 12px
    color: var(--el-text-color-secondary)
    justify-content: center
  .torrent-outdated
    color: var(--el-color-danger)
  .torrent-actions
    margin-top: 6px
    display: flex
    gap: 6px
    justify-content: center
.torrent-loading, .torrent-empty
  padding: 20px 0
  text-align: center
  color: var(--el-text-color-secondary)

// 收藏夹选择
.favorite-list
  display: flex
  flex-direction: column
  gap: 6px
.favorite-item
  display: flex
  align-items: center
  justify-content: space-between
  padding: 8px 10px
  border-radius: 6px
  cursor: pointer
  background: var(--el-fill-color-light)
  font-size: 13px
  &:hover
    background: var(--el-color-primary-light-9)
  .favorite-count
    color: var(--el-text-color-secondary)
.favorite-remove
  margin-top: 4px
  padding: 8px 10px
  border-radius: 6px
  cursor: pointer
  text-align: center
  font-size: 13px
  color: var(--el-color-danger)
  background: var(--el-color-danger-light-9)

// 触底加载的底部状态(与卡片区同宽居中)
.load-more-footer
  display: flex
  align-items: center
  justify-content: center
  min-height: 44px
  padding-bottom: 16px
  color: var(--el-text-color-secondary)
  .load-more-end
    font-size: 13px

// 「筛选」按钮:有条件在生效时高亮(实心),一眼能看出列表正被筛着
.toolbar-flex
  .el-button.is-filtering
    background-color: var(--el-color-primary)
    border-color: var(--el-color-primary)
    color: #fff

.pagination-bar
  margin: 4px 0
  justify-content: center
  .el-pagination--small .el-select
    width: 110px
    .el-select__wrapper
      text-align: center

.book-card-area
  overflow-x: auto
  justify-content: center
  margin-top: 8px
  .book-card-list
    height: calc(100vh - 96px)
    display: flex
    flex-wrap: wrap
    justify-content: center
    align-content: flex-start

// 标签快速编辑弹窗(长按卡片标签)
.quick-tag-body
  .quick-tag-line
    display: flex
    align-items: center
    gap: 8px
    margin: 0 0 10px
    .quick-tag-raw
      font-size: 12px
      color: var(--el-text-color-secondary)
.quick-tag-actions
  display: flex
  flex-wrap: wrap
  gap: 8px
  justify-content: flex-end

.book-card-frame
  // 卡片框最小宽度 = 卡片宽度 + 左右间距 —— 以前固定 +14px,所以间距调到 0 也贴不到一起
  min-width: calc(var(--emm-cover-size, 220px) + var(--emm-card-gap-h, 0px) * 2)
  display: inline-block

// 三号条状:列宽由 grid 的 minmax 决定,竖卡的 min-width 会把列撑破
.card-style-3 .book-card-frame
  min-width: 0
  width: 100%

// 逐排加载哨兵(占位一行,进入视口即触发下一排加载)
.render-sentinel
  width: 100%
  height: 0
  flex-basis: 100%

// 合集底部抽屉里的书列表:一行**横向滚动**(抽屉高度有限,纵向也允许滚一点,
// 免得卡片比抽屉高时被裁掉一半)
.collection-book-card-list
  display: flex
  // 与主界面书架同一套排列:自动换行、居中、纵向滚动(以前是 nowrap 横着排一排)
  flex-wrap: wrap
  // 窗口拉宽时整排居中,不再贴着左边(与主界面 .book-card-list 一致)
  justify-content: center
  // 卡片**不拉伸**到容器高度:高度由卡片自己决定,超出抽屉就由本容器纵向滚动
  align-items: flex-start
  align-content: flex-start
  // 间距只由卡片自己的 margin(--emm-card-gap-*)决定,这里再加 gap 会变成双倍
  box-sizing: border-box
  width: 100%
  height: 100%
  min-height: 0
  padding: 2px 2px 8px
  overflow-x: hidden
  overflow-y: auto
  .book-card-frame
    position: relative
    flex: none

// ============================================================
// 合集底部抽屉(P1-5):原来是右侧第三个入坞面板,改成从下方弹出。
// 贴底 fixed + 上边缘可拖动改高度;内容一行横向滚动。z-index 压过右栏(500/1000 级)。
.collection-bottom-drawer
  position: fixed
  left: 0
  right: 0
  bottom: 0
  z-index: 2000
  display: flex
  flex-direction: column
  box-sizing: border-box
  background: var(--el-bg-color, #fff)
  border-top: 1px solid var(--el-border-color)
  box-shadow: 0 -6px 24px rgba(0, 0, 0, .12)
  // ⚠ 这里**不要**覆盖 --emm-cover-size / --emm-cover-height:
  //   抽屉里的卡片必须和主界面完全同款(尺寸/边框/圆角/评分行一致)。
  //   卡片比抽屉高时由 .collection-book-card-list 的 overflow 内部滚动解决,不压缩卡片。
  .collection-drawer-resizer
    position: absolute
    left: 0
    right: 0
    top: -4px
    height: 8px
    cursor: row-resize
    z-index: 5
  .collection-drawer-header
    flex: none
    display: flex
    align-items: center
    gap: 8px
    padding: 8px 12px 6px
    font-size: 15px
  .collection-drawer-title
    font-weight: 600
    // flex 子项默认 min-width:auto,长标题会把「添加漫画」挤出去 —— 显式允许收缩+省略
    min-width: 0
    flex: 0 1 auto
    overflow: hidden
    text-overflow: ellipsis
    white-space: nowrap
  .collection-drawer-count
    flex: none
    font-size: 12px
    color: var(--el-text-color-secondary)
  .collection-drawer-actions
    flex: none
    margin-left: auto
    display: flex
    align-items: center
  .collection-drawer-body
    flex: 1 1 auto
    min-height: 0
    display: flex
    overflow: hidden
    padding: 0 8px 8px
  .collection-drawer-empty
    margin: auto
    font-size: 13px
    color: var(--el-text-color-secondary)
  // 绅士漫画合集:抽屉已经弹出来、章节还在加载
  .collection-drawer-loading
    margin: auto
    display: flex
    align-items: center
    gap: 8px
    font-size: 13px
    color: var(--el-text-color-secondary)

// 从底部滑入 / 滑出
.collection-drawer-slide-enter-active, .collection-drawer-slide-leave-active
  transition: transform .22s ease, opacity .22s ease
.collection-drawer-slide-enter-from, .collection-drawer-slide-leave-to
  transform: translateY(100%)
  opacity: .4

// 拖拽手柄样式已删除:合集抽屉改成「排序按钮」,卡片上不再有拖动方块。

.open-collection-title
  margin: 0 4px
.collection-edit-button
  margin-bottom: 2px
// 排序按钮:夹在「编辑」和「关闭」之间,和编辑按钮同款图标按钮
.collection-sort-button
  margin-bottom: 2px
  margin-left: 2px
.collection-sort-item
  display: inline-flex
  align-items: center
  gap: 4px
  &.is-active
    color: var(--el-color-primary)
    font-weight: 600
.collection-sort-arrow
  font-size: 12px


.mx-menu-ghost-host
  z-index: 5000!important
.mx-context-menu
  background-color: var(--el-fill-color-extra-light)!important
  .mx-context-menu-item:hover
    background-color: var(--el-fill-color-dark)
    color: var(--el-text-color-regular)
  .mx-context-menu-item
    padding: 6px
    color: var(--el-text-color-regular)

// ============================================================
// 入坞面板外壳（T04+）：文件夹树 / 管理合集共用，观感与侧边详细信息一致。
// .dock-panel--left 是左侧面板变体：描边和拖宽手柄在右缘。
.dock-panel
  position: relative
  flex: none
  display: flex
  flex-direction: column
  box-sizing: border-box
  height: calc(100vh - 8px)
  padding: 10px 10px 10px 6px
  border-left: 1px solid var(--el-border-color)
  background: var(--el-bg-color, #fff)
  overflow: hidden
  .dock-panel-resizer
    position: absolute
    left: -3px
    top: 0
    bottom: 0
    width: 6px
    cursor: col-resize
    z-index: 5
  .dock-panel-header
    display: flex
    align-items: center
    justify-content: space-between
    gap: 8px
    padding-bottom: 8px
    font-size: 15px
    flex: none
  .dock-panel-title
    font-weight: 600
    overflow: hidden
    text-overflow: ellipsis
    white-space: nowrap
  .dock-panel-actions
    flex: none
    display: flex
    align-items: center
  .dock-panel-body
    flex: 1 1 auto
    min-height: 0
    overflow: auto
.dock-panel--left
  border-left: none
  border-right: 1px solid var(--el-border-color)
  .dock-panel-resizer
    left: auto
    right: -3px

html.light
  color-scheme: light

html.exhentai
  background-color: #34353b
  --el-bg-color: #34353b
  --el-bg-color-overlay: #34353b
  --el-color-primary: #909399
  --el-color-primary-light-3: #6b6d71
  --el-color-primary-light-5: #525457
  --el-color-primary-light-7: #393a3c
  --el-color-primary-light-8: #2d2d2f
  --el-color-primary-light-9: #383838
  --el-color-primary-dark-2: #a6a9ad
  --el-color-warning-light-9: #433827
  --el-color-danger-light-9: #493333
  --el-color-success-light-9: #303927
  --el-color-info-light-9: #383838
  --el-fill-color-light: #3d414b
  --el-fill-color-extra-light: #3d414b
  --el-fill-color-dark: #50535b
  --el-border-color: #6e6e6e

html.e-hentai
  background-color: #e2e0d2
  --el-bg-color: #e2e0d2
  --el-bg-color-overlay: #e2e0d2
  --el-color-primary: #521613
  --el-color-primary-light-3: #eebe77
  --el-color-primary-light-5: #9d702e
  --el-color-primary-light-7: #f8e3c5
  --el-color-primary-light-8: #faecd8
  --el-color-primary-light-9: #fdf6ec
  --el-color-primary-dark-2: #b88230
  --el-fill-color-light: #edebe0
  --el-fill-color-extra-light: #edebe0
  --el-fill-color-dark: #fefcf4
  --el-fill-color-blank: #e2e0d2
  --el-border-color: #919191

html.nhentai
  color-scheme: dark
  background-color: #0d0d0d
  --el-bg-color: #0d0d0d
  --el-bg-color-overlay: #0d0d0d
  --el-bg-color-page: #0d0d0d
  // 这个主题没有挂 html.dark,Element Plus 的深色变量得自己补齐,
  // 否则输入框 / plain 按钮会是一块白底,文字也是深色,在纯黑背景上非常突兀
  --el-fill-color-blank: #1f1f1f
  --el-fill-color: #262626
  --el-fill-color-lighter: #1a1a1a
  --el-text-color-primary: #e5eaf3
  --el-text-color-regular: #cfd3dc
  --el-text-color-secondary: #a3a6ad
  --el-text-color-placeholder: #8d9095
  --el-text-color-disabled: #6c6e72
  --el-border-color-light: #414243
  --el-border-color-lighter: #363637
  --el-border-color-extra-light: #2b2b2c
  --el-mask-color: rgba(0, 0, 0, .8)
  --el-color-primary: #d54255
  --el-color-primary-light-3: #b25252
  --el-color-primary-light-5: #854040
  --el-color-primary-light-7: #582e2e
  --el-color-primary-light-8: #412626
  --el-color-primary-light-9: #493333
  --el-color-primary-dark-2: #f78989
  --el-color-warning-light-9: #433827
  --el-color-danger-light-9: #493333
  --el-color-success-light-9: #303927
  --el-color-info-light-9: #383838
  --el-fill-color-light: #1f1f1f
  --el-fill-color-extra-light: #1f1f1f
  --el-fill-color-dark: #666666
  --el-border-color: #6e6e6e

// 绅士漫画:下拉里所有项一律靠左(顶层后面拖一条灰色细线铺满整行)
.sort-select-wnacg
  .el-select-dropdown__item
    text-align: left
    // 右侧内边距归零、左侧留给文字:这样细线能一直顶到行的最右边
    padding: 0 0 0 12px
  .wnacg-sec-title
    position: relative
    display: flex
    align-items: center
    height: 100%
    line-height: inherit
    text-align: left
    // 文字左边的短线:只占 item 的左内边距(12px)那一小块,所以文字位置一点不动。
    // 颜色用当前文字色的半透明 —— 浅色主题比 #dcdfe6 深,暗色主题自动提亮
    .wnacg-sec-rule
      position: absolute
      top: 50%
      left: -12px
      width: 7px
      height: 2px
      margin-top: -1px
      border-radius: 1px
      background: currentColor
      opacity: .45
    // 文字右边的长线:从文字后面一直拉到行尾(item 右内边距为 0,所以正好贴边)
    .wnacg-sec-line
      flex: 1 1 auto
      height: 1px
      margin-left: 8px
      background: currentColor
      opacity: .45
// 收起状态显示的那个值也靠左
.sort-select.is-wnacg
  .el-select__selection
    justify-content: flex-start
// 排行模式下拉顶部的周期行(今日/本週/本月/今年)。
// 外层是 el-select-dropdown__header(自带 10px 内边距 + 下边框),这里只管横向排布
.sort-select-wnacg
  .el-select-dropdown__header
    padding: 8px 12px
    border-bottom: 1px solid var(--el-border-color-lighter, #ebeef5)
  .wnacg-period-row
    display: flex
    gap: 6px
    .wnacg-period-item
      flex: 1 1 0
      text-align: center
      font-size: 12px
      line-height: 24px
      border-radius: 4px
      cursor: pointer
      user-select: none
      color: var(--el-text-color-regular, #606266)
      &:hover
        background: var(--el-fill-color, rgba(0, 0, 0, .06))
      &.active
        color: var(--el-color-white, #fff)
        background: var(--el-color-primary, #409eff)
// 绅士漫画:详情里的上传者可点击(侧栏 + 详细界面共用)
.wnacg-uploader-link
  cursor: pointer
  color: var(--el-color-primary, #409eff)
  &:hover
    text-decoration: underline

// 绅士漫画:排行模式下的一排周期按钮(今日/本週/本月/今年)
.wnacg-period-group
  flex: 0 0 auto
  margin: 0 6px
  .el-button
    padding: 5px 8px
    font-size: 12px
// 下拉里「我的书架」后面的加号
.wnacg-add-btn
  display: inline-flex
  align-items: center
  justify-content: center
  width: 16px
  height: 16px
  margin-left: auto
  border-radius: 50%
  background: var(--el-fill-color, rgba(0, 0, 0, .08))
  color: var(--el-text-color-regular, #606266)
  font-style: normal
  font-size: 13px
  line-height: 1
  cursor: pointer
  &:hover
    background: var(--el-color-primary, #409eff)
    color: #fff

// 绅士漫画:站点广告位(卡片样式、不可点击)。广告脚本会把 iframe 填进 .wnacg-ad-slot。
.wnacg-ad-card
  position: relative
  display: flex
  flex-direction: column
  align-items: center
  justify-content: center
  gap: 8px
  width: 100%
  box-sizing: border-box
  padding: 16px 12px 12px
  margin: 0 0 14px
  border-radius: 8px
  background: var(--el-bg-color, #fff)
  box-shadow: 0 1px 4px rgba(0, 0, 0, .12)
  // 不能点:点了会跳站外,而且误点/连点会被广告平台判无效点击
  pointer-events: none
  .wnacg-ad-tag
    position: absolute
    top: 3px
    left: 6px
    padding: 0 4px
    font-size: 10px
    line-height: 14px
    border-radius: 3px
    color: var(--el-text-color-placeholder, #909399)
    background: var(--el-fill-color-light, rgba(0, 0, 0, .05))
  .wnacg-ad-img
    display: block
    width: 728px
    max-width: 100%
    height: auto
    border-radius: 4px
  .wnacg-ad-frame
    border: 0
    border-radius: 4px
    max-width: 100%
    background: transparent

/* 详情界面「返回」按钮(用户要求:只要箭头、与 ✕ 对齐)
   ✕ 的实测位置在 BookDetailDialog 的样式里:top:0 / right:10px / 32x32。
   所以返回按钮做成同样 32x32、top:0,右移一个按钮位(right:44px)贴着它,
   两者天然在同一水平线上,不依赖字号/缩放。 */
.dialog-detail .detail-nav-back {
  position: absolute;
  top: 0;
  right: 44px;
  width: 32px;
  height: 32px;
  padding: 0;
  margin: 0;
  z-index: 21;
  font-size: 18px;
  line-height: 32px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--el-text-color-regular, #606266);
}
.dialog-detail .detail-nav-back:hover {
  color: var(--el-text-color-primary, #303133);
  background: var(--el-fill-color-light);
  border-radius: 4px;
}
/* 「加载失败,点击重试」要看起来能点 */
.load-more-end.is-retry {
  cursor: pointer;
  color: var(--el-color-warning);
}
.load-more-end.is-retry:hover {
  text-decoration: underline;
}


/* ==========================================================================
 * ElMessage 必须盖在「独立搜索页」(z-index:3000)之上
 *
 * 为什么不用 ElMessage 的 zIndex prop:经核对 element-plus 源码,
 *   message.mjs 确实声明了 zIndex prop,但 message2.mjs 的 customStyle 只写
 *   `zIndex: currentZIndex.value`(全局递增计数,基数 2000),
 *   **从不读取 props.zIndex** —— 传了是 no-op。
 * 所以只能用 CSS 覆盖。
 * ========================================================================== */
.el-message {
    z-index: 3001 !important;
}




</style>