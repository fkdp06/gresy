#!/usr/bin/env bash
# install.sh — gresy Linux installer / updater / uninstaller.
#
# Self-contained: expects the archive layout next to this script
# (server/dist/main.js, server/node_modules, ui-dist, config.example.jsonc,
# VERSION). Run as root (directly or via sudo):
#
#   Interactive fresh install:   sudo ./install.sh
#   Unattended:                  sudo ./install.sh --unattended --db-url "postgresql://..." \
#                                  --embedding-kind ollama --embedding-url http://localhost:11434 \
#                                  --embedding-model nomic-embed-text --embedding-dim 768
#   Update (existing instance):  sudo ./install.sh          # config kept, no questions
#   Re-run the config questions: sudo ./install.sh --reconfigure
#   Skip starting / autostart:   sudo ./install.sh --no-start / --no-autostart
#   Skip opening the browser:    sudo ./install.sh --no-browser
#   Choose a crawler engine:     sudo ./install.sh --crawler playwright   # none|playwright|puppeteer
#   Second instance:             sudo ./install.sh --unit-name gresy2 --install-root /opt/gresy2 --port 8086
#   Uninstall (keeps data):      sudo ./install.sh --uninstall
#
# Fresh install asks (each verified live, 'skip' defers, 'abort' exits clean):
#   database connection string -> embedding provider -> optional web chat -> port
#   -> crawler engine. jwtSecret is generated automatically. On update NOTHING
#   is asked; config, log location and unit settings are preserved.
#
# Exit codes: 0 ok, 1 error, 2 rolled back after a failed start.
set -u

# ---- constants -----------------------------------------------------------------

PAYLOAD_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"   # <payload>/installer
PAYLOAD_ROOT="$(dirname "$PAYLOAD_DIR")"                     # gresy-<version>/
VERSION="$(tr -d '[:space:]' < "$PAYLOAD_ROOT/VERSION")"
SERVER_DIR_STAGED="$PAYLOAD_ROOT/server"

UNIT_NAME="gresy"
INSTALL_ROOT="/opt/gresy"
APP_DIR="$INSTALL_ROOT/app"
UI_DIR="$INSTALL_ROOT/ui-dist"
ETC_DIR="/etc/gresy"
CONFIG_PATH="$ETC_DIR/config.jsonc"
LOG_DIR="/var/log/gresy"
LOG_FILE="$LOG_DIR/gresy.log"
SERVICE_USER="gresy"
BROWSERS_DIR="$APP_DIR/browsers"

# ---- flags ----------------------------------------------------------------------

UNATTENDED=0; RECONFIGURE=0; UNINSTALL=0; NO_START=0; NO_AUTOSTART=0; NO_BROWSER=0
CRAWLER=""; DB_URL=""; EMB_KIND=""; EMB_URL=""; EMB_MODEL=""; EMB_DIM=0; EMB_KEY=""
CHAT_ENABLED=0; CHAT_URL=""; CHAT_MODEL=""; CHAT_KEY=""; PORT=0

while [ $# -gt 0 ]; do
  case "$1" in
    --unattended)     UNATTENDED=1 ;;
    --reconfigure)    RECONFIGURE=1 ;;
    --uninstall)      UNINSTALL=1 ;;
    --no-start)       NO_START=1 ;;
    --no-autostart)   NO_AUTOSTART=1 ;;
    --no-browser)     NO_BROWSER=1 ;;
    --crawler)        CRAWLER="${2:-}"; shift ;;
    --unit-name)      UNIT_NAME="${2:-}"; shift ;;
    --install-root)   INSTALL_ROOT="${2:-}"; shift ;;
    --db-url)         DB_URL="${2:-}"; shift ;;
    --embedding-kind) EMB_KIND="${2:-}"; shift ;;
    --embedding-url)  EMB_URL="${2:-}"; shift ;;
    --embedding-model) EMB_MODEL="${2:-}"; shift ;;
    --embedding-dim)  EMB_DIM="${2:-}"; shift ;;
    --embedding-api-key) EMB_KEY="${2:-}"; shift ;;
    --chat)           CHAT_ENABLED=1 ;;
    --chat-url)       CHAT_URL="${2:-}"; shift ;;
    --chat-model)     CHAT_MODEL="${2:-}"; shift ;;
    --chat-api-key)   CHAT_KEY="${2:-}"; shift ;;
    --port)           PORT="${2:-}"; shift ;;
    *) echo "unknown argument: $1" >&2; exit 1 ;;
  esac
  shift
done
APP_DIR="$INSTALL_ROOT/app"; UI_DIR="$INSTALL_ROOT/ui-dist"
BROWSERS_DIR="$APP_DIR/browsers"; UNIT_FILE="/etc/systemd/system/$UNIT_NAME.service"

