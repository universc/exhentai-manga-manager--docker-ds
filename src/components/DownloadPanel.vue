<template>
  <!-- 下载记录栏：和主界面同层（不是浮层），拖动左边缘可以调整宽度。
       列表照 JHenTai 的下载网格模式：封面网格，没下完的封面上压暗 + 圆环进度 + 中央状态按钮。
       本组件是**纯展示**：所有数据由 App.vue 的 downloadTaskViews / previewViews 计算好传进来，
       所有动作用 emit 抛回去（T03-9 按「只搬不改」抽取，方法体仍在 App.vue）。 -->
  <div class="download-panel" v-show="visible" :style="{ width: width + 'px' }">
    <div class="download-panel-resizer" :title="$t('m.downloadPanelResizeHint')" @mousedown="$emit('resize-start', $event)"></div>
    <div class="download-panel-header">
      <template v-if="!previewTask">
        <span class="download-panel-title">{{ $t('m.downloads') }}</span>
        <span class="download-panel-actions">
          <el-button size="small" :disabled="!resumableCount" @click="$emit('resume-all')">{{ $t('m.downloadResumeAll') }}</el-button>
          <el-button size="small" @click="$emit('open-folder')">{{ $t('m.downloadOpenFolder') }}</el-button>
          <!-- 移动:把全部已完成的漫画移到本地库文件夹(设置里填了默认路径就直接移,不再弹选择) -->
          <el-button size="small" :disabled="!movableCount" @click="$emit('move-all')">{{ $t('m.downloadMove') }}</el-button>
        </span>
        <!-- 收起右栏:始终钉在最右边(不受其它按钮多少/面板宽度影响) -->
        <el-button class="download-panel-back" size="small" text :icon="ArrowLeft" :title="$t('m.back')" @click="$emit('close')"></el-button>
      </template>
      <template v-else>
        <el-button size="small" text @click="$emit('back')">← {{ $t('m.back') }}</el-button>
        <span class="download-panel-title is-preview" :title="previewTask.title">{{ previewTask.title }}</span>
        <span class="download-panel-progress">
          {{ $t('m.downloadStatusDone') }} {{ doneCount }}/{{ totalCount }}
          <template v-if="previewTask.failed"> · ✗{{ previewTask.failed }}</template>
        </span>
        <!-- 整本重新下载:组件抽取时这个方法(App.vue: confirmRestartDownload)没有入口,
             用户只能右键单页重下,而且看不出整本还能重来 —— 这里补上 -->
        <el-button
          class="download-panel-redownload"
          size="small"
          text
          :icon="Refresh"
          :title="$t('m.previewRedownloadAll')"
          @click="$emit('restart-book')"
        ></el-button>
      </template>
    </div>
    <!-- 任务列表:整体是列表模式(一行一条:左封面 + 右信息) -->
    <!-- 空白处右键不弹菜单(没有明确对象),连浏览器默认菜单也一起吞掉,避免误以为「点了没反应」 -->
    <div class="download-list" v-if="!previewTask" @contextmenu.prevent>
      <!-- 下载目录没设置/不可用:不只显示一句死文案,直接给个能点的入口(C2) -->
      <div v-if="pathMissing" class="download-hint">
        {{ $t('m.downloadNeedPath') }}
        <el-button size="small" text type="primary" @click="$emit('open-setting')">{{ $t('m.downloadOpenSetting') }}</el-button>
      </div>
      <EmptyState v-if="!taskViews.length" class="download-empty" :title="$t('m.downloadEmpty')" />
      <div
        v-for="tv in taskViews"
        :key="tv.id"
        class="download-item"
        @contextmenu.stop.prevent="$emit('task-context', $event, tv.task)"
      >
        <!-- 右侧一条竖轴:X(顶)/ 移动(中)/ 垃圾桶(底),三者 right:4 对齐 -->
        <el-button
          class="download-item-close"
          size="small"
          text
          :icon="Close"
          :title="$t('m.downloadDeleteRecordOnly')"
          @click.stop="$emit('task-action', tv.task, 'delete')"
        ></el-button>
        <el-button
          v-if="tv.canMove"
          class="download-item-move"
          size="small"
          link
          type="primary"
          :icon="FolderOpened"
          :title="$t('m.downloadMove')"
          @click.stop="$emit('move-one', tv.task)"
        ></el-button>
        <el-button
          v-if="tv.canDeleteFiles"
          class="download-item-trash"
          size="small"
          link
          type="danger"
          :icon="MdTrash"
          :title="$t('m.downloadDeleteRecordAndFiles')"
          @click.stop="$emit('delete-with-files', tv.task)"
        ></el-button>
        <!-- 封面:左键 = 预览已下好的页。is-pending = 还没下完:封面做模糊 + 压暗 -->
        <div class="download-card-cover" :class="{ 'is-pending': tv.pending }" :title="tv.task.source === 'wnacg' && !tv.task.dir ? (tv.task.filePath || tv.task.title) : $t('m.downloadPreviewHint')" @click="onCoverClick(tv.task)">
          <!-- ★ :key 绑地址:换源(本地→远端→加 nonce 重拉)时 Vue 会复用同一个 <img>,
               浏览器还挂着旧 URL 的失败状态,新地址根本不会被请求 —— 封面就一直空白。
               coverFailed = 三次都失败,此时不再渲染 img(否则会留一张破图),改画灰底占位。 -->
          <img
            v-if="tv.coverSrc && !tv.coverFailed"
            :key="tv.coverSrc"
            :src="tv.coverSrc"
            loading="lazy"
            @error="$emit('cover-error', tv.task)"
          />
          <div v-else class="download-card-cover-empty"></div>
          <template v-if="tv.pending">
            <div class="download-card-mask"></div>
            <div class="download-card-overlay">
              <div class="download-card-ringwrap">
                <el-progress
                  type="circle"
                  :percentage="tv.percent"
                  :width="40"
                  :stroke-width="4"
                  :show-text="false"
                  :status="tv.effectiveStatus === 'failed' ? 'exception' : ''"
                />
                <!-- 暂停/继续:EH 与绅士漫画都支持(后端都能在页边界停下来、按文件名续传) -->
                <span
                  class="download-card-action"
                  :title="tv.effectiveStatus === 'downloading' ? $t('m.pauseTask') : $t('m.resumeTask')"
                  @click.stop="$emit('task-action', tv.task, tv.effectiveStatus === 'downloading' ? 'pause' : 'resume')"
                >
                  <el-icon :size="20"><component :is="tv.effectiveStatus === 'downloading' ? MdPause : MdPlay" /></el-icon>
                </span>
              </div>
              <div class="download-card-count">
                <template v-if="tv.task.source === 'wnacg'">{{ tv.percent }}%</template>
                <template v-else>{{ tv.task.done }}/{{ tv.task.total }}</template>
              </div>
            </div>
          </template>
        </div>
        <!-- 右侧:标题 → 中间标签行 → 状态/进度 → 右下角时间 + 底部细进度条 -->
        <div class="download-body">
          <div class="download-title" :title="tv.task.title" @click="onTitleClick(tv.task)">{{ tv.task.title }}</div>
          <div class="download-tags" v-if="tv.tags.length || tv.task.category || tv.wnacgTag">
            <!-- 绅士漫画任务:标明站点与线路,纯展示,点了不触发 EH 标签搜索 -->
            <span v-if="tv.wnacgTag" class="download-tag is-cat">{{ tv.wnacgTag }}</span>
            <!-- 绅士漫画的「分类」是站点自己的文字(同人志／汉化、单行本…),不是 EH 的画廊类别,
                 所以原样显示、并且不按类别去搜索(点它没有意义)。EH 的类别仍走 galleryCategoryName。 -->
            <span v-if="tv.task.category && tv.task.source === 'wnacg'" class="download-tag is-cat" :title="tv.task.category">{{ tv.task.category }}</span>
            <span v-else-if="tv.task.category" class="download-tag is-cat" :title="galleryCategoryName(tv.task.category, $t)" @click.stop="$emit('tag-click', { text: tv.task.category, ns: 'category' })">{{ galleryCategoryName(tv.task.category, $t) }}</span>
            <!-- 站点标签:下载时一并抓下来的(已在库里的落到原类别,新标签归「标签」类别),
                 和 EH 记录完全同一套:点一下 = 按这个标签搜索 -->
            <span
              v-for="(tg, ti) in tv.tags"
              :key="ti"
              class="download-tag"
              :title="tg.full"
              :style="tg.color ? { color: tg.color } : null"
              @click.stop="$emit('tag-click', tg)"
            >{{ tg.text }}</span>
          </div>
          <div class="download-meta">
            <span v-if="tv.task.original" class="download-pill">{{ $t('m.downloadOriginalTag') }}</span>
            <span v-if="tv.task.failed > 0" class="download-fail-chip">✗{{ tv.task.failed }}</span>
            <span class="download-count">
              <!-- zip 线路按字节百分比显示(没有「第几页」的概念),阅读线路仍显示页数。
                   ⚠ 体积只在这一处显示:以前下面还有一颗 .download-size 也打同一个 sizeText,
                     结果是「35% · 6.5 MB  6.5 MB」—— 同一个数字出现两遍。 -->
              <template v-if="tv.task.source === 'wnacg' && tv.task.mode !== 'read'">{{ tv.percent }}%</template>
              <template v-else-if="tv.task.phase === 'links'">{{ $t('m.downloadCollecting', { n: tv.task.linkCount || 0 }) }}</template>
              <template v-else>{{ tv.task.done }}/{{ tv.task.total }}</template>
            </span>
            <span v-if="tv.task.bytes > 0" class="download-size" :title="tv.task.bytes + ' bytes'">{{ tv.sizeText }}</span>
            <span v-if="tv.task.movedTo" class="download-moved" :title="tv.task.movedTo">{{ $t('m.downloadMoved') }}</span>
            <span v-else class="download-status" :class="'is-' + (tv.effectiveStatus || tv.task.status)">{{ tv.statusText }}</span>
          </div>
          <div class="download-foot">
            <span class="download-card-time">{{ tv.timeText }}</span>
            <div class="download-bar-row">
              <el-progress
                class="download-thin-bar"
                :percentage="tv.percent"
                :stroke-width="4"
                :show-text="false"
                :status="tv.effectiveStatus === 'done' ? 'success' : ''"
              />
              <span
                v-if="tv.hintText"
                class="download-warn-wrap"
                @mouseenter.stop="$emit('warn-hover', tv.id)"
                @mouseleave.stop="$emit('warn-leave')"
              >
                <el-icon class="download-card-warn" @click.stop="$emit('warn-toggle', tv.id)"><Warning /></el-icon>
                <span v-if="warnId === tv.id" class="download-warn-pop">{{ tv.hintText }}</span>
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
    <!-- 预览:点封面进来。整本的每一页都占一格 -->
    <div class="download-preview" v-else>
      <div
        v-for="pv in previewViews"
        :key="pv.index"
        class="download-preview-item"
        :class="{ 'is-ready': pv.ready, 'is-failed': !pv.file && pv.state === 'failed' }"
        @contextmenu="$emit('preview-context', $event, pv.index)"
      >
        <img
          v-if="pv.file && !pv.imgFailed"
          :src="pv.src"
          loading="lazy"
          decoding="async"
          :title="String(pv.index + 1)"
          @click="$emit('preview-page', pv.index)"
          @error="$emit('preview-img-error', $event, pv.index)"
        />
        <div v-else-if="pv.file" class="download-preview-blank is-imgfailed" @click="$emit('retry-img', pv.index)">
          <el-icon :size="16"><Refresh /></el-icon>
          <span class="download-preview-page">{{ pv.index + 1 }}</span>
          <span class="download-preview-state">{{ $t('m.previewImgFailed') }}</span>
        </div>
        <div v-else class="download-preview-blank">
          <el-icon v-if="pv.state === 'failed'" :size="16"><Close /></el-icon>
          <el-icon v-else-if="pv.state === 'waiting'" class="is-loading" :size="16"><Loading /></el-icon>
          <el-icon v-else-if="pv.state === 'pending'" :size="16"><Clock /></el-icon>
          <span class="download-preview-page">{{ pv.index + 1 }}</span>
          <span class="download-preview-state">{{ pv.stateText }}</span>
        </div>
        <!-- 正在「重新下载」的格子:哪怕原来已经有图,也盖一层转圈,让用户知道这一页在动 -->
        <div v-if="pv.busy" class="download-preview-busy">
          <el-icon class="is-loading" :size="18"><Loading /></el-icon>
        </div>
      </div>
      <EmptyState v-if="previewTask && !previewTask.dir" class="download-empty" :title="$t('m.downloadPreviewNoDir')" />
      <EmptyState v-else-if="!previewViews.length" class="download-empty" :title="$t('m.downloadPreviewEmpty')" />
    </div>
  </div>
