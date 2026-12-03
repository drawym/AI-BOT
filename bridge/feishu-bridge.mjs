// 飞书消息桥接：订阅 F2-BOT 的消息，做白名单 / 审批、项目路由、按项目串行排队，然后投递给 agent-autoloop 中台。
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import {
  PROJECTS_FILE,
  BRIDGE_CONFIG_FILE,
  BRIDGE_LOG_FILE,
  readJson,
  writeJson,
  hubConnection,
  larkRunScript,
  nodeExecutable,
} from '../lib/config.mjs';

const HUB = hubConnection();
const LARK_RUN = larkRunScript();
const NODE = nodeExecutable();

// 同一项目的需求进入串行队列；不同项目互不阻塞
const projectQueues = new Map(); // key -> Array<item>
const projectActive = new Set(); // 正在处理的项目 key
const pendingReplyCooldown = new Map(); // open_id -> timestamp，防止未审批用户刷屏

let currentChild = null;
let restartTimer = null;
let stopping = false;

function log(...parts) {
  const line = `[${new Date().toISOString()}] ${parts.join(' ')}\n`;
  appendFileSync(BRIDGE_LOG_FILE, line);
  process.stdout.write(line);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function loadProjects() {
  return readJson(PROJECTS_FILE, {});
}

function loadBridgeConfig() {
  const cfg = readJson(BRIDGE_CONFIG_FILE, {});
  return {
    allowedOpenIds: Array.isArray(cfg.allowedOpenIds) ? cfg.allowedOpenIds : [],
    users: cfg.users && typeof cfg.users === 'object' ? cfg.users : {},
    pending: cfg.pending && typeof cfg.pending === 'object' ? cfg.pending : {},
  };
}

function saveBridgeConfig(cfg) {
  writeJson(BRIDGE_CONFIG_FILE, cfg);
}

function loadAllowedSenders() {
  const cfg = loadBridgeConfig();
  const set = new Set(cfg.allowedOpenIds.map((id) => String(id).trim()).filter(Boolean));
  // 可选：环境变量临时追加白名单（逗号分隔）
  for (const id of (process.env.FEISHU_ALLOWED || '').split(',')) {
    if (id.trim()) set.add(id.trim());
  }
  return { set, cfg };
}

function recordPendingUser(openId, text) {
  const cfg = loadBridgeConfig();
  const now = new Date().toISOString();
  const existing = cfg.pending[openId];
  cfg.pending[openId] = {
    openId,
    firstText: existing?.firstText || text.slice(0, 120),
    lastText: text.slice(0, 120),
    firstSeenAt: existing?.firstSeenAt || now,
    lastSeenAt: now,
  };
  saveBridgeConfig(cfg);
}

async function replyText(userId, text) {
  const args = [LARK_RUN, 'im', '+messages-send', '--as', 'bot', '--user-id', userId, '--text', text];
  return new Promise((resolve) => {
    const child = spawn(NODE, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    child.stderr.on('data', (chunk) => log('reply stderr', String(chunk).trim()));
    child.on('close', (code) => {
      log('reply sent', code);
      resolve();
    });
  });
}

function detectProject(text, projects) {
  const t = text.toLowerCase();
  for (const [key, project] of Object.entries(projects)) {
    const names = [project.name, `项目${key}`, `${key}项目`, ...(project.aliases || [])]
      .filter(Boolean)
      .map((n) => String(n).toLowerCase());
    if (names.some((name) => t.includes(name))) return key;
  }
  const keys = Object.keys(projects);
  return keys.length === 1 ? keys[0] : null;
}

async function fetchHubState() {
  const res = await fetch(`${HUB.url}/v1/state`, {
    headers: { Authorization: `Bearer ${HUB.ownerKey}` },
  });
  if (!res.ok) throw new Error(`GET /v1/state HTTP ${res.status}`);
  return res.json();
}

// 查询某规则在中台里是否还有排队或执行中的任务
async function getHubActiveSummary(ruleName) {
  try {
    const state = await fetchHubState();
    const active = (state.runs || []).filter(
      (run) => run.rule === ruleName && ['queued', 'claimed', 'unknown'].includes(run.state)
    );
    if (!active.length) return null;
    const summary = active[0]?.events?.[0]?.summary || active[0]?.summary || '上一条任务';
    return { count: active.length, summary };
  } catch (error) {
    log('check hub state failed', String(error));
    return null;
  }
}

async function waitRuleIdle(ruleName, maxWaitMs = 3 * 60 * 60 * 1000) {
  const startAt = Date.now();
  while (!stopping && Date.now() - startAt < maxWaitMs) {
    const busy = await getHubActiveSummary(ruleName);
    if (!busy) return true;
    await sleep(3000);
  }
  return false;
}

async function submitToHub(item) {
  const { key, project, event, text, senderName } = item;
  const body = {
    id: event.message_id,
    type: project.eventType || `firmware.${key}`,
    subject: `project:${key}`,
    summary: text.slice(0, 200),
    detail: JSON.stringify({
      text,
      project: key,
      projectName: project.name,
      localPath: project.localPath,
      githubPath: project.githubPath || '',
      notes: project.notes || '',
      buildCommand: project.buildCommand || '',
      artifacts: project.artifacts || [],
      hint: project.hint || '',
      sender: event.sender_id,
      senderName: senderName || event.sender_id,
      messageId: event.message_id,
      chatId: event.chat_id,
    }),
  };

  try {
    const res = await fetch(`${HUB.url}/v1/events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${HUB.sourceKey}`,
      },
      body: JSON.stringify(body),
    });
    const out = await res.text();
    log('posted', event.message_id, body.type, res.status, out);
    if (!res.ok) {
      await replyText(event.sender_id, `中台拒绝了该事件 (HTTP ${res.status})：${out}`);
      return false;
    }
    return true;
  } catch (error) {
    log('post failed', event.message_id, String(error));
    await replyText(event.sender_id, `投递到中台失败，请检查 agent-autoloop 服务是否运行。错误：${String(error)}`);
    return false;
  }
}

