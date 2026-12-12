<template>
  <!-- 网页版(Docker)账户登录:启用账户系统且未登录/会话失效时显示 -->
  <div class="login-mask" v-if="visible">
    <div class="login-box">
      <!-- 标题按模式区分:本地模式=本机账户;远程/网页模式=NAS 账户 -->
      <div class="login-title">{{ $t(titleKey) }}</div>
      <div class="login-sub">{{ $t(subKey) }}</div>
      <!-- 账户跟着「数据目录」走:显示出来,换过目录(如指向 NAS 共享)时用户一眼就明白 -->
      <div v-if="dataPath" class="login-path">{{ $t('m.loginDataPath') }}{{ dataPath }}</div>
      <el-form @submit.prevent="doLogin" label-position="top">
        <el-form-item :label="$t('m.loginUsername')">
          <el-input v-model="username" :placeholder="$t('m.loginUsername')" autofocus @keyup.enter="doLogin" />
        </el-form-item>
        <el-form-item :label="$t('m.loginPassword')">
          <el-input v-model="password" type="password" show-password :placeholder="$t('m.loginPassword')" @keyup.enter="doLogin" />
        </el-form-item>
        <el-button type="primary" class="login-btn" :loading="loading" @click="doLogin">{{ $t('m.loginButton') }}</el-button>
        <!-- Windows 客户端远程桌面模式:登录失败时可切回本地模式 -->
        <el-button v-if="isRemoteDesktop" text class="local-mode-btn" @click="switchToLocalMode">{{ $t('m.useLocalMode') }}</el-button>
      </el-form>
      <div v-if="error" class="login-error">{{ error }}</div>
    </div>
  </div>
</template>

<script>
import { ref, computed, onMounted } from 'vue'

export default {
  name: 'LoginDialog',
  setup () {
    const visible = ref(false)
    const username = ref('')
    const password = ref('')
    const loading = ref(false)
    const error = ref('')

    const refresh = () => {
      const auth = window.__AUTH__ || {}
      visible.value = !!auth.enabled && !auth.role
    }

    // Windows 客户端远程桌面模式标志(登录框显示「使用本地模式」按钮)
    const isRemoteDesktop = !!window.__REMOTE_DESKTOP__
    // 登录的是谁:本地模式 → 本机账户;网页版 / 远程桌面模式 → NAS 上的账户
    const isWebMode = !!window.__WEB_MODE__
    const titleKey = computed(() => (isWebMode ? 'm.loginTitleNas' : 'm.loginTitleLocal'))
    const subKey = computed(() => (isWebMode ? 'm.loginSubNas' : 'm.loginSubLocal'))
    // 桌面版:登录框上显示当前数据目录(账户就存在这个目录里)
    const dataPath = ref('')
    const loadDataPath = async () => {
      if (isWebMode || !window.ipcRenderer || !window.ipcRenderer.invoke) return
      try {
        const info = await window.ipcRenderer.invoke('get-data-path')
        if (info && info.dataPath) dataPath.value = info.dataPath
      } catch (e) { /* 拿不到就不显示 */ }
    }

    // 切回本地模式:清空服务器地址并重启(由客户端主进程处理)
    const switchToLocalMode = async () => {
      if (window.ipcRenderer) {
        await window.ipcRenderer.invoke('switch-to-local-mode')
      }
    }

    const doLogin = async () => {
      if (loading.value) return
      loading.value = true
      error.value = ''
      try {
        // 桌面版(没有 HTTP 服务)走主进程 IPC;网页版走 /api/auth/login
        if (!window.__WEB_MODE__ && window.ipcRenderer && window.ipcRenderer.invoke) {
          const st = await window.ipcRenderer.invoke('auth-login', { username: username.value.trim(), password: password.value })
          if (st && st.ok) {
            window.location.reload()
            return
          }
          error.value = (st && st.error) || '登录失败'
          return
        }
        const res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: username.value.trim(), password: password.value })
        })
        const data = await res.json().catch(() => null)
        if (res.ok && data?.ok) {
          // 登录成功:刷新页面,让 /api/info 重新带出角色
          window.location.reload()
          return
        }
        error.value = data?.error || '登录失败'
      } catch (e) {
        error.value = String(e.message || e)
      } finally {
        loading.value = false
      }
    }

    onMounted(() => {
      refresh()
      loadDataPath()
      window.addEventListener('emm-auth-required', refresh)
    })

    return { visible, username, password, loading, error, isRemoteDesktop, titleKey, subKey, dataPath, doLogin, refresh, switchToLocalMode }
  }
}
</script>

<style scoped lang="stylus">
.login-mask
  position: fixed
  inset: 0
  z-index: 3000
  display: flex
  align-items: center
  justify-content: center
  // 不透明遮罩:未登录时绝不能从登录框后面看到书架(以前是 rgba(0,0,0,.45) 的半透明,
  // 配合「mounted 无条件读书架」等于把整库的书露给未登录访客)
  background: var(--el-bg-color, #fff)
  .login-box
    width: 340px
    padding: 28px 30px 24px
    border-radius: 12px
    background: var(--el-bg-color, #fff)
    box-shadow: 0 12px 48px rgba(0, 0, 0, 0.35)
    .login-title
      font-size: 19px
      font-weight: 600
      text-align: center
    .login-sub
      margin: 6px 0 18px
      font-size: 12px
      text-align: center
      color: var(--el-text-color-secondary, #888)
    .login-path
      margin: -12px 0 14px
      font-size: 11px
      text-align: center
      color: var(--el-text-color-secondary, #999)
      word-break: break-all
      line-height: 1.5
    .login-btn
      width: 100%
      margin-top: 4px
    .local-mode-btn
      width: 100%
      // ★ 相邻的两个 el-button 会被 Element Plus 加上 margin-left:12px
      //   (.el-button + .el-button),叠在 width:100% 上就把这颗按钮整体往右顶出去 12px,
      //   看起来就是「歪的」。这里按住并使它和「登录」严格对齐。
      margin-left: 0 !important
      margin-top: 8px
      color: var(--el-text-color-secondary, #888)
    .login-error
      margin-top: 12px
      font-size: 13px
      color: var(--el-color-danger, #f56c6c)
      text-align: center
</style>