# ---- helpers ---------------------------------------------------------------------

info() { echo "$@"; }
ok()   { echo "  + $*"; }
warn() { echo "  ! $*" >&2; }
fail() { echo "X $*" >&2; exit 1; }
step() { echo; echo "== $*"; }

json_str() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }

# Node >= 20 required (probes and health check use it too)
NODE="$(command -v node || true)"
[ -z "$NODE" ] && for c in /usr/bin/node /usr/local/bin/node; do [ -x "$c" ] && NODE="$c" && break; done
[ -z "$NODE" ] && fail "Node.js >= 20 required: 'node' not found on PATH."
NODE_V="$("$NODE" -v 2>/dev/null)" || NODE_V=""
echo "$NODE_V" | grep -q '^v\([0-9]\+\)' || fail "cannot read node version ($NODE_V)."
[ "${NODE_V#v}" -lt 20 ] 2>/dev/null && fail "Node.js >= 20 required (found $NODE_V)."
NODE_MAJOR="${NODE_V#v}"; NODE_MAJOR="${NODE_MAJOR%%.*}"
[ "$NODE_MAJOR" -lt 20 ] && fail "Node.js >= 20 required (found $NODE_V)."

# ---- probes (bundled node + the archive's node_modules — no global packages) ---------

PROBE_DIR="$(mktemp -d /tmp/gresy-probe.XXXXXX)"
cleanup_probes() { rm -rf "$PROBE_DIR"; }
trap cleanup_probes EXIT

# Run a probe .mjs with NODE_PATH pointed at the staged server's node_modules.
run_probe() { # $1 = script file, rest = args
  local script="$1"; shift
  local out exit
  out="$(cd "$PROBE_DIR" && NODE_PATH="$SERVER_DIR_STAGED/node_modules" "$NODE" "$script" "$@" 2>&1)"
  exit=$?
  printf '%s' "$out"
  return $exit
}

cat > "$PROBE_DIR/db.mjs" <<'EOF'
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
    hint: "install the pgvector extension for your PostgreSQL first (apt: postgresql-16-pgvector; see github.com/pgvector/pgvector), then run CREATE EXTENSION vector;" }));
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
    else if (e.code === "3D000") hint = "database does not exist - create it first (createdb -U postgres DBNAME)";
    else if (e.code === "ENOTFOUND" || e.code === "ETIMEDOUT") hint = "host not reachable (check name/port/firewall)";
    else if (/database .* does not exist/.test(error)) hint = "database does not exist - create it first";
  }
  console.log(JSON.stringify({ ok: false, error: error, hint: hint }));
  process.exit(1);
} finally { try { if (client) await client.end(); } catch {} }
EOF

cat > "$PROBE_DIR/http.mjs" <<'EOF'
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
  console.log(JSON.stringify({ ok: false, error: e.message, hint: "provider not reachable at that URL" }));
  process.exit(1);
}
EOF

