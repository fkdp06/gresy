# install.ps1 — gresy Windows installer / updater / uninstaller.
#
# Self-contained: expects the archive layout next to this script
# (server\dist\main.js, server\node_modules, ui-dist, config.example.jsonc,
# installer\bin\WinSW-x64.exe, VERSION). Run from an elevated PowerShell:
#
#   Interactive fresh install:    powershell -ExecutionPolicy Bypass -File install.ps1
#   Unattended:                   .\install.ps1 -Unattended -DatabaseUrl "postgresql://..." `
#                                   -EmbeddingKind ollama -EmbeddingUrl http://localhost:11434 `
#                                   -EmbeddingModel nomic-embed-text -EmbeddingDim 768
#   Update (existing instance):   .\install.ps1          # config kept, no questions
#   Re-run the config questions:  .\install.ps1 -Reconfigure
#   Skip starting after install:  .\install.ps1 -NoStart
#   Skip opening the browser:     .\install.ps1 -NoOpenBrowser
#   Register without autostart:   .\install.ps1 -NoAutostart
#   Choose a crawler engine:      .\install.ps1 -Crawler playwright   # none|playwright|puppeteer
#   Second instance:              .\install.ps1 -ServiceName gresy2 -InstallRoot "C:\Program Files\gresy2" -Port 8086
#   Uninstall (keeps data):       .\install.ps1 -Uninstall
#
# Fresh install asks (each verified live, 'skip' defers, 'abort' exits clean):
#   database connection string -> embedding provider -> optional web chat -> port
#   -> crawler engine. jwtSecret is generated automatically; uiDist points at the
#   shipped ui-dist. On update NOTHING is asked and the existing config path,
#   log location and port are preserved (parsed from the old service XML).
#
# Exit codes: 0 ok, 1 error, 2 rolled back after a failed start.

