# smtc.ps1 - Windows SMTC bridge for OBS YM Playing
#
# Reads the Windows System Media Transport Controls (SMTC) session and prints
# one JSON line per `poll` command received on stdin.
#
# Protocol (stdin, one command per line):
#   cfg:<json>  {"prefer":["ru.yandex.desktop.music"],"fallback":true}
#   poll        -> prints one JSON line
#   ping        -> {"ok":true,"pong":true}
#   exit        -> terminates
#
# EOF on stdin terminates the process, so the helper never outlives the server.
#
# ASCII only on purpose: PowerShell 5.1 reads BOM-less scripts as ANSI, and
# ConvertTo-Json escapes non-ASCII, so the file stays portable.

param(
    [Parameter(Mandatory = $true)][string]$CacheDir
)

$ErrorActionPreference = 'Stop'

# Write UTF-8 bytes straight to the stdout stream: no codepage guessing.
$stdout = New-Object System.IO.StreamWriter(
    [Console]::OpenStandardOutput(),
    (New-Object System.Text.UTF8Encoding($false))
)
$stdout.AutoFlush = $true

function Out-Json([object]$Payload) {
    $stdout.WriteLine(($Payload | ConvertTo-Json -Compress -Depth 4))
}

Add-Type -AssemblyName System.Runtime.WindowsRuntime

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and
        $_.GetParameters().Count -eq 1 -and
        $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    })[0]

function Await([object]$Operation, [Type]$ResultType) {
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $task = $asTask.Invoke($null, @($Operation))
    $task.Wait(-1) | Out-Null
    $task.Result
}

$managerType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
$mediaPropsType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType = WindowsRuntime]
$readStreamType = [Windows.Storage.Streams.IRandomAccessStreamWithContentType, Windows.Storage.Streams, ContentType = WindowsRuntime]

# PowerShell cannot cast the COM proxy to IInputStream, so the extension method
# is resolved once through reflection and reused.
$asStreamForRead = [System.IO.WindowsRuntimeStreamExtensions].GetMethod(
    'AsStreamForRead', [Type[]]@([Windows.Storage.Streams.IInputStream])
)
$sha1 = [System.Security.Cryptography.SHA1]::Create()

$script:manager = $null
$script:prefer = @('ru.yandex.desktop.music')
$script:fallback = $true
$script:coverKey = $null
$script:coverHash = ''
$script:coverExt = ''

function Get-ImageExt([byte[]]$Bytes) {
    if ($Bytes.Length -lt 4) { return 'bin' }
    if ($Bytes[0] -eq 0xFF -and $Bytes[1] -eq 0xD8) { return 'jpg' }
    if ($Bytes[0] -eq 0x89 -and $Bytes[1] -eq 0x50) { return 'png' }
    if ($Bytes[0] -eq 0x47 -and $Bytes[1] -eq 0x49) { return 'gif' }
    if ($Bytes[0] -eq 0x52 -and $Bytes[1] -eq 0x49) { return 'webp' }
    return 'bin'
}

function Invoke-Cover([object]$ThumbRef, [string]$Key) {
    if ($Key -eq $script:coverKey) { return }
    $script:coverKey = $Key
    $script:coverHash = ''
    $script:coverExt = ''
    if ($null -eq $ThumbRef) { return }

    try {
        $stream = Await ($ThumbRef.OpenReadAsync()) $readStreamType
        $netStream = $asStreamForRead.Invoke($null, @($stream))
        $buffer = New-Object System.IO.MemoryStream
        try {
            $netStream.CopyTo($buffer)
            $bytes = $buffer.ToArray()
        } finally {
            $netStream.Dispose()
            $buffer.Dispose()
        }
        if ($bytes.Length -eq 0) { return }

        $hashBytes = $sha1.ComputeHash($bytes)
        $hash = -join ($hashBytes | ForEach-Object { $_.ToString('x2') })
        $ext = Get-ImageExt $bytes

        if (-not (Test-Path -LiteralPath $CacheDir)) {
            New-Item -ItemType Directory -Path $CacheDir -Force | Out-Null
        }
        $file = Join-Path $CacheDir ("cover_{0}.{1}" -f $hash, $ext)
        if (-not (Test-Path -LiteralPath $file)) {
            [System.IO.File]::WriteAllBytes($file, $bytes)
        }

        # Drop covers of previous tracks instead of letting the folder grow.
        try {
            Get-ChildItem -LiteralPath $CacheDir -Filter 'cover_*' -File |
                Where-Object { $_.Name -ne (Split-Path -Leaf $file) } |
                Remove-Item -Force -ErrorAction SilentlyContinue
        } catch { }

        $script:coverHash = $hash
        $script:coverExt = $ext
    } catch {
        # Thumbnail is optional: a failed read must not break the poll.
    }
}

