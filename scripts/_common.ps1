# Общие функции для скриптов запуска/остановки server.js.
# Подключается через ". $PSScriptRoot\_common.ps1"

$ErrorActionPreference = 'Stop'

$script:ProjectRoot = Split-Path -Parent $PSScriptRoot
$script:PidFile = Join-Path $script:ProjectRoot 'run\server.pid'
$script:ServerScript = Join-Path $script:ProjectRoot 'server.js'

function Get-ServerPort {
    $port = 3000
    try {
        $cfg = Get-Content -LiteralPath (Join-Path $script:ProjectRoot 'config.json') -Raw | ConvertFrom-Json
        if ($cfg.port -gt 0) { $port = [int]$cfg.port }
    } catch { }
    return $port
}

function Get-NodePath {
    $node = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($null -eq $node) {
        throw 'Node.js не найден в PATH. Установите Node.js LTS: https://nodejs.org/'
    }
    return $node.Source
}

# Возвращает объект процесса сервера, только если PID из файла действительно
# принадлежит нашему server.js. После падения PID может достаться другому
# процессу, и убивать его нельзя.
function Get-ServerProcess {
    if (-not (Test-Path -LiteralPath $script:PidFile)) { return $null }

    $serverPid = 0
    try {
        $serverPid = [int]((Get-Content -LiteralPath $script:PidFile -Raw).Trim())
    } catch {
        return $null
    }
    if ($serverPid -le 0) { return $null }

    $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $serverPid" -ErrorAction SilentlyContinue
    if ($null -eq $proc) { return $null }
    if ($proc.CommandLine -notlike '*server.js*') { return $null }
    return $proc
}

function Start-Server {
    if (-not (Test-Path -LiteralPath $script:ServerScript)) {
        throw "server.js не найден: $script:ServerScript"
    }

    $existing = Get-ServerProcess
    if ($null -ne $existing) {
        Write-Host "Сервер уже запущен (PID $($existing.ProcessId))."
        return
    }

    $node = Get-NodePath
    # Флаги V8 уменьшают базовый RSS Node на несколько мегабайт: сервер держит
    # в памяти только последний трек, большой heap ему не нужен.
    $nodeArgs = @(
        '--max-old-space-size=64',
        '--max-semi-space-size=2',
        '--optimize-for-size',
        "`"$script:ServerScript`""
    )
    Start-Process -FilePath $node `
        -ArgumentList $nodeArgs `
        -WorkingDirectory $script:ProjectRoot `
        -WindowStyle Hidden
    Write-Host 'Сервер запущен.'
}

function Stop-Server {
    $proc = Get-ServerProcess
    if ($null -eq $proc) {
        Write-Host 'Сервер не запущен.'
        Remove-Item -LiteralPath $script:PidFile -Force -ErrorAction SilentlyContinue
        return
    }
    Stop-Process -Id $proc.ProcessId -Force
    Remove-Item -LiteralPath $script:PidFile -Force -ErrorAction SilentlyContinue
    Write-Host "Сервер остановлен (PID $($proc.ProcessId))."
}
