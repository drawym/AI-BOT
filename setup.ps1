# 飞书固件自动化（F2-BOT）一键检查与安装脚本
# 用法：
#   powershell -ExecutionPolicy Bypass -File .\setup.ps1              （检查并安装缺失的部分）
#   powershell -ExecutionPolicy Bypass -File .\setup.ps1 -CheckOnly   （只检查，不做任何修改）
param([switch]$CheckOnly)

$ErrorActionPreference = 'Continue'
$Repo = $PSScriptRoot
$HubHome = Join-Path $env:USERPROFILE '.agent-autoloop'
$HubApp = Join-Path $HubHome 'app'
$CursorAgentDir = Join-Path $env:LOCALAPPDATA 'cursor-agent'
$script:Problems = @()

function Section([string]$title) { Write-Host ''; Write-Host "==> $title" -ForegroundColor Cyan }
function Good([string]$msg) { Write-Host "  [OK] $msg" -ForegroundColor Green }
function Bad([string]$msg) { Write-Host "  [!!] $msg" -ForegroundColor Yellow; $script:Problems += $msg }
function Has([string]$name) { [bool](Get-Command $name -ErrorAction SilentlyContinue) }
function WriteUtf8([string]$path, [string]$text) {
    [IO.File]::WriteAllText($path, $text, (New-Object System.Text.UTF8Encoding($false)))
}
function PlainText([Security.SecureString]$secure) {
    [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
}

if ($CheckOnly) { Write-Host '【只检查模式】不会安装或修改任何内容' -ForegroundColor Magenta }

# ---------- 1. Node.js ----------
Section '1/6 Node.js（需要 24 及以上）'
$node = $null
if (Has 'node') {
    $node = (Get-Command node).Source
    $nodeVer = (& node -v)
    $major = [int]($nodeVer.TrimStart('v').Split('.')[0])
    if ($major -ge 24) { Good "Node $nodeVer  ($node)" } else { Bad "Node 版本为 $nodeVer，需要 24 及以上（https://nodejs.org/）" }
} else {
    Bad '未找到 node，请安装 Node.js 24 及以上，然后重新打开终端'
}

# ---------- 2. Git ----------
Section '2/6 Git'
if (Has 'git') { Good (& git --version) } else { Bad '未找到 git，请安装 Git for Windows（https://git-scm.com/）' }

if ($script:Problems.Count -gt 0 -and -not $CheckOnly) {
    Write-Host ''
    Write-Host '以上环境问题需要先解决，解决后重新运行 setup.ps1。' -ForegroundColor Red
    exit 1
}

# ---------- 3. Cursor CLI ----------
Section '3/6 Cursor CLI（agent 命令）'
$agentCmd = Join-Path $CursorAgentDir 'agent.cmd'
if (-not (Test-Path $agentCmd)) {
    if ($CheckOnly) {
        Bad '未安装 Cursor CLI'
    } else {
        Write-Host '  正在安装 Cursor CLI（官方安装脚本）...'
        Invoke-Expression (Invoke-RestMethod 'https://cursor.com/install?win32=true')
    }
}
if (Test-Path $agentCmd) {
    Good "Cursor CLI 已安装：$agentCmd"
    $env:Path = "$CursorAgentDir;$env:Path"
    if (-not $CheckOnly) {
        Write-Host '  当前登录状态：'
        & $agentCmd status
        $answer = Read-Host '  上面的状态是否显示已登录？（Y 继续 / n 现在执行登录）'
        if ($answer -eq 'n' -or $answer -eq 'N') { & $agentCmd login }
    }
} else {
    Bad '请运行 irm ''https://cursor.com/install?win32=true'' | iex 安装 Cursor CLI，并执行 agent login 登录'
}

# ---------- 4. 飞书 CLI（lark-cli）与机器人凭证 ----------
Section '4/6 飞书 CLI（lark-cli）与机器人凭证'

# 找 lark-cli 的入口脚本：优先 config.json 里指定的（可以指向任何已安装的副本），其次 npm 全局目录
function FindLarkRunJs {
    $cfgPath = Join-Path $Repo 'config.json'
    if (Test-Path $cfgPath) {
        try {
            $c = Get-Content $cfgPath -Raw | ConvertFrom-Json
            if ($c.larkRunJs -and (Test-Path $c.larkRunJs)) { return $c.larkRunJs }
        } catch {}
    }
    if (Has 'npm') {
        $p = Join-Path ((cmd.exe /d /s /c 'npm root -g').Trim()) '@larksuite\cli\scripts\run.js'
        if (Test-Path $p) { return $p }
    }
    return $null
}

$larkRunJs = FindLarkRunJs
if (-not $larkRunJs) {
    if ($CheckOnly) {
        Bad '未找到 lark-cli（可执行 npm install -g @larksuite/cli 安装，或在 config.json 的 larkRunJs 里填写已有副本的 run.js 路径）'
    } else {
        Write-Host '  正在安装 lark-cli（npm 全局包 @larksuite/cli）...'
        npm install -g '@larksuite/cli'
        $larkRunJs = FindLarkRunJs
    }
}

function BotReady {
    if (-not $larkRunJs) { return $false }
    try {
        $status = (& $node $larkRunJs auth status 2>$null | Out-String) | ConvertFrom-Json
        return ($status.identities.bot.status -eq 'ready')
    } catch { return $false }
}

if ($larkRunJs) { Good "lark-cli 入口：$larkRunJs" }
if (BotReady) {
    Good 'lark-cli 机器人身份已就绪'
} elseif ($CheckOnly) {
    Bad '飞书机器人凭证未配置（需要 App ID 与 App Secret）'
} elseif ($larkRunJs) {
    Write-Host '  请到 飞书开放平台 → 你的应用 → 凭证与基础信息 中复制以下两项：'
    $appId = Read-Host '  App ID（cli_ 开头）'
    $secret = Read-Host '  App Secret' -AsSecureString
    PlainText $secret | & $node $larkRunJs config init --app-id $appId --app-secret-stdin --brand feishu
    if (BotReady) { Good 'lark-cli 机器人身份已就绪' } else { Bad 'lark-cli 凭证绑定失败，请检查 App ID / App Secret' }
}

# ---------- 5. agent-autoloop 调度中台 ----------
Section '5/6 agent-autoloop 调度中台'
$hubCli = Join-Path $HubApp 'bin\agent-autoloop.ts'
if (-not (Test-Path $hubCli)) {
    if ($CheckOnly) {
        Bad '中台程序未安装'
    } else {
        New-Item -ItemType Directory -Force -Path $HubApp | Out-Null
        Copy-Item -Path (Join-Path $Repo 'agent-autoloop\agent-autoloop-main\*') -Destination $HubApp -Recurse -Force
        Good "已从仓库复制中台程序到 $HubApp"
    }
}

$hubConfig = Join-Path $HubHome 'config.json'
if (Test-Path $hubConfig) {
    Good "中台已初始化（$hubConfig）"
} elseif ($CheckOnly) {
    Bad '中台尚未初始化'
} elseif (Test-Path $hubCli) {
    $runAgent = Join-Path $Repo 'agent\run-cursor-agent.mjs'
    if ($node -match '\s' -or $runAgent -match '\s') {
        throw 'Node 或仓库所在路径包含空格，请把仓库放到不含空格的路径下再运行。'
    }
    & node --disable-warning=ExperimentalWarning $hubCli init --command "$node $runAgent {prompt}" --no-service --port 3350
    if (Test-Path $hubConfig) { Good '中台初始化完成' } else { Bad '中台初始化失败，请查看上面的输出' }
}

if ((Test-Path $hubConfig) -and -not $CheckOnly) {
    & node (Join-Path $Repo 'lib\hub-sync.mjs')
    Write-Host '  正在安装中台后台服务（失败可忽略，之后可手动运行 start-hub.cmd up）...'
    & node --disable-warning=ExperimentalWarning $hubCli service install
}

# ---------- 6. 本仓库配置与数据目录 ----------
Section '6/6 本仓库配置与数据目录'
if ($CheckOnly) {
    if ($larkRunJs) { Good '本仓库配置所需信息齐全' } else { Bad '缺少 lark-cli 入口，无法生成 config.json' }
} elseif (-not $larkRunJs) {
    Bad '缺少 lark-cli 入口，未生成 config.json'
} else {
    $cfg = [ordered]@{ nodeExe = $node; larkRunJs = $larkRunJs; consolePort = 3456 }
    WriteUtf8 (Join-Path $Repo 'config.json') (($cfg | ConvertTo-Json) + "`n")
    $data = Join-Path $Repo 'data'
    New-Item -ItemType Directory -Force -Path $data | Out-Null
    $seeds = @{
        'projects.json'     = '{}';
        'sessions.json'     = '{}';
        'bridge-config.json' = '{"allowedOpenIds":[],"users":{},"pending":{}}'
    }
    foreach ($name in $seeds.Keys) {
        $file = Join-Path $data $name
        if (-not (Test-Path $file)) { WriteUtf8 $file $seeds[$name] }
    }
    Good "已写入 config.json，数据目录：$data"
}

# ---------- 结果 ----------
Write-Host ''
if ($script:Problems.Count -eq 0) {
    Write-Host '环境检查全部通过。' -ForegroundColor Green
    if (-not $CheckOnly) {
        Write-Host ''
        Write-Host '下一步：' -ForegroundColor Cyan
        Write-Host '  1. 双击 start-console.cmd，浏览器打开 http://127.0.0.1:3456'
        Write-Host '  2. 点击「启动监听」'
        Write-Host '  3. 在飞书里给机器人发一条 ping，然后到控制台「成员权限与审批」点「通过」'
        Write-Host '  4. 再发 ping，收到「桥接正常」即配置完成'
        Write-Host '  5. 在控制台「新增 / 编辑项目」里添加你的固件项目，然后就可以发需求了'
    }
} else {
    Write-Host "还有 $($script:Problems.Count) 项需要处理，见上面标记为 [!!] 的内容。" -ForegroundColor Yellow
}
