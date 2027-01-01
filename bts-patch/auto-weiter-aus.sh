#!/bin/bash
# Schaltet in BTS das automatische Weiterschieben in BTP ab.
#
# BTS trägt von sich aus einen Sieger in BTP ein, wenn es ein Spiel ohne Spieler für
# „Freilos gegen Freilos“ hält. BTP schiebt dann den Gegner in die nächste Runde – auch
# wenn die leeren Plätze nur noch auf Gruppen- oder Quali-Sieger warten.
#
# Als root in der Konsole der BTS-VM ausführen (das BTS-Verzeichnis wird selbst gefunden):
#
#   curl -fsSL https://raw.githubusercontent.com/frankjuchim/bts-liveticker-v2/main/bts-patch/auto-weiter-aus.sh | bash
#
# Ablauf: Branch und Stand anzeigen → BTS auf dem bisherigen Branch aktualisieren
# (update-bts.sh, mit Sicherung) → Funktion abschalten → BTS neu starten.
# Schalter (nach „bash -s --“):
#   --status      nur anzeigen, nichts ändern
#   --no-update   BTS nicht aktualisieren, nur abschalten
#   --undo        Funktion wieder einschalten (ohne Update)
#   --dir PFAD    BTS-Verzeichnis, falls es nicht gefunden wird
#   --no-restart  BTS nicht neu starten
set -euo pipefail

UPDATE_URL="${UPDATE_URL:-https://raw.githubusercontent.com/frankjuchim/bts-liveticker-v2/main/bts-patch/update-bts.sh}"
SUBJECT="Automatisches Weiterschieben in BTP"   # update-bts.sh erkennt die Commits daran
say() { echo "==> $*"; }
die() { echo "FEHLER: $*" >&2; exit 1; }

# Als Besitzer der Installation ausführen (git und npm sollen nichts root-eigenes anlegen)
as() {
  if [ "$(id -u)" = 0 ] && [ "$OWNER" != root ]; then
    runuser -u "$OWNER" -- env HOME="$OWNER_HOME" PATH="$PATH" "$@"
  else
    "$@"
  fi
}