function Select-Session([object[]]$Sessions) {
    foreach ($pattern in $script:prefer) {
        if ([string]::IsNullOrWhiteSpace($pattern)) { continue }
        $match = $Sessions | Where-Object { $_.SourceAppUserModelId -like $pattern } | Select-Object -First 1
        if ($null -ne $match) { return $match }
    }
    if (-not $script:fallback) { return $null }

    $playing = $Sessions | Where-Object {
        try { $_.GetPlaybackInfo().PlaybackStatus.ToString() -eq 'Playing' } catch { $false }
    } | Select-Object -First 1
    if ($null -ne $playing) { return $playing }
    return $Sessions | Select-Object -First 1
}

function Invoke-Poll {
    try {
        if ($null -eq $script:manager) {
            $script:manager = Await ($managerType::RequestAsync()) $managerType
        }

        $sessions = @($script:manager.GetSessions())
        $session = Select-Session $sessions
        if ($null -eq $session) {
            Out-Json ([ordered]@{ ok = $true; session = $false })
            return
        }

        $info = $session.GetPlaybackInfo()
        $props = Await ($session.TryGetMediaPropertiesAsync()) $mediaPropsType
        if ($null -eq $props) {
            Out-Json ([ordered]@{ ok = $true; session = $false })
            return
        }

        $timeline = $session.GetTimelineProperties()
        $title = [string]$props.Title
        $artist = [string]$props.Artist
        $album = [string]$props.AlbumTitle
        Invoke-Cover $props.Thumbnail ("{0}`u{1}`u{2}" -f $title, $artist, $album)

        $start = [double]$timeline.StartTime.TotalMilliseconds
        $end = [double]$timeline.EndTime.TotalMilliseconds
        $duration = 0.0
        if ($end -gt $start) { $duration = $end - $start }

        $updatedAt = [double]$timeline.LastUpdatedTime.ToUnixTimeMilliseconds()
        # Some players leave LastUpdatedTime unset; 0 would extrapolate to a
        # position decades in the future, so report it as "unknown".
        if ($updatedAt -lt 946684800000) { $updatedAt = 0 }

        $rate = 1.0
        try {
            $r = [double]$info.PlaybackRate
            if ($r -gt 0 -and $r -lt 10) { $rate = $r }
        } catch { }

        Out-Json ([ordered]@{
                ok              = $true
                session         = $true
                appId           = [string]$session.SourceAppUserModelId
                status          = [string]$info.PlaybackStatus
                title           = $title
                artist          = $artist
                album           = $album
                durationMs      = [math]::Round($duration)
                positionMs      = [math]::Round([double]$timeline.Position.TotalMilliseconds)
                positionUpdatedAt = $updatedAt
                rate            = $rate
                cover           = $script:coverHash
                coverExt        = $script:coverExt
            })
    } catch {
        # A dead WinRT manager (app restart, sleep/resume) must be re-created
        # on the next poll instead of failing forever.
        $script:manager = $null
        Out-Json ([ordered]@{ ok = $false; error = [string]$_.Exception.Message })
    }
}

Out-Json ([ordered]@{ ok = $true; ready = $true })

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $line = $line.Trim()
    if ($line.Length -eq 0) { continue }

    if ($line -eq 'exit') { break }
    elseif ($line -eq 'poll') { Invoke-Poll }
    elseif ($line -eq 'ping') { Out-Json ([ordered]@{ ok = $true; pong = $true }) }
    elseif ($line.StartsWith('cfg:')) {
        try {
            $cfg = $line.Substring(4) | ConvertFrom-Json
            if ($null -ne $cfg.prefer) {
                $script:prefer = @($cfg.prefer | ForEach-Object { [string]$_ })
            }
            if ($null -ne $cfg.fallback) {
                $script:fallback = [bool]$cfg.fallback
            }
        } catch {
            Out-Json ([ordered]@{ ok = $false; error = 'bad config' })
        }
    }
}

$stdout.Flush()
$stdout.Dispose()
