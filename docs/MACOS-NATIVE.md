# TREK macOS 原生运行与 AI/MCP 联动指南（零 Docker）

本仓库在保留完整上游兼容性的前提下，提供 macOS 零 Docker 原生运行支持，将原版镜像中的 Linux 专属组件均替换为 macOS 原生实现。

---

## 1. 环境要求

- **macOS**（Apple Silicon / Intel）
- **Node.js 24+**（见 `.nvmrc`）
- 无需 Docker Desktop / OrbStack / 虚拟机；默认使用内置 SQLite，单进程常驻内存约 150–300 MB。

---

## 2. 快速上手（零 Docker）

```bash
# 1. 安装依赖
npm ci

# 2. 构建前后端并组装原生生产目录（自动生成 server/.env 与随机 ENCRYPTION_KEY）
npm run build:native

# 3. 方式 A：前台运行（调试或按需启停）
npm run start:native

# 4. 方式 B：注册为 macOS launchd 后台常驻服务（推荐，开机自启）
npm run macos:install
```

首次启动会在日志中输出自动生成的管理员账号与初始密码（关键词 `First Run: Admin Account Created`），可通过 `npm run macos:logs` 查看；或提前在 `server/.env` 中写入 `ADMIN_EMAIL` 与 `ADMIN_PASSWORD`。

### 常用 `launchd` 服务命令

```bash
npm run macos:status     # 查看 PID、实际 RSS 内存、健康状态、解析器与 MCP 地址
npm run macos:logs       # 查看 trek.log 与 launchd 日志
npm run macos:start      # 启动已安装的后台服务（stop 后恢复用）
npm run macos:restart    # 重新同步构建产物并平滑重启
npm run macos:stop       # 停止后台服务（保留 plist）
npm run macos:uninstall  # 停止并移除 ~/Library/LaunchAgents/com.liketrek.trek.plist
```

数据与上传文件全部保存在本机仓库目录中（均已在 `.gitignore` 中忽略，不会被提交）：
- 数据库、密钥、备份与日志：`server/data/`
- 附件、照片与封面：`server/uploads/`
- 配置文件：`server/.env`

---

## 3. macOS 原生替代清单

| 原版 Linux / Docker 依赖 | macOS 原生实现 |
| :--- | :--- |
| `Dockerfile` + `entrypoint.sh`（`dumb-init` / `setpriv`） | `scripts/macos/trek-native.mjs` + macOS `launchd` LaunchAgent |
| `libkitinerary-bin`（Linux Qt6/KDE 票据解析器） | 内置 `server/bin/kitinerary-extractor`（纯 TypeScript，见下） |
| `/proc/<pid>/status` 插件沙箱内存监控 | `server/src/nest/plugins/supervisor/process-rss.ts` 在 `darwin` 下调用 `/bin/ps -o rss= -p <pid>` |
| `/usr/lib/postgresql/*/bin` Postgres 工具探测 | `server/src/db/engine/postgres/pg-process.ts` 补齐 `/opt/homebrew/opt/postgresql@*/bin` 与 `/opt/homebrew/bin` |

### 内置票据解析器 (`server/bin/kitinerary-extractor`)

当宿主机未安装系统版 `kitinerary-extractor` 且未显式覆盖 `KITINERARY_EXTRACTOR_PATH` 时，TREK 会自动发现并使用 `server/bin/kitinerary-extractor`，离线支持以下格式并输出与 KItinerary 兼容的 Schema.org JSON-LD：

- **Schema.org JSON-LD / Microdata**：国际航司、Booking.com、Agoda、Expedia、Airbnb、Trip.com 等标准确认邮件（`.eml` / `.html`）
- **Apple Wallet `.pkpass`**：解析 `pass.json`、地理坐标、航班/火车/巴士/演出字段与内嵌二维码
- **IATA Resolution 792 BCBP 登机牌**：从 `.pkpass` 条码或文本提取航司、航班号、起降三字码、日期、舱位与座位
- **iCalendar `.ics`**：含单文件及邮件内嵌 `.ics` 附件，自动识别机票/火车/酒店/租车/餐厅/活动
- **中文出行确认单（PDF / EML / TXT）**：12306 火车票、国内/国际机票行程单（自动映射常见中文机场名到 IATA 三字码）、常见中文酒店确认单
- **AI 兜底**：上述规则未命中的非结构化文档或截图/照片，自动无缝回落到 TREK 内置的 AI Parsing

单独调试命令行解析效果：

```bash
./server/bin/kitinerary-extractor --version
./server/bin/kitinerary-extractor /path/to/booking.eml
```

---

## 4. 国内地图（高德 Amap）配置

在 `server/.env` 中配置高德 Web 服务 Key（或登录 TREK 后台 `Admin → Settings → API Keys` 填写），重启服务生效：

```bash
AMAP_API_KEY=<你的高德 Web 服务 Key>
# 若开启了数字签名，同时填写：
# AMAP_API_SECRET=<你的签名密钥>
```

---

## 5. 开启 TREK 内置 MCP Server 接入 AI 工具

TREK 内置完整的 MCP Server（支持 450+ 行程、预订、地图、打包、预算、文档工具），本地零 Docker 运行后可直接供 Claude Code / Codex / Antigravity 等接入：

### 5.1 在 TREK 后台启用 MCP

1. 登录本地 TREK（默认 `http://localhost:3000`）。
2. 进入 **Admin → Addons**，开启 **MCP** 插件。
3. 确认 `server/.env` 中 `APP_URL=http://localhost:3000`（本地 `localhost` 或 `https://` 域名均为 MCP 允许的 OAuth issuer）。

### 5.2 接入方式

- **方式 1：交互式客户端（OAuth 2.1 浏览器授权）**
  将 MCP 端点指向 `http://localhost:3000/mcp`，首次连接会弹出浏览器授权页勾选所需权限 scope。
- **方式 2：自动化 Agent / CLI（Machine Client `client_credentials`）**
  1. 在 TREK **Settings → MCP** 中创建 Machine Client，获取 `client_id` 与 `client_secret`（或直接勾选需要的 scopes）。
  2. 将 `http://localhost:3000/mcp` 注册进你的 MCP 配置（例如通过 Magpie 统一管理以跨 Claude Code / Codex / Antigravity 复用）。

---

## 6. 出行在外用手机访问本机 TREK

本机默认绑定 `HOST=127.0.0.1`，仅限本机访问。外出时若想用 TREK iOS / Android App 同步数据：

- **Tailscale（推荐，最安全）**：启用 `tailscale serve --https=443 http://127.0.0.1:3000`，将 `server/.env` 中的 `APP_URL` 改为你的 `https://<machine>.ts.net` 地址并开启 `COOKIE_SECURE=true`、`TRUST_PROXY=1`。
- **Cloudflare Tunnel**：将自有域名通过 `cloudflared` 反向代理至 `http://127.0.0.1:3000`，同样配置 `APP_URL=https://trek.yourdomain.com`、`COOKIE_SECURE=true`、`TRUST_PROXY=1`。
