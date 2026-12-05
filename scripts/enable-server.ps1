# Включает сервер оверлея: поднимает процесс, если он не идёт, и снимает
# мягкую паузу. Это кнопка "Включить сервер" в окне Сервис -> Скрипты.

. (Join-Path $PSScriptRoot '_common.ps1')

try {
    $proc = Get-ServerProcess
    if ($null -eq $proc) {
        Start-Server
        return
    }

    $port = Get-ServerPort
    Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/start" -Method Post `
        -Headers @{ 'X-YMNP' = '1' } -TimeoutSec 5 | Out-Null
    Write-Host 'Опрос SMTC включён.'
} catch {
    # API не отвечает - процесс завис, поднимаем заново.
    Stop-Server
    Start-Server
}
