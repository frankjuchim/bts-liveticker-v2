#!/bin/bash
# Installiert die HTTPS-Bridge des BTS-Livetickers auf dem BTS-Rechner – für Hallen, aus denen
# keine WebSocket-Verbindung nach draußen geht. Am besten im BTS-Verzeichnis ausführen:
#
#   curl -fsSL https://raw.githubusercontent.com/frankjuchim/bts-liveticker-v2/main/bts-patch/bridge/install-bridge.sh | bash -s -- https://btslive.example.de
#
# Danach in BTS als Ticker-URL eintragen:  ws://localhost:8099/update   (Passwort wie bisher)
#
# Optionen: --port 8099   --host 0.0.0.0 (wenn BTS in Docker/auf anderem Rechner läuft)
#           --uninstall   (Bridge entfernen; danach in BTS wieder die direkte Ticker-URL eintragen)
# Ein Proxy der Halle wird aus HTTPS_PROXY übernommen, falls beim Aufruf gesetzt.
# Erneut ausführen = Bridge aktualisieren.
set -euo pipefail

BRIDGE_URL="${BRIDGE_URL:-https://raw.githubusercontent.com/frankjuchim/bts-liveticker-v2/main/bts-patch/bridge/bts-bridge.js}"
SERVICE=bts-liveticker-bridge
TICKER=""; PORT=8099; HOST=127.0.0.1; UNINSTALL=""
while [ $# -gt 0 ]; do
  case "$1" in
    --port) PORT="$2"; shift 2 ;;
    --host) HOST="$2"; shift 2 ;;
    --uninstall) UNINSTALL=1; shift ;;
    http://*|https://*) TICKER="${1%/}"; shift ;;
    *) echo "Unbekannte Option: $1" >&2; exit 1 ;;
  esac
done

SUDO=""
[ "$(id -u)" = 0 ] || SUDO="sudo"
if [ "$(id -u)" = 0 ]; then DIR=/opt/$SERVICE; else DIR="$HOME/$SERVICE"; fi
HAS_SYSTEMD=""
command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ] && HAS_SYSTEMD=1

if [ -n "$UNINSTALL" ]; then
  if [ -n "$HAS_SYSTEMD" ]; then
    $SUDO systemctl disable --now $SERVICE 2>/dev/null || true
    $SUDO rm -f /etc/systemd/system/$SERVICE.service
    $SUDO systemctl daemon-reload
  fi
  rm -rf "$DIR"
  echo "Bridge entfernt. In BTS wieder die direkte Ticker-URL eintragen (wss://<ticker>/ws/update)."
  exit 0
fi

[ -n "$TICKER" ] || { echo "Bitte die Adresse des Tickers angeben, z. B.: … | bash -s -- https://btslive.example.de" >&2; exit 1; }
command -v node >/dev/null || { echo "node nicht gefunden (wird von BTS ohnehin gebraucht)." >&2; exit 1; }

echo "==> Bridge nach $DIR"
mkdir -p "$DIR"
curl -fsSL "$BRIDGE_URL" -o "$DIR/bts-bridge.new.js"
node --check "$DIR/bts-bridge.new.js"
mv "$DIR/bts-bridge.new.js" "$DIR/bts-bridge.js"

# Paket „ws“: aus BTS nehmen, sonst selbst installieren
BTS_DIR=""
if [ -f bts/ticker_conn.js ] && [ -d node_modules/ws ]; then
  BTS_DIR="$(pwd)"
  echo "==> Nutze „ws“ aus BTS ($BTS_DIR)"
elif [ ! -d "$DIR/node_modules/ws" ]; then
  echo "==> Installiere „ws“"
  (cd "$DIR" && npm install --no-audit --no-fund --loglevel=error ws@8 >/dev/null)
fi

PROXY="${HTTPS_PROXY:-${https_proxy:-}}"
cat > "$DIR/bridge.env" <<ENV
TICKER_URL=$TICKER
BRIDGE_PORT=$PORT
BRIDGE_HOST=$HOST
BTS_DIR=$BTS_DIR
HTTPS_PROXY=$PROXY
NO_PROXY=${NO_PROXY:-${no_proxy:-}}
ENV

if [ -n "$HAS_SYSTEMD" ]; then
  echo "==> Dienst $SERVICE einrichten (startet automatisch mit dem Rechner)"
  $SUDO tee /etc/systemd/system/$SERVICE.service >/dev/null <<UNIT
[Unit]
Description=BTS-Liveticker HTTPS-Bridge
After=network-online.target
Wants=network-online.target

[Service]
User=$(id -un)
WorkingDirectory=$DIR
EnvironmentFile=$DIR/bridge.env
ExecStart=$(command -v node) $DIR/bts-bridge.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT
  $SUDO systemctl daemon-reload
  $SUDO systemctl enable $SERVICE >/dev/null 2>&1
  $SUDO systemctl restart $SERVICE
  sleep 1
  systemctl is-active --quiet $SERVICE && echo "==> Bridge läuft" || { echo "Bridge startet nicht – Protokoll: journalctl -u $SERVICE -n 30" >&2; exit 1; }
else
  echo "==> Kein systemd gefunden – Bridge bitte so starten (z. B. in screen/tmux):"
  echo "     set -a; . $DIR/bridge.env; set +a; node $DIR/bts-bridge.js"
fi

SHOWN_HOST=localhost
[ "$HOST" = "0.0.0.0" ] && SHOWN_HOST="<IP dieses Rechners>"
cat <<TXT

Fertig. Jetzt in BTS (Turnier bearbeiten → Ticker) eintragen:
    Ticker-URL:  ws://$SHOWN_HOST:$PORT/update
    Passwort:    wie bisher (das Ticker-Passwort)

Status der Bridge:  curl http://localhost:$PORT/
Protokoll:          journalctl -u $SERVICE -f
Im Admin-Panel des Tickers steht danach „verbunden über HTTPS-Bridge“.
TXT