#requires -Version 5.1
[CmdletBinding()]
param(
  [switch]$Unattended,
  [switch]$Reconfigure,
  [switch]$Uninstall,
  [switch]$NoStart,
  [switch]$NoAutostart,
  [switch]$NoOpenBrowser,
  [ValidateSet("none", "playwright", "puppeteer")]
  [string]$Crawler = "",
  [string]$ServiceName = "gresy",
  [string]$InstallRoot = "C:\Program Files\gresy",
  [string]$DatabaseUrl = "",
  [ValidateSet("", "ollama", "openai")]
  [string]$EmbeddingKind = "",
  [string]$EmbeddingUrl = "",
  [string]$EmbeddingModel = "",
  [int]$EmbeddingDim = 0,
  [string]$EmbeddingApiKey = "",
  [switch]$ChatEnabled,
  [ValidateSet("", "ollama", "openai")]
  [string]$ChatKind = "",
  [string]$ChatUrl = "",
  [string]$ChatModel = "",
  [string]$ChatApiKey = "",
  [int]$Port = 0
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"   # the progress bar slows I/O massively

# ---- constants ----------------------------------------------------------------

$AppDir      = Join-Path $InstallRoot "app"
$UiDir       = Join-Path $InstallRoot "ui-dist"
$ProgramData = Join-Path $Env:ProgramData "gresy"
$ConfigPath  = Join-Path $ProgramData "config.jsonc"
$LogsDir     = Join-Path $ProgramData "logs"
$ServiceExe  = Join-Path $AppDir "gresy-service.exe"
$ServiceXml  = Join-Path $AppDir "gresy-service.xml"
$BrowsersDir = Join-Path $AppDir "browsers"
$PayloadDir  = $PSScriptRoot                       # <payload>\installer
$PayloadRoot = Split-Path -Parent $PayloadDir      # gresy-<version>\
$WinswExe    = Join-Path $PayloadDir "bin\WinSW-x64.exe"
$Version     = (Get-Content (Join-Path $PayloadRoot "VERSION") -Raw).Trim()
$ServerDir   = Join-Path $AppDir "server"
$StagedServer = Join-Path $PayloadRoot "server"   # probes run from the payload's node_modules

# ---- output helpers ------------------------------------------------------------

function Info([string]$m) { Write-Host $m }
function Ok([string]$m)   { Write-Host "  + $m" -ForegroundColor Green }
function Warn([string]$m) { Write-Host "  ! $m" -ForegroundColor Yellow }
function Fail([string]$m) { Write-Host "X $m" -ForegroundColor Red; exit 1 }
function Step([string]$m) { Write-Host "`n== $m" -ForegroundColor Cyan }

# JSON string escape for generated config values.
function JsonStr([string]$s) {
  $e = $s.Replace('\', '\\').Replace('"', '\"').Replace("`r", '\r').Replace("`n", '\n').Replace("`t", '\t')
  return '"' + $e + '"'
}

# ---- prompts --------------------------------------------------------------------

function Ask-Required([string]$label, [string]$default) {
  while ($true) {
    $suffix = if ($default) { " [$default]" } else { "" }
    $v = (Read-Host "$label$suffix").Trim()
    if ($v) { return $v }
    if ($default) { return $default }
    Warn "please enter a value"
  }
}

# Loop until Probe returns $true or the user types 'skip' (returns $null) / 'abort'.
function Ask-Verified([string]$label, [string]$default, $probe) {
  while ($true) {
    $v = Ask-Required $label $default
    if ($v -eq "skip")  { return $null }
    if ($v -eq "abort") { Fail "aborted - nothing was written." }
    if (& $probe $v) { return $v }
    Warn "type the value again, 'skip' to defer, or 'abort' to quit"
  }
}

# Masked secret entry (no echo). 'none' = empty string.
function Ask-Secret([string]$label, [bool]$allowEmpty) {
  while ($true) {
    $sec = Read-Host "$label (input hidden; 'none' = empty)" -AsSecureString
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
    $plain = [Runtime.InteropServices.Marshal]::PtrToStringUni($bstr)
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    if ($plain -eq "none") { return "" }
    if ($plain) { return $plain }
    if ($allowEmpty) { return "" }
    Warn "please enter a value or 'none'"
  }
}

# ---- probes (bundled node + the archive's node_modules — no global packages) ------

# Write a probe .mjs into the staged server dir (so `import "pg"` resolves from
# the payload's node_modules), run it with args, capture stdout, clean up.
function Invoke-PayloadNode([string]$script, [string[]]$probeArgs) {
  $probe = Join-Path $StagedServer "gresy-probe-$PID.mjs"
  [IO.File]::WriteAllText($probe, $script, [Text.UTF8Encoding]::new($false))
  try {
    $out = & $Node $probe @probeArgs 2>&1 | Out-String
    return @{ exit = $LASTEXITCODE; output = $out.Trim() }
  } finally {
    Remove-Item $probe -ErrorAction SilentlyContinue
  }
}

# Parse a probe's JSON result line; print ok/warn/error+hint. Returns $true on ok.
function Read-ProbeResult($res) {
  $line = ($res.output -split "`n" | Where-Object { $_.Trim().StartsWith("{") } | Select-Object -Last 1)
  $j = $null
  try { $j = $line | ConvertFrom-Json } catch { }
  if ($res.exit -eq 0 -and $j -and $j.ok) {
    if ($j.warn) { Warn ("{0}" -f $j.message) } else { Ok ("{0}" -f $j.message) }
    return $true
  }
  $err  = if ($j -and $j.error) { $j.error } else { $res.output }
  $hint = if ($j) { $j.hint } else { "" }
  Write-Host "  x $err" -ForegroundColor Red
  if ($hint) { Write-Host "    ($hint)" -ForegroundColor DarkGray }
  return $false
}

$ProbeDbScript = @'
import pg from "pg";
const url = process.argv[2];
let client;
try {
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000 });
  await client.connect();
  const inst = await client.query("SELECT extversion FROM pg_extension WHERE extname='vector'");
  if (inst.rowCount > 0) {
    console.log(JSON.stringify({ ok: true, message: `connected - pgvector ${inst.rows[0].extversion} present` }));
    process.exit(0);
  }
  const avail = await client.query("SELECT extversion FROM pg_available_extensions WHERE name='vector'");
  if (avail.rowCount > 0) {
    console.log(JSON.stringify({ ok: false,
      error: `connected, but pgvector is not enabled in this database (pgvector ${avail.rows[0].extversion} is installed in PostgreSQL)`,
      hint: "run CREATE EXTENSION vector; in this database (as superuser or database owner)" }));
    process.exit(1);
  }
  console.log(JSON.stringify({ ok: false,
    error: "connected, but pgvector is not installed in PostgreSQL at all",
    hint: "install the pgvector extension for your PostgreSQL first (e.g. Windows: StackBuilder / pgvector MSI; apt: postgresql-<v>-pgvector; see github.com/pgvector/pgvector), then CREATE EXTENSION vector;" }));
  process.exit(1);
} catch (e) {
  let error = e.message;
  let hint = "";
  if (/password must be a string/.test(error)) {
    // pg quirk: a password-less URL leaves password null -> SCRAM crashes with
    // this opaque message. Translate it into what actually happened.
    error = "the server asked for a password, but the URL has none";
    hint = "add it after the user: postgresql://user:password@host:5432/db";
  } else {
    if (!error) error = e.code ? `connection failed (${e.code})` : "connection failed";
    if (e.code === "ECONNREFUSED") hint = "nothing listening there - is PostgreSQL running? (default port 5432)";
    else if (e.code === "28P01") hint = "wrong user or password";
    else if (e.code === "3D000") hint = "database does not exist - create it first (e.g. createdb -U postgres <db>)";
    else if (e.code === "ENOTFOUND" || e.code === "ETIMEDOUT") hint = "host not reachable (check name/port/firewall)";
    else if (/database .* does not exist/.test(error)) hint = "database does not exist - create it first";
  }
  console.log(JSON.stringify({ ok: false, error: error, hint: hint }));
  process.exit(1);
} finally { try { if (client) await client.end(); } catch {} }
'@

$ProbeHttpScript = @'
const url = process.argv[2], key = process.argv[3] ?? "", kind = process.argv[4], model = process.argv[5] ?? "";
const base = url.replace(/\/+$/, "");
const endpoint = kind === "ollama" ? base + "/api/tags" : base + "/models";
try {
  const res = await fetch(endpoint, {
    headers: key ? { Authorization: "Bearer " + key } : {},
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    const hint = res.status === 401 || res.status === 403 ? "API key rejected" : "";
    console.log(JSON.stringify({ ok: false, error: `${endpoint} -> HTTP ${res.status}`, hint }));
    process.exit(1);
  }
  let warned = "";
  try {
    const j = await res.json();
    const list = (j.data ?? j.models ?? []).map((m) => m.id ?? m.name ?? m.model ?? "");
    if (model && list.length && !list.includes(model)) {
      warned = `reachable, but model '${model}' is not in the provider's list (${list.slice(0, 4).join(", ")}${list.length > 4 ? " ..." : ""})`;
    }
  } catch {}
  console.log(JSON.stringify(warned ? { ok: true, warn: true, message: warned } : { ok: true, message: "provider reachable" }));
  process.exit(0);
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: e.message || "request failed", hint: "provider not reachable at that URL" }));
  process.exit(1);
}
'@

