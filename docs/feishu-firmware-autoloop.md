# 飞书需求驱动的固件自动化开发方法

> 记录目标：把「同事在飞书发一句需求 → 机器人自动改代码、提交、编译、把 hex/bin 发回对话」这套做法完整沉淀，方便复用到其他项目或换一台机器重建。
>
> 核心思路：**用现成的自动化中台做调度大脑，用自己写的轻量桥接补齐飞书聊天入口和文件回传**。中台不烧 Token，只有真正派活时才启动命令行 Agent。

---

## 一、整体架构

```
同事在飞书私聊发需求
        │
        ▼
飞书事件流 (im.message.receive_v1)  ← lark-cli 长连接，常驻但零 Token
        │
        ▼
feishu-bridge.mjs                  ← 自己写的桥接：意图判断 + 项目路由 + 即时回执
        │  POST /v1/events
        ▼
agent-autoloop 中台                 ← 事件溯源、规则匹配、排队、worker 派活
        │
        ▼
Cursor CLI Agent                   ← 每轮启动一次，跑完退出（这里才消耗 Token）
        │  改代码 → git → 编译
        ▼
lark-cli im +messages-send         ← Agent 自己把说明 + hex/bin 发回飞书
```

**分层原则**

| 层 | 谁负责 | 是否常驻 | 是否消耗 Token |
|---|---|---|---|
| 消息接入 | lark-cli 事件流 + 桥接进程 | 是 | 否 |
| 调度 | agent-autoloop（服务） | 是 | 否 |
| 执行 | Cursor CLI Agent | 否，按需启动 | 是 |
| 产物回传 | Agent 调用 lark-cli | 否，随任务 | 否 |

**为什么这样分**：如果让一个大模型一直挂着「听」消息，等于持续烧钱。这里监听层只做协议转换，模型只在有任务时被拉起。

---

## 二、开源项目 agent-autoloop 的定位

仓库：https://github.com/KKKKhazix/agent-autoloop

它是「命令行 Agent 的自动化中台」，不是聊天机器人：

- 规则驱动：`rules.json` 定义「什么事件 → 交给谁 → 在哪个目录 → 用什么提示词」
- 事件协议：`POST /v1/events`，字段 `id` / `type` / `subject` / `summary` / `detail`
- 安全设计：**指令数据分离**——外部文字进资料文件，不拼进提示词
- Agent 接入：`command` 数组 + `{prompt}` 占位符 + `AGENT_AUTOLOOP_CONTEXT` 资料文件环境变量
- 一轮跑完进程退出，跑完写回执

**关键限制（踩过的坑）**：

1. `source` 插件只能**同步翻译 webhook**，不能自己常驻监听。所以飞书入口不能写成它的插件，必须写独立桥接进程。
2. 事件 `type` 只能用小写，比如 `firmware.a`，写 `firmware.A` 会被 `check` 拒绝。
3. Windows 下 `command` 不接受直接执行 `.cmd`，要写可执行文件：`node.exe` + `index.js`。
4. 它本身**没有可视化界面**，配置全靠 JSON。

---

## 三、环境搭建

### 3.1 Node 24（便携版）

项目要求 Node 24+，本机原来是 v22。`winget` 被安全策略拒绝，改用便携版：

```bash
# 版本来源
https://nodejs.org/dist/latest-v24.x/
# 国内镜像续传更快
https://registry.npmmirror.com/-/binary/node/v24.23.0/node-v24.23.0-win-x64.zip
```

解压到：

```
C:\Users\Admin\AppData\Local\node24\node-v24.23.0-win-x64
```

后续所有脚本都把这个目录放在 `PATH` 最前面。

### 3.2 安装 agent-autoloop

Git 直连 GitHub 会 SSL 中断，改用下载 zip：

```
https://codeload.github.com/KKKKhazix/agent-autoloop/zip/refs/heads/main
```

解压到 `C:\Users\Admin\.agent-autoloop\app`，然后：

