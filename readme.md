# 飞书固件自动化开发系统（F2-BOT）

在飞书里给机器人发一句修改需求，本机的 Cursor CLI 就会自动修改代码、Git 提交（带上提需求人）、交叉编译，然后把改动说明和 `.hex` / `.bin` 固件文件发回飞书对话。

- **作者**：庄钊桦
- **协议**：[MIT License](LICENSE)
- **运行环境**：Windows 10 / 11，本机运行（不需要公网服务器）

核心设计：**协议层常驻、零 Token；模型按需唤醒，干完即退。** 飞书监听和任务调度全是本地轻量进程，只有真正有需求时才启动 Cursor CLI。

---

## 目录

1. [系统架构](#一系统架构)
2. [功能概览](#二功能概览)
3. [环境要求](#三环境要求)
4. [快速开始（推荐）](#四快速开始推荐)
5. [飞书开放平台配置](#五飞书开放平台配置)
6. [日常使用](#六日常使用)
7. [项目配置说明](#七项目配置说明)
8. [成员权限与审批](#八成员权限与审批)
9. [目录结构与配置文件](#九目录结构与配置文件)
10. [运维与排障](#十运维与排障)
11. [安全说明与已知限制](#十一安全说明与已知限制)
12. [第三方组件与许可证](#十二第三方组件与许可证)

---

## 一、系统架构

```text
同事在飞书私聊 F2-BOT 发需求
        │
        ▼
[1] bridge/feishu-bridge.mjs          飞书长连接（lark-cli，常驻，零 Token）
    ├─ 白名单：未授权者进入待审批，不处理
    ├─ 意图判断：ping / 闲聊 / 修改需求
    ├─ 项目路由：按项目名或别名匹配
    └─ 串行队列：同项目修改中则排队并通知；不同项目互不阻塞
        │  HTTP 127.0.0.1:3350 /v1/events
        ▼
[2] agent-autoloop 中台               调度引擎（常驻，零 Token，SQLite 事件日志）
    ├─ lib/hub-sync.mjs 把 data/projects.json 同步为 rules.json 规则
    └─ 通过环境变量 AGENT_AUTOLOOP_CONTEXT 把需求资料交给 Agent（指令与数据分离）
        │
        ▼
[3] agent/run-cursor-agent.mjs        Cursor CLI 包装（按需启动，干完退出）
    ├─ 自动找到本机最新版 Cursor CLI
    ├─ 每个项目一个专属会话（data/sessions.json，--resume 续聊，省 Token）
    └─ 改代码 → git commit（带提需求人）→ 编译 → lark-cli 回传报告与 hex/bin
        │
        ▼
[4] console/server.mjs                本地控制台 http://127.0.0.1:3456
    └─ 启停监听、看日志、管理项目与 Git、审批成员、重置会话
```

| 组件 | 位置 | 技术 | 常驻 | 消耗 Token |
|---|---|---|---|---|
| 飞书监听与排队 | `bridge/` | Node.js 24 + lark-cli WebSocket 长连接 | 是（由控制台启停） | 否 |
| 调度中台 | `~/.agent-autoloop/app`（源码在 `agent-autoloop/`） | agent-autoloop（MIT） | 是 | 否 |
| Agent 包装 | `agent/` | Node.js 调用 `agent -p --resume` | 否 | 仅运行时 |
| 控制台 | `console/` | Node.js 原生 HTTP + 单页 HTML | 是（手动启动） | 否 |

---

## 二、功能概览

- **飞书直接提需求**：给机器人发「把项目A屏幕主页顶部日期默认改成2026年」即可。
- **专属会话**：每个项目保留一个 Cursor CLI 会话，后续需求接着上下文做，不用每次重读代码。会话过长时可在控制台「重置会话」。
- **同项目排队，跨项目并行**：同一项目正在修改时，新需求自动排队，飞书立即回复排队位置，前一条完成后自动接着处理并再次通知。
- **成员审批**：陌生同事首次发消息会进入待审批，管理员在控制台填写姓名后点「通过」，对方会收到飞书通知。
- **Git 溯源**：每次提交信息格式为 `<需求概括> (by 姓名 / open_id)`，`git log` 就能看出是谁提的需求。
- **固件回传**：改动报告（改了哪个文件、哪一行、BEFORE → AFTER、diff 摘要、编译结果）和 `.hex` / `.bin` 直接发回飞书。
- **控制台一站式管理**：启停监听、查看实时日志、增删改项目、克隆 / 绑定 Git 仓库、审批成员、重置会话。项目与规则保存后即时生效，无需重启监听。

---

## 三、环境要求

| 项目 | 要求 | 说明 |
|---|---|---|
| 操作系统 | Windows 10 / 11 | 脚本与路径按 Windows 编写 |
| Node.js | 24 及以上 | 官网下载 https://nodejs.org/ |
| Git | 任意较新版本 | Git for Windows |
| Cursor 账号 | 有效的 Cursor 订阅 | 用于 Cursor CLI 登录，模型用量计入该账号 |
| 飞书应用 | 企业自建应用，开启机器人能力 | 见第五节 |
| 编译工具链 | 按项目而定 | CMake / GCC / Keil 等，需在命令行能完成编译 |

---

## 四、快速开始（推荐）

在一台新电脑上，按下面步骤做，**大部分安装和检查由 `setup.ps1` 完成**。

### 第 1 步：获取代码

```powershell
git clone https://github.com/drawym/AI-BOT.git E:\work\AI-BOT
cd E:\work\AI-BOT
```

> 路径请尽量不要包含空格，中台的启动命令依赖这一点。

### 第 2 步：完成飞书应用配置

先在飞书开放平台创建并发布应用（见第五节）。准备好应用的 **App ID** 和 **App Secret**。

### 第 3 步：运行安装检查脚本

在仓库目录下打开 PowerShell：

```powershell
powershell -ExecutionPolicy Bypass -File .\setup.ps1
```

脚本会依次检查并处理：

1. Node.js 版本（不满足会提示你先安装）
2. Git
3. Cursor CLI：未安装则自动执行官方安装脚本，然后询问是否已登录（选 `n` 会直接执行 `agent login`）
4. lark-cli：未安装则通过 npm 全局安装；然后要求输入 App ID 和 App Secret 完成绑定
5. agent-autoloop 中台：复制到 `~/.agent-autoloop/app`，初始化并注册后台服务
6. 生成本仓库的 `config.json` 与 `data/` 数据目录

最后显示 `环境检查全部通过` 即可。想只检查不修改，加 `-CheckOnly` 参数：

```powershell
powershell -ExecutionPolicy Bypass -File .\setup.ps1 -CheckOnly
```

> **如果你的 lark-cli 不在 npm 全局目录里**（例如来自其他工具自带的副本），在 `config.json` 的 `larkRunJs` 字段填写它的 `scripts\run.js` 完整路径即可，脚本会优先使用这里的路径。

### 第 4 步：启动控制台并开启监听

1. 双击 `start-console.cmd`，保持窗口打开。
2. 浏览器访问 `http://127.0.0.1:3456`。
3. 确认「调度中台」显示 **在线**。
4. 点击 **「启动监听」**，等待「飞书消息监听」变为 **运行中**。

### 第 5 步：完成首次联调

1. 用你自己的飞书账号给机器人发一条 `ping`。
2. 机器人会回复「尚未开通权限」并提交申请，控制台「待审批申请」里会出现你。
3. 在控制台填写你的名字，点击 **「通过」**。
4. 再发一条 `ping`，收到「桥接正常，消息已收到」即配置完成。

### 第 6 步：添加项目并试一次需求

在控制台底部「新增 / 编辑项目」中填写项目信息（见第七节），保存后即可在飞书里发修改需求。

---

## 五、飞书开放平台配置

以下步骤在 [飞书开放平台](https://open.feishu.cn/) 完成（企业自建应用）。

1. **创建应用**：「创建企业自建应用」，记下 **App ID** 与 **App Secret**（「凭证与基础信息」页面）。
2. **添加应用能力**：开启 **机器人**。
3. **开通权限**（「权限管理」中搜索并开通，名称以平台显示为准）：
   - 读取用户发给机器人的单聊消息（`im:message.p2p_msg:readonly`）
   - 以应用身份发消息（用于回复和回传固件）
   - 上传文件（`im:resource`，用于发送 `.hex` / `.bin`）
   - 获取通讯录基本信息（可选，用于显示姓名）
4. **事件订阅**：「事件与回调」中选择 **使用长连接接收事件**，添加事件 **接收消息 v2.0**（`im.message.receive_v1`）。
   > 注意：必须先在本机点击「启动监听」，再到后台保存长连接设置，否则保存会失败。
5. **可用范围**：「应用发布」→「可用范围」中加入需要使用机器人的同事。陌生人不在可用范围内，就找不到这个机器人。
6. **创建版本并发布**：每次修改权限或事件后都要重新创建版本、申请发布，新配置才会生效。

> 同一个飞书应用同一时间只能有一台电脑处于长连接监听状态。

---

## 六、日常使用

### 在飞书里发需求

| 发送内容 | 结果 |
|---|---|
| `ping` | 回复「桥接正常」，用于测试连接 |
| 含项目名或别名 + 修改动作的句子，例如 `帮我修改一下项目A里面，主页时间默认值改成2026年` | 进入项目A的修改流程，完成后回传报告和固件 |
| 只有修改动作、没有项目名 | 如果只配置了一个项目，默认使用它；否则会提示你写明项目 |
| 闲聊，例如「你好」 | 提示如何提需求，不会启动 Agent，不消耗 Token |

**关键词说明**：只有包含「修改、更改、改成、改为、调整、设置、需求、帮我、去掉、增加、添加、修复、优化、换成、更新、把」等词的消息才会被当作修改需求。

### 排队

- 同一项目正在修改时，新需求会立即回复「已加入等待队列（前方还有 N 条）」。
- 前一条完成后，机器人会自动通知「开始处理你排队的需求」并继续。
- 不同项目之间互不影响。

### 回传内容

每次修改完成后，飞书会收到：

1. 改动报告：提需求人、需求原文、改动的文件和行、BEFORE → AFTER 版本号、diff 摘要、是否推送远程、编译结果与产物路径
2. 生成的 `.hex` 和 `.bin` 文件

---

## 七、项目配置说明

在控制台「新增 / 编辑项目」中填写：

| 字段 | 必填 | 说明 |
|---|---|---|
| 项目标识 | 是 | 小写字母、数字、短横线，如 `a`、`stm32-ui`。决定事件类型 `firmware.<标识>` 与会话归属 |
| 项目名称 | 是 | 飞书里说这个名字即可路由到该项目 |
| 别名 | 否 | 逗号分隔，如 `app,主页,屏幕` |
| 本机路径 | 是 | 本地仓库根目录，必须已存在。新项目可先用「克隆到本机路径」 |
| Git 链接 | 否 | SSH 或 HTTPS 地址。可一键克隆到本机路径，或绑定为本地仓库的 `origin` |
| 项目补充说明 | 否 | 自由文本，AI 首次执行时会读取。建议写明：编译工具链（Keil / GCC / CMake）、编译命令或脚本位置、`.hex` / `.bin` 产物路径、代码位置线索、禁止事项（如禁止烧录） |

示例补充说明：

```text
- 工具链：GCC + CMake
- 编译命令：cmake --preset ninja-gcc && cmake --build --preset ninja-gcc
- 产物路径：build/bin/APP_HRM.hex, build/bin/APP_HRM.bin
- 代码线索：版本号在 app/ui/src/ui_pages.c；主页 UI 在 app/ui/src 下
- 禁止：不要执行 scripts/build_and_flash.ps1（会调用 J-Link 烧录）
```

保存后规则立即生效。删除项目会同时删除对应规则。

---

## 八、成员权限与审批

1. 陌生同事给机器人发消息 → 收到「尚未开通权限」的回复，申请进入控制台「待审批申请」。
2. 管理员在控制台填写该同事的姓名，点击 **通过** → 加入白名单，并自动通过飞书通知对方。
3. 已授权成员可在「已授权成员」里随时 **移除**。
4. 拒绝申请只会从待审批列表中移除，不会对外发送任何消息。

> 同一个人在不同飞书应用下的 `open_id` 不同。授权的是当前机器人的 `open_id`，换一个机器人需要重新审批。

---

## 九、目录结构与配置文件

### 仓库目录（可提交到 Git）

```text
AI-BOT/
├─ readme.md                     本说明
├─ LICENSE                       MIT 许可证
├─ setup.ps1                     安装与环境检查脚本
├─ config.example.json           配置模板
├─ start-console.cmd             启动控制台
├─ start-bridge.cmd              单独启动飞书监听（一般不需要）
├─ start-hub.cmd                 中台命令行入口
├─ console/server.mjs            控制台服务
├─ bridge/feishu-bridge.mjs      飞书监听与排队
├─ agent/run-cursor-agent.mjs    Cursor CLI 包装（专属会话）
├─ lib/config.mjs                路径与配置读取
├─ lib/hub-sync.mjs              项目 → 中台规则同步
├─ agent-autoloop/               agent-autoloop 中台源码（MIT，已内置）
└─ docs/feishu-firmware-autoloop.md   早期搭建过程与踩坑记录
```

### 本机运行数据（已被 `.gitignore` 排除）

| 文件 | 内容 |
|---|---|
| `config.json` | 本机路径：node、lark-cli 入口、控制台端口。由 `setup.ps1` 生成 |
| `data/projects.json` | 项目清单（路径、补充说明等） |
| `data/bridge-config.json` | 已授权成员、姓名备注、待审批列表 |
| `data/sessions.json` | 每个项目的 Cursor CLI 会话 ID |
| `data/feishu-bridge.log` | 飞书监听日志（含 open_id） |

### 中台目录（由 agent-autoloop 管理）

| 路径 | 内容 |
|---|---|
| `~/.agent-autoloop/app` | 中台程序（由仓库复制而来） |
| `~/.agent-autoloop/config.json` | 中台地址与密钥。**不要提交** |
| `~/.agent-autoloop/rules.json` | 中台规则。固件规则由 `lib/hub-sync.mjs` 根据 `projects.json` 自动生成，请勿手改 |
| `~/.agent-autoloop/hub.db` | 事件日志数据库 |

---

## 十、运维与排障

### 常用操作

| 操作 | 方法 |
|---|---|
| 启动控制台 | 双击 `start-console.cmd` |
| 启动 / 停止监听 | 控制台「启动监听 / 停止监听」 |
| 查看监听日志 | 控制台日志框，或打开 `data\feishu-bridge.log` |
| 重置某项目的会话 | 控制台项目列表「重置会话」 |
| 检查中台规则 | `start-hub.cmd check` |
| 查看中台状态 | `start-hub.cmd status` |
| 重新检查环境 | `setup.ps1 -CheckOnly` |
| 手动同步规则 | `node lib\hub-sync.mjs` |

### 常见问题

| 现象 | 原因与处理 |
|---|---|
| 控制台显示中台「离线」 | 中台服务未运行。执行 `start-hub.cmd status`，必要时 `start-hub.cmd service install` 或手动 `start-hub.cmd up` |
| 监听启动后立即退出，日志里有 `Cannot find module ... run.js` | `config.json` 里的 `larkRunJs` 路径不对。改为正确的 lark-cli `scripts\run.js` 路径 |
| 飞书发消息没有任何回复 | 确认：监听为运行中；应用已发布且在可用范围内；事件订阅为长连接且已添加 `im.message.receive_v1`。日志里出现 `pending approval sender` 说明需要审批 |
| 日志出现 `access denied ... application:application:self_manage` | 这是 lark-cli 的控制台预检提示，不影响收消息，可忽略 |
| 发了需求但提示「项目不存在」或规则被跳过 | 检查项目的本机路径是否存在；控制台保存时会提示被跳过的项目 |
| 任务卡在「排队」 | 同项目前一条还未完成。查看 `start-hub.cmd status` 或中台的运行记录 |
| 编译失败 | 在本机手动执行补充说明里的编译命令排查；必要时补充工具链信息 |
| 报「Node 或仓库路径包含空格」 | 仓库或 Node 安装路径含空格。把仓库放到不含空格的路径下 |

---

## 十一、安全说明与已知限制

**安全说明**

- 控制台和中台只监听 `127.0.0.1`，外部网络无法直接访问。但控制台本身**没有登录认证**，同一台电脑上的其他程序或用户也能调用。
- 唯一的访问门禁是飞书白名单。请只批准可信的同事。
- Cursor CLI 以 `--yolo` 运行（自动执行命令）。提示词中已写明「不烧录、不推送到新 remote、不修改仓库外文件」，但提示词是软约束，不是系统级隔离。
- 不要把 `config.json`、`data/`、`~/.agent-autoloop/config.json` 提交到 Git，它们包含本机路径、密钥或同事的 open_id。

**已知限制**

- 只能在本机运行。电脑关机、休眠或断网期间，机器人不可用。
- 只支持飞书单聊，不支持群聊、图片和文件消息。
- 没有自动切分支功能：AI 会直接在当前分支提交，有远程仓库时会直接推送。
- 没有中途取消任务的指令，也没有进度播报。
- 只在 Windows 上验证过。

**后续可优化方向**

1. 让 AI 默认切换到新分支提交（如 `bot/日期-需求`），而不是直接提交当前分支。
2. 支持飞书发送图片或报错截图给 AI 分析。
3. 支持在飞书发送「状态」「取消」指令，查看进度或中途停止。
4. 控制台加登录认证。

---

## 十二、第三方组件与许可证

| 组件 | 来源 | 许可证 |
|---|---|---|
| agent-autoloop | https://github.com/KKKKhazix/agent-autoloop （源码已内置于 `agent-autoloop/agent-autoloop-main`，版权：数字生命卡兹克） | MIT |
| Cursor CLI | https://cursor.com/ | 以 Cursor 官方条款为准 |
| lark-cli（`@larksuite/cli`） | https://www.npmjs.com/package/@larksuite/cli | MIT（以官方包为准） |

本项目（F2-BOT 自动化脚本、控制台、桥接与安装脚本）：**Copyright (c) 2026 庄钊桦，遵循 [MIT License](LICENSE)。**
