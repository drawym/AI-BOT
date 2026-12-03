// Cursor CLI 包装脚本（由 agent-autoloop 中台调用，参数为提示词）。
// 1. 自动找到本机最新版本的 Cursor CLI（不写死版本号）；
// 2. 按项目保持专属会话：第一次用 agent create-chat 创建，之后 --resume <chatId> 接着聊；
// 3. 会话失效时自动新建一次再试。
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SESSIONS_FILE, readJson, writeJson } from '../lib/config.mjs';

const prompt = process.argv[2] || '';
const contextFile = process.env.AGENT_AUTOLOOP_CONTEXT;

function cursorAgentEntry() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const versionsRoot = path.join(localAppData, 'cursor-agent', 'versions');
  if (!existsSync(versionsRoot)) {
    throw new Error(`未找到 Cursor CLI（${versionsRoot}），请先运行 setup.ps1 或执行 irm 'https://cursor.com/install?win32=true' | iex`);
  }
  const dirs = readdirSync(versionsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const dir of dirs) {
    const nodeExe = path.join(versionsRoot, dir, 'node.exe');
    const indexJs = path.join(versionsRoot, dir, 'index.js');
    if (existsSync(nodeExe) && existsSync(indexJs)) return { nodeExe, indexJs };
  }
  throw new Error(`在 ${versionsRoot} 中未找到可用的 node.exe / index.js`);
}

/** 从资料文件里取出项目标识（发需求时写入的 project 字段） */
function projectKeyFromContext() {
  if (!contextFile || !existsSync(contextFile)) return null;
  try {
    const ctx = readJson(contextFile, {});
    for (const ev of ctx.events || []) {
      if (ev.detail) {
        try {
          const detail = JSON.parse(ev.detail);
          if (detail?.project) return String(detail.project);
        } catch {}
      }
      if (typeof ev.subject === 'string' && ev.subject.startsWith('project:')) {
        return ev.subject.slice('project:'.length);
      }
    }
  } catch {}
  return null;
}

function createChat(entry, cwd) {
  const res = spawnSync(entry.nodeExe, [entry.indexJs, 'create-chat', '--workspace', cwd], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (res.status !== 0) return null;
  const id = String(res.stdout || '').trim().split(/\r?\n/).pop()?.trim();
  return id && /^[0-9a-f-]{20,}$/i.test(id) ? id : null;
}

function runAgent(entry, chatId, cwd) {
  const args = [entry.indexJs, '-p', '--yolo', '--trust'];
  if (chatId) args.push('--resume', chatId);
  args.push(prompt);
  return spawnSync(entry.nodeExe, args, { cwd, stdio: 'inherit', windowsHide: true });
}

function saveSession(key, chatId, cwd) {
  const sessions = readJson(SESSIONS_FILE, {});
  const now = new Date().toISOString();
  sessions[key] = { chatId, cwd, createdAt: sessions[key]?.createdAt || now, updatedAt: now };
  writeJson(SESSIONS_FILE, sessions);
}

const entry = cursorAgentEntry();
const cwd = process.cwd();
const projectKey = projectKeyFromContext();

// 没有项目标识的规则（如内置的试跑规则）不保留会话，直接运行
if (!projectKey) {
  const res = runAgent(entry, null, cwd);
  process.exit(res.status ?? 1);
}

const sessions = readJson(SESSIONS_FILE, {});
let chatId = sessions[projectKey]?.chatId || null;
if (!chatId) {
  chatId = createChat(entry, cwd);
  if (chatId) saveSession(projectKey, chatId, cwd);
}

let res = runAgent(entry, chatId, cwd);

// 旧会话失效导致失败时，新建一个会话再试一次
if (res.status !== 0 && chatId) {
  const freshId = createChat(entry, cwd);
  if (freshId) {
    saveSession(projectKey, freshId, cwd);
    res = runAgent(entry, freshId, cwd);
  }
} else if (chatId) {
  saveSession(projectKey, chatId, cwd);
}

process.exit(res.status ?? 1);
