# dsh-webview-browser

DeepSeek Harness（DSH）插件：在 Host 侧托管持久化的 `Bun.WebView` 浏览器实例，为 Agent 提供网页交互工具，并在 DSH 右侧栏提供实时截图预览、运行模式切换、Chrome 快照同步、真实窗口人工接管与操作时间线。

- **技术栈**：
  - **Host / Worker 逻辑层**：[Effect](https://effect.website/)（`Scope` + `acquireRelease` 生命周期管理、per-session `Semaphore(1)` 串行化队列、`Data.TaggedError` 错误模型、`PubSub` 事件扇出）
  - **浏览器内核**：独立 Bun Worker 子进程托管 `Bun.WebView`（自动跳过 DSH 的 Bun AOT 宿主二进制，跨 Web / macOS Swift Shell / 局域网客户端一致工作）
  - **Client 右侧栏 UI**：[UI SDK](https://ui-sdk.dev/)（`@ui-sdk/react` + `@ui-sdk/core`，对接 DSH `0.2.3+` 共享 React 19 与 `--dsw-*` 主题变量）

## 核心能力

### 1. Agent 浏览器工具（11 个）

- 导航与页面状态：`webview_open`、`webview_history`（后退 / 前进 / 刷新）、`webview_resize`、`webview_close`
- 页面交互：`webview_click`（CSS 选择器或视口坐标）、`webview_type`、`webview_press`、`webview_scroll`（像素偏移或元素定位）
- 检查与观测：`webview_inspect`（视口/滚动指标、可见交互元素及坐标提示、正文摘要）、`webview_evaluate`、`webview_screenshot`（支持视口与 Chrome CDP 整页截图、可选保存文件并附加图片给多模态模型）

### 2. 右侧栏运行模式（热切换并自动持久化）

可在右侧栏顶部直接切换运行模式（配置保存在 `~/.dsh-webview-browser/config.json`，无需重启 Host）：

| 右侧栏模式 | 环境变量 `DSH_WEBVIEW_PROFILE_MODE` | 行为说明 |
| --- | --- | --- |
| `Chrome · 隔离`（默认） | `ephemeral` | 无头 Chrome 临时实例，关闭自动清空 Cookie / Storage，完全独立于日常 Chrome |
| `Chrome · 持久目录` | `persistent` | 使用独立目录（默认 `~/.dsh-webview-browser/chrome-profile`）保留站点登录态与存储，不干扰日常 Chrome |
| `Chrome · 共享 Chrome` | `attach` | 显式读取 `DevToolsActivePort` 连接日常 Chrome 并复用登录态，连接失败直接报错不静默回退 |
| `WebKit · macOS` | `DSH_WEBVIEW_BACKEND=webkit` | macOS 原生 `WKWebView`（仅 macOS 可用） |

> **macOS 使用「共享 Chrome」注意事项**：
> 1. 先在日常 Chrome 打开 `chrome://inspect/#remote-debugging` 并开启远程调试；
> 2. macOS 隐私保护会拦截宿主应用读取 `~/Library/Application Support/Google/Chrome/DevToolsActivePort`，需在 **系统设置 → 隐私与安全性 → 完全磁盘访问权限** 中添加宿主 App 并重启；
> 3. 首次连接时需在 Chrome 中点击允许远程调试。

### 3. 独立持久目录的「同步 Chrome」与「真实窗口」人工接管

- **同步 Chrome**：右侧栏支持将本机 Chrome 的 **站点存储（Local / Session Storage）、浏览历史、书签** 只读快照同步到 `~/.dsh-webview-browser/chrome-profile`（绝不复制已保存密码 `Login Data`，也不覆盖隔离目录已有 `Cookies`）。
- **真实窗口接管**：右侧栏点 **「真实窗口」**，即可使用同一份隔离目录弹出有界面的独立 Chrome 窗口（无需手动开远程调试）。在窗口里完成验证或登录后，可选择：
  - **接管该真窗口继续**：保持该真实 Chrome 窗口运行并让 Agent 直接接管操作（避开无头 403 / 反爬，模式保持 `Chrome · 持久目录` + `真窗口运行中`）；
  - **关闭并切回无头**：优雅关闭真实窗口保存登录态，自动回到后台无头持久目录模式。
  - *注：Google OAuth 等会检测远程调试参数的登录页面请直接使用「共享 Chrome」模式。*

### 4. 可选环境变量与诊断日志

- `DSH_WEBVIEW_BACKEND`：`chrome`（默认）或 `webkit`（仅 macOS）
- `DSH_WEBVIEW_PROFILE_MODE`：`ephemeral` | `persistent` | `attach`
- `DSH_WEBVIEW_PROFILE_DIR`：`persistent` 模式下的 profile 目录路径
- `DSH_WEBVIEW_CDP_URL`：`attach` 模式下显式指定 `ws://...` DevTools 地址
- `DSH_WEBVIEW_CHROME_PATH`：显式指定 Chrome 可执行文件路径
- `DSH_WEBVIEW_BUN_PATH`：显式指定 Bun 可执行文件路径
- `DSH_WEBVIEW_CONFIG_PATH`：覆盖持久化配置文件路径（默认 `~/.dsh-webview-browser/config.json`）
- `DSH_WEBVIEW_LOG_PATH`：诊断日志路径（默认 `~/.dsh-webview-browser/worker.log`，设为 `off` 可关闭）

## 本地开发与预览

环境要求：Node.js `>= 24.9.0`、Bun `>= 1.4.4`（需内置 `Bun.WebView`）、DSH `>= 0.2.3-alpha.1`（React 19 宿主）。

```sh
bun install
bun run toolchain:check

# 合成模拟模式（快速预览 UI、主题与中英文切换）
bun run dev

# 真实 Bun.WebView 联调模式（无需启动完整 DSH 即可端到端体验）
PREVIEW_REAL_WEBVIEW=1 bun run dev
```

## 检查、打包与安装到 DSH

```sh
bun run check
bun run pack
dsh plugin --profile YOUR_PROFILE add ./artifacts/dsh-webview-browser-0.4.1.tgz --offline --ignore-scripts
```

安装并重启 Host 后，在右侧栏引导页或新建页中打开「WebView 实时预览」，即可在 Agent 调用浏览器工具时实时查看页面画面与操作记录。