# Print probe result; returns 0 when ok.
read_probe() {
  local out="$1" exit="$2"
  local line err hint okj warnj message
  line="$(printf '%s' "$out" | grep '^{' | tail -n 1 || true)"
  if [ "$exit" -eq 0 ] && [ -n "$line" ]; then
    message="$(printf '%s' "$line" | sed -n 's/.*"message":"\([^"]*\)".*/\1/p')"
    warnj="$(printf '%s' "$line" | sed -n 's/.*"warn":true.*/1/p')"
    if [ -n "$warnj" ]; then warn "$message"; else ok "$message"; fi
    return 0
  fi
  err="$(printf '%s' "$line" | sed -n 's/.*"error":"\([^"]*\)".*/\1/p')"
  hint="$(printf '%s' "$line" | sed -n 's/.*"hint":"\([^"]*\)".*/\1/p')"
  [ -z "$err" ] && err="$out"
  echo "  x $err" >&2
  [ -n "$hint" ] && echo "    ($hint)" >&2
  return 1
}

probe_db() { # $1 = url -> 0 ok
  local out exit
  out="$(run_probe "$PROBE_DIR/db.mjs" "$1")"; exit=$?
  read_probe "$out" "$exit"
}

probe_http() { # $1 url $2 key $3 kind $4 model -> 0 ok
  local out exit
  out="$(run_probe "$PROBE_DIR/http.mjs" "$1" "$2" "$3" "$4")"; exit=$?
  read_probe "$out" "$exit"
}

probe_port() { # $1 port -> 0 free
  if command -v ss >/dev/null 2>&1; then
    if ss -ltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]$1$"; then
      echo "  x port $1 is already in use" >&2; return 1
    fi
  else
    "$NODE" -e "const net=require('net');const s=net.connect({port:$1,host:'127.0.0.1',timeout:1000});s.on('connect',()=>{s.destroy();process.exit(1)});s.on('error',()=>process.exit(0));setTimeout(()=>process.exit(0),1200)" 2>/dev/null || { echo "  x port $1 is already in use" >&2; return 1; }
  fi
  ok "port $1 is free"
}

# ---- interactive verified ask ------------------------------------------------------

ask_verified() { # $1 label $2 default $3 probe-cmd $4... probe args template (%s = answer)
  local label="$1" default="$2"; shift 2
  while true; do
    local suffix="" v
    [ -n "$default" ] && suffix=" [$default]"
    read -r -p "$label$suffix: " v
    v="$(echo "$v" | tr -d '[:space:]' 2>/dev/null || echo "$v")"
    v="${v%%[[:space:]]*}"
    if [ -z "$v" ] && [ -n "$default" ]; then v="$default"; fi
    if [ -z "$v" ]; then warn "please enter a value"; continue; fi
    case "$v" in
      skip)  return 2 ;;   # deferred
      abort) fail "aborted - nothing was written." ;;
    esac
    break
  done
  while true; do
    if "$@" "$v" >/dev/null 2>&1; then return 0; fi
    "$@" "$v"  # print the real error + hint
    warn "type the value again, 'skip' to defer, or 'abort' to quit"
    read -r -p "$label: " v
    case "$v" in skip) return 2 ;; abort) fail "aborted - nothing was written." ;; esac
    [ -z "$v" ] && [ -n "$default" ] && v="$default"
  done
}

ask_secret() { # $1 label $2 allow-empty(0/1)
  while true; do
    read -r -s -p "  $1 (input hidden; 'none' = empty): " k; echo
    [ "$k" = "none" ] && { k=""; echo "$k"; return 0; }
    [ -n "$k" ] && { echo "$k"; return 0; }
    [ "$2" = "1" ] && { echo ""; return 0; }
    warn "please enter a value or 'none'"
  done
}

# ---- uninstall -----------------------------------------------------------------------

if [ "$UNINSTALL" = "1" ]; then
  step "uninstalling gresy ($UNIT_NAME)"
  [ "$(id -u)" -eq 0 ] || fail "run as root (sudo)."
  if systemctl list-unit-files 2>/dev/null | grep -q "^$UNIT_NAME.service"; then
    systemctl stop "$UNIT_NAME" 2>/dev/null || true
    systemctl disable "$UNIT_NAME" 2>/dev/null || true
    rm -f "$UNIT_FILE"
    systemctl daemon-reload
    ok "unit removed"
  else
    info "  no unit $UNIT_NAME.service found"
  fi
  [ -d "$APP_DIR" ] && { rm -rf "$APP_DIR"; ok "removed $APP_DIR"; }
  [ -d "$UI_DIR" ] && { rm -rf "$UI_DIR"; ok "removed $UI_DIR"; }
  # drop the service user only when no other gresy install remains
  id -u "$SERVICE_USER" >/dev/null 2>&1 && ! ls -d /opt/gresy*/app 2>/dev/null >/dev/null && userdel "$SERVICE_USER" 2>/dev/null
  echo
  echo "kept (your data): $CONFIG_PATH, $LOG_DIR, the database itself."
  echo "Remove those manually if you really want to."
  exit 0
fi

# ---- preflight -------------------------------------------------------------------------

step "gresy $VERSION installer (Linux)"
[ "$(id -u)" -eq 0 ] || fail "run as root (sudo) - systemd unit + /opt + /etc writes."
[ -f "$SERVER_DIR_STAGED/dist/main.js" ] || fail "payload incomplete: server/dist/main.js missing next to this script."
[ -d "$SERVER_DIR_STAGED/node_modules/pg" ] || fail "payload incomplete: server/node_modules missing."
command -v systemctl >/dev/null 2>&1 || fail "systemd required (this installer registers a systemd unit)."
command -v rsync >/dev/null 2>&1 || fail "rsync required (payload mirroring)."

# existing unit / config detection -> fresh vs update
EXISTING_CONFIG=""
[ -f "$CONFIG_PATH" ] && EXISTING_CONFIG="$CONFIG_PATH"
UNIT_EXISTS=0
systemctl list-unit-files 2>/dev/null | grep -q "^$UNIT_NAME\.service" && UNIT_EXISTS=1
# ExecStart drift guard : a stale unit may point somewhere else entirely
# (older layout, manual edit) — the update path below rewrites the unit file
# in place, so a drifted ExecStart is fixed by the rewrite itself; just warn.
if [ "$UNIT_EXISTS" = "1" ] && [ -f "$UNIT_FILE" ]; then
  current_start="$(grep -oP '^ExecStart=\K.*' "$UNIT_FILE" | head -n1)"
  if [ -n "$current_start" ] && [ "$current_start" != "$(command -v node || echo "$NODE") $APP_DIR/server/dist/main.js" ]; then
    warn "existing unit ExecStart points at '$current_start'"
    warn "it will be rewritten to $NODE_BIN $APP_DIR/server/dist/main.js"
  fi
fi
IS_UPDATE=0
[ "$UNIT_EXISTS" = "1" ] && IS_UPDATE=1

if [ "$IS_UPDATE" = "1" ]; then
  info "  existing '$UNIT_NAME' unit detected -> update path (config and data kept)"
  # preserve the operator's config/log locations from the old unit
  if [ -f "$UNIT_FILE" ]; then
    preserved="$(grep -oP 'GRESY_CONFIG=\K[^ ]+' "$UNIT_FILE" | head -n1 | tr -d '"')"
    [ -n "$preserved" ] && [ -f "$preserved" ] && CONFIG_PATH="$preserved" && EXISTING_CONFIG="$preserved"
  fi
elif [ -z "$EXISTING_CONFIG" ]; then
  info "  fresh install -> config will be written to $CONFIG_PATH"
fi

NEED_QUESTIONS=0
{ [ "$IS_UPDATE" = "0" ] && [ -z "$EXISTING_CONFIG" ]; } || [ "$RECONFIGURE" = "1" ] && NEED_QUESTIONS=1

# ---- config questions -------------------------------------------------------------------

CFG_DB=""; CFG_EMB_KIND="ollama"; CFG_EMB_URL="http://localhost:11434"
CFG_EMB_MODEL="nomic-embed-text"; CFG_EMB_DIM=768; CFG_EMB_KEY=""
CFG_CHAT=0; CFG_CHAT_URL=""; CFG_CHAT_MODEL=""; CFG_CHAT_KEY=""
CFG_PORT=8080

if [ "$NEED_QUESTIONS" = "1" ]; then
  step "configuration"
  if [ "$UNATTENDED" = "0" ]; then
    info "  every answer is verified live; type 'skip' to defer a check (the server re-checks on boot),"
    info "  'abort' to exit with nothing written."
  fi

  # --- database (blocking) ---
  if [ -n "$DB_URL" ] && [ "$RECONFIGURE" = "0" ]; then
    info "  probing --db-url ..."
    probe_db "$DB_URL" || fail "unattended: database probe failed - fix the connection string and re-run."
    CFG_DB="$DB_URL"
  elif [ "$UNATTENDED" = "1" ]; then
    fail "unattended: --db-url is required."
  else
    while true; do
      read -r -p "PostgreSQL connection string (postgresql://user:pass@host:5432/db): " ans
      case "$ans" in
        skip)  warn "database skipped - the unit will be enabled but NOT started."; NO_START=1; CFG_DB="postgresql://gresy:password@localhost:5432/gresy"; break ;;
        abort) fail "aborted - nothing was written." ;;
      esac
      [ -z "$ans" ] && continue
      if probe_db "$ans"; then CFG_DB="$ans"; break; fi
      warn "type the value again, 'skip' to defer, or 'abort' to quit"
    done
  fi

  # --- embedding provider (warning-only) ---
  if [ "$UNATTENDED" = "0" ]; then
    read -r -p "Embedding provider kind - ollama or openai [ollama]: " ans
    ans="${ans:-ollama}"
    [ "$ans" = "ollama" ] || [ "$ans" = "openai" ] || fail "embedding kind must be 'ollama' or 'openai'."
    CFG_EMB_KIND="$ans"
    def_url="http://localhost:11434"; def_dim=768; def_model="nomic-embed-text"
    [ "$ans" = "openai" ] && { def_url=""; def_dim=1024; def_model=""; }
    while true; do
      read -r -p "Embedding provider URL${def_url:+ [$def_url]}: " ans
      ans="${ans:-$def_url}"
      case "$ans" in skip) CFG_EMB_URL=""; break ;; abort) fail "aborted - nothing was written." ;; esac
      [ -z "$ans" ] && continue
      if probe_http "$ans" "" "$CFG_EMB_KIND" ""; then CFG_EMB_URL="$ans"; break; fi
      warn "type the value again, 'skip' to defer, or 'abort' to quit"
    done
    if [ -n "$CFG_EMB_URL" ]; then
      read -r -p "Embedding model name${def_model:+ [$def_model]}: " ans; CFG_EMB_MODEL="${ans:-$def_model}"
      read -r -p "Embedding dimension (dim) [$def_dim]: " ans; CFG_EMB_DIM="${ans:-$def_dim}"
      if [ "$CFG_EMB_KIND" = "openai" ]; then CFG_EMB_KEY="$(ask_secret "Embedding API key" 0)"; fi
      probe_http "$CFG_EMB_URL" "$CFG_EMB_KEY" "$CFG_EMB_KIND" "$CFG_EMB_MODEL" || \
        warn "provider check with the chosen model failed - continuing (the server re-checks at boot)."
    else
      warn "embedding provider skipped - the server will warn at boot until configured."
    fi
  elif [ -n "$EMB_KIND" ]; then
    CFG_EMB_KIND="$EMB_KIND"; CFG_EMB_URL="$EMB_URL"; CFG_EMB_MODEL="$EMB_MODEL"
    CFG_EMB_DIM="$EMB_DIM"; CFG_EMB_KEY="$EMB_KEY"
    [ -n "$CFG_EMB_URL" ] && { info "  probing embedding provider..."; probe_http "$CFG_EMB_URL" "$CFG_EMB_KEY" "$CFG_EMB_KIND" "$CFG_EMB_MODEL" || true; }
  else
    fail "unattended: --embedding-kind and friends are required."
  fi

  # --- web chat (optional, warning-only) ---
  if [ "$UNATTENDED" = "0" ]; then
    read -r -p "Enable the web chat? y/N: " ans
    if echo "$ans" | grep -qi "^y"; then
      CFG_CHAT=1
      while true; do
        read -r -p "Chat provider URL (ollama or OpenAI-compatible): " ans
        case "$ans" in skip) CFG_CHAT_URL=""; break ;; abort) fail "aborted - nothing was written." ;; esac
        [ -z "$ans" ] && continue
        if probe_http "$ans" "" "" ""; then CFG_CHAT_URL="$ans"; break; fi
        warn "type the value again, 'skip' to defer, or 'abort' to quit"
      done
      [ -n "$CFG_CHAT_URL" ] || { warn "chat provider skipped - leaving chat disabled."; CFG_CHAT=0; }
      if [ "$CFG_CHAT" = "1" ]; then
        read -r -p "Chat model name: " CFG_CHAT_MODEL
        [ -n "$CFG_CHAT_MODEL" ] || { warn "no chat model - leaving chat disabled."; CFG_CHAT=0; }
      fi
      if [ "$CFG_CHAT" = "1" ]; then
        CFG_CHAT_KEY="$(ask_secret "Chat API key (empty for ollama)" 1)"
        probe_http "$CFG_CHAT_URL" "$CFG_CHAT_KEY" "" "$CFG_CHAT_MODEL" || true
      fi
    fi
  elif [ "$CHAT_ENABLED" = "1" ]; then
    CFG_CHAT=1; CFG_CHAT_URL="$CHAT_URL"; CFG_CHAT_MODEL="$CHAT_MODEL"; CFG_CHAT_KEY="$CHAT_KEY"
    [ -n "$CFG_CHAT_URL" ] && probe_http "$CFG_CHAT_URL" "$CFG_CHAT_KEY" "" "$CFG_CHAT_MODEL" || true
  fi

  # --- port ---
  if [ "$UNATTENDED" = "0" ]; then
    while true; do
      read -r -p "HTTP port [8080]: " ans
      ans="${ans:-8080}"
      case "$ans" in skip) warn "port check skipped - keeping 8080."; ans=8080; break ;; abort) fail "aborted - nothing was written." ;; esac
      if probe_port "$ans"; then CFG_PORT="$ans"; break; fi
      warn "type the port again, 'skip' to keep $ans, or 'abort' to quit"
    done
  else
    CFG_PORT="${PORT:-8080}"
    [ "$PORT" != "0" ] && [ -n "$PORT" ] && probe_port "$PORT" || true
  fi
