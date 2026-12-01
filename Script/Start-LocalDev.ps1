$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$schemaPath = Join-Path $repoRoot 'prisma\schema.prisma'
$clientPath = Join-Path $repoRoot 'node_modules\.prisma\client'
$prismaCli = Join-Path $repoRoot 'node_modules\prisma\build\index.js'
$nextCli = Join-Path $repoRoot 'node_modules\next\dist\bin\next'

function Read-Schema([string]$path) {
  return ([IO.File]::ReadAllText($path) -replace '\r\n', "`n").Trim()
}

function Test-CurrentPrismaClient {
  foreach ($name in @('schema.prisma', 'index.js', 'index.d.ts', 'package.json', 'query_engine-windows.dll.node')) {
    if (-not (Test-Path -LiteralPath (Join-Path $clientPath $name) -PathType Leaf)) { return $false }
  }
  $installedClient = Get-Content -Raw -LiteralPath (Join-Path $repoRoot 'node_modules\@prisma\client\package.json') | ConvertFrom-Json
  $generatedClient = Get-Content -Raw -LiteralPath (Join-Path $clientPath 'package.json') | ConvertFrom-Json
  if ($installedClient.version -ne $generatedClient.version) { return $false }

  $generated = Read-Schema (Join-Path $clientPath 'schema.prisma')
  if ((Read-Schema $schemaPath) -ceq $generated) { return $true }

  # Prisma saves a formatted copy. Format a temporary copy for comparison to avoid touching the source schema or client.
  $probeDirectory = Join-Path ([IO.Path]::GetTempPath()) ('entertab-prisma-' + [guid]::NewGuid().ToString('N'))
  $probe = Join-Path $probeDirectory 'schema.prisma'
  $null = New-Item -ItemType Directory -Path $probeDirectory
  try {
    Copy-Item -LiteralPath $schemaPath -Destination $probe
    & node.exe $prismaCli format --schema $probe | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not validate the Prisma schema for local development.' }
    return (Read-Schema $probe) -ceq $generated
  } finally {
    if (Test-Path -LiteralPath $probe) { Remove-Item -LiteralPath $probe }
    Remove-Item -LiteralPath $probeDirectory
  }
}

function Test-ProjectDevListener([int]$processId) {
  $listener = Get-CimInstance Win32_Process -Filter "ProcessId = $processId"
  if (-not $listener -or $listener.Name -ne 'node.exe') { return $false }
  $serverPath = Join-Path $repoRoot 'node_modules\next\dist\server\lib\start-server.js'
  if ($listener.CommandLine -notmatch [regex]::Escape($serverPath)) { return $false }
  $parent = Get-CimInstance Win32_Process -Filter "ProcessId = $($listener.ParentProcessId)"
  return $parent -and $parent.Name -eq 'node.exe' -and $parent.CreationDate -le $listener.CreationDate -and
    $parent.CommandLine -match ([regex]::Escape($repoRoot) + '\\node_modules\\[^"]*next\\dist\\bin\\next"?\s+dev(?:\s|$)')
}

$port = 3001
$nextArgs = @()
for ($index = 0; $index -lt $args.Count; $index++) {
  $argument = $args[$index]
  if ($argument -eq '-p' -or $argument -eq '--port') {
    $index++
    if ($index -ge $args.Count) { throw 'A port number is required after the port option.' }
    $port = [int]$args[$index]
  } elseif ($argument -like '--port=*') {
    $port = [int]$argument.Substring(7)
  } else {
    $nextArgs += $argument
  }
}
if ($port -lt 0 -or $port -gt 65535) { throw 'The port must be between 0 and 65535.' }

$mutexName = 'Local\EntertabCRMDev_' + ($repoRoot.ToUpperInvariant() -replace '[^A-Z0-9]', '_')
$startupMutex = [System.Threading.Mutex]::new($false, $mutexName)
$lockHeld = $false
Push-Location $repoRoot
try {
  $listeners = if ($port -ne 0) {
    Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue |
      Select-Object -ExpandProperty OwningProcess -Unique
  }
  if ($listeners) {
    foreach ($processId in $listeners) {
      if (-not (Test-ProjectDevListener $processId)) { throw "Port $port is in use by another process (PID $processId)." }
    }
    if (-not (Test-CurrentPrismaClient)) {
      throw 'The running CRM backend holds the Prisma engine open. Stop it with Ctrl+C in its terminal, then rerun npm run dev to regenerate the client.'
    }
    $databaseScript = Join-Path $PSScriptRoot 'Database\LocalPostgres.ps1'
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $databaseScript health *> $null
    if ($LASTEXITCODE -ne 0) {
      Write-Host 'Local PostgreSQL is unavailable. Running database setup.'
      & npm.cmd run db:setup
      if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
    Write-Host "CRM backend is already running at http://localhost:$port."
    exit 0
  }

  try { $lockHeld = $startupMutex.WaitOne(0) }
  catch [System.Threading.AbandonedMutexException] { $lockHeld = $true }
  if (-not $lockHeld) {
    Write-Host 'The CRM backend is already starting or running from this checkout.'
    exit 0
  }

  if (Test-CurrentPrismaClient) {
    Write-Host 'Prisma client is up to date.'
  } else {
    & npm.cmd run prisma:generate
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  }
  & npm.cmd run db:setup
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  & node.exe $nextCli dev -p $port @nextArgs
  exit $LASTEXITCODE
} finally {
  Pop-Location
  if ($lockHeld) { $startupMutex.ReleaseMutex() }
  $startupMutex.Dispose()
}