function Test-Database([string]$url) {
  if ($url -notmatch "^postgres(ql)?://") {
    Write-Host "  x not a postgresql:// connection string" -ForegroundColor Red
    return $false
  }
  return (Read-ProbeResult (Invoke-PayloadNode $ProbeDbScript @($url)))
}

function Test-Provider([string]$url, [string]$key, [string]$kind, [string]$model) {
  return (Read-ProbeResult (Invoke-PayloadNode $ProbeHttpScript @($url, $key, $kind, $model)))
}

function Test-Port([int]$p) {
  $conn = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $conn) { Ok "port $p is free"; return $true }
  $proc = (Get-Process -Id $conn.OwningProcess -ErrorAction SilentlyContinue).ProcessName
  Write-Host "  x port $p is already in use by '$proc' (pid $($conn.OwningProcess))" -ForegroundColor Red
  return $false
}

# ---- uninstall -------------------------------------------------------------------

function Invoke-Uninstall {
  Step "uninstalling gresy ($ServiceName)"
  if (-not (Test-Admin)) { Fail "elevated PowerShell required." }
  $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
  if ($svc) {
    Info "  stopping service..."
    Stop-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
    if (Test-Path $ServiceExe) { & $ServiceExe uninstall 2>$null | Out-Null }
    Start-Sleep -Seconds 1
    if (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) {
      & sc.exe delete $ServiceName | Out-Null
    }
    Ok "service '$ServiceName' removed"
  } else {
    Info "  no service '$ServiceName' found"
  }
  if (Test-Path $ServiceXml) { Remove-Item $ServiceXml -Force -ErrorAction SilentlyContinue }
  foreach ($dir in @($AppDir, $UiDir)) {
    if (Test-Path $dir) { Remove-Item $dir -Recurse -Force; Ok "removed $dir" }
  }
  Info ""
  Info "kept (your data): $ConfigPath, $LogsDir and the database itself."
  Info "Remove those manually if you really want to."
}

function Test-Admin {
  ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
  ).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# ---- preflight -------------------------------------------------------------------

Step "gresy $Version installer (Windows)"
if (-not (Test-Admin)) { Fail "elevated PowerShell required (service control + Program Files writes). Run from an elevated terminal." }
if ($Uninstall) { Invoke-Uninstall; exit 0 }

if (-not (Test-Path (Join-Path $PayloadRoot "server\dist\main.js"))) { Fail "payload incomplete: server\dist\main.js not found next to this script." }
if (-not (Test-Path (Join-Path $StagedServer "node_modules\pg"))) { Fail "payload incomplete: server\node_modules missing." }
if (-not (Test-Path $WinswExe)) { Fail "payload incomplete: installer\bin\WinSW-x64.exe missing." }

# node
$Node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $Node) {
  foreach ($c in @("C:\Program Files\nodejs\node.exe", "$Env:ProgramFiles\nodejs\node.exe")) {
    if (Test-Path $c) { $Node = $c; break }
  }
}
if (-not $Node) { Fail "Node.js >= 20 required: 'node' not on PATH and not in Program Files." }
$nodeV = (& $Node -v) 2>$null
if ($nodeV -notmatch "^v(\d+)") { Fail "cannot read node version ($nodeV)." }
if ([int]$Matches[1] -lt 20) { Fail "Node.js >= 20 required (found $nodeV)." }
Ok "node $nodeV at $Node"

# npm needed only for the optional crawler engines
$Npm = (Get-Command npm -ErrorAction SilentlyContinue).Source
if (-not $Npm) { $Npm = "C:\Program Files\nodejs\npm.cmd" }
if (-not (Test-Path $Npm)) { $Npm = "" }