```bash
node --disable-warning=ExperimentalWarning ~/.agent-autoloop/app/bin/agent-autoloop.ts init \
  --command 'C:\...\node.exe C:\...\index.js -p --yolo --trust {prompt}' \
  --no-service --port 3350
agent-autoloop service install
```

### 3.3 Agent：Cursor CLI

本机路径：

```
C:\Users\Admin\AppData\Local\cursor-agent\
```

版本目录 `2026.12.02-8b70b6c`，实际入口是：

```
...\versions\2026.12.02-8b70b6c\node.exe
...\versions\2026.12.02-8b70b6c\index.js
```

参数：`-p --yolo --trust {prompt}`。已用 `cursor-agent.cmd status` 确认登录。

### 3.4 飞书自建应用权限

应用：`cli_ab9a787f22b99cf7`（庄钊桦的飞书 CLI）。

需要的能力/权限：

- 应用能力：**机器人**（已开启）
- 应用身份权限：`读取用户发给机器人的单聊消息`（`im.message.receive_v1` 的前提）
- `获取通讯录基本信息`（用于识别发送人）
- `im:resource`（上传文件，发 hex/bin 用）

事件订阅：`im.message.receive_v1`，用长连接方式，不需要公网地址。

实测结论：

- `app has no published version` 只是预检提示，不影响实际收消息；
- 一个飞书 app **同时只能有一个长连接监听者**，其他监听者会被拒绝；
- 应用可用范围目前只含本人，要让同事使用需管理员扩大范围；
- 目前只支持**单聊**，群聊需要额外权限。

---

## 四、桥接程序设计

文件：`feishu-bridge.mjs`（工作区根目录）。

职责只有四件事：

1. 用 `lark-cli event consume im.message.receive_v1 --as bot` 订阅事件；
2. 做意图判断和项目路由；
3. 立即给发送人回一条回执；
4. 把需求 POST 到中台 `POST /v1/events`。

### 4.1 关键实现点

**stdin 必须保持打开**：`lark-cli` 的无限 `consume` 在 stdin 关闭时会退出。所以 `spawn` 用 `stdio: ['pipe','pipe','pipe']` 且不要 `stdin.end()`。

**断线自愈**：子进程 `close` 后 5 秒重启。

**事件解析**：stdout 是 NDJSON，一行一个事件；`content` 是 JSON 字符串，要 `JSON.parse` 后取 `.text`。

**身份白名单**：只处理 `ALLOWED` 里的 `open_id`，其他发送人直接忽略。

**即时回执**：任何被接受的消息都先回一句话，避免「发了没反应」。

### 4.2 意图与路由

```js
// 测试
/^(ping|测试|test)$/i

// 通用修改意图
/修改|更改|改成|改为|调整|设置|需求|帮我|去掉|增加|添加|修复|优化|换成|更新|把/

// 项目识别：名称、项目<key>、<key>项目、别名
detectProject(text)
```

- 只配置了一个项目时，没写项目名也默认走它；
- 配了多个项目但没识别出来，就回「请写明项目」；
- 不是修改意图（比如「你好」），回示例提示，不触发 Agent。

### 4.3 投递事件

```js
POST http://127.0.0.1:3350/v1/events
Authorization: Bearer <config.json 里的 source.key>

{
  id: message_id,            // 稳定 id，天然去重
  type: firmware.a,          // 由项目的 eventType 决定
  subject: 项目名,
  summary: 原文前 200 字,
  detail: JSON.stringify({
    text, project, projectName, localPath, githubPath,
    buildCommand, artifacts, hint, sender, messageId, chatId
  })
}
```

**为什么把路径和编译命令放进 detail**：外部文字只作为资料给 Agent 读，不拼进提示词——这是中台的「指令数据分离」安全机制。

---

## 五、项目清单 projects.json

位置：`C:\Users\Admin\.agent-autoloop\projects.json`

```json
{
  "a": {
    "name": "项目A",
    "aliases": ["app", "主页"],
    "localPath": "E:\\work\\TEST\\APP",
    "githubPath": "",
    "eventType": "firmware.a",
    "buildCommand": "cmake --preset ninja-gcc && cmake --build --preset ninja-gcc",
    "artifacts": [
      "build/bin/APP_HRM.hex",
      "build/bin/APP_HRM.bin"
    ],
    "hint": "版本号在 app/ui/src/ui_pages.c；主页日期/UI 也在 app/ui/src 下。"
  }
}
```

