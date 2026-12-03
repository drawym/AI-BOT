// 包装 Cursor CLI：按项目复用同一个会话（--resume <chatId>），并自动发现本机最新版本的 cursor-agent。
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

const prompt = process.argv[2] || '';
const home = process.env.USERPROFILE || process.env.HOME;
const autoloopRoot = process.env.AGENT_AUTOLOOP_HOME || path.join(home, '.agent-autoloop');
const sessionsFile = path.join(autoloopRoot, 'sessions.json');
const contextFile = process.env.AGENT_AUTOLOOP_CONTEXT;

function findLatestAgentEntry() {
  const versionsRoot = path.join(home, 'AppData', 'Local', 'cursor-agent', 'versions');
  if (!existsSync(versionsRoot)) {
    throw new Error(`未找到 Cursor CLI 目录：${versionsRoot}`);
  }
  const dirs = readdirSync(versionsRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const dir of dirs) {
    const nodeExe = path.join(versionsRoot, dir, 'node.exe');
    const indexJs = path.join(versionsRoot, dir, 'index.js');
    if (existsSync(nodeExe) && existsSync(indexJs)) {
      return { nodeExe, indexJs };
    }
  }
  throw new Error(`在 ${versionsRoot} 中未找到可用的 node.exe / index.js`);
}

function resolveProjectKey() {
  if (!contextFile || !existsSync(contextFile)) return null;
  try {
    const ctx = JSON.parse(readFileSync(contextFile, 'utf8'));
    const events = Array.isArray(ctx.events) ? ctx.events : [];
    for (const ev of events) {
      if (ev.detail) {
        try {
          const d = JSON.parse(ev.detail);
          if (d && d.project) return String(d.project);
        } catch {}
      }
      if (typeof ev.subject === 'string' && ev.subject.startsWith('project:')) {
        return ev.subject.slice('project:'.length);
      }
      if (typeof ev.type === 'string' && ev.type.startsWith('firmware.')) {
        return ev.type.slice('firmware.'.length);
      }
    }
  } catch {}
  return null;
}

function readSessions() {
  if (!existsSync(sessionsFile)) return {};
  try {
    return JSON.parse(readFileSync(sessionsFile, 'utf8'));
  } catch {
    return {};
  }
}

function writeSessions(data) {
  writeFileSync(sessionsFile, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function createNewChat(nodeExe, indexJs, cwd) {
  const res = spawnSync(nodeExe, [indexJs, 'create-chat', '--workspace', cwd], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (res.status !== 0) return null;
  const id = String(res.stdout || '').trim().split(/\r?\n/).pop()?.trim();
  return id && /^[0-9a-f-]{20,}$/i.test(id) ? id : null;
}

function runAgent(nodeExe, indexJs, chatId, cwd) {
  const args = [indexJs, '-p', '--yolo', '--trust'];
  if (chatId) args.push('--resume', chatId);
  args.push(prompt);
  return spawnSync(nodeExe, args, {
    cwd,
    stdio: 'inherit',
    windowsHide: true,
  });
}

const { nodeExe, indexJs } = findLatestAgentEntry();
const cwd = process.cwd();
const projectKey = resolveProjectKey();

// 非项目规则（例如内置「试一下」）直接无状态运行
if (!projectKey) {
  const res = runAgent(nodeExe, indexJs, null, cwd);
  process.exit(res.status ?? 1);
}

const sessions = readSessions();
let chatId = sessions[projectKey]?.chatId || null;

if (!chatId) {
  chatId = createNewChat(nodeExe, indexJs, cwd);
  if (chatId) {
    sessions[projectKey] = {
      chatId,
      cwd,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    writeSessions(sessions);
  }
}

let res = runAgent(nodeExe, indexJs, chatId, cwd);

// 如果旧会话已失效被拒，自动重建一个新会话重试一次
if (res.status !== 0 && chatId) {
  const freshId = createNewChat(nodeExe, indexJs, cwd);
  if (freshId) {
    sessions[projectKey] = {
      chatId: freshId,
      cwd,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    writeSessions(sessions);
    res = runAgent(nodeExe, indexJs, freshId, cwd);
  }
} else if (chatId && sessions[projectKey]) {
  sessions[projectKey].updatedAt = new Date().toISOString();
  writeSessions(sessions);
}

process.exit(res.status ?? 1);