# existing service / config detection -> fresh vs update
$svcExisting = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
$xmlExisting = Test-Path $ServiceXml
$existingConfigPath = $null
foreach ($c in @($ConfigPath, (Join-Path $Env:APPDATA "gresy\config.jsonc"), (Join-Path $Env:APPDATA "gresy\config.json"))) {
  if (Test-Path $c) { $existingConfigPath = $c; break }
}
$isUpdate = [bool]$svcExisting -or $xmlExisting

if ($isUpdate) {
  Info "  existing '$ServiceName' service detected -> update path (config and data kept)"
  # preserve the operator's config/log locations from the old XML
  if ($xmlExisting) {
    try {
      [xml]$oldXml = Get-Content $ServiceXml -Raw
      foreach ($e in $oldXml.service.env) {
        if ($e.name -eq "GRESY_CONFIG" -and (Test-Path $e.value)) { $script:ConfigPath = $e.value }
        if ($e.name -eq "GRESY_LOG_FILE" -and $e.value) { $script:LogsDir = Split-Path -Parent $e.value }
      }
    } catch { Warn "could not parse the existing service XML ($($_.Exception.Message)) - regenerating from defaults." }
  }
  if ($existingConfigPath -and $existingConfigPath -ne $ConfigPath) { $ConfigPath = $existingConfigPath }
} elseif (-not $existingConfigPath) {
  Info "  fresh install -> config will be written to $ConfigPath"
}

New-Item -ItemType Directory -Force -Path $LogsDir | Out-Null
Start-Transcript -Path (Join-Path $LogsDir "install-$(Get-Date -Format yyyyMMdd-HHmmss).log") | Out-Null

# ---- config questions (fresh only, or -Reconfigure) -------------------------------

$needQuestions = ((-not $isUpdate) -and (-not $existingConfigPath)) -or $Reconfigure
$cfg = @{
  databaseUrl     = ""
  embeddingConfigured = $false
  embeddingKind   = "ollama"
  embeddingUrl    = ""
  embeddingModel  = ""
  embeddingDim    = 0
  embeddingApiKey = ""
  chatEnabled     = $false
  chatKind        = "ollama"
  chatUrl         = ""
  chatModel       = ""
  chatApiKey      = ""
  port            = 8080
}