fi

# ---- crawler engine ------------------------------------------------------------------------

EXISTING_ENGINE="none"
[ -d "$APP_DIR/node_modules/playwright" ] && EXISTING_ENGINE="playwright"
[ -d "$APP_DIR/node_modules/puppeteer" ] && EXISTING_ENGINE="puppeteer"

if [ -z "$CRAWLER" ]; then
  if [ "$UNATTENDED" = "1" ]; then CRAWLER="none"
  elif [ "$NEED_QUESTIONS" = "1" ]; then
    echo
    echo "Crawler backend for feed/url crawls:"
    echo "  1 none        built-in crawler (HTML/sitemap; no browser, fully offline) [default]"
    echo "  2 playwright  JavaScript-heavy sites (downloads Chromium, ~170 MB, needs internet)"
    echo "  3 puppeteer   same idea with Chrome for Testing"
    read -r -p "Choose crawler [1]: " ans
    case "$ans" in 2) CRAWLER="playwright" ;; 3) CRAWLER="puppeteer" ;; *) CRAWLER="none" ;; esac
  else
    CRAWLER="$EXISTING_ENGINE"   # update: keep whatever is installed
  fi
fi
CFG_CRAWLER="$CRAWLER"
info "  crawler: $CRAWLER"

# ---- stop service before touching files ------------------------------------------------------

