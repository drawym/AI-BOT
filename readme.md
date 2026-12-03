# 飞书固件自动化开发系统（F2-BOT）

一套跑在本机上的轻量级自动化闭环：**同事在飞书给 `F2-BOT` 发一句修改需求 → 本地自动调度 Cursor CLI 修改代码、Git 提交（带提需求人溯源）、交叉编译 → 自动把改动报告与 `.hex`/`.bin` 固件回传到飞书对话**。

核心设计原则：**协议层常驻（零 Token），模型按需唤醒（干完即退）**。

---

## 一、技术路线与整体架构

```text
同事在飞书私聊 F2-BOT 发需求
        │
        ▼
[1] 飞书长连接 + feishu-bridge.mjs     （常驻，零 Token，无需公网服务器）
    ├─ 白名单校验（未授权自动进入待审批并回复提示）
    ├─ 意图识别与项目路由（动态读取 projects.json）
    └─ 按项目串行排队（同项目修改中则自动排队并通知；跨项目可并行）
        │  POST http://127.0.0.1:3350/v1/events
        ▼
[2] agent-autoloop 调度中台             （常驻，零 Token，SQLite 事件溯源）
    ├─ 按 rules.json 匹配项目规则与仓库 cwd
    └─ 指令数据分离：需求原文、项目补充说明、提需求人写入 AGENT_AUTOLOOP_CONTEXT
        │
        ▼
[3] run-cursor-agent.mjs + Cursor CLI   （按需启动，干完退出，此时才消耗 Token）
    ├─ 自动定位最新版 Cursor CLI
    ├─ 按项目复用专属会话（sessions.json + --resume <chatId>）
    └─ 改代码 → git commit (带提需求人) → 编译 → lark-cli 回传报告与 hex/bin
        │
        ▼
[4] project-manager.mjs 网页控制台      （http://127.0.0.1:3456）
    └─ 一键启停监听、实时日志、成员权限审批、项目增删改、Git 克隆/绑定、重置会话
```

### 各层技术栈

| 模块 | 文件 / 服务 | 技术实现 | 是否常驻 | 消耗 Token |
|---|---|---|---|---|
| 消息接入与排队 | `feishu-bridge.mjs` + `lark-cli` | 飞书 WebSocket 长连接 + Node.js 24 | 是 | 否 |
| 任务调度中台 | `agent-autoloop` (`127.0.0.1:3350`) | 事件驱动调度引擎 + SQLite | 是 | 否 |
| 会话包装与执行 | `run-cursor-agent.mjs` + Cursor CLI | `agent create-chat` / `agent -p --resume` | 否（按需） | 是 |
| 本地网页控制台 | `project-manager.mjs` (`127.0.0.1:3456`) | Node.js 原生 HTTP + 单页 HTML | 按需 | 否 |

---

## 二、核心功能特性

1. **按项目保持专属 Agent 会话**
   - 每个项目首次执行时自动创建独立 `chatId` 并存入 `~/.agent-autoloop/sessions.json`，后续需求全部 `--resume` 复用上下文，减少重复读代码的 Token 消耗。
   - 不同项目会话完全隔离；可在控制台随时点击「重置会话」开启全新上下文。
2. **同项目串行排队，跨项目并行**
   - 同一项目正在修改/编译时，新来的需求会自动进入等待队列，飞书立刻回复提示「前方还有 N 条在排队」；上一条编译回传完成后自动接力开始并再次通知。
   - 不同项目之间互不阻塞，支持同时并行处理（默认 `maxActive: 4`）。
3. **成员自助申请与控制台审批**
   - 陌生同事首次给 `F2-BOT` 发消息时，机器人自动回复提示并提交申请到控制台的「待审批申请」列表。
   - 管理员在控制台填写同事姓名/备注并点「通过」，系统自动将其加入白名单，并由机器人发飞书消息通知对方已开通。
4. **Git 提交自动溯源**
   - 每次提交信息均自动记录提需求人姓名和 `open_id`，格式为：`<需求概括> (by 姓名 / open_id)`，方便后续通过 `git log` 追溯改动来源。
5. **简化项目配置与 Git 一键操作**
   - 编译方式（Keil / GCC / CMake）、脚本路径、产物路径、代码线索统一填在「项目补充说明」文本框中，AI 首次执行时自动读取。
   - 支持在网页里直接对新项目执行 **「克隆到本机路径」** 或 **「绑定为本地 origin」**。

---

## 三、从零搭建部署指南（全新电脑照做）

如果要在一台新 Windows 电脑上从头部署整套系统，按以下 6 步依次完成即可：