if ($needQuestions) {
  Step "configuration"
  if (-not $Unattended) {
    if (-not [Environment]::UserInteractive) {
      Fail "no interactive console available (run from an elevated terminal window, or use -Unattended with parameters)."
    }
    Info "  every answer is verified live; type 'skip' to defer a check (the server re-checks on boot),"
    Info "  'abort' to exit with nothing written."
  }

  # --- database (blocking: skip = register service but don't start) ------------
  if (-not $Unattended -and [Environment]::UserInteractive -and -not $Host.UI.RawUI.KeyAvailable) { }
  if ($DatabaseUrl -and -not $Reconfigure) {
    Info "  probing -DatabaseUrl ..."
    if (Test-Database $DatabaseUrl) { $cfg.databaseUrl = $DatabaseUrl }
    else { Fail "unattended: database probe failed - fix the connection string and re-run." }
  } elseif (-not $Unattended) {
    Info ""
    Info "STEP 1/5 - database"
    Info "  postgresql://user:password@host:5432/db   ('skip' = defer; 'abort' = quit clean)"
    $url = Ask-Verified "PostgreSQL connection string" "" {
      param($candidate) Test-Database $candidate
    }
    if ($null -eq $url) {
      Warn "database skipped - the service will be registered but NOT started."
      $NoStart = $true
      $cfg.databaseUrl = "postgresql://gresy:password@localhost:5432/gresy"   # placeholder; edit before starting
    } else { $cfg.databaseUrl = $url }
  } else {
    Fail "unattended: -DatabaseUrl is required."
  }

  # --- embedding provider (warning-only) ----------------------------------------
  if ($EmbeddingKind -and -not $Reconfigure) {
    $cfg.embeddingKind = $EmbeddingKind
    $cfg.embeddingUrl = $EmbeddingUrl; $cfg.embeddingModel = $EmbeddingModel
    $cfg.embeddingDim = $EmbeddingDim; $cfg.embeddingApiKey = $EmbeddingApiKey
    Info "  probing embedding provider (unattended)..."
    Test-Provider $EmbeddingUrl $EmbeddingApiKey $EmbeddingKind $EmbeddingModel | Out-Null
    $cfg.embeddingConfigured = $true
  } elseif (-not $Unattended) {
    $kind = ""
    while ($kind -notin @("ollama", "openai")) {
      $kind = (Ask-Required "Embedding provider kind - ollama or openai (OpenAI-compatible API)" "ollama").ToLower()
      if ($kind -notin @("ollama", "openai")) { Warn "please answer ollama or openai" }
    }
    $cfg.embeddingKind = $kind
    $defUrl = if ($kind -eq "ollama") { "http://localhost:11434" } else { "" }
    $defModel = if ($kind -eq "ollama") { "nomic-embed-text" } else { "" }
    $defDim = if ($kind -eq "ollama") { "768" } else { "1024" }
    $url = Ask-Verified "Embedding provider URL" $defUrl {
      param($u) Test-Provider $u "" $kind ""
    }
    if ($null -eq $url) {
      Warn "embedding provider skipped - the server warns at boot until configured (zero-config default applies)."
    } else {
      $cfg.embeddingUrl = $url
      $cfg.embeddingModel = Ask-Required "Embedding model name" $defModel
      $cfg.embeddingDim = [int](Ask-Required "Embedding dimension (dim)" $defDim)
      if ($kind -eq "openai") { $cfg.embeddingApiKey = Ask-Secret "Embedding API key" $false }
      # re-probe with the chosen model so a typo'd model name is caught now
      Test-Provider $cfg.embeddingUrl $cfg.embeddingApiKey $kind $cfg.embeddingModel | Out-Null
      $cfg.embeddingConfigured = $true
    }
  } else {
    Warn "unattended: no -EmbeddingKind given - the zero-config default (local Ollama nomic-embed-text) applies."
  }

  # --- web chat (optional, warning-only) ------------------------------------------
  $wantChat = $false
  if ($ChatEnabled -and -not $Reconfigure) {
    $wantChat = $true
    $cfg.chatKind = if ($ChatKind) { $ChatKind } else { "openai" }
    $cfg.chatUrl = $ChatUrl; $cfg.chatModel = $ChatModel; $cfg.chatApiKey = $ChatApiKey
    if ($cfg.chatUrl) { Test-Provider $cfg.chatUrl $cfg.chatApiKey $cfg.chatKind $cfg.chatModel | Out-Null }
  } elseif (-not $Unattended) {
    $a = (Read-Host "Enable the web chat? y/N").Trim()
    if ($a -match "^[Yy]") { $wantChat = $true }
  } elseif ($ChatEnabled) {
    $wantChat = $true
    $cfg.chatKind = if ($ChatKind) { $ChatKind } else { "openai" }
    $cfg.chatUrl = $ChatUrl; $cfg.chatModel = $ChatModel; $cfg.chatApiKey = $ChatApiKey
  }
  if ($wantChat -and -not $Unattended) {
    $ck = ""
    while ($ck -notin @("ollama", "openai")) {
      $ck = (Ask-Required "Chat provider kind - ollama or openai" "ollama").ToLower()
      if ($ck -notin @("ollama", "openai")) { Warn "please answer ollama or openai" }
    }
    $cfg.chatKind = $ck
    $defCurl = if ($ck -eq "ollama") { "http://localhost:11434" } else { "" }
    $curl = Ask-Verified "Chat provider URL" $defCurl {
      param($u) Test-Provider $u "" $ck ""
    }
    if ($null -eq $curl) {
      Warn "chat provider skipped - leaving the web chat disabled."
    } else {
      $cfg.chatUrl = $curl
      $cfg.chatModel = Ask-Required "Chat model name" ""
      if ($ck -eq "openai") { $cfg.chatApiKey = Ask-Secret "Chat API key" $false }
      Test-Provider $cfg.chatUrl $cfg.chatApiKey $ck $cfg.chatModel | Out-Null
      $cfg.chatEnabled = $true
    }
  } elseif ($wantChat) {
    $cfg.chatEnabled = $true
  }

  # --- port --------------------------------------------------------------------------
  if (-not $Unattended) {
    $p = Ask-Verified "HTTP port" "8080" { param($v) Test-Port ([int]$v) }
    if ($null -ne $p) { $cfg.port = [int]$p } else { Warn "port check skipped - keeping 8080." }
  } else {
    $cfg.port = if ($Port) { $Port } else { 8080 }
    if ($Port) { Test-Port $Port | Out-Null }
  }
}

# ---- crawler engine ----------------------------------------------------------------

$existingEngine = "none"
foreach ($e in @("playwright", "puppeteer")) {
  if (Test-Path (Join-Path $AppDir "node_modules\$e")) { $existingEngine = $e }
}

if ($Crawler -eq "") {
  if ($Unattended) { $Crawler = "none" }
  elseif ($needQuestions) {
    Info ""
    Info "Crawler backend for feed/url crawls:"
    Info "  1 none        built-in crawler (HTML/sitemap; no browser, fully offline) [default]"
    Info "  2 playwright  JavaScript-heavy sites (downloads Chromium, ~170 MB, needs internet)"
    Info "  3 puppeteer   same idea with Chrome for Testing"
    $c = (Read-Host "Choose crawler [1]").Trim()
    $Crawler = @{ "1" = "none"; "2" = "playwright"; "3" = "puppeteer"; "" = "none" }[$c]
    if (-not $Crawler) { $Crawler = "none" }
  } else { $Crawler = $existingEngine }   # update: keep whatever is installed
}
Info "  crawler: $Crawler"

# ---- stop service before touching files ----------------------------------------------

