#requires -Version 7.0
param(
  [Parameter(Mandatory)][ValidateCount(1, 2147483647)][string[]]$NodeArguments,
  [string]$NodePath = 'node',
  [string]$OutputRoot = (Join-Path (Get-Location) ('build/diagnostics-' + (Get-Date -Format 'yyyyMMdd')))
)
$ErrorActionPreference = 'Stop'

# Run once. Supply no credentials in arguments; diagnostic reports retain the command line.
$root = [IO.Path]::GetFullPath($OutputRoot)
[void][IO.Directory]::CreateDirectory($root)
$directory = Join-Path $root ('node-' + (Get-Date -Format 'HHmmss.fff') + '-' + [guid]::NewGuid().ToString('N'))
[void](New-Item -ItemType Directory -Path $directory)
$startedAt = [DateTimeOffset]::UtcNow
$watch = [Diagnostics.Stopwatch]::StartNew()
$utf8 = [Text.UTF8Encoding]::new($false)
function Write-Record([string]$Name, $Value) {
  [IO.File]::WriteAllText((Join-Path $directory $Name), ($Value | ConvertTo-Json -Depth 8), $utf8)
}
Write-Record 'started.json' ([ordered]@{
  startedAt = $startedAt.ToString('o')
  parentPid = $PID
  nodePath = $NodePath
  nodeArguments = @($NodeArguments)
  workingDirectory = (Get-Location).Path
  automaticRetry = $false
})
Write-Output $directory

$process = $null
$stdout = $null
$stderr = $null
$childPid = $null
$code = $null
$status = 'start-failed'
$failure = $null
try {
  $stdout = [IO.File]::Create((Join-Path $directory 'stdout.log'))
  $stderr = [IO.File]::Create((Join-Path $directory 'stderr.log'))
  $executable = (Get-Command -Name $NodePath -CommandType Application -ErrorAction Stop).Source
  $process = [Diagnostics.Process]::new()
  $process.StartInfo.FileName = $executable
  $process.StartInfo.WorkingDirectory = (Get-Location).Path
  $process.StartInfo.UseShellExecute = $false
  $process.StartInfo.CreateNoWindow = $true
  $process.StartInfo.RedirectStandardInput = $true
  $process.StartInfo.RedirectStandardOutput = $true
  $process.StartInfo.RedirectStandardError = $true
  # Command-line options override NODE_OPTIONS; leave the caller's environment intact.
  foreach ($argument in @('--report-on-fatalerror', '--report-uncaught-exception',
      '--report-exclude-env', '--report-exclude-network', ('--report-directory=' + $directory)) + $NodeArguments) {
    $process.StartInfo.ArgumentList.Add($argument)
  }
  if (!$process.Start()) { throw 'Node did not start.' }
  $childPid = $process.Id
  $status = 'capture-failed'
  $process.StandardInput.Close()
  $outCopy = $process.StandardOutput.BaseStream.CopyToAsync($stdout)
  $errCopy = $process.StandardError.BaseStream.CopyToAsync($stderr)
  $process.WaitForExit()
  $code = $process.ExitCode
  [void]$outCopy.GetAwaiter().GetResult()
  [void]$errCopy.GetAwaiter().GetResult()
  $status = 'exited'
} catch {
  $failure = @{ type = $_.Exception.GetType().FullName; message = $_.Exception.Message }
} finally {
  if ($stdout) { $stdout.Dispose() }
  if ($stderr) { $stderr.Dispose() }
  if ($process) { $process.Dispose() }
  $watch.Stop()
  $unsigned = if ($null -eq $code) { $null } elseif ($code -lt 0) { [long]$code + 4294967296L } else { [long]$code }
  Write-Record 'exit.json' ([ordered]@{
    startedAt = $startedAt.ToString('o')
    endedAt = [DateTimeOffset]::UtcNow.ToString('o')
    elapsedMs = $watch.ElapsedMilliseconds
    status = $status
    childPid = $childPid
    exitCodeSigned = $code
    exitCodeUnsigned = $unsigned
    exitCodeHex = if ($null -eq $unsigned) { $null } else { '0x{0:X8}' -f $unsigned }
    error = $failure
    reportIsCrashDump = $false
    reportMayBeAbsentAfterNativeFailure = $true
  })
}
if ($status -ne 'exited') { exit 1 }
exit $code
