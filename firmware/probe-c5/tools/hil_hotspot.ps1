# Run from Windows PowerShell 5.1. Only start a temporary session when the hotspot is off.
param(
    [Parameter(Mandatory)][string[]]$Station,
    [Parameter(Mandatory)][string]$Image,
    [Parameter(Mandatory)][string]$OutputPrefix,
    [ValidateSet('Auto','TwoPointFourGigahertz','FiveGigahertz')][string]$Band = 'Auto',
    [ValidateSet('paced','mixed','reverse','fast','isolation','soak1v3','soak2v2','directions')][string[]]$Load = @('paced','mixed','reverse','fast'),
    [string]$Python = 'python'
)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$network=[Windows.Networking.Connectivity.NetworkInformation,Windows.Networking.Connectivity,ContentType=WindowsRuntime]
$manager=[Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager,Windows.Networking.NetworkOperators,ContentType=WindowsRuntime]
$profile=$network::GetInternetConnectionProfile()
$tm=$manager::CreateFromConnectionProfile($profile)
$session=[Windows.Networking.NetworkOperators.NetworkOperatorTetheringSessionAccessPointConfiguration,Windows.Networking.NetworkOperators,ContentType=WindowsRuntime]
$resultType=[Windows.Networking.NetworkOperators.NetworkOperatorTetheringOperationResult,Windows.Networking.NetworkOperators,ContentType=WindowsRuntime]
$asTask=[System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name.StartsWith('IAsyncOperation')
} | Select-Object -First 1
function Wait-TetheringResult($operation) {
    $task=$asTask.MakeGenericMethod($resultType).Invoke($null,@($operation))
    $result=$task.GetAwaiter().GetResult()
    if ([string]$result.Status -ne 'Success') { throw "Hotspot operation failed ($($result.Status))" }
}
function Get-UplinkState {
    $current=$network::GetInternetConnectionProfile()
    $adapter=Get-NetAdapter -Physical | Where-Object { [guid]$_.InterfaceGuid -eq $current.NetworkAdapter.NetworkAdapterId }
    if (!$current.IsWlanConnectionProfile -or !$adapter -or [string]$current.GetNetworkConnectivityLevel() -ne 'InternetAccess') {
        throw 'Physical WLAN uplink unavailable'
    }
    $ip=Get-NetIPAddress -InterfaceIndex $adapter.ifIndex -AddressFamily IPv4
    $route=Get-NetRoute -InterfaceIndex $adapter.ifIndex -DestinationPrefix '0.0.0.0/0'
    if (!$ip -or !$route) { throw 'Missing uplink address or route' }
    return @($adapter.InterfaceGuid,$current.ProfileName,$ip.IPAddress,$route.NextHop) -join '|'
}
if ($Station.Count -ne 3 -or !(Test-Path -LiteralPath $Image -PathType Leaf)) { throw 'Expected three C5s and a test image' }
foreach ($mode in $Load) {
    if (Test-Path -LiteralPath "$OutputPrefix-$mode.jsonl") { throw 'Output already exists' }
}
if ([string]$tm.TetheringOperationalState -ne 'Off' -or $tm.ClientCount -ne 0) { throw 'Hotspot in use' }
$before=Get-UplinkState
$original=$tm.GetCurrentAccessPointConfiguration()
$cfg=$session::new()
$cfg.Band=$Band
$cfg.AuthenticationKind='Wpa2'
$cfg.Ssid='C5-'+[Guid]::NewGuid().ToString('N').Substring(0,12)
$bytes=New-Object byte[] 18
$rng=[Security.Cryptography.RandomNumberGenerator]::Create()
$rng.GetBytes($bytes)
$rng.Dispose()
$cfg.Passphrase=[Convert]::ToBase64String($bytes)
$started=$false
try {
    Wait-TetheringResult ($tm.StartTetheringAsync($cfg))
    $started=$true
    $attempts=25
    for ($i=0; $i -lt $attempts; $i++) {
        $ap=@(Get-NetAdapter -IncludeHidden | Where-Object { $_.InterfaceDescription -like 'Microsoft Wi-Fi Direct Virtual Adapter*' -and $_.Status -eq 'Up' })
        if ($ap.Count -eq 1) {
            $address=@(Get-NetIPAddress -AddressFamily IPv4 -InterfaceIndex $ap[0].ifIndex -ErrorAction SilentlyContinue | Where-Object {
                $_.AddressState -eq 'Preferred' -and $_.IPAddress -notlike '169.254.*'
            })
            if ($address.Count -eq 1) { break }
        }
        Start-Sleep -Milliseconds 400
    }
    if ($i -eq $attempts) { throw 'No unique hotspot adapter and IPv4 address' }
    $info=@{ wifi=@{ssid=$cfg.Ssid; password=$cfg.Passphrase}; bssid=$ap[0].MacAddress.ToLower().Replace('-',':');
             interface="$($address[0].IPAddress)/$($address[0].PrefixLength)" } | ConvertTo-Json -Compress
    $ports=foreach ($sta in $Station) { '--sta'; $sta }
    foreach ($mode in $Load) {
        if ((Get-UplinkState) -ne $before -or [string]$tm.TetheringOperationalState -ne 'On') { throw 'Network changed' }
        Write-Output "Starting $mode, temporary AP $Band. Uplink unchanged."
        $info | & $Python -B -u "$PSScriptRoot/hil_lan.py" @ports --image $Image --hotspot-stdin --load $mode --output "$OutputPrefix-$mode.jsonl"
        if ($LASTEXITCODE -ne 0) { throw "Failed $mode bench" }
    }
} finally {
    if ($started -and [string]$tm.TetheringOperationalState -ne 'Off') { Wait-TetheringResult ($tm.StopTetheringAsync()) }
    $after=$tm.GetCurrentAccessPointConfiguration()
    if ([string]$tm.TetheringOperationalState -ne 'Off' -or $after.Ssid -cne $original.Ssid -or
        $after.Band -ne $original.Band -or $after.AuthenticationKind -ne $original.AuthenticationKind) { throw 'Check hotspot restoration' }
    if ((Get-UplinkState) -ne $before) { throw 'Check uplink restoration' }
    Write-Output 'RESTORED hotspot Off, saved SSID, band and authentication unchanged, WLAN address and route unchanged.'
}
