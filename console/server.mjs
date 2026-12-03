// 本地控制台：启停飞书监听、查看日志、管理项目与 Git、审批成员、重置 Agent 会话。只监听 127.0.0.1。
import http from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, statSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import {
  REPO,
  PROJECTS_FILE,
  BRIDGE_CONFIG_FILE,
  BRIDGE_LOG_FILE,
  BRIDGE_SCRIPT,
  SESSIONS_FILE,
  readJson,
  writeJson,
  hubConnection,
  larkRunScript,
  nodeExecutable,
  consolePort,
} from '../lib/config.mjs';
import { syncRules } from '../lib/hub-sync.mjs';

const PORT = consolePort();
let bridgeProc = null;
let bridgeStartedAt = null;

function runExec(cmd, args, cwd) {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, windowsHide: true, timeout: 120000 }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        stdout: String(stdout || '').trim(),
        stderr: String(stderr || '').trim(),
        error: error ? error.message : '',
      });
    });
  });
}

function startBridge() {
  if (bridgeProc && bridgeProc.exitCode === null) {
    return { ok: true, message: '飞书监听已在运行中', pid: bridgeProc.pid };
  }
  const child = spawn(nodeExecutable(), [BRIDGE_SCRIPT], {
    cwd: REPO,
    stdio: ['ignore', 'ignore', 'ignore'],
    windowsHide: true,
  });
  bridgeProc = child;
  bridgeStartedAt = new Date().toISOString();
  child.on('close', () => {
    if (bridgeProc === child) {
      bridgeProc = null;
      bridgeStartedAt = null;
    }
  });
  return { ok: true, message: `飞书监听已启动 (PID: ${child.pid})`, pid: child.pid };
}

async function stopBridge() {
  if (!bridgeProc || bridgeProc.exitCode !== null) {
    bridgeProc = null;
    bridgeStartedAt = null;
    return { ok: true, message: '飞书监听当前未运行' };
  }
  const pid = bridgeProc.pid;
  // Windows 下用 taskkill /T 结束整棵进程树，确保 lark-cli 子进程一并退出、释放飞书长连接
  await runExec('taskkill', ['/PID', String(pid), '/T', '/F'], REPO);
  bridgeProc = null;
  bridgeStartedAt = null;
  return { ok: true, message: `飞书监听已停止 (PID: ${pid})` };
}

async function checkHubStatus() {
  const hub = hubConnection();
  const url = hub?.url || 'http://127.0.0.1:3350';
  if (!hub) return { online: false, url, error: '未初始化，请先运行 setup.ps1' };
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    const res = await fetch(`${url}/healthz`, { signal: controller.signal });
    clearTimeout(timer);
    return { online: res.ok, url };
  } catch (error) {
    return { online: false, url, error: String(error.message || error) };
  }
}

function readTailLog(lines = 60) {
  if (!existsSync(BRIDGE_LOG_FILE)) return '（暂无日志）';
  const arr = readFileSync(BRIDGE_LOG_FILE, 'utf8').split(/\r?\n/);
  return arr.slice(-lines).join('\n').trim() || '（暂无日志）';
}

/** 项目的补充说明：新版本是 notes，旧版本分散字段会合并成一段，保证编辑时不丢信息。 */
function notesOf(project) {
  if (project.notes) return project.notes;
  const parts = [];
  if (project.buildCommand) parts.push(`编译命令：${project.buildCommand}`);
  if ((project.artifacts || []).length) parts.push(`产物路径：${project.artifacts.join(', ')}`);
  if (project.hint) parts.push(`代码定位提示：${project.hint}`);
  return parts.join('\n');
}

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : {};
}

async function notifyApproved(openId) {
  await runExec(
    nodeExecutable(),
    [larkRunScript(), 'im', '+messages-send', '--as', 'bot', '--user-id', openId, '--text', '你的 F2-BOT 使用权限已由管理员审批通过，现在可以直接发需求了（输入 ping 可测试连接）。'],
    REPO
  );
}

