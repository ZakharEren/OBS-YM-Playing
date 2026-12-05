# Принудительно перезапускает сервер. Используется горячей клавишей "перезапустить".

. (Join-Path $PSScriptRoot '_common.ps1')

try {
    $proc = Get-ServerProcess
    if ($null -ne $proc) {
        $serverPid = $proc.ProcessId
        Stop-Process -Id $serverPid -Force
        Remove-Item -LiteralPath $script:PidFile -Force -ErrorAction SilentlyContinue

        # Порт должен освободиться до старта новой копии, иначе она увидит
        # прошлый процесс и молча выйдет.
        $deadline = (Get-Date).AddSeconds(5)
        while ((Get-Date) -lt $deadline) {
            if ($null -eq (Get-Process -Id $serverPid -ErrorAction SilentlyContinue)) { break }
            Start-Sleep -Milliseconds 100
        }
        Write-Host "Старый процесс остановлен (PID $serverPid)."
    }

    Start-Server
} catch {
    Write-Host "Ошибка: $($_.Exception.Message)"
    exit 1
}
