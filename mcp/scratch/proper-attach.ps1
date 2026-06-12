param(
  [string]$RemoteHost = "100.106.47.83",
  [int]$Port = 5410,
  [int]$CpuIndex = 1
)

$ErrorActionPreference = "Stop"

$IAC=0xFF; $DONT=0xFE; $DO=0xFD; $WONT=0xFC; $WILL=0xFB; $SB=0xFA; $SE=0xF0
$OPT_ECHO=0x01; $OPT_SGA=0x03; $OPT_TTYPE=0x18; $OPT_NAWS=0x1F; $OPT_BINARY=0x00

# Q-method state: opt -> last reply we sent. Don't repeat the same reply.
$script:replied = @{}

$client = New-Object System.Net.Sockets.TcpClient
$client.NoDelay = $true
$client.Connect($RemoteHost, $Port)
$stream = $client.GetStream()

function Send-Bytes([byte[]]$b) { $stream.Write($b,0,$b.Length); $stream.Flush() }

function Send-NAWS([int]$cols=80, [int]$rows=24) {
  $wHi = [byte](($cols -shr 8) -band 0xFF)
  $wLo = [byte]($cols -band 0xFF)
  $hHi = [byte](($rows -shr 8) -band 0xFF)
  $hLo = [byte]($rows -band 0xFF)
  $b = @($IAC,$SB,$OPT_NAWS,$wHi,$wLo,$hHi,$hLo,$IAC,$SE)
  Send-Bytes ([byte[]]$b)
}
function Send-TTypeIs([string]$tt="XTERM") {
  $body = [System.Text.Encoding]::ASCII.GetBytes($tt)
  $b = @($IAC,$SB,$OPT_TTYPE,0x00) + $body + @($IAC,$SE)
  Send-Bytes ([byte[]]$b)
}

function Reply-Once([byte]$opt, [byte]$cmd, [byte[]]$reply) {
  $key = "$opt|$cmd"
  if ($script:replied.ContainsKey($key)) { return }
  $script:replied[$key] = $true
  Send-Bytes $reply
  if ($opt -eq $OPT_NAWS -and $cmd -eq $WILL) { Send-NAWS }
}

