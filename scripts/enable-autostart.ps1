# Включает автозапуск сервера при входе в Windows.
# Сначала пробует Планировщик заданий (как в ТЗ), при отказе по правам -
# ярлык в папке "Автозагрузка".

. (Join-Path $PSScriptRoot '_common.ps1')

$taskName = 'OBS YM Playing'
$startScript = Join-Path $PSScriptRoot 'start-server.ps1'
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name

# Имя до переименования: убираем прежнюю задачу и ярлык, чтобы сервер
# не запускался дважды.
Unregister-ScheduledTask -TaskName 'YM Now Playing' -Confirm:$false -ErrorAction SilentlyContinue
Remove-Item -LiteralPath (Join-Path ([Environment]::GetFolderPath('Startup')) 'YM Now Playing.lnk') -Force -ErrorAction SilentlyContinue

Write-Host "Проект: $script:ProjectRoot"
Write-Host "Пользователь: $user"

$registered = $false
try {
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' `
        -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$startScript`""
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
    $settings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -StartWhenAvailable `
        -ExecutionTimeLimit ([TimeSpan]::Zero)

    Register-ScheduledTask `
        -TaskName $taskName `
        -Action $action `
        -Trigger $trigger `
        -Settings $settings `
        -Description 'OBS YM Playing - локальный сервер оверлея для OBS' `
        -Force `
        -ErrorAction Stop | Out-Null
    $registered = $true
    Write-Host "Готово: задача '$taskName' создана в Планировщике заданий."
} catch {
    Write-Host "Планировщик заданий недоступен: $($_.Exception.Message)"
}

if (-not $registered) {
    $startup = [Environment]::GetFolderPath('Startup')
    $shortcutPath = Join-Path $startup 'OBS YM Playing.lnk'

    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut($shortcutPath)
    $shortcut.TargetPath = 'powershell.exe'
    $shortcut.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$startScript`""
    $shortcut.WorkingDirectory = $script:ProjectRoot
    $shortcut.WindowStyle = 7
    $shortcut.Description = 'OBS YM Playing - локальный сервер оверлея для OBS'
    $shortcut.Save()

    Write-Host "Готово: ярлык автозагрузки создан - $shortcutPath"
}

Write-Host 'Сервер будет подниматься при входе в Windows.'
