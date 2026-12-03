// 统一的路径与配置读取。所有路径都相对于仓库目录或当前用户目录，代码里不写死任何机器相关的绝对路径。
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA = path.join(REPO, 'data');
export const REPO_CONFIG_FILE = path.join(REPO, 'config.json');

// agent-autoloop 中台的家目录（固定在用户目录下，由 setup.ps1 安装）
export const HUB_HOME = path.join(os.homedir(), '.agent-autoloop');
export const HUB_APP = path.join(HUB_HOME, 'app');
export const HUB_CONFIG_FILE = path.join(HUB_HOME, 'config.json');
export const RULES_FILE = path.join(HUB_HOME, 'rules.json');

// 本项目自己的运行数据（全部在仓库的 data/ 下，已被 .gitignore 排除）
export const PROJECTS_FILE = path.join(DATA, 'projects.json');
export const BRIDGE_CONFIG_FILE = path.join(DATA, 'bridge-config.json');
export const SESSIONS_FILE = path.join(DATA, 'sessions.json');
export const BRIDGE_LOG_FILE = path.join(DATA, 'feishu-bridge.log');

// 程序入口
export const RUN_AGENT_SCRIPT = path.join(REPO, 'agent', 'run-cursor-agent.mjs');
export const BRIDGE_SCRIPT = path.join(REPO, 'bridge', 'feishu-bridge.mjs');

mkdirSync(DATA, { recursive: true });

export function readJson(file, fallback) {
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJson(file, value) {
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

/** 仓库根目录的 config.json（由 setup.ps1 生成，不进 Git）。没有时使用默认值。 */
export function loadRepoConfig() {
  return readJson(REPO_CONFIG_FILE, {});
}

/** 运行 Node 的可执行文件：优先 config.json 指定的，否则用当前运行的 node。 */
export function nodeExecutable() {
  const cfg = loadRepoConfig();
  return cfg.nodeExe && existsSync(cfg.nodeExe) ? cfg.nodeExe : process.execPath;
}

let larkRunCache = null;
/**
 * lark-cli 的入口脚本（用 node 直接运行，避免 .cmd 包装在 Windows 下的引号问题）。
 * 优先 config.json 的 larkRunJs；否则按 npm 全局目录自动找 @larksuite/cli。
 */
export function larkRunScript() {
  if (larkRunCache) return larkRunCache;
  const cfg = loadRepoConfig();
  if (cfg.larkRunJs && existsSync(cfg.larkRunJs)) {
    larkRunCache = cfg.larkRunJs;
    return larkRunCache;
  }
  // npm 在 Windows 上是 npm.cmd，通过 cmd.exe 调用，避免 shell 选项带来的参数转义问题
  const globalRoot = execFileSync('cmd.exe', ['/d', '/s', '/c', 'npm root -g'], { encoding: 'utf8', windowsHide: true }).trim();
  larkRunCache = path.join(globalRoot, '@larksuite', 'cli', 'scripts', 'run.js');
  return larkRunCache;
}

export function consolePort() {
  return Number(loadRepoConfig().consolePort) || 3456;
}

/** 中台连接信息（地址、source 密钥、owner 密钥）。中台未初始化时返回 null。 */
export function hubConnection() {
  const cfg = readJson(HUB_CONFIG_FILE, null);
  if (!cfg) return null;
  return {
    url: cfg.url || 'http://127.0.0.1:3350',
    sourceKey: cfg.source?.key || '',
    ownerKey: cfg.owner || '',
    workerName: cfg.worker?.name || '',
  };
}
