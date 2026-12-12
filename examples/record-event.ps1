# Local demo for pwsh -NoProfile -NonInteractive -File <absolute path>
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.Encoding]::UTF8
$eventData = [Console]::In.ReadToEnd() | ConvertFrom-Json
@{ key = $env:PLACES_IDEMPOTENCY_KEY; task = $eventData.task.key; type = $eventData.type } |
  ConvertTo-Json -Compress | Add-Content -LiteralPath './demo-events.jsonl' -Encoding utf8