$svcCurrent = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if ($svcCurrent) {
  # binPath drift guard : an older install may have registered the service
  # against a DIFFERENT service exe (e.g. the pre-app-layout top-level
  # gresy-service.exe). WinSW reads the XML sitting NEXT TO ITS OWN EXE, so a
  # drifted registration silently ignores the freshly written app\ XML and
  # keeps running the old payload. Detect it here and re-register below.
  $scmBinPath = (Get-CimInstance Win32_Service -Filter "Name='$ServiceName'").PathName
  $expectedBinPath = "`"$ServiceExe`""   # WinSW services are registered quoted
  if ($scmBinPath -and $scmBinPath.Trim('"') -ne $ServiceExe) {
    Warn "service '$ServiceName' points at '$scmBinPath', expected '$expectedBinPath'"
    Warn "stale registration - the service will be re-registered against $ServiceExe"
    $script:svcDrifted = $true
  }
  Step "stopping service '$ServiceName'"
  if ($svcCurrent.Status -ne "Stopped") {
    Stop-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue
    $deadline = (Get-Date).AddSeconds(30)
    while ((Get-Date) -lt $deadline) {
      Start-Sleep -Milliseconds 500
      if ((Get-Service -Name $ServiceName).Status -eq "Stopped") { break }
    }
    if ((Get-Service -Name $ServiceName).Status -ne "Stopped") {
      Fail "service did not stop within 30 s - nothing changed; stop it manually and re-run."
    }
  }
  Ok "stopped"
}

# ---- deploy payload -------------------------------------------------------------------

Step "deploying app to $AppDir"
New-Item -ItemType Directory -Force -Path $AppDir, $UiDir, $LogsDir, $ProgramData | Out-Null

# back up the current service definition (rollback anchor)
if (Test-Path $ServiceXml) {
  $bak = "$ServiceXml.bak-$(Get-Date -Format yyyyMMdd-HHmmss)"
  Copy-Item $ServiceXml $bak -Force
  Ok "backed up existing service XML -> $bak"
}

# mirror server dist + node_modules (delete-then-copy so removed deps vanish)
robocopy (Join-Path $PayloadRoot "server") $ServerDir /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
$rc = $LASTEXITCODE
if ($rc -ge 8) { Fail "robocopy failed (exit $rc) deploying server payload." }
Ok "server\ (dist + node_modules) mirrored"

robocopy (Join-Path $PayloadRoot "ui-dist") $UiDir /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { Fail "robocopy failed deploying ui-dist." }
Ok "ui-dist mirrored"

Copy-Item $WinswExe $ServiceExe -Force
Copy-Item (Join-Path $PayloadRoot "config.example.jsonc") $ProgramData -Force -ErrorAction SilentlyContinue

# ---- optional crawler engine (install-time, needs internet) ----------------------------

if ($Crawler -ne $existingEngine) {
  if ($Crawler -eq "none") {
    Step "removing previously installed engine '$existingEngine'"
    Remove-Item (Join-Path $AppDir "node_modules\$existingEngine") -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item $BrowsersDir -Recurse -Force -ErrorAction SilentlyContinue
    Ok "removed"
  } else {
    Step "installing crawler engine '$Crawler' (needs internet)"
    if (-not $Npm) {
      Warn "npm not found - cannot install the engine now; the built-in crawler still works."
      $Crawler = "none"
    } else {
      $pkgDir = Join-Path $Env:TEMP "gresy-engine-$PID"
      New-Item -ItemType Directory -Force -Path $pkgDir | Out-Null
      Set-Content (Join-Path $pkgDir "package.json") '{"name":"gresy-engine","private":true,"version":"0.0.0"}'
      $npmOut = & cmd /c "cd /d `"$pkgDir`" && npm install $Crawler --omit=dev --no-audit --no-fund --ignore-scripts" 2>&1
      if ($LASTEXITCODE -ne 0) {
        Warn "npm install $Crawler failed - continuing without the engine (built-in crawler still works)."
        $Crawler = "none"
      } else {
        robocopy (Join-Path $pkgDir "node_modules") (Join-Path $AppDir "node_modules") /E /NFL /NDL /NJH /NJS /NP | Out-Null
        if ($LASTEXITCODE -ge 8) {
          Warn "could not place the engine into the app dir."
          $Crawler = "none"
        } else {
          Ok "engine package placed into $AppDir\node_modules"
          New-Item -ItemType Directory -Force -Path $BrowsersDir | Out-Null
          $env:PLAYWRIGHT_BROWSERS_PATH = $BrowsersDir
          $env:PUPPETEER_CACHE_DIR = $BrowsersDir
          $installJs = if ($Crawler -eq "playwright") { "node_modules\playwright\cli.js" } else { "node_modules\puppeteer\install.mjs" }
          Push-Location $AppDir
          & $Node $installJs install chromium 2>&1 | Out-Null
          Pop-Location
          if ($LASTEXITCODE -ne 0) {
            Warn "browser download failed - the engine may still work if browsers were already present."
          } else {
            Ok "browser binaries in $BrowsersDir"
          }
        }
      }
      Remove-Item $pkgDir -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}

# ---- config write (fresh / -Reconfigure) ------------------------------------------------

