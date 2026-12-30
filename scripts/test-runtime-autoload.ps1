param(
  [Parameter(Mandatory=$true)][string]$Manifest,
  [switch]$ApplyOnce,
  [switch]$Watch,
  [switch]$Hosted,
  [switch]$ActivateClaude,
  [ValidateRange(10,1800)][int]$WatchSeconds=300,
  [string]$BuildDirectory,
  [int]$ParentProcessId,
  [string]$ParentExecutable,
  [datetime]$ParentStartedBefore,
  [string]$RegistryFile,
  [string]$RegistrySha256,
  [string]$PreferenceFile,
  [string]$PreferenceHash,
  [string]$StopFile,
  [string]$SetupProfileDirectory,
  [string]$SetupStateDirectory,
  [string]$SetupNodeExecutable,
  [string]$SetupCliPath,
  [ValidateRange(0,3155378975999999999)][long]$SkipClaudeStartedThrough=0
)
$ErrorActionPreference='Stop'
if ($ApplyOnce -and $Watch) { throw 'Choose ApplyOnce or Watch.' }
if ($Hosted -and (!$Watch -or !$ParentProcessId)) { throw 'Hosted mode requires an owner-bound watcher.' }
if ($ActivateClaude -and !($ApplyOnce -or $Watch)) { throw 'ActivateClaude requires ApplyOnce or Watch.' }
if ($SkipClaudeStartedThrough -and (!$Watch -or !$ParentProcessId)) { throw 'Preference changes require a parent-bound watcher.' }
if (($PreferenceFile -or $PreferenceHash) -and (!$Watch -or !$ParentProcessId -or !$PreferenceFile -or $PreferenceHash -notmatch '^(missing|[a-f0-9]{64})$')) { throw 'Invalid preference binding.' }
if (($SetupProfileDirectory -or $SetupStateDirectory -or $SetupNodeExecutable -or $SetupCliPath) -and (!$Watch -or !$SetupProfileDirectory -or !$SetupStateDirectory -or !$SetupNodeExecutable -or !$SetupCliPath)) { throw 'First-launch setup requires a complete CLI/profile binding and Watch.' }
if (($ParentProcessId -or $ParentExecutable -or $RegistryFile -or $RegistrySha256) -and (!$Watch -or !$ParentProcessId -or !$ParentExecutable -or !$RegistryFile -or $RegistrySha256 -notmatch '^[a-f0-9]{64}$' -or $ParentStartedBefore -eq [datetime]::MinValue)) { throw 'Parent-bound watch requires a complete owner and registry identity.' }
$repo=Split-Path -Parent $PSScriptRoot
$manifestPath=(Resolve-Path -LiteralPath $Manifest).Path
$bundle=Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($bundle.version -notin @(1,2) -or $bundle.locale -notin @('zh-Hans','zh-Hant') -or $bundle.payloadSha256 -notmatch '^[a-f0-9]{64}$' -or $bundle.successMarker -notmatch '^CLAUDE_ZH_APPLIED_[a-f0-9]{32}$') { throw 'Unsupported runtime bundle.' }
function Get-RuntimeHash([string]$File) {
  $stream=[IO.File]::OpenRead($File); $hasher=[Security.Cryptography.SHA256]::Create()
  try { return [BitConverter]::ToString($hasher.ComputeHash($stream)).Replace('-','').ToLowerInvariant() }
  finally { $stream.Dispose(); $hasher.Dispose() }
}
if ((Get-RuntimeHash $bundle.payload) -ne $bundle.payloadSha256) { throw 'Runtime payload hash mismatch.' }
if ($bundle.version -eq 2 -and ($bundle.catalogSha256 -notmatch '^[a-f0-9]{64}$' -or (Get-RuntimeHash $bundle.catalogFile) -ne $bundle.catalogSha256)) { throw 'Runtime catalog hash mismatch.' }
$parentStartedTicks=0
if ($ParentProcessId) {
  $parent=Get-Process -Id $ParentProcessId -ErrorAction Stop
  if (![string]::Equals([IO.Path]::GetFullPath($parent.Path),[IO.Path]::GetFullPath($ParentExecutable),[StringComparison]::OrdinalIgnoreCase) -or $parent.StartTime.ToUniversalTime() -gt $ParentStartedBefore.ToUniversalTime()) { throw 'Plugin host identity changed before watcher startup.' }
  $parentStartedTicks=$parent.StartTime.ToUniversalTime().Ticks
  if ((Get-Item -LiteralPath $RegistryFile).LastWriteTimeUtc -gt $parent.StartTime.ToUniversalTime()) { throw 'A retired plugin host cannot start a watcher for newer options.' }
}
function Test-Owner {
  if (!$ParentProcessId) { return $true }
  try {
    if ($PreferenceFile) {
      $hash=if (Test-Path -LiteralPath $PreferenceFile) { Get-RuntimeHash $PreferenceFile } else { 'missing' }
      if ($hash -ne $PreferenceHash) { return $false }
    }
    $parent=Get-Process -Id $ParentProcessId -ErrorAction Stop
    return $parent.StartTime.ToUniversalTime().Ticks -eq $parentStartedTicks -and [string]::Equals([IO.Path]::GetFullPath($parent.Path),[IO.Path]::GetFullPath($ParentExecutable),[StringComparison]::OrdinalIgnoreCase) -and (Get-RuntimeHash $RegistryFile) -eq $RegistrySha256
  } catch { return $false }
}
if (!(Test-Owner)) { exit 33 }
$mutex=$null
$owned=$false
try {
  if ($Watch) {
    $identity=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $sha=[Security.Cryptography.SHA256]::Create()
    try { $name=[BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($identity+'|'+$bundle.sourceExecutable.ToLowerInvariant()))).Replace('-','') }
    finally { $sha.Dispose() }
    $mutex=[Threading.Mutex]::new($false,('Local\Claude3pZhRuntime-'+$name))
    $lockDeadline=(Get-Date).AddSeconds(6)
    do {
      try { $owned=$mutex.WaitOne(100) } catch [Threading.AbandonedMutexException] { $owned=$true }
    } while (!$owned -and $ParentProcessId -and (Test-Owner) -and (Get-Date) -lt $lockDeadline)
    if (!(Test-Owner)) { exit 33 }
    if (!$owned) {
      [Console]::Error.WriteLine('A runtime localization watcher already owns this application.')
      exit 32
    }
  }
  if (!$BuildDirectory) { $BuildDirectory=Join-Path $repo '.handoff/runtime-console-bridge' }
  [void][IO.Directory]::CreateDirectory($BuildDirectory)
  $buildRun=Join-Path $BuildDirectory ([guid]::NewGuid().ToString('N'))
  [void][IO.Directory]::CreateDirectory($buildRun)
  $source=Join-Path $buildRun 'RuntimeConsoleBridge.cs'
  [IO.File]::WriteAllBytes($source,[IO.File]::ReadAllBytes((Join-Path $repo 'integrations/windows-runtime/RuntimeConsoleBridge.cs')))
  $compiler=Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
  $gac=Join-Path $env:WINDIR 'Microsoft.NET/assembly/GAC_MSIL'
  $references=@('UIAutomationClient','UIAutomationTypes','WindowsBase') | ForEach-Object {
    $found=@([IO.Directory]::GetFiles((Join-Path $gac $_),($_.ToString()+'.dll'),[IO.SearchOption]::AllDirectories))
    if ($found.Count -ne 1) { throw 'Windows UI Automation reference is missing or ambiguous.' }
    '/reference:'+$found[0]
  }
  $native=Join-Path $buildRun 'RuntimeConsoleBridge.exe'
  $supervisor=Join-Path $repo 'integrations/windows-runtime/RuntimeWatcher.cs'
  & $compiler /nologo /target:exe /platform:x64 /codepage:65001 /reference:System.Web.Extensions.dll ('/out:'+$native) @references $source $supervisor
  if ($LASTEXITCODE -ne 0) { throw 'Runtime console adapter compilation failed.' }
  $selfTest=(& $native --self-test $PID | ConvertFrom-Json)
  if ($LASTEXITCODE -ne 0 -or $selfTest.state -ne 'SelfTestPassed') { throw 'Runtime adapter self-test failed.' }
  $report=@{ startedAt=(Get-Date).ToString('o'); compiled=$true; adapterSourceSha256=(Get-RuntimeHash $source); selfTest=$selfTest; mode='BuildOnly'; events=@(); stopFile=$(if ($StopFile) {[IO.Path]::GetFullPath($StopFile)} else {Join-Path $buildRun 'stop'}); parentBound=[bool]$ParentProcessId }
  $reportFile=Join-Path $buildRun 'result.json'
  function Save-Report { $report | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $reportFile -Encoding UTF8 }
  function Clear-SetupNotice {
    if ($script:setupIcon -and (Get-Date) -ge $script:setupNoticeUntil) { $script:setupIcon.Dispose(); $script:setupIcon=$null }
  }
  function Show-SetupNotice([bool]$Ready) {
    try {
      Add-Type -AssemblyName System.Windows.Forms
      Add-Type -AssemblyName System.Drawing
      if ($script:setupIcon) { $script:setupIcon.Dispose() }
      $script:setupIcon=New-Object System.Windows.Forms.NotifyIcon
      $script:setupIcon.Icon=[System.Drawing.SystemIcons]::Information
      $script:setupIcon.BalloonTipTitle=('"Claude \u4e2d\u6587"' | ConvertFrom-Json)
      $script:setupIcon.Text=$script:setupIcon.BalloonTipTitle
      $script:setupIcon.BalloonTipText=if ($Ready) { ('"\u4e2d\u6587\u5df2\u51c6\u5907\u597d\uff0c\u4ece\u539f\u6765\u7684\u5165\u53e3\u6253\u5f00 Claude \u5373\u53ef\u3002"' | ConvertFrom-Json) } else { ('"\u8bf7\u901a\u8fc7 Claude \u7684\u201c\u6587\u4ef6 \u2192 \u9000\u51fa\u201d\u6b63\u5e38\u9000\u51fa\uff0c\u7b49\u5f85\u4e2d\u6587\u51c6\u5907\u5b8c\u6210\u3002"' | ConvertFrom-Json) }
      $script:setupIcon.Visible=$true
      $script:setupIcon.ShowBalloonTip(6000)
      $script:setupNoticeUntil=(Get-Date).AddSeconds(8)
    } catch { # Notifications are optional; never change Windows notification settings.
      if ($script:setupIcon) { $script:setupIcon.Dispose(); $script:setupIcon=$null }
    }
  }
  $setupReady=$true
  if ($ApplyOnce) {
    $report.mode='ApplyOnce'
  } elseif ($Watch) {
    $report.mode='Watch'
    if ($SetupProfileDirectory) {
      $setupDeadline=if ($ParentProcessId) {[datetime]::MaxValue} else {(Get-Date).AddSeconds($WatchSeconds)}
      $ownerFile=Join-Path $buildRun 'setup-owner.json'
      if ($ParentProcessId) {
        @{pid=$ParentProcessId;startedTicks=$parentStartedTicks.ToString();executable=$ParentExecutable;registryFile=$RegistryFile;registrySha256=$RegistrySha256;stopFile=$report.stopFile} | ConvertTo-Json | Set-Content -LiteralPath $ownerFile -Encoding UTF8
      }
      $setupStatus=& $SetupNodeExecutable $SetupCliPath runtime-setup-status --profile-dir $SetupProfileDirectory
      if ($LASTEXITCODE -ne 0) { throw 'Cannot read original runtime setup status.' }
      $setup=$setupStatus | ConvertFrom-Json
      $announced=$false
      while ($setup.state -ne 'RuntimeSetupReady' -and (Get-Date) -lt $setupDeadline) {
        Clear-SetupNotice
        if (!(Test-Owner) -or (Test-Path -LiteralPath $report.stopFile)) { break }
        if (@(Get-Process -Name Claude -ErrorAction SilentlyContinue).Count -ne 0) {
          if (!$announced) {
            $report.setup=@{state='WaitingForNormalExit';changed=$false}; Save-Report
            Write-Output ($report.setup | ConvertTo-Json -Compress); $announced=$true
            Show-SetupNotice $false
          }
          Start-Sleep -Seconds 1; continue
        }
        # Require two stopped observations; never close a window or alter data
        # while the original process or any Claude helper is still alive.
        Start-Sleep -Seconds 1
        if (@(Get-Process -Name Claude -ErrorAction SilentlyContinue).Count -ne 0) { continue }
        if (!(Test-Owner) -or (Test-Path -LiteralPath $report.stopFile)) { break }
        $setupArgs=@($SetupCliPath,'runtime-setup','--profile-dir',$SetupProfileDirectory,'--state-dir',$SetupStateDirectory)
        if ($ParentProcessId) { $setupArgs+=@('--runtime-owner',$ownerFile) }
        $setupOutput=& $SetupNodeExecutable @setupArgs
        if ($LASTEXITCODE -ne 0) { throw 'First-launch setup failed; original application was not launched.' }
        $setup=$setupOutput | ConvertFrom-Json
      }
      if ($setup.state -eq 'RuntimeSetupReady') {
        if ($setup.changed -eq $true) { Show-SetupNotice $true }
        $report.setup=$setup; Save-Report
        Write-Output ($setup | ConvertTo-Json -Compress)
      }
      $setupReady=$setup.state -eq 'RuntimeSetupReady'
    }
    if ($SkipClaudeStartedThrough -gt 0) { $report.skipClaudeStartedThrough=$SkipClaudeStartedThrough.ToString() }
  }
  if (($Watch -or $ApplyOnce) -and $setupReady -and (Test-Owner)) {
    $adapter=@($bundle.sourceExecutable,$bundle.payload,$bundle.payloadSha256,$bundle.successMarker,'25000')
    if ($bundle.version -eq 2) { $adapter+=@($bundle.catalogFile,$bundle.catalogSha256) }
    $settings=@{
      adapter=$adapter; watch=[bool]$Watch; activate=[bool]$ActivateClaude; seconds=$WatchSeconds
      mutex=('Local\Claude3pZhRuntime-'+$name); skipThrough=$SkipClaudeStartedThrough
      parentId=$ParentProcessId; parentTicks=$parentStartedTicks; parentExe=$ParentExecutable
      registry=$RegistryFile; registryHash=$RegistrySha256; preference=$PreferenceFile; preferenceHash=$PreferenceHash
    } | ConvertTo-Json -Compress
    $encoded=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($settings))
    Save-Report
    if ($owned) { $mutex.ReleaseMutex(); $owned=$false }
    if ($Hosted) {
      # The host starts the compiled supervisor directly, so PowerShell can exit.
      Write-Output (@{state='WatchPrepared';build=[IO.Path]::GetFileName($buildRun);settings=$encoded} | ConvertTo-Json -Compress)
      while ($script:setupIcon -and (Test-Owner)) { Start-Sleep -Milliseconds 500; Clear-SetupNotice }
      return
    }
    & $native --supervise $encoded
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  } else {
    $report.finishedAt=(Get-Date).ToString('o')
    Save-Report
  }
  @{report=$reportFile;native=$native;mode=$report.mode;selfTestPassed=$true;uiAttempted=($ApplyOnce -or $Watch)} | ConvertTo-Json -Compress
} finally {
  if ($script:setupIcon) { $script:setupIcon.Dispose() }
  if ($owned) { $mutex.ReleaseMutex() }
  if ($mutex) { $mutex.Dispose() }
}
