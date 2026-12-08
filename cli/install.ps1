# Install the `share` CLI on Windows: irm <app>/install.ps1 | iex
#
# Downloads share-windows-x64.exe from the GitHub release, checks it against
# SHA256SUMS and puts it in $env:SHARE_INSTALL_DIR (default
# %LOCALAPPDATA%\Programs\share) as share.exe, then adds that directory to
# the user PATH. The worker replaces __APP_URL__ with its own app origin.
#
# Overrides: SHARE_VERSION (release tag, e.g. cli-v0.1.0; default latest),
# SHARE_RELEASE_URL (directory that holds the binaries).
#
# The script runs in the caller's session (iex): it throws on errors, never
# calls exit, and keeps its variables inside the script block.

& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $AppUrl = '__APP_URL__'
  $Repo = 'https://github.com/metabase/shares/releases'
  $Dir = if ($env:SHARE_INSTALL_DIR) { $env:SHARE_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'Programs\share' }
  if ($env:SHARE_RELEASE_URL) { $Base = $env:SHARE_RELEASE_URL.TrimEnd('/') }
  elseif ($env:SHARE_VERSION) { $Base = "$Repo/download/$($env:SHARE_VERSION)" }
  else { $Base = "$Repo/latest/download" }
  $Name = 'share-windows-x64.exe'

  $Tmp = Join-Path ([IO.Path]::GetTempPath()) ("share-install-" + [Guid]::NewGuid())
  New-Item -ItemType Directory -Path $Tmp | Out-Null
  try {
    Write-Host "downloading $Base/$Name"
    try {
      Invoke-WebRequest -UseBasicParsing -Uri "$Base/$Name" -OutFile (Join-Path $Tmp $Name)
      Invoke-WebRequest -UseBasicParsing -Uri "$Base/SHA256SUMS" -OutFile (Join-Path $Tmp 'SHA256SUMS')
    } catch { throw "share install: download failed: $($_.Exception.Message)" }

    $Want = $null
    foreach ($Line in Get-Content (Join-Path $Tmp 'SHA256SUMS')) {
      $Parts = $Line.Trim() -split '\s+'
      if ($Parts.Count -ge 2 -and ($Parts[1] -eq $Name -or $Parts[1] -eq "*$Name")) { $Want = $Parts[0] }
    }
    if (-not $Want) { throw "share install: $Name is not in SHA256SUMS" }
    $Got = (Get-FileHash -Algorithm SHA256 (Join-Path $Tmp $Name)).Hash
    if ($Got -ne $Want) { throw "share install: checksum mismatch for $Name (got $Got, want $Want)" }

    New-Item -ItemType Directory -Force -Path $Dir | Out-Null
    $Exe = Join-Path $Dir 'share.exe'
    # A running share.exe can be renamed but not overwritten: move it aside
    # first, as `share update` does.
    Get-ChildItem -Force -Path $Dir -Filter '.share.exe.old-*' -ErrorAction SilentlyContinue |
      ForEach-Object { Remove-Item -Force $_.FullName -ErrorAction SilentlyContinue }
    if (Test-Path $Exe) { Move-Item -Force $Exe (Join-Path $Dir ".share.exe.old-$PID") }
    Move-Item (Join-Path $Tmp $Name) $Exe
    Remove-Item -Force (Join-Path $Dir ".share.exe.old-$PID") -ErrorAction SilentlyContinue
    Write-Host "installed $(& $Exe --version) to $Exe"
  } finally {
    Remove-Item -Recurse -Force $Tmp -ErrorAction SilentlyContinue
  }

  $UserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $Entries = @($UserPath -split ';' | Where-Object { $_ })
  if ($Entries -notcontains $Dir) {
    [Environment]::SetEnvironmentVariable('Path', (($Entries + $Dir) -join ';'), 'User')
    $env:Path = "$env:Path;$Dir"
    Write-Host "added $Dir to your user PATH (new terminals see it)"
  }
  $Found = (Get-Command share -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
  if ($Found -and $Found -ne $Exe) { Write-Host "note: $Found comes first on PATH; remove it or put $Dir first" }

  if ($AppUrl -eq 'https://app.shares.metabase.fyi' -or $AppUrl -eq ('__APP' + '_URL__')) {
    Write-Host 'next: share login'
  } else {
    Write-Host "next: share login $AppUrl"
  }
}
