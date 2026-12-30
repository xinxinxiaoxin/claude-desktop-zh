param([string]$Bridge,[switch]$ExistingProcess,[switch]$Timeouts,[switch]$PreviouslyApplied)
$ErrorActionPreference='Stop'
[void][Reflection.Assembly]::LoadFrom($Bridge)
$tracker=[WindowTracker]::new()
$events=[Collections.Generic.List[string]]::new()
$cutoff=if ($ExistingProcess) { 100 } else { 0 }
for ($round=0; $round -lt 8; $round++) {
  $ticks=if ($round -lt 6) { 100 } else { 101 }
  $handles=if ($round -in @(0,1,4)) { 101 } else { 101,202 }
  $tracker.Observe(42,$ticks,0,$cutoff,[long[]]$handles)
  foreach ($window in $handles) {
    $applied=$PreviouslyApplied -and $window -eq 101 -and $round -lt 6
    if (!$tracker.Pending($window,$applied)) { continue }
    $kind=if ($window -eq 101) { 'main' } else { 'setup' }
    if (!$tracker.Eligible($window,$kind)) { continue }
    $state=switch ($round) { 0 {'FocusChanged'} 2 {'FocusChangedBeforeExecute'} default {'Applied'} }
    $submitted=$state -eq 'Applied'
    if ($Timeouts -and $round -lt 3) {
      $state='AdapterTimeout'; $submitted=$window -eq 202
    }
    $events.Add(('{0}/{1}/{2}/{3}' -f $round,$window,$kind,$state))
    [void]$tracker.Complete($window,$state,$submitted)
  }
}
ConvertTo-Json -InputObject $events -Compress