function Pump([int]$DurationMs=800) {
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $textBuilder = New-Object System.Text.StringBuilder
  $iacLog = New-Object System.Text.StringBuilder
  $buf = New-Object byte[] 8192
  while ($sw.ElapsedMilliseconds -lt $DurationMs) {
    if ($stream.DataAvailable) {
      $n = $stream.Read($buf, 0, $buf.Length)
      $i = 0
      while ($i -lt $n) {
        $b = $buf[$i]
        if ($b -ne $IAC) {
          if ($b -eq 0x0D -or $b -eq 0x0A -or ($b -ge 0x20 -and $b -lt 0x7F)) {
            [void]$textBuilder.Append([char]$b)
          }
          $i++
          continue
        }
        if ($i+1 -ge $n) { $i++; continue }
        $cmd = $buf[$i+1]
        if ($cmd -eq $IAC) { [void]$textBuilder.Append([char]0xFF); $i+=2; continue }
        if ($cmd -eq 0xF1) { $i+=2; continue }
        if ($cmd -eq $DO -or $cmd -eq $DONT -or $cmd -eq $WILL -or $cmd -eq $WONT) {
          if ($i+2 -ge $n) { break }
          $opt = $buf[$i+2]
          [void]$iacLog.AppendLine(("    << IAC {0:X2} {1:X2}" -f $cmd, $opt))
          switch ($opt) {
            $OPT_NAWS {
              if ($cmd -eq $DO) { Reply-Once $opt $cmd ([byte[]]@($IAC,$WILL,$OPT_NAWS)) }
              elseif ($cmd -eq $WILL) { Reply-Once $opt $cmd ([byte[]]@($IAC,$DO,$OPT_NAWS)) }
            }
            $OPT_TTYPE {
              if ($cmd -eq $DO) { Reply-Once $opt $cmd ([byte[]]@($IAC,$WILL,$OPT_TTYPE)) }
            }
            $OPT_ECHO {
              if ($cmd -eq $WILL) { Reply-Once $opt $cmd ([byte[]]@($IAC,$DO,$OPT_ECHO)) }
              elseif ($cmd -eq $DO) { Reply-Once $opt $cmd ([byte[]]@($IAC,$WONT,$OPT_ECHO)) }
            }
            $OPT_SGA {
              if ($cmd -eq $WILL) { Reply-Once $opt $cmd ([byte[]]@($IAC,$DO,$OPT_SGA)) }
              elseif ($cmd -eq $DO) { Reply-Once $opt $cmd ([byte[]]@($IAC,$WILL,$OPT_SGA)) }
            }
            $OPT_BINARY {
              if ($cmd -eq $WILL) { Reply-Once $opt $cmd ([byte[]]@($IAC,$DO,$OPT_BINARY)) }
              elseif ($cmd -eq $DO) { Reply-Once $opt $cmd ([byte[]]@($IAC,$WILL,$OPT_BINARY)) }
            }
            default {
              if ($cmd -eq $WILL) { Reply-Once $opt $cmd ([byte[]]@($IAC,$DONT,$opt)) }
              elseif ($cmd -eq $DO) { Reply-Once $opt $cmd ([byte[]]@($IAC,$WONT,$opt)) }
            }
          }
          $i += 3
          continue
        }
        if ($cmd -eq $SB) {
          $j = $i + 2
          $end = -1
          while ($j -lt $n - 1) {
            if ($buf[$j] -eq $IAC -and $buf[$j+1] -eq $SE) { $end = $j; break }
            $j++
          }
          if ($end -lt 0) { break }
          $sub = $buf[$i+2]
          if ($sub -eq $OPT_TTYPE -and ($end - ($i+3) -ge 1) -and $buf[$i+3] -eq 0x01) {
            [void]$iacLog.AppendLine("    << SB TTYPE SEND -> reply XTERM")
            Send-TTypeIs "XTERM"
          }
          $i = $end + 2
          continue
        }
        $i += 2
      }
    } else { Start-Sleep -Milliseconds 30 }
  }
  Write-Host $iacLog.ToString() -NoNewline
  return $textBuilder.ToString()
}

Write-Host "=== Step 1: connect + IAC handshake ==="
$welcome = Pump -DurationMs 1500
Write-Host "--- welcome screen (printable text) ---"
Write-Host $welcome
Write-Host "--- end welcome ---"

Write-Host ""
Write-Host "=== Step 2: send '$CpuIndex' + CR ONLY to attach ==="
$attachBytes = @([byte]([char]"$CpuIndex"[0]), [byte]0x0D)
Send-Bytes ([byte[]]$attachBytes)
$attached = Pump -DurationMs 10000
Write-Host "--- attach response ---"
Write-Host $attached
Write-Host "--- end attach ---"

Write-Host ""
Write-Host "=== Step 3: ask SHIP:BODY:NAME ==="
$expr = "PRINT `"BODY=`" + SHIP:BODY:NAME + `" SIT=`" + SHIP:STATUS + `" ALT=`" + ROUND(SHIP:ALTITUDE,0) + `"m`"."
$bytes = [System.Text.Encoding]::ASCII.GetBytes($expr) + @([byte]0x0D)
Send-Bytes ([byte[]]$bytes)
$resp = Pump -DurationMs 3500
Write-Host "--- print response ---"
Write-Host $resp
Write-Host "--- end print ---"

Write-Host ""
Write-Host "=== Step 4: detach (Ctrl-D) ==="
Send-Bytes ([byte[]]@(0x04))
Pump -DurationMs 800 | Out-Null

$client.Close()
Write-Host "=== done ==="