if ($needQuestions) {
  Step "writing config -> $ConfigPath"
  $bytes = New-Object byte[] 24
  [Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
  $secret = ($bytes | ForEach-Object { $_.ToString("x2") }) -join ""

  # Config is assembled with an ordered line list and ConvertTo-Json for every
  # string value — no backtick-escaped quotes inside expandable strings (a
  # parser trap: `\" sequences in here-strings break cmd.exe re-invocation
  # and are easy to get wrong). JsonStr = JSON-escaped "..." value.
  $lines = [System.Collections.Generic.List[string]]@()
  $lines.Add("// gresy configuration - written by install.ps1 on $(Get-Date -Format yyyy-MM-dd).")
  $lines.Add("// Edit freely; restart the service after changing database, port, chat or")
  $lines.Add("// embedding entries (the service re-reads the file on every start).")
  $lines.Add("{")
  $lines.Add('  "databaseUrl": ' + (JsonStr $cfg.databaseUrl) + ',')
  $lines.Add("  `"databaseSchema`": `"public`",")

  # embeddingModels section only when actually configured; otherwise the
  # server's zero-config default (local Ollama nomic-embed-text) applies
  if ($cfg.embeddingConfigured) {
    $modelKey = JsonStr $cfg.embeddingModel
    $lines.Add("  `"embeddingModels`": {")
    $lines.Add("    $modelKey : {".Replace(" :", ":"))
    $lines.Add("      `"provider`": `"$($cfg.embeddingKind)`",")
    $lines.Add("      `"url`": $(JsonStr $cfg.embeddingUrl),")
    if ($cfg.embeddingApiKey) { $lines.Add("      `"apiKey`": $(JsonStr $cfg.embeddingApiKey),") }
    $lines.Add("      `"model`": $(JsonStr $cfg.embeddingModel),")
    $lines.Add("      `"dim`": $($cfg.embeddingDim)")
    $lines.Add("    }")
    $lines.Add("  },")
  }

  if ($cfg.chatEnabled) {
    $lines.Add("  `"chat`": {")
    $lines.Add("    `"enabled`": true,")
    $lines.Add("    `"chatModel`": {")
    $lines.Add("      `"provider`": `"$($cfg.chatKind)`",")
    $lines.Add("      `"url`": $(JsonStr $cfg.chatUrl),")
    $lines.Add("      `"model`": $(JsonStr $cfg.chatModel)" + $(if ($cfg.chatApiKey) { "," } else { "" }))
    if ($cfg.chatApiKey) { $lines.Add("      `"apiKey`": $(JsonStr $cfg.chatApiKey)") }
    $lines.Add("    }")
    $lines.Add("  },")
  }

  $lines.Add("  `"port`": $($cfg.port),")
  $lines.Add("  `"host`": `"::`",")
  $lines.Add("  `"searchMode`": `"auto`",")
  $lines.Add("  `"mcpDiscovery`": `"public`",")
  $lines.Add("  `"strictStartup`": false,")
  $lines.Add("  `"jwtSecret`": $(JsonStr $secret),")
  $lines.Add("  `"uiDist`": $(JsonStr $UiDir),")
  $lines.Add("  `"logFile`": $(JsonStr (Join-Path $LogsDir "gresy.log")),")
  $lines.Add("  `"logLevel`": `"info`",")
  $lines.Add("  `"logMaxSize`": 10485760,")
  $lines.Add("  `"logMaxFiles`": 5")
  $lines.Add("}")
  $content = ($lines -join "`r`n") + "`r`n"
  [IO.File]::WriteAllText($ConfigPath, $content, [Text.UTF8Encoding]::new($false))
  # config holds API keys - restrict to SYSTEM + Administrators
  & icacls $ConfigPath /inheritance:r /grant:r "SYSTEM:F" "Administrators:F" | Out-Null
  Ok "written (ACL restricted to SYSTEM + Administrators)"
}

# ---- service registration ----------------------------------------------------------------

Step "registering service '$ServiceName'"
$crawlerEnv = ""
if ($Crawler -eq "playwright") { $crawlerEnv = "  <env name=`"PLAYWRIGHT_BROWSERS_PATH`" value=`"$BrowsersDir`"/>`r`n" }
elseif ($Crawler -eq "puppeteer") { $crawlerEnv = "  <env name=`"PUPPETEER_CACHE_DIR`" value=`"$BrowsersDir`"/>`r`n" }

$startmode = if ($NoAutostart) { "Manual" } else { "Automatic" }
$delayed = if ($NoAutostart) { "" } else { "  <delayedautostart>true</delayedautostart>`r`n" }

$xml = @"
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<service>
  <id>$ServiceName</id>
  <name>$ServiceName</name>
  <description>gresy knowledge source server (Fastify + Postgres/pgvector) v$Version</description>
  <executable>$Node</executable>
  <arguments>"$ServerDir\dist\main.js"</arguments>
  <workingdirectory>$ServerDir</workingdirectory>
  <env name="GRESY_CONFIG" value="$ConfigPath"/>
  <env name="GRESY_LOG_FILE" value="$(Join-Path $LogsDir "gresy.log")"/>
  <env name="NODE_ENV" value="production"/>
$crawlerEnv  <startmode>$startmode</startmode>
$delayed  <onfailure action="restart" delay="10 sec"/>
  <onfailure action="restart" delay="30 sec"/>
  <onfailure action="restart" delay="60 sec"/>
  <resetfailure>1 hour</resetfailure>
  <stoptimeout>15 sec</stoptimeout>
  <log mode="roll-by-size">
    <logpath>$LogsDir</logpath>
    <sizeThreshold>10240</sizeThreshold>
    <keepFiles>8</keepFiles>
  </log>
</service>
"@
Set-Content -Path $ServiceXml -Value $xml -Encoding UTF8

if (-not $svcCurrent -or $script:svcDrifted) {
  if ($svcCurrent) {
    # re-register a drifted service: delete the stale SCM entry first
    # (binPath cannot be changed by rewriting the XML — WinSW only reads
    # the XML next to its own exe, so the exe path itself must move).
    & sc.exe delete $ServiceName | Out-Null
    Start-Sleep -Seconds 2
    if (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) {
      Fail "could not delete the stale service registration ('$ServiceName') - remove it manually (sc.exe delete $ServiceName) and re-run."
    }
  }
  & $ServiceExe install | Out-Null
  if ($LASTEXITCODE -ne 0) { Fail "WinSW service registration failed (exit $LASTEXITCODE)." }
  Ok "service registered (WinSW)"
} else {
  Ok "service definition updated"
}

# ---- start + health ------------------------------------------------------------------------

$HealthPort = 8080
if ($needQuestions) {
  $HealthPort = $cfg.port
} else {
  try {
    $raw = Get-Content $ConfigPath -Raw
    $stripped = ($raw -replace "^\s*//.*$", "" -replace ",(\s*[}\]])", '$1')
    $live = $stripped | ConvertFrom-Json
    if ($live.port) { $HealthPort = [int]$live.port }
  } catch { Warn "could not read the port from $ConfigPath - health check will try 8080." }
}

$started = $false
if (-not $NoStart) {
  Step "starting service"
  Start-Service -Name $ServiceName -ErrorAction SilentlyContinue
  $deadline = (Get-Date).AddSeconds(30)
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 2
    if ((Get-Service -Name $ServiceName).Status -eq "Running") {
      try {
        $health = Invoke-WebRequest -Uri "http://127.0.0.1:$HealthPort/health" -UseBasicParsing -TimeoutSec 5
        if ($health.StatusCode -eq 200) { $started = $true; break }
      } catch { }
    }
  }
  if ($started) {
    Ok "service is running and healthy on port $HealthPort"
  } else {
    # rollback: restore the backed-up XML and restart the previous deployment
    Step "start failed - rolling back"
    $baks = Get-ChildItem "$ServiceXml.bak-*" -ErrorAction SilentlyContinue | Sort-Object Name -Descending
    if ($baks) {
      Copy-Item $baks[0].FullName $ServiceXml -Force
      & $ServiceExe restart 2>$null | Out-Null
      Warn "previous service definition restored and restarted; the new deployment stays on disk."
    } else {
      & $ServiceExe uninstall 2>$null | Out-Null
      Warn "fresh install could not start - service deregistered; files remain in $AppDir."
    }
    Warn "last service log lines:"
    Get-ChildItem $LogsDir -Filter "gresy-service*.log" -ErrorAction SilentlyContinue |
      Sort-Object Name -Descending | Select-Object -First 1 |
      Get-Content -Tail 8 -ErrorAction SilentlyContinue | ForEach-Object { Warn "    $_" }
    Stop-Transcript | Out-Null
    exit 2
  }
} else {
  Info "  -NoStart: service registered but not started (sc start $ServiceName when ready)."
}

# ---- summary ----------------------------------------------------------------------------------

Step "done"
$state = if ($started) { "running" } elseif ($NoStart) { "registered, not started" } else { "kept running" }
Info "  version : $Version"
Info "  service : $ServiceName ($state)"
Info "  app dir : $AppDir"
Info "  ui      : $UiDir"
Info "  config  : $ConfigPath"
Info "  logs    : $(Join-Path $LogsDir "gresy.log") (+ service wrapper log in the same dir)"
Info "  crawler : $Crawler"
Info "  health  : http://127.0.0.1:$HealthPort/health"
if ($needQuestions) {
  Info ""
  Info "  first login: admin / admin  (set a real password immediately)"
  Info "  MCP endpoints: http://127.0.0.1:$HealthPort/mcp/ks/<alias>"
}
Info ""
Info "  autostart on boot: $(-not $NoAutostart)"

# open the web UI in the default browser on a successful install/update
if ($started -and -not $NoOpenBrowser -and [Environment]::UserInteractive) {
  $url = "http://localhost:$HealthPort"
  Info ""
  Info "  opening $url in your browser..."
  Start-Process $url
}
Stop-Transcript | Out-Null
exit 0