# Переключает оверлей, не убивая HTTP-сервер, чтобы панель в OBS
# могла включить его обратно. Это точка входа для горячей клавиши
# в OBS (toggle_server.lua). Полная остановка процесса - stop-server.ps1.

. (Join-Path $PSScriptRoot '_common.ps1')

$port = Get-ServerPort

try {
    $proc = Get-ServerProcess
    if ($null -eq $proc) {
        Start-Server
        return
    }

    try {
        $status = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/status" -TimeoutSec 3
        $action = if ($status.enabled) { 'stop' } else { 'start' }
        Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/$action" -Method Post `
            -Headers @{ 'X-YMNP' = '1' } -TimeoutSec 5 | Out-Null
        if ($status.enabled) { Write-Host 'Опрос остановлен.' } else { Write-Host 'Опрос запущен.' }
    } catch {
        # API не отвечает: процесс завис, останавливаем его принудительно.
        Stop-Server
    }
} catch {
    Write-Host "Ошибка: $($_.Exception.Message)"
    exit 1
}
