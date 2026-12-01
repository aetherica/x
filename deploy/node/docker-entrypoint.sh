#!/bin/sh
# Starts a private Tor SOCKS5h listener for DL04 when TOR_ENABLED=1.
# The listener is bound to loopback only; it is never exposed as a public proxy.
set -eu

if [ "${TOR_ENABLED:-0}" = "1" ]; then
	TOR_DIR="${DATA_DIR:-/data}/tor"
	TOR_LOG="$TOR_DIR/tor.log"
	mkdir -p "$TOR_DIR"
	chmod 700 "$TOR_DIR"
	# Never trust a previous container's persisted bootstrap marker.
	: > "$TOR_LOG"
	# Keep Tor in the foreground as a child so the current process's bootstrap
	# state and diagnostics are visible. Do not daemonize and do not open a public SOCKS port.
	tor --SocksPort 127.0.0.1:9050 --DataDirectory "$TOR_DIR" --Log "notice stdout" --RunAsDaemon 0 > "$TOR_LOG" 2>&1 &
	TOR_PID=$!
	tail -n 0 -F "$TOR_LOG" &
	TAIL_PID=$!
	i=0
	until grep -q "Bootstrapped 100%" "$TOR_LOG"; do
		if ! kill -0 "$TOR_PID" 2>/dev/null; then
			echo "Tor exited before bootstrap completed; last Tor log lines follow:" >&2
			tail -n 50 "$TOR_LOG" >&2 || true
			exit 1
		fi
		i=$((i + 1))
		if [ "$i" -gt 240 ]; then
			echo "Tor did not bootstrap within 240 seconds; refusing to start with a non-functional onion route." >&2
			tail -n 50 "$TOR_LOG" >&2 || true
			kill "$TOR_PID" 2>/dev/null || true
			exit 1
		fi
		sleep 1
	done
	echo "Tor bootstrap completed; SOCKS5h is ready on 127.0.0.1:9050."
fi

exec "$@"
