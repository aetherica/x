#!/bin/sh
# Starts private Tor and (optionally) loopback-only Firefox WebDriver services.
set -eu

TOR_PID=""
TAIL_PID=""
GECKO_PID=""
GECKO_LOG_PID=""
APP_PID=""

cleanup() {
  [ -z "$APP_PID" ] || kill "$APP_PID" 2>/dev/null || true
  [ -z "$GECKO_PID" ] || kill "$GECKO_PID" 2>/dev/null || true
  [ -z "$GECKO_LOG_PID" ] || kill "$GECKO_LOG_PID" 2>/dev/null || true
  [ -z "$TOR_PID" ] || kill "$TOR_PID" 2>/dev/null || true
  [ -z "$TAIL_PID" ] || kill "$TAIL_PID" 2>/dev/null || true
}
on_signal() {
  exit_code="$1"
  if [ -n "$APP_PID" ]; then
    kill -TERM "$APP_PID" 2>/dev/null || true
    wait "$APP_PID" 2>/dev/null || true
    APP_PID=""
  fi
  cleanup
  exit "$exit_code"
}
trap cleanup EXIT
trap 'on_signal 0' TERM
trap 'on_signal 130' INT

if [ "${TOR_ENABLED:-0}" = "1" ]; then
  TOR_DIR="${DATA_DIR:-/data}/tor"
  TOR_LOG="$TOR_DIR/tor.log"
  mkdir -p "$TOR_DIR"
  chmod 700 "$TOR_DIR"
  : > "$TOR_LOG"
  tor --SocksPort 127.0.0.1:9050 --DataDirectory "$TOR_DIR" --Log "notice stdout" --RunAsDaemon 0 > "$TOR_LOG" 2>&1 &
  TOR_PID=$!
  tail -n 0 -F "$TOR_LOG" &
  TAIL_PID=$!
  i=0
  until grep -q "Bootstrapped 100%" "$TOR_LOG"; do
    if ! kill -0 "$TOR_PID" 2>/dev/null; then
      echo "Tor exited before bootstrap completed; refusing to start application." >&2
      tail -n 50 "$TOR_LOG" >&2 || true
      exit 1
    fi
    i=$((i + 1))
    if [ "$i" -gt 240 ]; then
      echo "Tor did not bootstrap within 240 seconds; refusing to start application." >&2
      tail -n 50 "$TOR_LOG" >&2 || true
      exit 1
    fi
    sleep 1
  done
  echo "Tor bootstrap completed; SOCKS5h ready on 127.0.0.1:9050."
fi

if [ "${AETHERICA_BROWSER_MCP_ENABLED:-0}" = "1" ] || [ "${AETHERICA_BROWSER_MCP_ENABLED:-false}" = "true" ]; then
  if [ "${AETHERICA_BROWSER_PROVIDER_ORDER:-hyperbrowser}" = "geckodriver" ]; then
    EGRESS_MODE="${AETHERICA_BROWSER_EGRESS_MODE:-}"
    if [ -z "$EGRESS_MODE" ]; then
      if [ -n "${TOR_SOCKS_URL:-}" ]; then EGRESS_MODE="tor"; fi
    fi
    case "$EGRESS_MODE" in
      tor)
        if [ "${TOR_ENABLED:-0}" != "1" ] || [ "${TOR_SOCKS_URL:-}" != "socks5h://127.0.0.1:9050" ]; then
          echo "GeckoDriver Browser MCP in tor mode requires TOR_ENABLED=1 and TOR_SOCKS_URL=socks5h://127.0.0.1:9050." >&2
          exit 1
        fi
        ;;
      managed-proxy)
        # The Node runtime starts the loopback managed egress proxy and fails closed if it cannot.
        ;;
      *)
        echo "AETHERICA_BROWSER_EGRESS_MODE must be tor or managed-proxy for the geckodriver provider." >&2
        exit 1
        ;;
    esac
    geckodriver --host 127.0.0.1 --port 4444 --log info > "${DATA_DIR:-/data}/geckodriver.log" 2>&1 &
    GECKO_PID=$!
    tail -n 0 -F "${DATA_DIR:-/data}/geckodriver.log" &
    GECKO_LOG_PID=$!
    i=0
    until curl -fsS http://127.0.0.1:4444/status >/dev/null 2>&1; do
      if ! kill -0 "$GECKO_PID" 2>/dev/null; then
        echo "GeckoDriver exited before becoming ready." >&2
        tail -n 50 "${DATA_DIR:-/data}/geckodriver.log" >&2 || true
        exit 1
      fi
      i=$((i + 1))
      if [ "$i" -gt 30 ]; then
        echo "GeckoDriver did not become ready within 30 seconds." >&2
        exit 1
      fi
      sleep 1
    done
    echo "Firefox WebDriver ready on loopback 127.0.0.1:4444; browser egress mode: ${EGRESS_MODE} (direct fallback disabled)."
    if [ "${AETHERICA_BROWSER_PREFLIGHT:-0}" = "1" ] && [ "$EGRESS_MODE" = "tor" ]; then node /app/deploy/node/browser-preflight.mjs; fi
  fi
fi

"$@" &
APP_PID=$!
wait "$APP_PID"