</template>

<script setup>
/**
 * 下载记录栏（T03-9）。
 *
 * 抽取原则（架构文档「只搬不改」）：
 *   · 展示逻辑全部下沉到本组件；
 *   · 数据/动作全部由 App.vue 提供：taskViews / previewViews 两个 computed 把
 *     「每条任务的封面地址、百分比、标签、尺寸、时间、状态文案、提示文案」一次算好，
 *     组件里不再出现任何 this.* 依赖；
 *   · 拖宽手柄保留（.emm-resizing 由 App.vue 的 startDownloadPanelResize 加到 body 上，
 *     它是 D5 离屏卸载的护栏之一）。
 */
import { ArrowLeft, Close, FolderOpened, Warning, Refresh, Loading, Clock } from '@element-plus/icons-vue'
import { MdTrash, MdPause, MdPlay } from '@vicons/ionicons4'
import EmptyState from './states/EmptyState.vue'
import { galleryCategoryName } from '../utils.js'

defineProps({
  visible: { type: Boolean, default: false },
  width: { type: Number, default: 320 },
  previewTask: { type: Object, default: null },
  // 任务视图模型（App.vue: downloadTaskViews）
  taskViews: { type: Array, default: () => [] },
  pathMissing: { type: Boolean, default: false },
  resumableCount: { type: Number, default: 0 },
  movableCount: { type: Number, default: 0 },
  doneCount: { type: Number, default: 0 },
  totalCount: { type: Number, default: 0 },
  // 预览页视图模型（App.vue: previewViews）
  previewViews: { type: Array, default: () => [] },
  // 正在显示提示浮层的任务 id
  warnId: { type: String, default: '' },
})

