# スマホの会計簿から、このPCのOllamaでレシートを解析できるようにする（1回だけ実行）
#  1. 中継（llm-relay.mjs）を、このユーザーがログオンしたときに自動で動くよう登録して、今すぐ起動する
#  2. Tailscale で自分の端末からだけ中継に届くようにする（インターネットには公開しない）
#  3. スマホのアプリに入れるURLを表示する
# 元に戻すとき： powershell -ExecutionPolicy Bypass -File tools\llm-relay-setup.ps1 -Remove
param([switch]$Remove)
$ErrorActionPreference = 'Stop'
$task = 'KakeiboLlmRelay'; $port = 11435
$relay = Join-Path $PSScriptRoot 'llm-relay.mjs'

$ts = (Get-Command tailscale -ErrorAction SilentlyContinue).Source
if (-not $ts) { $p = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'; if (Test-Path $p) { $ts = $p } }

if ($Remove) {
  if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $task; Unregister-ScheduledTask -TaskName $task -Confirm:$false
  }
  if ($ts) { & $ts serve --https=443 off }
  Write-Host '中継の自動起動と、Tailscaleの受け口を解除しました。'
  exit
}

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { Write-Host 'Node.js が見つかりません。https://nodejs.org から入れてください。' -ForegroundColor Red; exit 1 }
if (-not $ts) { Write-Host 'Tailscale が見つかりません。https://tailscale.com/download から入れてログインし、もう一度実行してください。' -ForegroundColor Red; exit 1 }
$st = (& $ts status --json | Out-String) | ConvertFrom-Json
if ($st.BackendState -ne 'Running') { Write-Host 'Tailscale にログインしていません。画面右下のアイコンからログインし、もう一度実行してください。' -ForegroundColor Red; exit 1 }

# 1. 中継の自動起動（黒い画面を出さずに動かす）
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" -Argument "--headless `"$node`" `"$relay`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName $task }
Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Settings $set -Force -Description '会計簿：スマホからのレシート解析をOllamaに渡す中継' | Out-Null
Start-ScheduledTask -TaskName $task

$ok = $false
foreach ($i in 1..10) {
  Start-Sleep -Milliseconds 700
  try { Invoke-RestMethod "http://127.0.0.1:$port/api/version" -Headers @{ Origin = 'https://resortline-passenger.github.io' } -TimeoutSec 3 | Out-Null; $ok = $true; break } catch { }
}
if (-not $ok) { Write-Host '中継かOllamaが応答しません。Ollamaが起動しているか確認し、もう一度実行してください。' -ForegroundColor Red; exit 1 }
Write-Host '中継は動いています（次回からはログオン時に自動で起動します）。' -ForegroundColor Green

# 2. 自分の端末からだけ届くようにする
Write-Host 'Tailscaleの受け口を作っています。確認用のURLが表示されたら、開いて HTTPS を有効にしてください…'
& $ts serve --bg $port
if ($LASTEXITCODE -ne 0) { Write-Host '受け口を作れませんでした。上の表示を確認して、もう一度実行してください。' -ForegroundColor Red; exit 1 }

# 3. スマホに入れるURL
$url = 'https://' + $st.Self.DNSName.TrimEnd('.')
Write-Host ''
Write-Host 'スマホの会計簿 →「設定」→「AI読み取り」のURLに、これを入れてください：'
Write-Host "  $url" -ForegroundColor Cyan
