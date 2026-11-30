param(
  [Parameter(Mandatory)][int]$HelperProcessId,
  [int]$SenderBrowserProcessId
)
$ProgressPreference = 'SilentlyContinue'
$counter = '\GPU Engine(*)\Utilization Percentage'
while (Get-Process -Id $HelperProcessId -ErrorAction SilentlyContinue) {
  $engine = Get-Counter -Counter $counter -SampleInterval 1 -MaxSamples 1 -ErrorAction SilentlyContinue
  $at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $descendants = [Collections.Generic.Dictionary[int,string]]::new()
  $descendants.Add($HelperProcessId, 'helper')
  if ($SenderBrowserProcessId -gt 0) { $descendants.Add($SenderBrowserProcessId, 'sender-browser') }
  $processTree = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId -ErrorAction SilentlyContinue)
  do {
    $size = $descendants.Count
    foreach ($entry in $processTree) {
      $parent = [int]$entry.ParentProcessId
      $child = [int]$entry.ProcessId
      if ($descendants.ContainsKey($parent) -and -not $descendants.ContainsKey($child)) { $descendants.Add($child, $descendants[$parent]) }
    }
  } while ($descendants.Count -gt $size)
  $cpu = @(
    foreach ($entryId in $descendants.Keys) {
      $entry = Get-Process -Id $entryId -ErrorAction SilentlyContinue
      if ($entry) { [ordered]@{ id = $entryId; group = $descendants[$entryId]; exe = $entry.ProcessName; cpuMs = $entry.TotalProcessorTime.TotalMilliseconds } }
    }
  )
  $gpu = @(
    foreach ($sample in $engine.CounterSamples) {
      if ([double]::IsFinite($sample.CookedValue) -and $sample.InstanceName -match '^pid_(\d+)_luid_.*?_phys_(\d+)_eng_(\d+)_engtype_(.+)$') {
        $entryId = [int]$Matches[1]
        if ($descendants.ContainsKey($entryId)) {
          [ordered]@{ id = $entryId; group = $descendants[$entryId]; adapter = [int]$Matches[2]; index = [int]$Matches[3]; engine = $Matches[4]; percent = $sample.CookedValue }
        }
      }
    }
  )
  [ordered]@{ at = $at; logicalProcessors = [Environment]::ProcessorCount; cpu = $cpu; gpu = $gpu; gpuCountersAvailable = $null -ne $engine } |
    ConvertTo-Json -Compress -Depth 4
  if (-not $engine) { Start-Sleep -Milliseconds 750 }
}
