# ============================================================
# exhentai-manga-manager 网页版 Docker 镜像(多阶段构建)
# 最终镜像只包含运行所需内容:前端 dist + 运行时 node_modules + 源码
# 构建: docker build -t exhentai-manga-manager:1.11.0 .
# 运行: docker compose up -d   (见 docker-compose.yml 与 docker/README.md)
# 注意:不使用 # syntax=docker/dockerfile:1 指令,避免镜像加速器
#       无法拉取 dockerfile 前端时导致构建失败(本文件均为标准语法)。
# ============================================================

# ============================================================
# Stage 0: 系统依赖基础层(★ 只下载一次,之后永远命中缓存)
#
# 为什么单独抽一层(用户要求「把需要的先下载好,以后不需要再下载」):
#   这些包是**系统级原生依赖**,只能由 apt 从 Debian 源拉:
#     p7zip-full           解压 rar/7z/cb7/cbr —— 漫画压缩包/封面/删页必需
#     libvulkan1           Vulkan 运行时 —— 本地超分模型(Real-ESRGAN/waifu2x)必需
#     mesa-vulkan-drivers  CPU 软件渲染的 Vulkan 驱动 —— NAS 无独显时靠它
#     libgomp1             OpenMP 运行时 —— ncnn 多线程
#     python3 make g++     sqlite3 预编译二进制下载失败时的编译兜底
#   以前它们分散在 deps 和 runtime 两个阶段各装一次,而且每次改代码都会重跑
#   —— 实测冷启动要下 62.5MB、慢的时候 3~5 分钟。
#
#   现在:统一提到 base 层。这一层只依赖下面两个 RUN,**与源码完全无关**,
#   所以只要 Dockerfile 这段不改,以后任何代码改动都不会触发 apt。
#   即使 docker builder prune 清了 build cache,镜像层仍在,用 --cache-from 可复用。
#
#   ★ 同时换成国内 apt 源:初次下载从 48KB/s 提升到几 MB/s(实测 deb.debian.org
#     在容器 host 网络下异常慢)。换源只影响这一层,命中缓存后不再生效。
# ============================================================
FROM node:18-bookworm-slim AS base

# ★★ 完全离线安装(用户要求:把要下载的都放进项目,换设备也能直接打包)★★
#
# 做法:docker/debs/ 里存好**全部 .deb(含传递依赖)**,构建时只 COPY + dpkg -i,
#       全程不调用 apt-get update / install,也就不访问任何网络。
#
# 为什么不是 apt-get install:那需要 apt 索引 + 联网。离线包把这两件事都绕开了。
#
# debs 清单怎么来的(一次性,换设备不用再做):
#   docker run --rm -v $PWD/docker/debs:/out node:18-bookworm-slim sh -c '
#     apt-get update -qq &&
#     apt-get install -y --no-install-recommends --download-only \
#       -o Dir::Cache::archives=/out/archives \
#       p7zip-full libvulkan1 mesa-vulkan-drivers libgomp1 python3 make g++ &&
#     mv /out/archives/*.deb /out/'
#   (必须用 --download-only + Dir::Cache::archives,才会把传递依赖一起下;
#    直接用 apt-get download 只下显式列出的包,依赖会漏 → dpkg -i 失败)
COPY docker/debs/ /tmp/debs/