const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>飞书固件自动化 · 控制台</title>
<style>
:root{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;color:#1f2329;background:#f7f8fa}
*{box-sizing:border-box}body{margin:0;padding:24px;max-width:1080px;margin:auto}
h1{font-size:21px;font-weight:600;margin:0 0 6px}.sub{color:#646a73;font-size:13px;margin-bottom:20px}
.card{background:#fff;border:1px solid #e5e6eb;border-radius:10px;padding:18px 20px;margin-bottom:16px}
.row{display:flex;gap:14px;flex-wrap:wrap;align-items:center;justify-content:space-between}
.status-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:14px;margin-top:12px}
.status-box{border:1px solid #e5e6eb;border-radius:8px;padding:14px;background:#fafbfc}
.badge{display:inline-block;padding:2px 8px;border-radius:12px;font-size:12px;font-weight:500}
.badge.ok{background:#e8ffea;color:#009a29}.badge.off{background:#ffece8;color:#cb2634}
label{display:block;font-size:13px;margin:11px 0 4px;color:#4e5969}
input,textarea{width:100%;padding:8px 10px;border:1px solid #c9cdd4;border-radius:6px;font-size:13px;background:#fff;color:#1f2329;font-family:inherit}
textarea{min-height:110px;resize:vertical;line-height:1.5}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:12px}
@media(max-width:720px){.grid2{grid-template-columns:1fr}}
button{background:#165dff;color:#fff;border:0;border-radius:6px;padding:7px 14px;font-size:13px;cursor:pointer}
button:hover{background:#4080ff}
button.sec{background:#f2f3f5;color:#1f2329}button.sec:hover{background:#e5e6eb}
button.ok{background:#00b42a}button.ok:hover{background:#23c343}
button.danger{background:#f53f3f}button.danger:hover{background:#f76560}
button.sm{padding:4px 10px;font-size:12px}
.btns{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}
table{width:100%;border-collapse:collapse;font-size:13px;margin-top:10px}
th,td{text-align:left;padding:9px 8px;border-bottom:1px solid #f0f1f2;vertical-align:top}
th{color:#86909c;font-weight:500}code{background:#f2f3f5;padding:2px 5px;border-radius:4px;font-size:12px;word-break:break-all}
#msg{margin-top:10px;font-size:13px;color:#009a29;min-height:18px}
.hint{font-size:12px;color:#86909c;margin-top:3px}
pre.log{background:#1d2129;color:#e5e6eb;padding:12px;border-radius:8px;font-size:12px;max-height:220px;overflow:auto;margin:10px 0 0;white-space:pre-wrap;word-break:break-all}
</style></head><body>
<h1>飞书固件自动化 · 控制台</h1>
<div class="sub">启停飞书监听、管理成员与项目、查看日志。项目与规则保存后即时生效，无需重启监听。</div>

<div class="card">
  <div class="row">
    <strong>运行状态</strong>
    <button class="sec sm" onclick="refreshStatus()">刷新状态</button>
  </div>
  <div class="status-grid">
    <div class="status-box">
      <div class="row"><span>飞书消息监听</span><span id="bridgeBadge" class="badge off">检测中</span></div>
      <div class="hint" id="bridgeInfo">-</div>
      <div class="btns">
        <button class="ok sm" onclick="ctrlBridge('start')">启动监听</button>
        <button class="danger sm" onclick="ctrlBridge('stop')">停止监听</button>
        <button class="sec sm" onclick="ctrlBridge('restart')">重启监听</button>
      </div>
    </div>
    <div class="status-box">
      <div class="row"><span>调度中台 (agent-autoloop)</span><span id="hubBadge" class="badge off">检测中</span></div>
      <div class="hint" id="hubInfo">-</div>
    </div>
  </div>
  <div class="row" style="margin-top:14px">
    <span style="font-size:13px;color:#4e5969">飞书监听日志（最近 60 行）</span>
    <button class="sec sm" onclick="loadLog()">刷新日志</button>
  </div>
  <pre id="logBox" class="log">加载中...</pre>
</div>

<div class="card">
  <div class="row">
    <strong>成员权限与审批</strong>
    <button class="sec sm" onclick="loadMembers()">刷新名单</button>
  </div>
  <div class="hint">陌生同事首次给机器人发消息会出现在「待审批申请」；审批时填写姓名，之后该同事提的需求都会记录在 Git 提交信息里。</div>
  <div style="margin-top:12px;font-size:13px;font-weight:500">待审批申请</div>
  <table id="pendingList"><thead><tr><th>open_id</th><th>发送内容</th><th>时间</th><th>备注姓名</th><th>操作</th></tr></thead><tbody></tbody></table>
  <div style="margin-top:16px;font-size:13px;font-weight:500">已授权成员</div>
  <table id="allowedList"><thead><tr><th>姓名/备注</th><th>open_id</th><th>授权时间</th><th>操作</th></tr></thead><tbody></tbody></table>
</div>

<div class="card">
  <strong>项目列表</strong>
  <table id="list"><thead><tr><th>标识</th><th>名称 / 别名</th><th>本机路径</th><th>专属 Agent 会话</th><th>事件</th><th>操作</th></tr></thead><tbody></tbody></table>
</div>

<div class="card">
  <div class="row">
    <strong id="formTitle">新增 / 编辑项目</strong>
    <button class="sec sm" type="button" onclick="resetForm()">清空表单</button>
  </div>
  <form id="form">
    <div class="grid2">
      <div>
        <label>项目标识（小写字母/数字/短横线，如 a、stm32-ui）</label>
        <input id="key" required placeholder="a">
      </div>
      <div>
        <label>项目名称（飞书里说这个名字即可路由）</label>
        <input id="name" required placeholder="项目A">
      </div>
    </div>
    <div class="grid2">
      <div>
        <label>别名（逗号分隔，可选）</label>
        <input id="aliases" placeholder="app,主页,屏幕">
      </div>
      <div>
        <label>本机路径（仓库根目录，必须已存在）</label>
        <input id="localPath" required placeholder="D:\\code\\my-firmware">
      </div>
    </div>
    <label>Git 链接（SSH 或 HTTPS，可选）</label>
    <input id="githubPath" placeholder="https://github.com/user/repo.git 或 git@github.com:user/repo.git">
    <div class="btns" style="margin-top:6px">
      <button type="button" class="sec sm" onclick="gitAction('clone')">克隆到本机路径</button>
      <button type="button" class="sec sm" onclick="gitAction('remote')">绑定为本地 origin</button>
    </div>
    <label>项目补充说明（可选：编译方式 Keil/GCC、编译脚本路径、hex/bin 产物路径、代码位置等，AI 会在首次执行时读取）</label>
    <textarea id="notes" placeholder="例如：&#10;- 工具链：GCC + CMake，编译命令 cmake --preset ninja-gcc && cmake --build --preset ninja-gcc&#10;- 产物路径：build/bin/APP.hex, build/bin/APP.bin&#10;- 代码线索：版本号在 app/ui/src/ 下；不要执行烧录脚本"></textarea>
    <div class="btns" style="margin-top:16px">
      <button type="submit">保存项目并生成规则</button>
    </div>
  </form>
  <div id="msg"></div>
</div>

<script>
const $ = id => document.getElementById(id);
let cacheProjects = {};

function showMsg(text, isErr = false) {
  $('msg').style.color = isErr ? '#cb2634' : '#009a29';
  $('msg').textContent = text;
}

async function refreshStatus() {
  const r = await fetch('/api/status');
  const d = await r.json();
  const bb = $('bridgeBadge');
  if (d.bridge.running) {
    bb.className = 'badge ok'; bb.textContent = '运行中';
    $('bridgeInfo').textContent = 'PID: ' + d.bridge.pid + ' · 启动于 ' + d.bridge.startedAt;
  } else {
    bb.className = 'badge off'; bb.textContent = '已停止';
    $('bridgeInfo').textContent = '未运行，点击「启动监听」开始接收飞书消息';
  }
  const hb = $('hubBadge');
  if (d.hub.online) {
    hb.className = 'badge ok'; hb.textContent = '在线';
    $('hubInfo').textContent = d.hub.url;
  } else {
    hb.className = 'badge off'; hb.textContent = '离线';
    $('hubInfo').textContent = d.hub.url + '（' + (d.hub.error || '无法连接') + '）';
  }
}

async function ctrlBridge(action) {
  showMsg('正在执行 ' + action + '...');
  const r = await fetch('/api/bridge/' + action, { method: 'POST' });
  const d = await r.json();
  showMsg(d.message || JSON.stringify(d), !r.ok);
  await refreshStatus();
  setTimeout(loadLog, 600);
}

async function loadLog() {
  const r = await fetch('/api/bridge/log');
  const d = await r.json();
  $('logBox').textContent = d.log;
  $('logBox').scrollTop = $('logBox').scrollHeight;
}

async function loadMembers() {
  const r = await fetch('/api/members');
  const d = await r.json();
  const pb = $('pendingList').querySelector('tbody');
  pb.innerHTML = '';
  const pending = Object.values(d.pending || {});
  if (!pending.length) {
    pb.innerHTML = '<tr><td colspan="5" class="hint">暂无待审批申请</td></tr>';
  } else {
    pending.forEach(p => {
      const tr = document.createElement('tr');
      tr.innerHTML =
        '<td><code>' + p.openId + '</code></td>' +
        '<td>' + (p.lastText || p.firstText || '-') + '</td>' +
        '<td class="hint">' + (p.lastSeenAt || p.firstSeenAt || '-') + '</td>' +
        '<td><input id="name_' + p.openId + '" placeholder="例如：张三" style="padding:4px 8px;width:130px"></td>' +
        '<td style="white-space:nowrap">' +
          '<button class="ok sm" onclick="approveMember(\\'' + p.openId + '\\')">通过</button> ' +
          '<button class="danger sm" onclick="rejectMember(\\'' + p.openId + '\\')">拒绝</button>' +
        '</td>';
      pb.appendChild(tr);
    });
  }
  const ab = $('allowedList').querySelector('tbody');
  ab.innerHTML = '';
  const allowed = d.allowed || [];
  if (!allowed.length) {
    ab.innerHTML = '<tr><td colspan="4" class="hint">暂无已授权成员</td></tr>';
  } else {
    allowed.forEach(u => {
      const tr = document.createElement('tr');
      tr.innerHTML =
        '<td>' + (u.name || '<span class="hint">未备注</span>') + '</td>' +
        '<td><code>' + u.openId + '</code></td>' +
        '<td class="hint">' + (u.approvedAt || '-') + '</td>' +
        '<td><button class="danger sm" onclick="removeMember(\\'' + u.openId + '\\')">移除</button></td>';
      ab.appendChild(tr);
    });
  }
}

async function approveMember(openId) {
  const nameInput = $('name_' + openId);
  const name = nameInput ? nameInput.value.trim() : '';
  const r = await fetch('/api/members/approve', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ openId, name })
  });
  const d = await r.json();
  showMsg(d.message || JSON.stringify(d), !r.ok);
  loadMembers();
}

async function rejectMember(openId) {
  const r = await fetch('/api/members/reject', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ openId })
  });
  showMsg((await r.json()).message || '');
  loadMembers();
}

async function removeMember(openId) {
  if (!confirm('确认移除 ' + openId + ' 的使用权限？')) return;
  const r = await fetch('/api/members/remove', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ openId })
  });
  showMsg((await r.json()).message || '');
  loadMembers();
}

async function load() {
  const [r, sr] = await Promise.all([fetch('/api/projects'), fetch('/api/sessions')]);
  const data = await r.json();
  const sessions = sr.ok ? await sr.json() : {};
  cacheProjects = data;
  const body = $('list').querySelector('tbody');
  body.innerHTML = '';
  Object.entries(data).forEach(([key, p]) => {
    const tr = document.createElement('tr');
    const aliases = (p.aliases || []).length ? '<div class="hint">' + p.aliases.join(' / ') + '</div>' : '';
    const gitLine = p.githubPath ? '<div class="hint">Git: ' + p.githubPath + '</div>' : '';
    const sess = sessions[key]?.chatId
      ? '<code>' + sessions[key].chatId.slice(0, 8) + '...</code>'
      : '<span class="hint">首次执行时自动创建</span>';
    tr.innerHTML =
      '<td><code>' + key + '</code></td>' +
      '<td>' + p.name + aliases + '</td>' +
      '<td><code>' + p.localPath + '</code>' + gitLine + '</td>' +
      '<td>' + sess + '</td>' +
      '<td><code>' + p.eventType + '</code></td>' +
      '<td style="white-space:nowrap">' +
        '<button class="sec sm" onclick="editProject(\\'' + key + '\\')">编辑</button> ' +
        '<button class="sec sm" onclick="resetSession(\\'' + key + '\\')">重置会话</button> ' +
        '<button class="danger sm" data-key="' + key + '">删除</button>' +
      '</td>';
    body.appendChild(tr);
  });
  body.querySelectorAll('button.danger').forEach(b => b.onclick = async () => {
    if (!confirm('删除项目 ' + b.dataset.key + ' 及其规则？')) return;
    const r = await fetch('/api/projects?key=' + encodeURIComponent(b.dataset.key), { method: 'DELETE' });
    showMsg((await r.json()).message || '');
    load();
  });
}

async function resetSession(key) {
  if (!confirm('确认重置项目 ' + key + ' 的专属 Agent 会话？下次收到需求时会开启全新上下文。')) return;
  const r = await fetch('/api/sessions?key=' + encodeURIComponent(key), { method: 'DELETE' });
  showMsg((await r.json()).message || '');
  load();
}

function editProject(key) {
  const p = cacheProjects[key];
  if (!p) return;
  $('key').value = key;
  $('name').value = p.name || '';
  $('aliases').value = (p.aliases || []).join(', ');
  $('localPath').value = p.localPath || '';
  $('githubPath').value = p.githubPath || '';
  $('notes').value = p.notes || '';
  $('formTitle').textContent = '编辑项目：' + p.name;
  window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
}

function resetForm() {
  $('form').reset();
  $('formTitle').textContent = '新增 / 编辑项目';
  showMsg('');
}

async function gitAction(mode) {
  const localPath = $('localPath').value.trim();
  const githubPath = $('githubPath').value.trim();
  if (!localPath || !githubPath) return showMsg('请先填写「本机路径」和「Git 链接」', true);
  showMsg(mode === 'clone' ? '正在克隆仓库，请稍候...' : '正在配置 git remote origin...');
  const r = await fetch('/api/git/' + mode, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ localPath, githubPath })
  });
  const d = await r.json();
  showMsg(d.message || JSON.stringify(d), !r.ok);
}

$('form').onsubmit = async e => {
  e.preventDefault();
  showMsg('保存中...');
  const payload = {
    key: $('key').value.trim(),
    name: $('name').value.trim(),
    aliases: $('aliases').value.split(/[,，]/).map(s => s.trim()).filter(Boolean),
    localPath: $('localPath').value.trim(),
    githubPath: $('githubPath').value.trim(),
    notes: $('notes').value.trim()
  };
  const r = await fetch('/api/projects', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const out = await r.json();
  showMsg(out.message || JSON.stringify(out), !r.ok);
  if (r.ok) load();
};

refreshStatus();
loadLog();
loadMembers();
load();
setInterval(refreshStatus, 8000);
setInterval(loadMembers, 10000);
</script></body></html>`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const send = (status, body, type = 'application/json; charset=utf-8') => {
    res.writeHead(status, { 'Content-Type': type });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
  try {
    if (url.pathname === '/') return send(200, html, 'text/html; charset=utf-8');

    if (url.pathname === '/api/status' && req.method === 'GET') {
      return send(200, {
        bridge: {
          running: Boolean(bridgeProc && bridgeProc.exitCode === null),
          pid: bridgeProc?.pid || null,
          startedAt: bridgeStartedAt,
        },
        hub: await checkHubStatus(),
      });
    }

    if (url.pathname === '/api/bridge/start' && req.method === 'POST') return send(200, startBridge());
    if (url.pathname === '/api/bridge/stop' && req.method === 'POST') return send(200, await stopBridge());
    if (url.pathname === '/api/bridge/restart' && req.method === 'POST') {
      await stopBridge();
      return send(200, startBridge());
    }
    if (url.pathname === '/api/bridge/log' && req.method === 'GET') return send(200, { log: readTailLog(60) });

    if (url.pathname === '/api/git/clone' && req.method === 'POST') {
      const { localPath, githubPath } = await readBody(req);
      if (existsSync(localPath)) return send(400, { message: '目标目录已存在，无法克隆：' + localPath });
      mkdirSync(path.dirname(localPath), { recursive: true });
      const r = await runExec('git', ['clone', githubPath, localPath], REPO);
      if (!r.ok) return send(500, { message: '克隆失败：' + (r.stderr || r.error) });
      return send(200, { message: '克隆成功：' + localPath });
    }

    if (url.pathname === '/api/git/remote' && req.method === 'POST') {
      const { localPath, githubPath } = await readBody(req);
      if (!existsSync(localPath)) return send(400, { message: '本机路径不存在：' + localPath });
      const check = await runExec('git', ['remote', 'get-url', 'origin'], localPath);
      const args = check.ok ? ['remote', 'set-url', 'origin', githubPath] : ['remote', 'add', 'origin', githubPath];
      const r = await runExec('git', args, localPath);
      if (!r.ok) return send(500, { message: '配置 origin 失败：' + (r.stderr || r.error) });
      return send(200, { message: `已将 origin 设置为 ${githubPath}` });
    }

    if (url.pathname === '/api/projects' && req.method === 'GET') return send(200, readJson(PROJECTS_FILE, {}));

    if (url.pathname === '/api/projects' && req.method === 'POST') {
      const p = await readBody(req);
      const key = String(p.key || '').trim().toLowerCase();
      if (!/^[a-z0-9-]+$/.test(key)) return send(400, { message: '项目标识只能用小写字母、数字和短横线' });
      if (!p.name || !p.localPath) return send(400, { message: '项目名称和本机路径必填' });
      if (!existsSync(p.localPath) || !statSync(p.localPath).isDirectory()) {
        return send(400, { message: '本机路径不存在或不是目录（新项目可先点「克隆到本机路径」）：' + p.localPath });
      }
      const all = readJson(PROJECTS_FILE, {});
      all[key] = {
        name: p.name,
        aliases: p.aliases || [],
        localPath: p.localPath,
        githubPath: p.githubPath || '',
        eventType: `firmware.${key}`,
        notes: p.notes || '',
      };
      writeJson(PROJECTS_FILE, all);
      const sync = syncRules();
      const skipped = sync.skipped.length ? `；已跳过：${sync.skipped.join('、')}` : '';
      return send(200, { message: `已保存 ${p.name}，事件类型 firmware.${key}，规则已生效${skipped}` });
    }

    if (url.pathname === '/api/projects' && req.method === 'DELETE') {
      const key = url.searchParams.get('key');
      const all = readJson(PROJECTS_FILE, {});
      if (!all[key]) return send(404, { message: '项目不存在' });
      const name = all[key].name;
      delete all[key];
      writeJson(PROJECTS_FILE, all);
      syncRules();
      return send(200, { message: `已删除项目 ${name} 及其规则。` });
    }

    if (url.pathname === '/api/sessions' && req.method === 'GET') return send(200, readJson(SESSIONS_FILE, {}));
    if (url.pathname === '/api/sessions' && req.method === 'DELETE') {
      const key = url.searchParams.get('key');
      const sessions = readJson(SESSIONS_FILE, {});
      delete sessions[key];
      writeJson(SESSIONS_FILE, sessions);
      return send(200, { message: `已重置项目 ${key} 的专属 Agent 会话。` });
    }

    if (url.pathname === '/api/members' && req.method === 'GET') {
      const cfg = readJson(BRIDGE_CONFIG_FILE, {});
      const ids = Array.isArray(cfg.allowedOpenIds) ? cfg.allowedOpenIds : [];
      const users = cfg.users || {};
      return send(200, {
        allowed: ids.map((openId) => ({
          openId,
          name: users[openId]?.name || '',
          approvedAt: users[openId]?.approvedAt || '',
        })),
        pending: cfg.pending || {},
      });
    }
    if (url.pathname === '/api/members/approve' && req.method === 'POST') {
      const { openId, name } = await readBody(req);
      if (!openId) return send(400, { message: '缺少 openId' });
      const cfg = readJson(BRIDGE_CONFIG_FILE, {});
      cfg.allowedOpenIds = Array.isArray(cfg.allowedOpenIds) ? cfg.allowedOpenIds : [];
      cfg.users = cfg.users || {};
      cfg.pending = cfg.pending || {};
      if (!cfg.allowedOpenIds.includes(openId)) cfg.allowedOpenIds.push(openId);
      cfg.users[openId] = { name: name || openId, approvedAt: new Date().toISOString() };
      delete cfg.pending[openId];
      writeJson(BRIDGE_CONFIG_FILE, cfg);
      await notifyApproved(openId);
      return send(200, { message: `已批准 ${name || openId}，并已通过飞书通知对方。` });
    }
    if (url.pathname === '/api/members/reject' && req.method === 'POST') {
      const { openId } = await readBody(req);
      const cfg = readJson(BRIDGE_CONFIG_FILE, {});
      if (cfg.pending) delete cfg.pending[openId];
      writeJson(BRIDGE_CONFIG_FILE, cfg);
      return send(200, { message: `已拒绝 ${openId} 的申请。` });
    }
    if (url.pathname === '/api/members/remove' && req.method === 'POST') {
      const { openId } = await readBody(req);
      const cfg = readJson(BRIDGE_CONFIG_FILE, {});
      cfg.allowedOpenIds = (cfg.allowedOpenIds || []).filter((id) => id !== openId);
      if (cfg.users) delete cfg.users[openId];
      writeJson(BRIDGE_CONFIG_FILE, cfg);
      return send(200, { message: `已移除 ${openId} 的权限。` });
    }

    return send(404, { message: '未找到' });
  } catch (error) {
    return send(500, { message: String(error?.message || error) });
  }
});

process.on('SIGINT', async () => {
  await stopBridge();
  process.exit(0);
});

// 启动时先把 projects.json 同步到中台规则，保证规则与项目清单一致
try {
  const sync = syncRules();
  console.log(`规则已同步：${sync.generated} 个项目`);
} catch (error) {
  console.log(`规则同步跳过：${error.message}`);
}

server.listen(PORT, '127.0.0.1', () => {
  console.log(`控制台已启动：http://127.0.0.1:${PORT}`);
});
