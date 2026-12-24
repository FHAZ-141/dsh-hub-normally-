<#
.SYNOPSIS
    推前安全与质量门禁：
    1) 检查仓库中是否存在禁止提交的敏感/运行态文件名；
    2) 扫描文件内容是否含高危密钥字面量（仅输出路径:行号与规则名，绝不打印匹配值）；
    3) 运行客户端单元测试（node --test）。
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
$violations = New-Object System.Collections.Generic.List[string]

$ForbiddenNamePatterns = @(
    '^\.env($|\.)',
    '\.(key|pem|p12|pfx|token|db|db-wal|db-shm|sqlite|sqlite3)$',
    '\.bak($|-)',
    'secret',
    'credential',
    '^dshmcp-key\.txt$'
)

# 构造正则时拆分字面量前缀，避免本脚本自身触发误报
$SecretRules = @(
    @{ Name = 'PRIVATE_KEY_BLOCK'; Pattern = ('-----BEGIN ' + '[A-Z ]*PRIVATE KEY-----') },
    @{ Name = 'GITHUB_PAT_CLASSIC'; Pattern = ('gh' + 'p_[A-Za-z0-9]{20,}') },
    @{ Name = 'GITHUB_OAUTH'; Pattern = ('gh' + 'o_[A-Za-z0-9]{20,}') },
    @{ Name = 'GITHUB_FINE_GRAINED'; Pattern = ('github_' + 'pat_[A-Za-z0-9_]{20,}') },
    @{ Name = 'OPENAI_OR_API_SK'; Pattern = ('\bsk' + '-[A-Za-z0-9_-]{20,}\b') },
    @{ Name = 'AWS_ACCESS_KEY'; Pattern = ('\bAK' + 'IA[0-9A-Z]{16}\b') },
    @{ Name = 'HARDCODED_BEARER_TOKEN'; Pattern = ('Bearer\s+[A-Za-z0-9._-]{28,}') }
)

$files = Get-ChildItem -LiteralPath $RepoRoot -Recurse -File | Where-Object {
    $_.FullName -notmatch '[\\/]\.git[\\/]'
}

Write-Host "[1/3] Checking forbidden filenames ($($files.Count) files)..."
foreach ($f in $files) {
    $rel = $f.FullName.Substring($RepoRoot.Length).TrimStart('\', '/')
    foreach ($pat in $ForbiddenNamePatterns) {
        if ($f.Name -imatch $pat) {
            $violations.Add("FORBIDDEN_FILENAME: $rel (matched /$pat/)")
        }
    }
}

Write-Host "[2/3] Scanning file contents for high-risk secret patterns..."
foreach ($f in $files) {
    $rel = $f.FullName.Substring($RepoRoot.Length).TrimStart('\', '/')
    $lineNo = 0
    foreach ($line in [System.IO.File]::ReadLines($f.FullName)) {
        $lineNo++
        foreach ($rule in $SecretRules) {
            if ($line -cmatch $rule.Pattern) {
                $violations.Add("SECRET_PATTERN[$($rule.Name)]: ${rel}:${lineNo}")
            }
        }
    }
}

if ($violations.Count -gt 0) {
    Write-Host "PRE-PUSH CHECK FAILED ($($violations.Count) issue(s)):" -ForegroundColor Red
    foreach ($v in $violations) {
        Write-Host "  - $v" -ForegroundColor Red
    }
    exit 1
}
Write-Host "  OK: 0 forbidden filenames, 0 secret pattern hits." -ForegroundColor Green

Write-Host "[3/3] Running client unit tests..."
$t1 = Join-Path $RepoRoot 'client\agent-hub-cwdfix.test.mjs'
$t2 = Join-Path $RepoRoot 'client\agent-hub-watchdog.test.mjs'
& node --test $t1 $t2
if ($LASTEXITCODE -ne 0) {
    Write-Host "UNIT TESTS FAILED (exit $LASTEXITCODE)" -ForegroundColor Red
    exit 1
}

Write-Host "ALL PRE-PUSH CHECKS PASSED." -ForegroundColor Green
exit 0