if [ "$UNIT_EXISTS" = "1" ] && systemctl is-active --quiet "$UNIT_NAME" 2>/dev/null; then
  step "stopping $UNIT_NAME"
  systemctl stop "$UNIT_NAME" || fail "service did not stop - nothing changed; stop it manually and re-run."
  ok "stopped"
fi

# ---- deploy payload -----------------------------------------------------------------------------

step "deploying app to $APP_DIR"
mkdir -p "$APP_DIR" "$UI_DIR" "$LOG_DIR" "$ETC_DIR"

# back up the current unit (rollback anchor)
if [ -f "$UNIT_FILE" ]; then
  cp "$UNIT_FILE" "$UNIT_FILE.bak-$(date +%Y%m%d-%H%M%S)"
  ok "backed up existing unit file"
fi

rsync -a --delete "$SERVER_DIR_STAGED/" "$APP_DIR/server/"
ok "server/ (dist + node_modules) mirrored"
rsync -a --delete "$PAYLOAD_ROOT/ui-dist/" "$UI_DIR/"
ok "ui-dist mirrored"
cp -f "$PAYLOAD_ROOT/config.example.jsonc" "$ETC_DIR/config.example.jsonc" 2>/dev/null || true

# ---- optional crawler engine (install-time, needs internet) ---------------------------------------

