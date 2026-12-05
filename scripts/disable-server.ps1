# Выключает сервер мягко: останавливает опрос SMTC, процесс оставляет
# живым, чтобы панель в OBS могла включить его обратно.
# Это кнопка "Выключить сервер" в окне Сервис -> Скрипты.

. (Join-Path $PSScriptRoot '_common.ps1')

try {
    $proc = Get-ServerProcess
    if ($null -eq $proc) {
        Write-Host 'Сервер уже выключен.'
        return
    }

    $port = Get-ServerPort
    Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/stop" -Method Post `
        -Headers @{ 'X-YMNP' = '1' } -TimeoutSec 5 | Out-Null
    Write-Host 'Опрос SMTC выключен.'
} catch {
    # API не отвечает - процесс завис, убиваем.
    Stop-Server
}
