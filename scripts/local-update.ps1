# 在本機 (台灣網路) 抓台彩資料並推上 GitHub。
# 台彩 API 擋掉了 GitHub Actions runner,所以每日更新改由這台電腦用工作排程器執行。
# 手動執行: powershell -ExecutionPolicy Bypass -File scripts\local-update.ps1

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$log = Join-Path $env:LOCALAPPDATA 'lottery-update.log'
Start-Transcript -Path $log -Append | Out-Null

try {
    Set-Location $repo
    Write-Output "=== $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') 開始更新 ==="

    git pull --rebase --autostash origin main
    if ($LASTEXITCODE -ne 0) { throw 'git pull 失敗' }

    $env:MONTHS_BACK = '2'
    npm run update:all
    if ($LASTEXITCODE -ne 0) { throw 'npm run update:all 失敗' }

    git add public/data
    git diff --staged --quiet
    if ($LASTEXITCODE -eq 0) {
        Write-Output '資料沒有變動,不需要 commit'
    } else {
        $today = Get-Date -Format 'yyyy-MM-dd'
        git commit -m "chore: update lottery data ($today, local)"
        if ($LASTEXITCODE -ne 0) { throw 'git commit 失敗' }
        git push origin main
        if ($LASTEXITCODE -ne 0) { throw 'git push 失敗' }
        Write-Output '已推上 GitHub'
    }
} catch {
    Write-Output "更新失敗: $_"
    Stop-Transcript | Out-Null
    exit 1
}

Stop-Transcript | Out-Null