# Alles in einer Funktion: Bei „curl | bash“ liest so kein Unterprogramm das Skript weg.
main() {
  local STATUS="" UPDATE=1 RESTART=1 MODE=off DIR=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --status) STATUS=1; shift ;;
      --no-update) UPDATE=""; shift ;;
      --undo) MODE=on; UPDATE=""; shift ;;
      --no-restart) RESTART=""; shift ;;
      --dir) DIR="${2:-}"; [ -n "$DIR" ] || die "--dir braucht einen Pfad."; shift 2 ;;
      *) die "Unbekannte Option: $1" ;;
    esac
  done

  # BTS-Verzeichnis: Angabe, aktuelles Verzeichnis, systemd-Dienst, übliche Orte
  if [ -z "$DIR" ]; then
    local d
    for d in "$PWD" "$(systemctl show -p WorkingDirectory --value bts.service 2>/dev/null || true)" \
             /home/*/bts /root/bts /opt/bts; do
      [ -n "$d" ] && [ -f "$d/bts/btp_sync.js" ] && { DIR="$d"; break; }
    done
  fi
  [ -n "$DIR" ] && [ -f "$DIR/bts/btp_sync.js" ] || die "BTS nicht gefunden. Bitte mit --dir /pfad/zu/bts angeben."
  cd "$DIR"; DIR=$(pwd -P)
  OWNER=$(stat -c %U .)
  OWNER_HOME=$(getent passwd "$OWNER" | cut -d: -f6)
  [ "$(id -u)" = 0 ] || [ "$(id -un)" = "$OWNER" ] || die "Bitte als root oder als Benutzer „$OWNER“ ausführen."

  # Liegt BTS z. B. unter /root, kommt der Besitzer selbst nicht an seine Dateien – dann als root
  if [ "$(id -u)" = 0 ] && [ "$OWNER" != root ] &&
     ! runuser -u "$OWNER" -- test -w "$DIR/.git" 2>/dev/null; then
    OWNER=root; OWNER_HOME="${HOME:-/root}"
  fi

  # node aus dem systemd-Dienst verwenden (liegt bei nvm-Installationen nicht im PATH)
  local NODE
  NODE=$(systemctl cat bts.service 2>/dev/null | sed -n 's/^ExecStart=\([^ ]*\/node\) .*/\1/p' | tail -1 || true)
  [ -n "$NODE" ] && [ -x "$NODE" ] && PATH="$(dirname "$NODE"):$PATH"
  export PATH
  as sh -c 'command -v node >/dev/null' || die "node nicht gefunden."
  local GITERR
  GITERR=$(as git rev-parse --git-dir 2>&1 >/dev/null) || die "git funktioniert in $DIR nicht: $GITERR"

  # 1. Wo stehen wir?
  local BRANCH UP BEHIND
  BRANCH=$(as git rev-parse --abbrev-ref HEAD)
  say "BTS in $DIR (Benutzer $OWNER)"
  echo "     Branch:  $BRANCH"
  echo "     Stand:   $(as git log -1 --format='%h vom %cd – %s' --date=short)"
  UP=$(as git rev-parse --abbrev-ref '@{upstream}' 2>/dev/null || true)
  if [ -n "$UP" ]; then
    echo "     Quelle:  $(as git remote get-url "${UP%%/*}" | sed -E 's#//[^/@]*@#//#') ($UP)"
    if as git fetch -q "${UP%%/*}" "${UP#*/}" </dev/null; then
      BEHIND=$(as git rev-list --count 'HEAD..@{upstream}')
      if [ "$BEHIND" = 0 ]; then echo "     Update:  aktuell"; else echo "     Update:  $BEHIND neue Commits verfügbar"; fi
    else
      echo "     Update:  nicht prüfbar (keine Verbindung zu GitHub?)"
    fi
  else
    echo "     Quelle:  keine (Branch ohne Upstream)"
  fi
  if grep -q "auto-weiter-aus" bts/btp_sync.js; then
    echo "     Automatisches Weiterschieben: abgeschaltet"
  elif grep -q "^function _btp_match_is_empty_bye_branch" bts/btp_sync.js; then
    echo "     Automatisches Weiterschieben: AKTIV"
  else
    echo "     Automatisches Weiterschieben: in diesem Stand nicht enthalten"
  fi
  [ -z "$STATUS" ] || return 0

  local BEFORE OLD
  OLD=$(as git rev-parse HEAD)
  BEFORE=$(as git rev-parse "HEAD^{tree}")
  if [ -n "$(as git status --porcelain --untracked-files=no)" ]; then
    as git status --short --untracked-files=no >&2
    die "Im BTS-Verzeichnis gibt es nicht committete Änderungen. Bitte sichern oder verwerfen (git stash), dann erneut ausführen."
  fi

  # 2. Update auf dem bisherigen Branch
  if [ -n "$UPDATE" ]; then
    [ -n "$UP" ] || die "Der Branch $BRANCH hat keine Quelle für Updates. Ohne Update abschalten: --no-update"
    TMP=$(mktemp); trap 'rm -f "$TMP"' EXIT
    curl -fsSL "$UPDATE_URL" -o "$TMP"; chmod 644 "$TMP"
    # Sicherungsordner neben BTS: dort darf der Besitzer evtl. nichts anlegen
    if [ "$(id -u)" = 0 ] && [ ! -d ../bts-backups ]; then
      mkdir ../bts-backups; chown "$OWNER": ../bts-backups
    fi
    say "BTS aktualisieren"
    as bash "$TMP" --no-restart </dev/null || die "Das Update hat nicht geklappt (siehe oben). Nur abschalten: --no-update"
  fi

  # 3. Funktion ab- bzw. wieder einschalten
  say "Automatisches Weiterschieben $([ $MODE = off ] && echo abschalten || echo wieder einschalten)"
  as node - "$MODE" <<'JS'
