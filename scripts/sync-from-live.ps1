<#
.SYNOPSIS
    单向白名单快照脚本：从本机真源（~/.dsh）与可选 LA 服务端（/opt/fhaz-tasks）刷新本仓库副本，
    并输出 SHA-256 对账表。绝不反向写入真源目录，绝不拉取密钥/数据库/备份文件。
#>
[CmdletBinding()]
param(
    [switch]$IncludeServer,
    [string]$ClientSourceDir = (Join-Path $env:USERPROFILE '.dsh'),
    [string]$SshHost = $(if ($env:DSHFILES_SSH_HOST) { $env:DSHFILES_SSH_HOST } else { 'dshfiles@23.161.196.23' }),
    [int]$SshPort = $(if ($env:DSHFILES_SSH_PORT) { [int]$env:DSHFILES_SSH_PORT } else { 22022 }),
    [string]$SshKey = $(if ($env:DSHFILES_SSH_KEY) { $env:DSHFILES_SSH_KEY } else { 'E:\Deepseek Workspace\vps-nodes\_secrets\keys\dshfiles_pc' })
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
$ClientDir = Join-Path $RepoRoot 'client'
$ServerDir = Join-Path $RepoRoot 'server'

New-Item -ItemType Directory -Path $ClientDir, $ServerDir -Force | Out-Null

function Get-FileSha256OrNull {
    param([string]$Path)
    if (Test-Path -LiteralPath $Path) {
        return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.Substring(0, 12)
    }
    return $null
}

$ClientWhitelist = @(
    'agent-hub-mcp.mjs',
    'agent-hub-worker.mjs',
    'agent-hub-catalog.mjs',
    'agent-hub-wait.mjs',
    'agent-hub-watchdog.mjs',
    'agent-hub-cwdfix.test.mjs',
    'agent-hub-watchdog.test.mjs',
    'sdk-lean.yml'
)

$rows = @()

foreach ($name in $ClientWhitelist) {
    $src = Join-Path $ClientSourceDir $name
    $dst = Join-Path $ClientDir $name
    if (-not (Test-Path -LiteralPath $src)) {
        throw "Missing live client source: $src"
    }
    $before = Get-FileSha256OrNull $dst
    Copy-Item -LiteralPath $src -Destination $dst -Force
    $after = Get-FileSha256OrNull $dst
    $status = if ($null -eq $before) { 'ADDED' } elseif ($before -eq $after) { 'UNCHANGED' } else { 'UPDATED' }
    $rows += [PSCustomObject]@{ Scope = 'client'; File = $name; Status = $status; SHA256 = $after }
}

if ($IncludeServer) {
    if (-not (Test-Path -LiteralPath $SshKey)) {
        throw "SSH key not found: $SshKey"
    }
    $ServerWhitelist = @('tasks-hub.py', 'index.html')
    foreach ($name in $ServerWhitelist) {
        $dst = Join-Path $ServerDir $name
        $before = Get-FileSha256OrNull $dst
        & scp -o BatchMode=yes -o ConnectTimeout=10 -P $SshPort -i $SshKey "${SshHost}:/opt/fhaz-tasks/$name" $dst
        if ($LASTEXITCODE -ne 0) {
            throw "scp failed for /opt/fhaz-tasks/$name (exit $LASTEXITCODE)"
        }
        $after = Get-FileSha256OrNull $dst
        $status = if ($null -eq $before) { 'ADDED' } elseif ($before -eq $after) { 'UNCHANGED' } else { 'UPDATED' }
        $rows += [PSCustomObject]@{ Scope = 'server'; File = $name; Status = $status; SHA256 = $after }
    }
}

$rows | Format-Table -AutoSize