async function drainProjectQueue(key) {
  if (projectActive.has(key)) return;
  projectActive.add(key);
  try {
    const queue = projectQueues.get(key) || [];
    while (queue.length > 0 && !stopping) {
      const item = queue[0];
      const ruleName = `固件需求-${item.project.name}`;

      // 桥接刚重启时，中台里可能还有该项目未完成的任务，先等它结束
      if (await getHubActiveSummary(ruleName)) {
        log('waiting existing hub run for', ruleName);
        await waitRuleIdle(ruleName);
      }

      if (item.wasQueued) {
        await replyText(
          item.event.sender_id,
          `上一条任务已完成，现在开始处理你排队的「${item.project.name}」需求：${item.text.slice(0, 60)}`
        );
      }

      const ok = await submitToHub(item);
      if (ok) {
        // 给中台一点时间完成入队，再轮询直到本轮彻底结束
        await sleep(2500);
        await waitRuleIdle(ruleName);
      }
      queue.shift();
    }
  } finally {
    projectActive.delete(key);
  }
}

async function postEvent(event) {
  if (event.type !== 'im.message.receive_v1') return;
  if (event.message_type !== 'text') return;
  if (event.sender_type !== 'user') return;

  let text = '';
  try {
    text = String(JSON.parse(event.content).text ?? '').trim();
  } catch {
    text = String(event.content ?? '').trim();
  }
  if (!text) return;

  const { set: allowed, cfg: bridgeCfg } = loadAllowedSenders();
  if (!allowed.has(event.sender_id)) {
    log('pending approval sender', event.sender_id, text.slice(0, 60));
    recordPendingUser(event.sender_id, text);
    const lastReply = pendingReplyCooldown.get(event.sender_id) || 0;
    if (Date.now() - lastReply > 10 * 60 * 1000) {
      pendingReplyCooldown.set(event.sender_id, Date.now());
      await replyText(
        event.sender_id,
        `你好，你尚未开通 F2-BOT 使用权限（open_id: ${event.sender_id}）。已自动向管理员提交开通申请，审批通过后会通知你，之后即可直接发需求。`
      );
    }
    return;
  }

  const senderName = bridgeCfg.users?.[event.sender_id]?.name || event.sender_id;

  if (/^(ping|测试|test)$/i.test(text)) {
    log('ping from', event.sender_id);
    await replyText(event.sender_id, '桥接正常，消息已收到。');
    return;
  }

  if (!/修改|更改|改成|改为|调整|设置|需求|帮我|去掉|增加|添加|修复|优化|换成|更新|把/.test(text)) {
    log('not a change request', text);
    await replyText(event.sender_id, '请说明要修改什么，例如：把项目A屏幕主页顶部日期默认改成2026年。输入 ping 可测试连接。');
    return;
  }

  const projects = loadProjects();
  const key = detectProject(text, projects);
  if (!key) {
    const names = Object.values(projects).map((p) => p.name).join(' / ');
    log('no project matched', text);
    await replyText(event.sender_id, `请写明项目${names ? `（当前可选：${names}）` : ''}，例如：把项目A屏幕主页顶部日期默认改成2026年。`);
    return;
  }

  const project = projects[key];
  const ruleName = `固件需求-${project.name}`;
  if (!projectQueues.has(key)) projectQueues.set(key, []);
  const queue = projectQueues.get(key);

  // 飞书重推同一条消息时不重复入队
  if (queue.some((item) => item.event.message_id === event.message_id)) {
    log('duplicate message in queue', event.message_id);
    return;
  }

  const hubBusy = await getHubActiveSummary(ruleName);
  const isBusy = projectActive.has(key) || queue.length > 0 || Boolean(hubBusy);

  if (isBusy) {
    const currentDesc = queue[0]?.text?.slice(0, 40) || hubBusy?.summary?.slice(0, 40) || '上一条需求';
    const waitAhead = queue.length > 0 ? queue.length : 1;
    queue.push({ key, project, event, text, senderName, wasQueued: true });
    log('queued behind active task', key, event.message_id, 'ahead=', waitAhead);
    await replyText(
      event.sender_id,
      `「${project.name}」当前正在修改中（正在处理：${currentDesc}）。你的新需求已加入等待队列（前方还有 ${waitAhead} 条），等上一条编译回传完成后会自动开始处理，开始时会再通知你。`
    );
  } else {
    queue.push({ key, project, event, text, senderName, wasQueued: false });
    await replyText(
      event.sender_id,
      `已收到「${project.name}」的需求，正在复用该项目专属 Agent 会话处理，完成后会把改动说明和固件发给你。`
    );
  }

  void drainProjectQueue(key);
}

