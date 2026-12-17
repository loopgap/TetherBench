if ($MyInvocation.InvocationName -ne '.') {
    throw 'Dot-source this script to activate workspace toolchains in the current PowerShell session.'
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$toolchainRoot = Join-Path $repoRoot 'build\toolchains'
$npmRoot = Join-Path $toolchainRoot 'npm-12.2.3'
$nodeRoot = Join-Path $toolchainRoot 'node-v26.15.0-win-x64'
$goRoot = Join-Path $toolchainRoot 'go'
$pythonRoot = Join-Path $toolchainRoot 'python-3.15.3'
$rustRoot = Join-Path $toolchainRoot 'rustup-home-1.100.1\toolchains\1.100.1-x86_64-pc-windows-msvc\bin'

$versionChecks = @(
    @{ Path = Join-Path $nodeRoot 'node.exe'; Arguments = @('--version'); Pattern = '^v26\.15\.0$'; Name = 'Node.js' },
    @{ Path = Join-Path $nodeRoot 'node.exe'; Arguments = @((Join-Path $npmRoot 'node_modules\npm\bin\npm-cli.js'), '--version'); Pattern = '^12\.2\.3$'; Name = 'npm' },
    @{ Path = Join-Path $goRoot 'bin\go.exe'; Arguments = @('version'); Pattern = '^go version go1\.27\.5(?:\s|$)'; Name = 'Go' },
    @{ Path = Join-Path $pythonRoot 'python.exe'; Arguments = @('--version'); Pattern = '^Python 3\.15\.3$'; Name = 'Python' },
    @{ Path = Join-Path $rustRoot 'rustc.exe'; Arguments = @('--version'); Pattern = '^rustc 1\.100\.1(?:\s|$)'; Name = 'rustc' },
    @{ Path = Join-Path $rustRoot 'cargo.exe'; Arguments = @('--version'); Pattern = '^cargo 1\.100\.1(?:\s|$)'; Name = 'Cargo' }
)

foreach ($check in $versionChecks) {
    if (-not (Test-Path -LiteralPath $check.Path -PathType Leaf)) {
        throw "$($check.Name) is missing from the workspace toolchain directory: $($check.Path)"
    }

    $arguments = $check.Arguments
    $reportedVersion = @(& $check.Path @arguments 2>&1) -join ' '
    if ($LASTEXITCODE -ne 0 -or $reportedVersion -notmatch $check.Pattern) {
        throw "$($check.Name) version check failed. Expected $($check.Pattern), received '$reportedVersion'."
    }
}

$cargoHome = Join-Path $toolchainRoot 'cargo-home-1.100.1'
$rustupHome = Join-Path $toolchainRoot 'rustup-home-1.100.1'
foreach ($path in @($cargoHome, $rustupHome)) {
    if (-not (Test-Path -LiteralPath $path -PathType Container)) {
        throw "Rust toolchain storage is missing from the workspace: $path"
    }
}

$env:GOROOT = $goRoot
$env:GOCACHE = Join-Path $repoRoot 'build\go-cache'
$env:GOMODCACHE = Join-Path $repoRoot 'build\go-mod-cache'
$env:GOTOOLCHAIN = 'local'
$env:CARGO_HOME = $cargoHome
$env:RUSTUP_HOME = $rustupHome
$env:CARGO_TARGET_DIR = Join-Path $repoRoot 'build\gateway-rs-target-1.100.1-20261214'
$env:npm_config_cache = Join-Path $repoRoot 'build\npm-cache'
$env:PIP_CACHE_DIR = Join-Path $repoRoot 'build\pip-cache'
$env:PYTHONPYCACHEPREFIX = Join-Path $repoRoot 'build\python-pycache'

$workspacePaths = @(
    $npmRoot,
    $nodeRoot,
    (Join-Path $goRoot 'bin'),
    $pythonRoot,
    (Join-Path $pythonRoot 'Scripts'),
    $rustRoot
)
$workspacePaths = @($workspacePaths | ForEach-Object { $_.TrimEnd([char[]]@('\', '/')) })
$remainingPaths = @($env:Path -split ';' | Where-Object {
    $workspacePaths -notcontains $_.TrimEnd([char[]]@('\', '/'))
})
$env:Path = ($workspacePaths + $remainingPaths) -join ';'

Write-Host 'Workspace toolchains activated: Node 26.15.0, npm 12.2.3, Go 1.27.5, Python 3.15.3, Rust 1.100.1.'