ENGINE_CHANGED=0
[ "$CRAWLER" != "$EXISTING_ENGINE" ] && ENGINE_CHANGED=1

if [ "$ENGINE_CHANGED" = "1" ]; then
  if [ "$CRAWLER" = "none" ] && [ "$EXISTING_ENGINE" != "none" ]; then
    step "removing previously installed engine '$EXISTING_ENGINE'"
    rm -rf "$APP_DIR/node_modules/$EXISTING_ENGINE" "$BROWSERS_DIR"
    ok "removed"
  elif [ "$CRAWLER" != "none" ]; then
    step "installing crawler engine '$Crawler' (needs internet)"
    PKG_DIR="$(mktemp -d /tmp/gresy-engine.XXXXXX)"
    echo '{"name":"gresy-engine","private":true,"version":"0.0.0"}' > "$PKG_DIR/package.json"
    if (cd "$PKG_DIR" && npm install "$CRAWLER" --omit=dev --no-audit --no-fund --ignore-scripts >/dev/null 2>&1); then
      mkdir -p "$APP_DIR/node_modules"
      cp -a "$PKG_DIR/node_modules/." "$APP_DIR/node_modules/"
      ok "engine package placed into $APP_DIR/node_modules"
      # browser binaries into <app>/browsers (survives updates)
      mkdir -p "$BROWSERS_DIR"
      case "$CRAWLER" in
        playwright)
          PLAYWRIGHT_BROWSERS_PATH="$BROWSERS_DIR" "$NODE" "$APP_DIR/node_modules/playwright/cli.js" install chromium >/dev/null 2>&1 \
            || warn "browser download failed - the engine may still work if browsers were already present."
          ;;
        puppeteer)
          PUPPETEER_CACHE_DIR="$BROWSERS_DIR" "$NODE" "$APP_DIR/node_modules/puppeteer/install.mjs" >/dev/null 2>&1 \
            || warn "browser download failed - the engine may still work if browsers were already present."
          ;;
      esac
      ok "browser binaries in $BROWSERS_DIR"
    else
      warn "npm install $CRAWLER failed - continuing without the engine (built-in crawler still works)."
      CRAWLER="none"
    fi
    rm -rf "$PKG_DIR"
  fi
fi

# ---- config write (fresh / --reconfigure) -----------------------------------------------------------