# dpkg -i 按依赖顺序不重要(它会自己排),但**未配置**的包需要 --force-depends 兜
# 一轮:先全部装,漏的再补一次。最后 dpkg --configure -a 收尾。
RUN set -eux; \
    dpkg -i --force-depends /tmp/debs/*.deb || true; \
    dpkg --configure -a || true; \
    rm -rf /tmp/debs /var/lib/apt/lists/*; \
    dpkg -s p7zip-full libvulkan1 mesa-vulkan-drivers libgomp1 > /dev/null; \
    7z i > /dev/null 2>&1 || echo "警告:7z 自检未通过"

# ---------- Stage 1: 安装运行时依赖 ----------
FROM base AS deps

# 国内镜像加速:npm registry + sharp 的 libvips / 预编译二进制 与 sqlite3 预编译二进制走 npmmirror
# (GitHub releases 直连在国内网络经常超时,导致 npm ci 失败;electron 二进制下载同理)
ENV npm_config_registry=https://registry.npmmirror.com \
    npm_config_sharp_libvips_binary_host=https://npmmirror.com/mirrors/sharp-libvips \
    SHARP_LIBVIPS_BINARY_HOST=https://npmmirror.com/mirrors/sharp-libvips \
    npm_config_sharp_binary_host=https://registry.npmmirror.com/-/binary/sharp \
    npm_config_sqlite3_binary_host_mirror=https://npmmirror.com/mirrors/sqlite3 \
    ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ \
    ELECTRON_CUSTOM_DIR="{{ version }}"

# 编译工具链(python3/make/g++)已由 base 层装好,这里不再重复 apt。

WORKDIR /app

COPY package.json package-lock.json ./

# 只安装运行时依赖。
# 另外需要保留 electron 的 JS 包本体(web.js 里 require.resolve('electron') 依赖它),
# 但用 ELECTRON_SKIP_BINARY_DOWNLOAD 跳过其 ~100MB 二进制下载(网页版用不到桌面运行时)。
# 注意:显式安装 electron 时不能再带 --omit=dev,否则 npm 会因为它属于 devDependencies
# 而把它一并省略,导致容器内 require.resolve('electron') 失败(MODULE_NOT_FOUND)。
# 注意:千万不要写成 "npm ci --omit=dev && npm install --no-save electron@26.2.3" ——
# 后半句不带 --omit=dev 的 npm install 会把整棵 devDependencies 重新装回来,
# 实测白进镜像约 830MB(@tensorflow 281MB / @vicons 129MB / app-builder-bin 121MB /
# element-plus 47MB / typescript 30MB …),镜像从 ~570MB 涨到 1.41GB。
# 正确做法:在临时目录里单独装这一个包,再把缺少的包合并进 /app/node_modules。
# ★ 2026-12:把 npm ci 换成 npm install + 重试。
#   根因:npm ci 在 Node 18 + npm 10.8.2 上**冷启动必崩**(实测稳定复现):
#     npm error Exit handler never called!
#     npm error This is an error with npm itself.
#   跑了 474 秒后 exec 层直接失败。以前没暴露是因为 build cache 命中了 deps 层(实测 DONE 10.9s),
#   一旦 cache 被 prune(释放磁盘)就是必失败。
#   换成 npm install:走同一份 package-lock(有 lock 时行为与 ci 等价),但走的是另一条
#   代码路径,不触发那个 exit-handler 缺陷;外加 3 次重试兜住偶发网络抖动。
RUN set -eux; \
    for i in 1 2 3; do \
      npm install --omit=dev --no-audit --no-fund --prefer-offline && break; \
      echo "npm install 第 $i 次失败,重试..."; \
      sleep 5; \
      [ "$i" = "3" ] && exit 1; \
    done; \
    test -d /app/node_modules

# electron 的 JS 包本体单独装(见上方注释,不能直接 npm install electron 到主目录)
RUN set -eux; \
    mkdir -p /tmp/electron-install; \
    cd /tmp/electron-install; \
    npm init -y >/dev/null 2>&1; \
    for i in 1 2 3; do \
      ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm install --no-save --no-package-lock electron@26.2.3 && break; \
      echo "electron install 第 $i 次失败,重试..."; \
      sleep 5; \
      [ "$i" = "3" ] && exit 1; \
    done; \
    cp -an /tmp/electron-install/node_modules/. /app/node_modules/; \
    rm -rf /tmp/electron-install

# ---------- Stage 2: 构建前端 ----------
# ★ 同样基于 base:系统依赖已在该层装好,这里不再碰 apt
FROM base AS build

# 同样走 npmmirror(本阶段 npm ci 也会安装 sharp 等依赖)
# ★ registry 必须显式指定:以前只有 deps 阶段设了 npm_config_registry,
#   本阶段漏了 —— 于是 npm ci 直连 registry.npmjs.org,在 NAS 上跑了 79 分钟后
#   被 ECONNRESET 打断,构建整体失败(实测 build-1183.log)。
#   加上这一条后本阶段与 deps 阶段同速(约 1 分钟)。
ENV npm_config_registry=https://registry.npmmirror.com \
    npm_config_sharp_libvips_binary_host=https://npmmirror.com/mirrors/sharp-libvips \
    SHARP_LIBVIPS_BINARY_HOST=https://npmmirror.com/mirrors/sharp-libvips \
    npm_config_sharp_binary_host=https://registry.npmmirror.com/-/binary/sharp \
    npm_config_sqlite3_binary_host_mirror=https://npmmirror.com/mirrors/sqlite3 \
    npm_config_fetch_retries=5 \
    npm_config_fetch_retry_maxtimeout=120000

# vite 构建不需要 electron 二进制,跳过下载加速构建
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1

WORKDIR /app

COPY package.json package-lock.json ./
# 前端构建只需要 JS/CSS 产物,不需要 sharp/sqlite3 等原生模块的二进制,
# 用 --ignore-scripts 跳过 install 脚本,避免 GitHub 下载超时导致构建失败
# ★ 同样从 npm ci 换成 npm install + 重试(原因见 deps 阶段的注释:npm ci 冷启动必崩)
# ★ 必须显式 --include=dev:本阶段要跑 vite build,而 vite 在 devDependencies 里。
#   npm ci 时代不需要这个(ci 严格按 lock 装全部),但换成 npm install 后行为不同 ——
#   只要 NODE_ENV=production 或 npm 配置里有 production,install 就会省掉 dev 依赖,
#   于是报 "sh: 1: vite: not found"(exit 127)。显式写出来最稳,末尾再验一次 .bin/vite。
RUN set -eux; \
    for i in 1 2 3; do \
      NODE_ENV=development npm install --include=dev --ignore-scripts \
        --no-audit --no-fund --prefer-offline && break; \
      echo "npm install 第 $i 次失败,重试..."; \
      sleep 5; \
      [ "$i" = "3" ] && exit 1; \
    done; \
    test -x /app/node_modules/.bin/vite

# secret_key.json 被 Setting.vue 构建期引用(gh_token),必须进入构建上下文
COPY index.html vite.config.mjs secret_key.json ./
COPY src ./src
COPY public ./public
RUN npm run build

# ---------- Stage 3: 运行镜像 ----------
# ★ 基于 base:7z / libvulkan1 / mesa-vulkan-drivers / libgomp1 已在该层装好,
#   运行镜像直接继承,不再第二次 apt(以前 deps 与 runtime 各装一遍,白下载两次)。
FROM base AS runtime

WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist

# 运行时代码。
# 注意:绝对不能复制/创建 /app/data 或 /app/portable 目录,
# 否则 init_folder_setting.js 会触发"便携模式",把 WEB_DATA_DIR 数据目录覆盖掉。
COPY index.js web.js web-server.js web-electron-shim.js preload.js package.json ./
COPY modules ./modules
COPY fileLoader ./fileLoader

# 网页版环境配置:
#   WEB_DATA_DIR  数据目录(设置、数据库、封面、缓存)
#   LIBRARY_DIR   默认漫画库路径(首次启动写入 setting.json)
#   WEB_PORT      网页服务端口(web-server.js,默认 10000)
# 注:桌面版的「局域网浏览 API / 托盘 / 最小化」等功能在网页版中已移除
# (网页版本身就是通过浏览器/局域网访问的)。
# 容器模式总开关:代码用它判断「用 pathWeb 还是 path」,并做跨端路径互译。
# 以前只有 compose 里给,单纯用镜像建容器就会缺 → 应用当自己是桌面端,封面/阅读全 404。
ENV WEB_MODE=1 \
    WEB_DATA_DIR=/data \
    LIBRARY_DIR=/library \
    WEB_LIBRARY=/library \
    WEB_PORT=10000 \
    NODE_ENV=production

# 文字封面(txt / 无图 epub)要在后端把书名渲染成图片:容器里必须有 fontconfig 配置 + 字体,
# 否则 librsvg 找不到字体,中文全部变成方块(用户看到的「封面字体看不清」)。
COPY docker/fonts/fonts.conf /etc/fonts/fonts.conf
COPY docker/fonts/DejaVuSans.ttf /usr/share/fonts/truetype/emm/DejaVuSans.ttf
COPY docker/fonts/DroidSansFallbackFull.ttf /usr/share/fonts/truetype/emm/DroidSansFallbackFull.ttf

COPY docker/entrypoint.sh /entrypoint.sh
# ★ 必须去掉 CRLF:脚本从 Windows 工作区打进来时若带 \r,
#   容器启动会直接 "exec /entrypoint.sh: no such file or directory"
#   (报错看起来像文件不存在,其实是 /bin/sh 不认 CRLF 的 shebang)。
#   .gitattributes 里已加 `*.sh text eol=lf`,这里是第二道保险 ——
#   构建上下文可能来自 zip / tar / 别的机器,不保证经过 git 的行尾转换。
RUN sed -i 's/\r$//' /entrypoint.sh && chmod +x /entrypoint.sh

EXPOSE 10000

VOLUME ["/data"]

HEALTHCHECK --interval=60s --timeout=10s --start-period=40s --retries=5 \
    CMD node -e "fetch('http://127.0.0.1:'+(process.env.WEB_PORT||23787)+'/api/info').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/entrypoint.sh"]