const emit = defineEmits([
  'resize-start', 'resume-all', 'open-folder', 'move-all', 'close', 'back',
  'task-action', 'move-one', 'delete-with-files', 'open-preview', 'open-task-detail',
  'tag-click', 'cover-error', 'warn-hover', 'warn-leave', 'warn-toggle',
  'preview-context', 'preview-page', 'preview-img-error', 'retry-img',
  // 下载目录缺失时的「去设置」入口(C2):由 App.vue 接住并打开设置里的下载目录
  'open-setting',
  // 预览头部「整本重新下载」:由 App.vue 的 confirmRestartDownload 接住(会先弹确认)
  'restart-book',
  // 任务行右键:App.vue 按状态/源拼菜单(继续暂停 / 重新下载 / 切换源 / 移动至)。
  // 空白处不弹 —— 没有明确的操作对象。
  'task-context',
])

// 绅士漫画记录:逐页图下载有目录,点封面可预览已下好的页;
// Server1/2 是单个 zip(没有目录),点了不进预览,悬浮里给出压缩包路径。
// 标题也不打开 EH 在线画廊详情(那是按 EH 链接解析的)。
const onCoverClick = (task) => {
  if (task && task.source === 'wnacg' && !task.dir) return
  emit('open-preview', task)
}
// 点标题 → 打开这本的详细信息。
// ★ 绅士漫画任务以前在这里直接 return(什么都不做),用户要求也要能点开详情。
//   它没有 EH 那样的画廊 URL 可解析,但记录里带着 url / title / coverPath / tags,
//   足够喂给详细界面(site='wnacg' 会自动走绅士漫画那套渲染)。
const onTitleClick = (task) => {
  if (!task) return
  emit('open-task-detail', task)
}
</script>