if [ "$NEED_QUESTIONS" = "1" ]; then
  step "writing config -> $CONFIG_PATH"
  SECRET="$("$NODE" -e 'console.log(require("crypto").randomBytes(24).toString("hex"))')"
  # built with printf concatenation — a $( holding escaped \" quotes inside a
  # double-quoted assignment confuses bash's parser (unmatched-paren EOF)
  EMB_KEY_LINE=""
  if [ -n "$CFG_EMB_KEY" ]; then
    EMB_KEY_LINE="$(printf '      "apiKey": "%s",' "$(json_str "$CFG_EMB_KEY")")"
  fi
  CHAT_SECTION=""
  if [ "$CFG_CHAT" = "1" ]; then
    case "$CFG_CHAT_URL" in
      http://localhost*|http://127.0.0.1*) CHAT_PROVIDER="ollama" ;;
      *) CHAT_PROVIDER="openai" ;;
    esac
    # built with printf concatenation — a $( inside double quotes holding
    # escaped \" quotes confuses bash's parser (unmatched-paren EOF)
    CHAT_SECTION="$(printf '  "chat": {\n    "enabled": true,\n    "chatModel": {\n      "provider": "%s",\n      "url": "%s",\n      "model": "%s"' "$CHAT_PROVIDER" "$(json_str "$CFG_CHAT_URL")" "$(json_str "$CFG_CHAT_MODEL")")"
    if [ -n "$CFG_CHAT_KEY" ]; then
      CHAT_SECTION="$CHAT_SECTION$(printf ',\n      "apiKey": "%s"' "$(json_str "$CFG_CHAT_KEY")")"
    fi
    CHAT_SECTION="$CHAT_SECTION$(printf '\n    }\n  },\n')"
  fi
  cat > "$CONFIG_PATH" <<EOF
// gresy configuration - written by install.sh on $(date +%Y-%m-%d).
// Edit freely; restart the service after changing database, port, chat or
// embedding entries (the service re-reads the file on every start).
{
  "databaseUrl": "$(json_str "$CFG_DB")",
  "databaseSchema": "public",
EOF
  # embedding/chat sections assembled outside the heredoc (parser-safety, above)
  if [ -n "$CFG_EMB_MODEL" ]; then
    {
      printf '  "embeddingModels": {\n'
      printf '    "%s": {\n' "$(json_str "$CFG_EMB_MODEL")"
      printf '      "provider": "%s",\n' "$CFG_EMB_KIND"
      printf '      "url": "%s",\n' "$(json_str "$CFG_EMB_URL")"
      [ -n "$EMB_KEY_LINE" ] && printf '%s\n' "$EMB_KEY_LINE"
      printf '      "model": "%s",\n' "$(json_str "$CFG_EMB_MODEL")"
      printf '      "dim": %s\n' "$CFG_EMB_DIM"
      printf '    }\n  },\n'
    } >> "$CONFIG_PATH"
  fi
  [ -n "$CHAT_SECTION" ] && printf '%s' "$CHAT_SECTION" >> "$CONFIG_PATH"
  cat >> "$CONFIG_PATH" <<EOF
  "port": $CFG_PORT,
  "host": "::",
  "searchMode": "auto",
  "mcpDiscovery": "public",
  "strictStartup": false,
  "jwtSecret": "$(json_str "$SECRET")",
  "uiDist": "$(json_str "$UI_DIR")",
  "logFile": "$(json_str "$LOG_FILE")",
  "logLevel": "info",
  "logMaxSize": 10485760,
  "logMaxFiles": 5
}
EOF
  # the config holds API keys: root-writable, group-readable by the service user only
  chown root:"$SERVICE_USER" "$CONFIG_PATH" 2>/dev/null || chown root:root "$CONFIG_PATH"
  chmod 640 "$CONFIG_PATH"
  ok "written (permissions 0640 root:gresy)"
fi

# ---- service user + ownership -------------------------------------------------------------------------

id -u "$SERVICE_USER" >/dev/null 2>&1 || useradd --system --home-dir "$INSTALL_ROOT" --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
chown -R "$SERVICE_USER":"$SERVICE_USER" "$APP_DIR" "$UI_DIR" "$LOG_DIR"
[ "$NEED_QUESTIONS" = "0" ] && chown root:"$SERVICE_USER" "$CONFIG_PATH" 2>/dev/null

# ---- systemd unit ---------------------------------------------------------------------------------------

step "registering systemd unit $UNIT_NAME"
NODE_BIN="$(command -v node || echo "$NODE")"
CRAWLER_ENV=""
[ "$CRAWLER" = "playwright" ] && CRAWLER_ENV="Environment=PLAYWRIGHT_BROWSERS_PATH=$BROWSERS_DIR"
[ "$CRAWLER" = "puppeteer" ] && CRAWLER_ENV="Environment=PUPPETEER_CACHE_DIR=$BROWSERS_DIR"

cat > "$UNIT_FILE" <<EOF
[Unit]
Description=gresy knowledge source server v$VERSION
After=network-online.target postgresql.service
Wants=network-online.target