字段说明：

| 字段 | 作用 |
|---|---|
| `key` | 路由标识，小写字母/数字/短横线 |
| `name` / `aliases` | 飞书消息里用来识别项目的词 |
| `localPath` | 本机仓库根目录，同时也是规则的 `cwd` |
| `githubPath` | 只做记录，真正推送取决于本地是否配了 remote |
| `eventType` | `firmware.<key>` |
| `buildCommand` | 交给 Agent 执行的编译命令 |
| `artifacts` | 相对仓库根目录的产物路径 |
| `hint` | 给 Agent 的代码定位线索，仅供参考 |

---

## 六、规则提示词模板

每个项目一条规则，`name` 为 `固件需求-<项目名>`，`when.types` 为 `[eventType]`，`cwd` 为 `localPath`。提示词要点（完整版见 `rules.json`）：

1. 先读 `AGENT_AUTOLOOP_CONTEXT` 指向的资料文件；
2. 改动前记录 `BEFORE` commit 和 `git status`；
3. 用 grep/ripgrep **自己定位代码**，只做最小修改；
4. 只 `git add` 本次改动文件并 commit，记录 `AFTER`，生成 `git diff BEFORE..AFTER`；
5. 检查 `git remote -v`：无 remote 则明确写「未配置远程仓库，未推送」；有则 `git push`；
6. 执行资料里的 `buildCommand`，确认所有 artifacts 存在；
7. 把说明写入 `build/feishu-report.txt`，用 `--text @build/feishu-report.txt` 发送，内容包括：
   - 需求原文
   - 具体改动点（文件 / 行号 / 改前 → 改后）
   - `BEFORE → AFTER`
   - diff 关键行（最多 10 行）
   - 远程推送状态
   - 编译结果与产物路径
8. 再用 `--file <相对路径>` 逐个发送产物；
9. 最后一条回复一句话交代结果，**不要附 agent-autoloop 回执代码块**。

**安全边界（写进提示词）**：不烧录、不推送到新 remote、不修改仓库外文件；需求有歧义就说明卡点，不要猜。

**绝对不要执行** `scripts/build_and_flash.ps1`——它最后一步会调用 J-Link 烧录硬件。

---

## 七、网页配置台

文件：`project-manager.mjs`，监听 `http://127.0.0.1:3456`。

解决的问题：agent-autoloop 没有 UI，新增项目要手改两个 JSON。这个页面提供：

- `GET /api/projects`：列出现有项目
- `POST /api/projects`：校验参数 → 写 `projects.json` → 在 `rules.json` 新增/更新对应规则
- `DELETE /api/projects?key=...`：同时删除项目和规则

表单字段：项目标识、名称、别名、本机路径、GitHub 路径、编译命令、产物路径、代码定位提示。

只监听 `127.0.0.1`，外部访问不到。

---

## 八、启动与常驻

| 组件 | 启动方式 |
|---|---|
| agent-autoloop 中台 | Windows 服务（`service install`） |
| 飞书桥接 | 开机启动项 `feishu-bridge.cmd` |
| 网页配置台 | 开机启动项 `project-manager.cmd` |

启动脚本都用同一个 Node 24 便携版路径：

```cmd
@echo off
set PATH=C:\Users\Admin\AppData\Local\node24\node-v24.23.0-win-x64;%PATH%
node "<脚本绝对路径>"
```

项目内的快捷脚本：

- `start-hub.cmd`：带参数调用中台 CLI
- `start-feishu-bridge.cmd`
- `start-project-manager.cmd`

---

## 九、实测记录