const fs = require('fs');
const on = process.argv[2] === 'on';
const SYNC = 'bts/btp_sync.js', CONN = 'bts/btp_conn.js';
const strip = s => s.replace(/^\t*\/\/ >>> auto-weiter-aus[\s\S]*?\/\/ <<< auto-weiter-aus\n/gm, '');
let sync = strip(fs.readFileSync(SYNC, 'utf8')), conn = strip(fs.readFileSync(CONN, 'utf8'));
if (!on) {
	const a = /^function _btp_match_is_empty_bye_branch\(.*\) \{\n/m;
	const b = /^\t_send_score\(match\) \{\n\t\treturn new Promise\(resolve => \{\n/m;
	if (!a.test(sync)) {
		if (/auto_bye_winner|winner_only_update/.test(sync)) {
			console.error('Dieser BTS-Stand ist anders aufgebaut – nichts geändert. Bitte melden.');
			process.exit(1);
		}
		console.log('     In diesem BTS-Stand nicht enthalten – nichts abzuschalten.');
		process.exit(0);
	}
	if (!b.test(conn)) {
		console.error('bts/btp_conn.js ist anders aufgebaut – nichts geändert. Bitte melden.');
		process.exit(1);
	}
	sync = sync.replace(a, m => m + `	// >>> auto-weiter-aus: BTS trägt keine Sieger für Spiele ohne Spieler ein
	if (bm) return false;
	// <<< auto-weiter-aus
`);
	conn = conn.replace(b, m => m + `			// >>> auto-weiter-aus: früher vorgemerkte automatische Sieger verwerfen
			if (typeof match.team1_won === 'boolean' && (match.score_status || 'normal') === 'normal' &&
				!match.network_score?.length && Array.isArray(match.setup?.teams) &&
				!match.setup.teams.some(team => team?.players?.length)) {
				if (!match._id) return resolve(true);
				return this.app.db.matches.update({ _id: match._id, tournament_key: this.tkey },
					{ $set: { btp_needsync: false } }, {}, err => resolve(!err));
			}
			// <<< auto-weiter-aus
`);
}
fs.writeFileSync(SYNC, sync);
fs.writeFileSync(CONN, conn);
JS
  if ! as node --check bts/btp_sync.js || ! as node --check bts/btp_conn.js; then
    as git checkout -q -- bts/btp_sync.js bts/btp_conn.js
    die "Ergebnis ist kein gültiges JavaScript – Abschaltung zurückgenommen."
  fi
  if as git diff --quiet -- bts/btp_sync.js bts/btp_conn.js; then
    echo "     Keine Änderung nötig."
  else
    as git add bts/btp_sync.js bts/btp_conn.js
    as git -c user.name=BTS -c user.email=bts@localhost commit -q \
      -m "$SUBJECT $([ $MODE = off ] && echo abgeschaltet || echo wieder eingeschaltet)"
  fi

  # 4. Neustart nur, wenn sich etwas geändert hat
  if [ "$(as git rev-parse "HEAD^{tree}")" = "$BEFORE" ]; then
    say "Nichts geändert – kein Neustart nötig"
  elif [ -z "$RESTART" ]; then
    :
  elif systemctl cat bts.service >/dev/null 2>&1; then
    say "BTS neu starten"
    if [ "$(id -u)" = 0 ]; then systemctl restart bts; else sudo systemctl restart bts </dev/tty; fi
    sleep 5
    systemctl is-active -q bts || die "BTS läuft nach dem Neustart nicht. Meldungen: journalctl -u bts -n 50 – alter Stand war $OLD"
  else
    echo "Bitte BTS jetzt neu starten (kein systemd-Dienst „bts“ gefunden)."
  fi
  say "Fertig: Branch $(as git rev-parse --abbrev-ref HEAD), vorheriger Stand war ${OLD:0:9}"
}

main "$@"