[Service]
Type=simple
User=$SERVICE_USER
WorkingDirectory=$APP_DIR/server
Environment=GRESY_CONFIG=$CONFIG_PATH
Environment=GRESY_LOG_FILE=$LOG_FILE
Environment=NODE_ENV=production
$CRAWLER_ENV
ExecStart=$NODE_BIN $APP_DIR/server/dist/main.js
Restart=on-failure
RestartSec=10s

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
if [ "$UNIT_EXISTS" = "0" ]; then
  [ "$NO_AUTOSTART" = "0" ] && systemctl enable "$UNIT_NAME" && ok "unit enabled (autostart on boot)"
  [ "$NO_AUTOSTART" = "1" ] && ok "unit registered (no autostart, per --no-autostart)"
else
  ok "unit definition updated"
  [ "$NO_AUTOSTART" = "0" ] && systemctl enable "$UNIT_NAME" >/dev/null 2>&1
fi

# ---- start + health ----------------------------------------------------------------------------------------

HEALTH_PORT="$CFG_PORT"
if [ "$NEED_QUESTIONS" = "0" ] && [ -f "$CONFIG_PATH" ]; then
  live_port="$(grep -oP '"port":\s*\K[0-9]+' "$CONFIG_PATH" | head -n1)"
  [ -n "$live_port" ] && HEALTH_PORT="$live_port"
fi

STARTED=0
if [ "$NO_START" = "0" ]; then
  step "starting $UNIT_NAME"
  systemctl start "$UNIT_NAME" || true
  deadline=$((SECONDS + 30))
  while [ $SECONDS -lt $deadline ]; do
    sleep 2
    systemctl is-active --quiet "$UNIT_NAME" || continue
    if "$NODE" -e "fetch('http://127.0.0.1:$HEALTH_PORT/health',{signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then
      STARTED=1; break
    fi
  done
  if [ "$STARTED" = "1" ]; then
    ok "service is running and healthy on port $HEALTH_PORT"
  else
    step "start failed - rolling back"
    bakfile="$(ls -t "$UNIT_FILE".bak-* 2>/dev/null | head -n1)"
    if [ -n "$bakfile" ]; then
      cp "$bakfile" "$UNIT_FILE"
      systemctl daemon-reload
      systemctl restart "$UNIT_NAME" 2>/dev/null || true
      warn "previous unit restored and restarted; the new deployment stays on disk."
    else
      systemctl disable "$UNIT_NAME" 2>/dev/null; rm -f "$UNIT_FILE"; systemctl daemon-reload
      warn "fresh install could not start - unit deregistered; files remain in $APP_DIR."
    fi
    warn "last service log lines:"
    journalctl -u "$UNIT_NAME" -n 8 --no-pager 2>/dev/null | sed 's/^/    /' | while read -r l; do warn "$l"; done
    exit 2
  fi
else
  info "  --no-start: unit enabled but not started (systemctl start $UNIT_NAME when ready)."
fi

# ---- summary -------------------------------------------------------------------------------------------------

step "done"
info "  version : $VERSION"
if [ "$STARTED" = "1" ]; then STATE="running"
elif [ "$NO_START" = "1" ]; then STATE="enabled, not started"
else STATE="kept running"; fi
info "  unit    : $UNIT_NAME.service ($STATE)"
info "  app dir : $APP_DIR"
info "  ui      : $UI_DIR"
info "  config  : $CONFIG_PATH"
info "  logs    : $LOG_FILE (journal: journalctl -u $UNIT_NAME)"
info "  crawler : $CRAWLER"
if [ "$NEED_QUESTIONS" = "1" ]; then
  info ""
  info "  first login: admin / admin  (set a real password immediately)"
  info "  MCP endpoints: http://127.0.0.1:$HEALTH_PORT/mcp/ks/<alias>"
fi
info ""
info "  autostart on boot: $([ "$NO_AUTOSTART" = "0" ] && echo yes || echo no)"

# open the web UI in the default browser on a successful install/update
# (only when a desktop session is actually available)
if [ "$STARTED" = "1" ] && [ "$NO_BROWSER" = "0" ] && [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] && [ "$(id -u)" = "0" ] && [ -n "${SUDO_USER:-}" ]; then
  # running under sudo: open as the invoking desktop user, not root
  URL="http://localhost:$HEALTH_PORT"
  info ""
  info "  opening $URL in your browser..."
  sudo -u "$SUDO_USER" sh -c "command -v xdg-open >/dev/null 2>&1 && xdg-open '$URL' >/dev/null 2>&1 || command -v gio >/dev/null 2>&1 && gio open '$URL' >/dev/null 2>&1" 2>/dev/null || \
    warn "could not open a browser automatically - open $URL manually."
elif [ "$STARTED" = "1" ] && [ "$NO_BROWSER" = "0" ]; then
  info ""
  info "  open http://localhost:$HEALTH_PORT in your browser."
fi
exit 0