| 验证项 | 结果 |
|---|---|
| 飞书能收到单聊消息 | ✅ 收到 `im.message.receive_v1`，含 sender_id / chat_id / content |
| `ping` 即时回执 | ✅ 秒回「桥接正常，消息已收到」 |
| 版本号需求端到端 | ✅ V0.1 → V1.1.1，commit `5c5f43b`，编译成功 |
| 飞书产物回传 | ✅ 文字说明 + `APP_HRM.hex` + `APP_HRM.bin` |
| 事件总线是否烧 Token | ✅ 不烧，只有 Cursor Agent 那一轮消耗 |
| 网页配置台 | ✅ 页面 200，接口返回项目列表 |
| 误把「你好」当需求 | ⚠️ 曾触发一轮，已停止且未改代码；后加入意图过滤修复 |

---

## 十、踩坑清单

1. **winget 拒绝访问**：改用官方 zip 便携版 Node。
2. **git clone GitHub SSL 中断**：改用 codeload zip 下载源码。
3. **远程安装脚本被拦截**：先下载 `install.ps1` 阅读，再本地执行；最后因 git 问题放弃，手动装。
4. **事件类型大写被拒**：`firmware.A` → `firmware.a`。
5. **中台拒绝直接执行 `.cmd`**：改成 `node.exe + index.js`。
6. **source 插件不能常驻监听**：改写独立桥接进程。
7. **lark-cli consume 的 stdin 不能关**：否则长连接退出。
8. **一个 app 只能一个监听者**：新增消费端前先确认没有其他进程占着。
9. **`--file` 只接受 cwd 相对路径**：Agent 必须在仓库根目录执行发送命令。
10. **用户身份缺 `im:message.send_as_user`**：无法用脚本模拟同事发消息，真实链路必须本人发。
11. **`app has no published version` 是误报**：不影响实际收发消息。
12. **Cursor CLI 不上报 Token 用量**：中台显示「Token 没上报」，不代表没消耗。

---

## 十一、复用到新项目的步骤

1. 打开 `http://127.0.0.1:3456`；
2. 填项目标识（如 `b`）、名称（`项目B`）、别名；
3. 填本机仓库路径、GitHub 路径；
4. 填编译命令和产物相对路径；
5. 点「保存项目并生成规则」；
6. 在飞书发 `把项目B的xxx改成yyy`；
7. 桥接识别项目 → 中台派活 → Agent 改代码/提交/编译 → 飞书回传。

注意：新项目的规则提示词是通用模板，Agent 需要靠 grep 自己定位代码。如果项目结构特殊，把线索填进「代码定位提示」字段。

---

## 十二、文件清单

| 路径 | 作用 |
|---|---|
| `~/.agent-autoloop/app/` | agent-autoloop 本体 |
| `~/.agent-autoloop/config.json` | 中台地址、密钥 |
| `~/.agent-autoloop/rules.json` | 规则与 Agent 配置 |
| `~/.agent-autoloop/projects.json` | 项目清单 |
| `<工作区>/feishu-bridge.mjs` | 飞书消息桥接 |
| `<工作区>/project-manager.mjs` | 网页配置台 |
| `<工作区>/start-hub.cmd` | 中台 CLI 快捷启动 |
| `<工作区>/start-feishu-bridge.cmd` | 桥接启动 |
| `<工作区>/start-project-manager.cmd` | 配置台启动 |
| `Startup/feishu-bridge.cmd` | 桥接开机自启 |
| `Startup/project-manager.cmd` | 配置台开机自启 |
| `E:\work\TEST\APP` | 项目 A 仓库 |

---

## 十三、这套方法的可迁移模式

总结成一句话的方法论：

> **不要试图让大模型常驻监听；让协议层常驻、让模型按需唤醒。**

可复用的三个设计决策：

1. **中台负责不确定性**：事件溯源、排队、重试、人工拍板交给成熟调度器，不自己写。
2. **桥接只做翻译**：消息平台入口写成无状态的协议转换进程，不引入模型调用，方便替换平台。
3. **配置数据驱动**：把项目信息抽成 JSON + 网页表单，新增项目不改代码，只改数据。

换平台（钉钉 / 企微 / Slack）时，只需替换桥接里的事件订阅和回传命令，中台和规则完全不用动。