function start() {
  if (stopping) return;
  log('starting lark-cli event consumer');
  const child = spawn(NODE, [LARK_RUN, 'event', 'consume', 'im.message.receive_v1', '--as', 'bot'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  currentChild = child;

  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString();
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        void postEvent(JSON.parse(line));
      } catch {
        log('bad line', line.slice(0, 200));
      }
    }
  });
  child.stderr.on('data', (chunk) => log('stderr', String(chunk).trim()));
  child.on('error', (error) => log('spawn error', String(error)));
  child.on('close', (code) => {
    currentChild = null;
    if (stopping) {
      log(`consumer stopped cleanly code=${code}`);
      return;
    }
    log(`consumer exited code=${code}, restarting in 5s`);
    restartTimer = setTimeout(start, 5000);
  });
}

function shutdown() {
  stopping = true;
  if (restartTimer) clearTimeout(restartTimer);
  if (currentChild && !currentChild.killed) {
    try {
      currentChild.kill('SIGTERM');
    } catch {}
  }
  log('feishu-bridge shutting down');
  setTimeout(() => process.exit(0), 200);
}

if (!HUB) {
  log('中台未初始化（找不到 ~/.agent-autoloop/config.json），请先运行 setup.ps1');
  process.exit(1);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
log('feishu-bridge started');
start();
