param(
    [ValidateSet('Debug','Release')][string]$Configuration = 'Debug',
    [string]$DevelopmentRoot = $env:BABAGAN_DEVELOPMENT_ROOT,
    [switch]$SkipTests,
    [string]$SigningStore,
    [string]$SigningAlias = 'babagan',
    [string]$SigningPasswordFile,
    [string]$BuildToolsVersion = '36.0.0'
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot -Parent
$paths = & (Join-Path $PSScriptRoot 'development-paths.ps1') -DevelopmentRoot $DevelopmentRoot
$DevelopmentRoot = $paths.Android
$gradle = Join-Path $DevelopmentRoot 'gradle-8.13\bin\gradle.bat'
if (!(Test-Path -LiteralPath $gradle)) { throw 'Run scripts/setup-android-dev.ps1 first.' }
$env:ANDROID_HOME = Join-Path $DevelopmentRoot 'android-sdk'
$env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
$env:GRADLE_USER_HOME = Join-Path $paths.Root 'gradle-cache'
$env:BABAGAN_ANDROID_BUILD_ROOT = Join-Path $paths.Root 'android-build'
if (!$env:BABAGAN_GO) {
    $tool = Get-Command go.exe -ErrorAction SilentlyContinue
    $env:BABAGAN_GO = if ($tool) { $tool.Source } else { $paths.Go }
}
if (!(Test-Path -LiteralPath $env:BABAGAN_GO)) { throw 'Set BABAGAN_GO to the Go compiler (1.23+).' }
$tasks = @('assemble' + $Configuration)
if (!$SkipTests) { $tasks += @('testDebugUnitTest','lintDebug') }
# Gradle's Windows test worker loses non-ASCII paths in the classpath.
# Expose the workspace output under a temporary ASCII name for this build.
$aliasDir = $null
$realBuild = $env:BABAGAN_ANDROID_BUILD_ROOT
$priorReadCache = $env:GRADLE_RO_DEP_CACHE
try {
    # Gradle can reuse downloaded modules while writing transforms and reports
    # only to the workspace. Explicit development roots retain their layout.
    $oldCache = Join-Path $DevelopmentRoot 'gradle-cache/caches'
    if (!$priorReadCache -and $paths.Root -ne $DevelopmentRoot -and (Test-Path -LiteralPath (Join-Path $oldCache 'modules-2'))) {
        $env:GRADLE_RO_DEP_CACHE = $oldCache
    }
    if ($realBuild -match '[^\x00-\x7f]') {
        $aliasDir = [IO.Directory]::CreateTempSubdirectory('babagan-gradle-').FullName
        $work = New-Item -ItemType Directory -Path $paths.Root -Force
        $aliasPath = Join-Path $aliasDir 'work'
        New-Item -ItemType Junction -Path $aliasPath -Target $work.FullName | Out-Null
        $env:BABAGAN_ANDROID_BUILD_ROOT = Join-Path $aliasPath 'android-build'
        $env:GRADLE_USER_HOME = Join-Path $aliasPath 'gradle-cache'
        if ($DevelopmentRoot -eq $paths.Root) {
            $env:ANDROID_HOME = Join-Path $aliasPath 'android-sdk'
            $env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
            $gradle = Join-Path $aliasPath 'gradle-8.13\bin\gradle.bat'
        }
    }
    $started = [DateTime]::UtcNow
    & $gradle -p (Join-Path $repo 'apps\android') --no-daemon @tasks
    if ($LASTEXITCODE -ne 0) { throw 'Android build failed.' }
} finally {
    $env:GRADLE_RO_DEP_CACHE = $priorReadCache
    if ($aliasDir) {
        # Even --no-daemon uses a single-use JVM. It writes the daemon
        # registry once more after gradle.bat returns. Keep the alias alive.
        if ($started) {
            $logs = Join-Path $env:GRADLE_USER_HOME 'daemon/8.13'
            foreach ($log in (Get-ChildItem -LiteralPath $logs -Filter 'daemon-*.out.log' -File -ErrorAction SilentlyContinue)) {
                if ($log.CreationTimeUtc -lt $started -or $log.Name -notmatch '^daemon-(\d+)\.out\.log$') { continue }
                $worker = Get-Process -Id ([int]$Matches[1]) -ErrorAction SilentlyContinue
                if ($worker -and $worker.ProcessName -eq 'java') { [void]$worker.WaitForExit(5000) }
            }
        }
        $env:BABAGAN_ANDROID_BUILD_ROOT = $realBuild
        $env:ANDROID_HOME = Join-Path $DevelopmentRoot 'android-sdk'
        $env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
        $env:GRADLE_USER_HOME = Join-Path $paths.Root 'gradle-cache'
        if ($aliasPath -and [IO.DirectoryInfo]::new($aliasPath).LinkTarget) { [IO.Directory]::Delete($aliasPath) }
        [IO.Directory]::Delete($aliasDir)
    }
}
$apk = Join-Path $env:BABAGAN_ANDROID_BUILD_ROOT ("app\outputs\apk\{0}\app-{0}{1}.apk" -f $Configuration.ToLower(), $(if ($Configuration -eq 'Release') { '-unsigned' } else { '' }))
if ($Configuration -eq 'Release' -and $SigningStore) {
    if (!$SigningPasswordFile) { throw 'SigningPasswordFile is required for release signing.' }
    $output = Join-Path $repo 'artifacts\android\Babagan.apk'
    New-Item -ItemType Directory -Force -Path (Split-Path $output -Parent) | Out-Null
    $buildTools = Join-Path $env:ANDROID_HOME "build-tools\$BuildToolsVersion"
    $signer = Join-Path $buildTools 'apksigner.bat'
    # PKCS12 uses the same key/store password. Passing the same file twice would consume two lines.
    & $signer sign --ks $SigningStore --ks-key-alias $SigningAlias --ks-pass "file:$SigningPasswordFile" --out $output $apk
    if ($LASTEXITCODE -ne 0) { throw 'APK signing failed.' }
    & $signer verify --verbose $output
    if ($LASTEXITCODE -ne 0) { throw 'APK verification failed.' }
    $apk = $output
    $badging = (& (Join-Path $buildTools 'aapt2.exe') dump badging $apk) -join "`n"
    if ($LASTEXITCODE -ne 0) { throw 'Could not inspect the signed APK.' }
    $package = [regex]::Match($badging, "package: name='([^']+)' versionCode='([0-9]+)' versionName='([^']+)'")
    if (!$package.Success) { throw 'Signed APK package metadata is missing.' }
    $certificates = (& $signer verify --print-certs $apk) -join "`n"
    if ($LASTEXITCODE -ne 0) { throw 'Could not inspect the APK signer.' }
    $fingerprint = [regex]::Match($certificates, 'Signer #1 certificate SHA-256 digest: ([a-fA-F0-9]{64})')
    if (!$fingerprint.Success) { throw 'APK signer fingerprint is missing.' }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [System.IO.Compression.ZipFile]::OpenRead($apk)
    try {
        $entry = $archive.GetEntry('assets/android-update-public-key.json')
        if (!$entry) { throw 'The signed APK is missing its update public key.' }
        $reader = [System.IO.StreamReader]::new($entry.Open())
        try { $updateKey = $reader.ReadToEnd() | ConvertFrom-Json }
        finally { $reader.Dispose() }
    }
    finally { $archive.Dispose() }
    if ($updateKey.keyId -cnotmatch '^babagan-[a-f0-9]{16}$') { throw 'The APK update public key has an invalid identifier.' }
    $release = [ordered]@{
        schema = 1
        product = 'babagan-client'
        platform = 'android'
        version = $package.Groups[3].Value
        versionCode = [long]$package.Groups[2].Value
        applicationId = $package.Groups[1].Value
        artifact = [ordered]@{ file = 'Babagan.apk'; sha256 = (Get-FileHash -LiteralPath $apk -Algorithm SHA256).Hash.ToLowerInvariant(); bytes = (Get-Item -LiteralPath $apk).Length }
        apkSignerSha256 = $fingerprint.Groups[1].Value.ToLowerInvariant()
        updateKeyId = $updateKey.keyId
        source = [ordered]@{
            commit = (& git -C $repo rev-parse HEAD).Trim()
            branch = ([string](& git -C $repo branch --show-current)).Trim()
            dirty = (@(& git -C $repo status --porcelain).Count -gt 0)
        }
        builtAt = (Get-Date).ToUniversalTime().ToString('o')
    }
    [System.IO.File]::WriteAllText((Join-Path (Split-Path $apk -Parent) 'release.json'), ($release | ConvertTo-Json -Depth 6))
}
elseif ($Configuration -eq 'Debug') {
    $output = Join-Path $repo 'artifacts\android\Babagan-debug.apk'
    New-Item -ItemType Directory -Force -Path (Split-Path $output -Parent) | Out-Null
    Copy-Item -LiteralPath $apk -Destination $output -Force
    $apk = $output
}
Write-Output "APK: $apk"
