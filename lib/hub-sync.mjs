// 把 data/projects.json 同步到中台的 rules.json，并确保 Agent 命令指向本仓库的 run-cursor-agent.mjs。
// 可以直接运行：node lib/hub-sync.mjs
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RULES_FILE,
  PROJECTS_FILE,
  RUN_AGENT_SCRIPT,
  HUB_CONFIG_FILE,
  readJson,
  writeJson,
  nodeExecutable,
  larkRunScript,
} from './config.mjs';

const PROJECT_RULE_PREFIX = '固件需求-';

export function buildNotes(project) {
  if (project.notes) return String(project.notes).trim();
  // 兼容旧版本的分散字段
  const parts = [];
  if (project.buildCommand) parts.push(`编译命令：${project.buildCommand}`);
  if (Array.isArray(project.artifacts) && project.artifacts.length) {
    parts.push(`产物路径：${project.artifacts.join(', ')}`);
  }
  if (project.hint) parts.push(`代码定位提示：${project.hint}`);
  return parts.join('\n');
}

export function makePrompt(project) {
  const notes =
    buildNotes(project) ||
    '（无特别补充。请自行识别仓库中的 CMake / Makefile / Keil 等构建方式，并定位本次编译生成的 .hex / .bin 产物。）';
  const node = nodeExecutable();
  const lark = larkRunScript();
  const send = (extra) => `& '${node}' '${lark}' im +messages-send --as bot --user-id <sender> ${extra}`;
  return [
    '你在当前工作目录（项目仓库根目录）处理一条飞书需求。资料文件由中台通过环境变量 AGENT_AUTOLOOP_CONTEXT 给出，先完整读取，里面有需求原文、项目信息、项目补充说明（notes）、提需求人的姓名 senderName 和 open_id（字段 sender）。',
    '',
    '项目补充说明（编译工具链 / 脚本位置 / 产物路径 / 代码线索等）：',
    notes,
    '',
    '任务：',
    '1. 改动前记录 git rev-parse --short HEAD 为 BEFORE，git status --short 为 BEFORE_STATUS。不要提交或清理工作区里已有的其他改动。',
    '2. 按需求自己定位代码：先用 grep/ripgrep 在仓库里搜索需求里的关键词；补充说明里的线索仅供参考，不要当成唯一答案。只做最小范围修改，不要动无关文件。',
    '3. 改动后只 git add 本次实际改动的文件并 git commit。提交信息必须包含需求概括以及提需求人，格式为：<需求概括> (by <senderName> / <sender>)。再运行 git rev-parse --short HEAD 记为 AFTER，运行 git diff BEFORE..AFTER 取得真实差异。',
    '4. 远程推送：运行 git remote -v。若没有任何 remote，不要推送，在报告里明确写「未配置远程仓库，未推送」；若存在 remote，运行 git push，并把成功或失败写进报告。不要自行添加或修改 remote 地址。',
    '5. 编译：按照「项目补充说明」里的工具链 / 脚本 / 命令执行编译（未写明则自行识别构建方式），并确认生成的 .hex / .bin 产物已更新。绝对不要执行任何烧录脚本。',
    '6. 回传飞书：把说明写入当前目录下的 build/feishu-report.txt（没有 build 目录则先创建），再用 --text @build/feishu-report.txt 发送给资料里的 <sender>，发完删除该文件。说明必须包含：',
    '   - 提需求人（senderName / sender）与需求原文',
    '   - 具体改动点：哪个文件、哪一行、改前内容 → 改后内容',
    '   - 改动前后 git 版本：BEFORE → AFTER（短号）',
    '   - 本次代码差异摘要（git diff 关键行，最多 10 行）',
    '   - 远程仓库状态与是否推送',
    '   - 编译结果与各产物路径',
    `   命令（--file 只接受当前工作目录下的相对路径；把 <sender> 替换为资料里的 sender）：`,
    `   - ${send('--text @build/feishu-report.txt')}`,
    `   - 然后对每个生成的 .hex / .bin 产物执行：${send('--file <产物相对路径>')}`,
    '7. 最后一条回复一句话交代：改了什么、BEFORE → AFTER、是否推送、编译是否成功、产物路径。不要附 agent-autoloop 回执代码块。',
    '',
    '安全边界：不烧录、不推送到新 remote、不修改仓库外的文件；如果需求无法定位对应代码或有歧义，不要猜测，在飞书报告里说明卡在哪里。',
  ].join('\n');
}

/**
 * 按 projects.json 重新生成全部固件项目规则，并设置 Agent 命令。
 * 返回生成的规则数量与被跳过的项目（本机路径不存在的项目不能写进规则，否则中台会拒绝整个规则文件）。
 */
export function syncRules() {
  const rules = readJson(RULES_FILE, null);
  if (!rules) throw new Error(`未找到中台规则文件 ${RULES_FILE}，请先运行 setup.ps1 初始化中台`);

  const hubCfg = readJson(HUB_CONFIG_FILE, {});
  const previous = rules.agents?.agent || {};
  rules.agents = rules.agents || {};
  rules.agents.agent = {
    name: previous.name || 'Agent',
    worker: previous.worker || hubCfg.worker?.name,
    use: 'command',
    maxActive: 4,
    command: [nodeExecutable(), RUN_AGENT_SCRIPT, '{prompt}'],
  };

  const projects = readJson(PROJECTS_FILE, {});
  const skipped = [];
  const firmwareRules = [];
  for (const [key, project] of Object.entries(projects)) {
    if (!project.localPath || !existsSync(project.localPath)) {
      skipped.push(`${key}（本机路径不存在：${project.localPath || '未填写'}）`);
      continue;
    }
    firmwareRules.push({
      name: `${PROJECT_RULE_PREFIX}${project.name}`,
      when: { source: 'local', types: [`firmware.${key}`] },
      to: 'agent',
      cwd: project.localPath,
      prompt: makePrompt({ ...project, key }),
    });
  }

  const kept = (rules.rules || []).filter((rule) => !String(rule.name || '').startsWith(PROJECT_RULE_PREFIX));
  rules.rules = [...kept, ...firmwareRules];
  writeJson(RULES_FILE, rules);
  return { generated: firmwareRules.length, skipped };
}

// 直接运行时执行一次同步
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = syncRules();
  console.log(`已同步 ${result.generated} 个项目规则`);
  for (const item of result.skipped) console.log(`跳过：${item}`);
}
