#!/usr/bin/env bash

set -u

# Default configuration. It can also be overridden by environment variables
# or command-line options; run this script with --help for details.
DNS_SERVER="${DNS_SERVER:-211.137.191.26}"
TARGET_DOMAIN="${TARGET_DOMAIN:-baidu.com}"
CURL_URL="${CURL_URL:-}"
INTERVAL="${INTERVAL:-2}"
TIMEOUT="${TIMEOUT:-5}"

usage() {
  cat <<'EOF'
Usage: dns-ping.sh [options]

Continuously and concurrently test DNS, curl, and ping over IPv4 and IPv6.

Options:
  -s, --dns-server IP     DNS server to query
  -d, --domain NAME       Target domain
  -u, --url URL           URL requested by curl (default: https://DOMAIN/)
  -i, --interval SEC      Seconds between rounds (default: 2)
  -t, --timeout SEC       Timeout for each check (default: 5)
  -h, --help              Show this help

Environment variables:
  DNS_SERVER, TARGET_DOMAIN, CURL_URL, INTERVAL, TIMEOUT

Examples:
  ./dns-ping.sh -s 8.8.8.8 -d example.com
  DNS_SERVER=223.5.5.5 TARGET_DOMAIN=example.com ./dns-ping.sh
EOF
}

url_was_set=0
if [[ -n "$CURL_URL" ]]; then
  url_was_set=1
fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    -s|--dns-server)
      [[ $# -ge 2 ]] || { echo "Missing value for $1" >&2; exit 2; }
      DNS_SERVER="$2"
      shift 2
      ;;
    -d|--domain)
      [[ $# -ge 2 ]] || { echo "Missing value for $1" >&2; exit 2; }
      TARGET_DOMAIN="$2"
      shift 2
      ;;
    -u|--url)
      [[ $# -ge 2 ]] || { echo "Missing value for $1" >&2; exit 2; }
      CURL_URL="$2"
      url_was_set=1
      shift 2
      ;;
    -i|--interval)
      [[ $# -ge 2 ]] || { echo "Missing value for $1" >&2; exit 2; }
      INTERVAL="$2"
      shift 2
      ;;
    -t|--timeout)
      [[ $# -ge 2 ]] || { echo "Missing value for $1" >&2; exit 2; }
      TIMEOUT="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ "$url_was_set" -eq 0 ]]; then
  CURL_URL="https://${TARGET_DOMAIN}/"
fi

for command_name in dig curl ping; do
  if ! command -v "$command_name" >/dev/null 2>&1; then
    echo "Required command not found: $command_name" >&2
    exit 1
  fi
done

if ! [[ "$INTERVAL" =~ ^[0-9]+([.][0-9]+)?$ ]] || ! [[ "$TIMEOUT" =~ ^[1-9][0-9]*$ ]]; then
  echo "INTERVAL must be a non-negative number and TIMEOUT must be a positive integer." >&2
  exit 2
fi

if [[ -t 1 && -z "${NO_COLOR:-}" ]]; then
  GREEN=$'\033[32m'
  RED=$'\033[31m'
  CYAN=$'\033[36m'
  RESET=$'\033[0m'
else
  GREEN=''
  RED=''
  CYAN=''
  RESET=''
fi
OK_LABEL="${GREEN}OK${RESET}"
FAIL_LABEL="${RED}FAIL${RESET}"

tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/dns-ping.XXXXXX")" || exit 1
cleanup() {
  rm -rf -- "$tmp_dir"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

dns_check() {
  local family record_type output status query_time answers detail
  family="$1"
  record_type="$2"
  output="$(dig @"$DNS_SERVER" "$TARGET_DOMAIN" "$record_type" \
    +time="$TIMEOUT" +tries=1 +noall +comments +answer +stats 2>&1)"
  status="$(printf '%s\n' "$output" | sed -n 's/.*status: \([^,]*\).*/\1/p' | head -n 1)"
  query_time="$(printf '%s\n' "$output" | sed -n 's/^;; Query time: //p' | head -n 1)"
  answers="$(printf '%s\n' "$output" | awk '!/^;/ && NF >= 5 { printf "%s%s", sep, $5; sep="," }')"

  if [[ "$status" == "NOERROR" ]]; then
    printf '[DNS%s] %s   | server=%s type=%s time=%s answer=%s\n' \
      "$family" "$OK_LABEL" "$DNS_SERVER" "$record_type" \
      "${query_time:-unknown}" "${answers:--}"
  else
    detail="$(printf '%s\n' "$output" | awk 'NF { line=$0 } END { print line }')"
    printf '[DNS%s] %s | server=%s type=%s status=%s detail=%s\n' \
      "$family" "$FAIL_LABEL" "$DNS_SERVER" "$record_type" \
      "${status:-no-response}" "${detail:-no response}"
  fi
}

curl_check() {
  local family metrics exit_code
  family="$1"
  metrics="$(curl -"$family" --insecure --silent --show-error --location --output /dev/null \
    --connect-timeout "$TIMEOUT" --max-time "$TIMEOUT" \
    --write-out 'code=%{http_code} connect=%{time_connect}s total=%{time_total}s remote=%{remote_ip}' \
    "$CURL_URL" 2>&1)"
  exit_code=$?

  if [[ "$exit_code" -eq 0 ]]; then
    printf '[CURL%s] %s   | %s url=%s\n' "$family" "$OK_LABEL" "$metrics" "$CURL_URL"
  else
    printf '[CURL%s] %s | exit=%s detail=%s url=%s\n' \
      "$family" "$FAIL_LABEL" "$exit_code" "$metrics" "$CURL_URL"
  fi
}

ping_check() {
  local family output exit_code rtt detail
  family="$1"
  if [[ "$(uname -s)" == "Darwin" && "$family" == "4" ]]; then
    output="$(ping -n -c 1 -W "$((TIMEOUT * 1000))" "$TARGET_DOMAIN" 2>&1)"
    exit_code=$?
  elif [[ "$(uname -s)" == "Darwin" ]] && command -v ping6 >/dev/null 2>&1; then
    output="$(ping6 -n -c 1 -W "$((TIMEOUT * 1000))" "$TARGET_DOMAIN" 2>&1)"
    exit_code=$?
  elif [[ "$(uname -s)" == "Darwin" ]]; then
    output="IPv6 ping command not found: ping6"
    exit_code=127
  else
    output="$(ping -"$family" -n -c 1 -W "$TIMEOUT" "$TARGET_DOMAIN" 2>&1)"
    exit_code=$?
  fi
  rtt="$(printf '%s\n' "$output" | sed -n 's/.*time=\([^ ]*\).*/\1/p' | head -n 1)"

  if [[ "$exit_code" -eq 0 ]]; then
    printf '[PING%s] %s   | host=%s time=%s\n' \
      "$family" "$OK_LABEL" "$TARGET_DOMAIN" "${rtt:-unknown}"
  else
    detail="$(printf '%s\n' "$output" | awk 'NF { line=$0 } END { print line }')"
    printf '[PING%s] %s | host=%s exit=%s detail=%s\n' \
      "$family" "$FAIL_LABEL" "$TARGET_DOMAIN" "$exit_code" "${detail:-no response}"
  fi
}

printf '%sDNS connectivity monitor%s\n' "$CYAN" "$RESET"
printf '  DNS server : %s\n  Domain     : %s\n  URL        : %s\n  Interval   : %ss\n' \
  "$DNS_SERVER" "$TARGET_DOMAIN" "$CURL_URL" "$INTERVAL"
echo "  Note       : curl and ping use the operating system resolver"
echo "  Stop       : Ctrl+C"

round=0
while true; do
  round=$((round + 1))
  printf '\n%s[%s] Round %d%s\n' "$CYAN" "$(date '+%Y-%m-%d %H:%M:%S')" "$round" "$RESET"

  dns_check 4 A >"$tmp_dir/dns4" & dns4_pid=$!
  dns_check 6 AAAA >"$tmp_dir/dns6" & dns6_pid=$!
  curl_check 4 >"$tmp_dir/curl4" & curl4_pid=$!
  curl_check 6 >"$tmp_dir/curl6" & curl6_pid=$!
  ping_check 4 >"$tmp_dir/ping4" & ping4_pid=$!
  ping_check 6 >"$tmp_dir/ping6" & ping6_pid=$!

  wait "$dns4_pid" "$dns6_pid" "$curl4_pid" "$curl6_pid" "$ping4_pid" "$ping6_pid"
  sed 's/^/  /' \
    "$tmp_dir/dns4" "$tmp_dir/dns6" \
    "$tmp_dir/curl4" "$tmp_dir/curl6" \
    "$tmp_dir/ping4" "$tmp_dir/ping6"
  sleep "$INTERVAL"
done
