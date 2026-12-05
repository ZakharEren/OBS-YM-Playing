# Запускает сервер оверлея в фоне (без окна).
# Используется скриптом OBS, автозапуском и вручную.

. (Join-Path $PSScriptRoot '_common.ps1')

try {
    Start-Server
} catch {
    Write-Host "Ошибка: $($_.Exception.Message)"
    exit 1
}
