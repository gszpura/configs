#!/usr/bin/env bash
# Build, test and install Scheduled Site Blocker without Node or npm.
#
#   ./install.sh              test, build, sign for AMO unlisted, open installer
#   ./install.sh --xpi        test and build an unsigned XPI for temporary use
#   ./install.sh --test       run the in-browser logic tests only
#   ./install.sh --integration [--boundary]
#                             run the real-Firefox end-to-end test
#
# Signing credentials (never printed by this script):
#   Put them in a .env file next to this script (git-ignored, chmod 600):
#     AMO_API_KEY=...       AMO "JWT Issuer" / Wystawca JWT
#     AMO_API_SECRET=...    AMO "JWT Secret" / Klucz tajny JWT
#   or export those variables in the shell. Already-exported values win over
#   .env. The file is parsed as data, never sourced or printed.
# Get them at https://addons.mozilla.org/developers/addon/api/key/
#
# Environment switches:
#   SKIP_TESTS=1   package/sign without running logic tests
#   NO_OPEN=1      do not launch Firefox after signing
#   AMO_APPROVAL_TIMEOUT=900  seconds to wait for AMO signing

set -euo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"

usage() {
  sed -n '2,/^set -euo pipefail$/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
}

MODE="install"
EXTRA_ARGS=()
for arg in "$@"; do
  case "$arg" in
    --xpi) MODE="xpi" ;;
    --test) MODE="test" ;;
    --integration) MODE="integration" ;;
    --boundary) EXTRA_ARGS+=("--boundary") ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $arg" >&2; usage >&2; exit 2 ;;
  esac
done

if ! command -v python3 >/dev/null 2>&1; then
  echo "python3 is required (no Node or npm is used)." >&2
  exit 1
fi

run_logic_tests() {
  if command -v geckodriver >/dev/null 2>&1; then
    python3 tests/run_tests.py
    return 0
  fi
  if [ "${SKIP_TESTS:-0}" = "1" ]; then
    echo "Skipping logic tests (SKIP_TESTS=1)."
    return 0
  fi
  if [ "$MODE" = "test" ]; then
    echo "geckodriver is required to run the logic tests. Install geckodriver and retry." >&2
    return 2
  fi
  echo "Warning: geckodriver not found; skipping in-browser logic tests." >&2
}

# Read only the four recognised credential keys from .env as data. Do not
# source the file: values are never evaluated as shell code, and nothing from
# it is printed. Shell variables that are already set take precedence.
load_dotenv_file() {
  local file="$HERE/.env"
  [ -f "$file" ] || return 0

  if [ -n "$(find "$file" -maxdepth 0 -perm /077 2>/dev/null || true)" ]; then
    echo "Warning: $file is readable by other users. Run: chmod 600 \"$file\"" >&2
  fi

  local line key value
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    line="${line#"${line%%[![:space:]]*}"}"

    case "$line" in
      ''|'#'*) continue ;;
    esac

    if [[ "$line" == export[[:space:]]* ]]; then
      line="${line#export}"
      line="${line#"${line%%[![:space:]]*}"}"
    fi

    [[ "$line" == *=* ]] || continue
    key="${line%%=*}"
    key="${key%"${key##*[![:space:]]}"}"
    value="${line#*=}"
    value="${value#"${value%%[![:space:]]*}"}"

    case "$key" in
      AMO_API_KEY|AMO_API_SECRET|WEB_EXT_API_KEY|WEB_EXT_API_SECRET) ;;
      *) continue ;;
    esac

    if [[ "$value" =~ ^\"([^\"]*)\" ]]; then
      value="${BASH_REMATCH[1]}"
    elif [[ "$value" =~ ^\'([^\']*)\' ]]; then
      value="${BASH_REMATCH[1]}"
    else
      value="${value%"${value##*[![:space:]]}"}"
    fi

    if [ -z "${!key:-}" ]; then
      printf -v "$key" '%s' "$value"
      export "$key"
    fi
  done < "$file"
}

case "$MODE" in
  test)
    run_logic_tests
    exit $?
    ;;
  integration)
    python3 tests/integration_test.py "${EXTRA_ARGS[@]}"
    exit $?
    ;;
esac

if [ "${SKIP_TESTS:-0}" != "1" ]; then
  run_logic_tests || exit $?
fi

XPI="$(python3 scripts/build.py)"
VERSION="$(python3 -c 'import json; print(json.load(open("extension/manifest.json"))["version"])')"
echo "Built: $XPI"
echo "Fresh installs include YouTube (allowed Mon–Sat 16:00–18:00) with Shorts always blocked."

if [ "$MODE" = "xpi" ]; then
  cat <<EOF

Unsigned XPI ready for temporary testing:

  $XPI

Firefox Release will not keep unsigned add-ons after a restart. To load it
temporarily: open about:debugging#/runtime/this-firefox, choose
"Load Temporary Add-on…", and select the XPI above (or extension/manifest.json).

For a persistent installation run ./install.sh with AMO API credentials.
EOF
  exit 0
fi

load_dotenv_file

if [ -z "${AMO_API_KEY:-}" ] && [ -n "${WEB_EXT_API_KEY:-}" ]; then
  export AMO_API_KEY="$WEB_EXT_API_KEY"
fi
if [ -z "${AMO_API_SECRET:-}" ] && [ -n "${WEB_EXT_API_SECRET:-}" ]; then
  export AMO_API_SECRET="$WEB_EXT_API_SECRET"
fi

if [ -z "${AMO_API_KEY:-}" ] || [ -z "${AMO_API_SECRET:-}" ]; then
  cat >&2 <<EOF

AMO credentials are not set, so the unsigned XPI cannot be signed.

One-time setup:
  1. Sign in at https://addons.mozilla.org/ and create API credentials:
     https://addons.mozilla.org/developers/addon/api/key/
  2. Either create a git-ignored .env next to this script (chmod 600):
       AMO_API_KEY=...
       AMO_API_SECRET=...
     or export them in this shell:
       export AMO_API_KEY='...'
       export AMO_API_SECRET='...'
  3. Re-run: ./install.sh

The unsigned XPI is at $XPI. For temporary testing without signing:
  ./install.sh --xpi
EOF
  exit 1
fi

SIGNED="$HERE/dist/site-scheduler-${VERSION}-signed.xpi"
python3 scripts/sign_amo.py "$XPI" --output "$SIGNED"

if [ "${NO_OPEN:-0}" != "1" ] && command -v firefox >/dev/null 2>&1; then
  echo
  echo "Opening the signed add-on in Firefox. Confirm with “Add” to finish the install."
  nohup firefox "$SIGNED" >/dev/null 2>&1 &
else
  echo
  echo "Signed XPI: $SIGNED"
  echo "Open it in Firefox (about:addons → Install Add-on From File…) and confirm with “Add”."
fi
