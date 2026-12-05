# Выключает автозапуск сервера: удаляет задачу Планировщика и/или ярлык.

. (Join-Path $PSScriptRoot '_common.ps1')

$removed = $false

# Второе имя - старое, до переименования в OBS YM Playing.
foreach ($taskName in @('OBS YM Playing', 'YM Now Playing')) {
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($null -ne $task) {
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
        Write-Host "Задача '$taskName' удалена."
        $removed = $true
    }
}

$startup = [Environment]::GetFolderPath('Startup')
foreach ($shortcutName in @('OBS YM Playing.lnk', 'YM Now Playing.lnk')) {
    $shortcutPath = Join-Path $startup $shortcutName
    if (Test-Path -LiteralPath $shortcutPath) {
        Remove-Item -LiteralPath $shortcutPath -Force
        Write-Host 'Ярлык автозагрузки удалён.'
        $removed = $true
    }
}

if (-not $removed) {
    Write-Host 'Автозапуск не был настроен.'
}
