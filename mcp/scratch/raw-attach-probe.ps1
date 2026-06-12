param(
  [string]$RemoteHost = "100.106.47.83",
  [int]$Port = 5410,
  [int]$WaitSeconds = 6
)

$ErrorActionPreference = "Stop"

$client = New-Object System.Net.Sockets.TcpClient
$client.NoDelay = $true
$client.ReceiveTimeout = 1000
$client.SendTimeout = 1000
$client.Connect($RemoteHost, $Port)
$stream = $client.GetStream()

function Read-AllAvailable {
  param([int]$DurationMs = 600)
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $sb = New-Object System.Text.StringBuilder
  $buf = New-Object byte[] 4096
  while ($sw.ElapsedMilliseconds -lt $DurationMs) {
    if ($stream.DataAvailable) {
      $n = $stream.Read($buf, 0, $buf.Length)
      if ($n -gt 0) {
        $hex = ($buf[0..($n-1)] | ForEach-Object { '{0:X2}' -f $_ }) -join ' '
        $printable = -join ($buf[0..($n-1)] | ForEach-Object { if ($_ -ge 32 -and $_ -lt 127) { [char]$_ } else { '.' } })
        [void]$sb.AppendLine("    [recv $n B] hex=$hex")
        [void]$sb.AppendLine("            txt=$printable")
      }
    } else {
      Start-Sleep -Milliseconds 50
    }
  }
  return $sb.ToString()
}

function Write-Bytes {
  param([byte[]]$Bytes, [string]$Label)
  $hex = ($Bytes | ForEach-Object { '{0:X2}' -f $_ }) -join ' '
  Write-Host "  >> SEND $Label : $hex"
  $stream.Write($Bytes, 0, $Bytes.Length)
  $stream.Flush()
}

function Reply-IAC {
  param([byte[]]$Buf, [int]$Length)
  $i = 0
  while ($i -lt $Length) {
    if ($Buf[$i] -ne 0xFF) { $i++; continue }
    if ($i + 2 -ge $Length) { break }
    $cmd = $Buf[$i+1]
    $opt = $Buf[$i+2]
    if ($cmd -eq 0xFD) {
      Write-Bytes -Bytes ([byte[]](0xFF, 0xFC, $opt)) -Label "WONT $opt"
    } elseif ($cmd -eq 0xFB) {
      Write-Bytes -Bytes ([byte[]](0xFF, 0xFE, $opt)) -Label "DONT $opt"
    }
    $i += 3
  }
}

Write-Host "=== Probe 1: read welcome menu (no attach yet) ==="
Start-Sleep -Milliseconds 500
$buf1 = New-Object byte[] 8192
$n1 = 0
$sw = [System.Diagnostics.Stopwatch]::StartNew()
while ($sw.ElapsedMilliseconds -lt 1500) {
  if ($stream.DataAvailable) {
    $r = $stream.Read($buf1, $n1, $buf1.Length - $n1)
    if ($r -gt 0) { $n1 += $r }
  } else { Start-Sleep -Milliseconds 50 }
}
Write-Host "  recv $n1 bytes during welcome"
$hex1 = ($buf1[0..([Math]::Max(0,[Math]::Min(199, $n1-1)))] | ForEach-Object { '{0:X2}' -f $_ }) -join ' '
Write-Host "  first 200B hex: $hex1"
Reply-IAC -Buf $buf1 -Length $n1

Write-Host ""
Write-Host "=== Probe 2: send '1\n' (no \r) ==="
Write-Bytes -Bytes ([byte[]](0x31, 0x0A)) -Label "1 LF"
Write-Host (Read-AllAvailable -DurationMs ($WaitSeconds * 1000))

Write-Host ""
Write-Host "=== Probe 3: send '2\r' (CR only) ==="
Write-Bytes -Bytes ([byte[]](0x32, 0x0D)) -Label "2 CR"
Write-Host (Read-AllAvailable -DurationMs ($WaitSeconds * 1000))

$client.Close()
Write-Host "=== done ==="