### 第 1 步：准备基础环境
1. **Git**：安装 Git for Windows，确保终端能运行 `git --version`。
2. **嵌入式编译工具链**：按你的项目需求安装对应工具链（如 `cmake` + `ninja` + `arm-none-eabi-gcc`，或 Keil MDK 等），并确认在命令行能直接编译通过。
3. **Node.js 24+**：`agent-autoloop` 要求 Node 24 及以上版本。若系统自带版本较低，可下载官方便携版 zip（如 `node-v24.23.0-win-x64.zip`）解压到：
   ```text
   C:\Users\<用户名>\AppData\Local\node24\node-v24.23.0-win-x64
   ```

### 第 2 步：安装并登录 Cursor CLI
1. 打开 PowerShell 执行官方安装脚本：
   ```powershell
   irm 'https://cursor.com/install?win32=true' | iex
   ```
2. 重开终端验证安装并登录 Cursor 账号：
   ```powershell
   agent --version
   agent login
   agent status
   ```
   确认 `agent status` 显示已登录即可。

### 第 3 步：在飞书开放平台创建机器人（如 `F2-BOT`）
1. 登录 [飞书开放平台](https://open.feishu.cn/)，创建一个**企业自建应用**。
2. **添加应用能力**：开启 **机器人**。
3. **开通权限管理**（应用身份权限）：
   - `im:message.p2p_msg:readonly`（读取用户发给机器人的单聊消息）
   - `im:message:send_as_bot`（以应用的身份发消息）
   - `im:resource`（上传图片/文件，用于回传 `.hex`/`.bin`）
   - `contact:user.basic_profile:readonly`（可选，获取基本通讯录信息）
4. **凭证与基础信息**：复制保存应用的 **App ID** 和 **App Secret**。
5. **版本管理与发布**：创建版本并发布（后续若要让同事使用，在「可用范围」里把对应同事加进去）。
   > 注：「事件与回调 → 使用长连接接收事件」需在第 6 步启动本地监听后再到飞书后台勾选保存，并添加事件 **`接收消息 v2.0`（`im.message.receive_v1`）**，保存后再次发布版本。

### 第 4 步：配置 `lark-cli` 绑定机器人
确保本机已安装 `@larksuite/cli`（`lark-cli`），然后用上一步拿到的 App ID 和 App Secret 绑定：
```powershell
"<你的AppSecret>" | lark-cli config init --app-id "<你的AppID>" --app-secret-stdin --brand feishu
lark-cli auth status
```
看到 `bot` 身份状态为 `ready` 即绑定成功。

### 第 5 步：安装并启动 `agent-autoloop` 调度中台
1. 本仓库已自带 `agent-autoloop` 离线源码（位于 `E:\work\AI-BOT\agent-autoloop\agent-autoloop-main`），**无需再去网上拉取**，直接将其复制到 `C:\Users\<用户名>\.agent-autoloop\app` 即可：
   ```powershell
   New-Item -ItemType Directory -Path "$env:USERPROFILE\.agent-autoloop" -Force | Out-Null
   Copy-Item -Recurse -Force "E:\work\AI-BOT\agent-autoloop\agent-autoloop-main" "$env:USERPROFILE\.agent-autoloop\app"
   ```
2. 初始化中台并安装为常驻服务（将 `command` 指向 `run-cursor-agent.mjs`）：
   ```powershell
   $env:PATH = "C:\Users\Admin\AppData\Local\node24\node-v24.23.0-win-x64;$env:PATH"
   node --disable-warning=ExperimentalWarning "$env:USERPROFILE\.agent-autoloop\app\bin\agent-autoloop.ts" init `
     --command 'C:\Users\Admin\AppData\Local\node24\node-v24.23.0-win-x64\node.exe E:\work\AI-BOT\run-cursor-agent.mjs {prompt}' `
     --no-service --port 3350
   .\start-hub.cmd service install
   ```
3. 如需跨项目并行，在 `C:\Users\<用户名>\.agent-autoloop\rules.json` 的 `agents.agent` 中添加 `"maxActive": 4`，运行 `.\start-hub.cmd check` 确认规则无误。

### 第 6 步：启动控制台并完成首次联调
1. 双击 `E:\work\AI-BOT\start-project-manager.cmd`，浏览器打开 `http://127.0.0.1:3456`。
2. 确认「调度中台」显示 **在线**，点击 **「启动监听」**。
3. 回到飞书开放平台 → **事件与回调**，选择 **使用长连接接收事件**，添加 `im.message.receive_v1` 并发布版本。
4. 在飞书里给 `F2-BOT` 发一条 `ping`：
   - 首次发消息会触发待审批，在控制台「成员权限与审批」里填上自己的名字点 **「通过」**；
   - 再发 `ping`，收到「桥接正常，消息已收到」即全链路打通。

---

## 四、日常操作指南

### 1. 启动控制台与监听服务
1. 双击 `E:\work\AI-BOT\start-project-manager.cmd`（确保 `agent-autoloop` 服务已在后台运行）。
2. 浏览器打开：`http://127.0.0.1:3456`。
3. 确认「调度中台 (agent-autoloop)」显示 **在线**，点击 **「启动监听」**，等待「飞书消息监听」变为 **运行中**。

### 2. 新增或编辑项目
1. 在控制台底部「新增 / 编辑项目」表单填写：
   - **项目标识**：小写字母/数字/短横线（如 `a`、`stm32-ui`）
   - **项目名称 / 别名**：飞书里用于识别项目的关键词
   - **本机路径**：本地代码仓库根目录
   - **Git 链接（可选）**：若是新仓库可先点「克隆到本机路径」；若已有本地目录可点「绑定为本地 origin」
   - **项目补充说明（可选）**：写明工具链（Keil/GCC/CMake）、编译脚本或命令、`.hex`/`.bin` 产物路径、代码目录线索及禁止事项（如禁止烧录）
2. 点击 **「保存项目并生成规则」**，配置自动写入 `projects.json` 与 `rules.json`，**即时生效，无需重启监听**。

### 3. 审批新同事使用权限
1. 在飞书开放平台将 `F2-BOT` 的「应用可用范围」包含对应同事。
2. 让同事给 `F2-BOT` 随便发一条消息（如 `ping`）。
3. 打开控制台「成员权限与审批」→「待审批申请」，在「备注姓名」处填上同事名字，点击 **「通过」**。
4. 同事收到飞书通过通知后即可开始发需求。

### 4. 在飞书发需求
- 发送 `ping`：测试机器人连接是否正常。
- 发送修改需求（包含项目名或别名 + 修改动作），例如：
  > `帮我修改一下项目A里面，主页时间默认值改成2026年`
- 机器人会先回「已收到」，完成后自动发回 **改动说明** + **`.hex` / `.bin` 固件文件**。

---

## 五、文件与配置清单

### 程序目录：`E:\work\AI-BOT\`
| 文件 | 说明 |
|---|---|
| `project-manager.mjs` | 网页控制台服务（`127.0.0.1:3456`） |
| `feishu-bridge.mjs` | 飞书长连接监听、白名单/审批、项目路由与串行队列 |
| `run-cursor-agent.mjs` | Cursor CLI 包装脚本（自动找最新版 + 按项目复用会话） |
| `start-project-manager.cmd` | 控制台快捷启动脚本 |
| `start-feishu-bridge.cmd` | 单独启动飞书监听脚本 |
| `start-hub.cmd` | `agent-autoloop` CLI 快捷入口 |
| `feishu-bridge.log` | 飞书监听运行日志 |
| `agent-autoloop\agent-autoloop-main\` | 已内置的 `agent-autoloop` 开源中台源码（离线可用，无需联网拉取） |
| `feishu-firmware-autoloop.md` | 早期搭建过程与踩坑记录 |

### 运行配置目录：`C:\Users\Admin\.agent-autoloop\`
| 文件 | 说明 |
|---|---|
| `config.json` | 中台地址与认证密钥 |
| `projects.json` | 项目清单（由控制台自动维护） |
| `rules.json` | 中台调度规则与 Agent 命令配置 |
| `sessions.json` | 各项目对应的 Cursor CLI `chatId` |
| `bridge-config.json` | 已授权成员白名单、姓名备注与待审批列表 |

---

## 六、注意事项与后续可优化方向

- **本机依赖**：本系统运行在当前电脑上，需保持电脑开机与网络连接；同一飞书应用（`F2-BOT`）同时只能有一个长连接监听者。
- **安全边界**：控制台仅监听 `127.0.0.1`（外部无法访问）；白名单是唯一调用门禁，请仅批准可信同事。
- **后续可增强**：
  1. 强制 AI 默认切新分支提交（如 `bot/日期-需求`），避免直接推送主分支；
  2. 支持飞书发送图片/报错截图给 AI 分析；
  3. 支持在飞书里发 `状态` / `取消` 指令查看进度或中途打断任务。

---

## 七、开源协议与作者信息

- **作者**：庄钊桦
- **开源协议**：本项目遵循 [MIT License](https://opensource.org/licenses/MIT) 协议开源。

```text
MIT License

Copyright (c) 2026 庄钊桦

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
