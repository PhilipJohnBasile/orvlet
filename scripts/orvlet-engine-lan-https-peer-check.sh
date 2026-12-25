#!/bin/sh
# Second-device check for Orvlet's HTTPS LAN sharing (specs/orvlet-engine-lan-sharing.md, "HTTPS").
# Run it on ANOTHER device on the same network (a Mac, Linux machine or any POSIX shell with curl
# and openssl), not on the sharing Mac:
#
#   sh orvlet-engine-lan-https-peer-check.sh https://<address>:<port>/v1 /path/to/exported-certificate.pem
#
# It asks for the LAN key (Settings > Model library > Engine > Copy key) without echoing it; when
# standard input is not a terminal it reads the key from the first line of standard input. The key
# is kept in a private temporary file that is removed on exit and never placed on a command line.
# Checks: the certificate's SHA-256 fingerprint (compare it with Settings), HTTPS with the exported
# certificate and its public key pinned, no key is refused (401), the model list, one short
# streamed chat, and that the share cannot be reached without the exported certificate.
set -u
umask 077

fail() { printf 'Peer check failed: %s\n' "$1" >&2; exit 1; }

[ $# -eq 2 ] || fail "usage: sh $0 https://<address>:<port>/v1 <exported-certificate.pem>"
base=${1%/}
pem=$2
case "$base" in
  https://*/v1) ;;
  *) fail "the address must be the https://…/v1 address shown in Settings" ;;
esac
case "$base" in
  *'?'* | *'#'* | *@*) fail "the address must not contain a query, a fragment or credentials" ;;
esac
command -v curl >/dev/null 2>&1 || fail "curl is required"
command -v openssl >/dev/null 2>&1 || fail "openssl is required"
[ -r "$pem" ] || fail "cannot read $pem"
grep -q -- '-----BEGIN CERTIFICATE-----' "$pem" || fail "$pem is not a PEM certificate"
if grep -q -- 'PRIVATE KEY-----' "$pem"; then fail "$pem contains a private key; use the exported public certificate"; fi

d=$(mktemp -d 2>/dev/null || mktemp -d -t orvletpeer) || fail "cannot make a temporary folder"
trap 'rm -rf "$d"' EXIT INT TERM

if [ -t 0 ]; then
  printf 'LAN key (input hidden): '
  stty -echo
  IFS= read -r key || key=
  stty echo
  printf '\n'
else
  IFS= read -r key || key=
fi
printf '%s' "$key" | grep -Eq '^orvlet-lan-[0-9a-f]{64}$' || fail "that does not look like the LAN key shown by the sharing Mac"
printf 'Authorization: Bearer %s\n' "$key" > "$d/auth"
key=

fingerprint=$(openssl x509 -in "$pem" -noout -fingerprint -sha256 | sed 's/^.*=//')
pin=$(openssl x509 -in "$pem" -noout -pubkey | openssl pkey -pubin -outform DER 2>/dev/null | openssl dgst -sha256 -binary | openssl base64)
[ -n "$pin" ] || fail "cannot read the certificate's public key"
printf 'Certificate SHA-256 fingerprint: %s\n' "$fingerprint"
printf 'Compare it with the fingerprint in Settings on the sharing Mac before trusting the results.\n'
printf 'This device: %s\n' "$(uname -sr)"

failed=0
check() { # name, expected, actual
  if [ "$2" = "$3" ]; then printf 'PASS %s\n' "$1"; else printf 'FAIL %s (expected %s, got %s)\n' "$1" "$2" "$3"; failed=1; fi
}

out=$(curl -sS --connect-timeout 10 --max-time 60 --cacert "$pem" --pinnedpubkey "sha256//$pin" -o "$d/models.json" -w '%{http_code} %{local_ip}' -H @"$d/auth" "$base/models" 2>"$d/err")
code=$?
check "HTTPS with the exported certificate and pinned key (curl exit)" 0 "$code"
[ "$code" -eq 0 ] || sed 's/^/  /' "$d/err"
if [ "$code" -eq 28 ] || [ "$code" -eq 7 ]; then
  printf '  No TCP connection (curl %s). Check that sharing is on with this address and port, that this\n' "$code"
  printf '  device is on the same Wi-Fi/Ethernet network as the address, that the network does not isolate\n'
  printf '  clients, and that Orvlet is allowed in System Settings > Privacy & Security > Local Network.\n'
  printf '  An HTTPS share answers only devices that reach the Mac on the network that owns its address:\n'
  printf '  a virtual machine or Internet Sharing client on that Mac must use the address of its own network.\n'
  printf '  If this device is on the same Wi-Fi or Ethernet network and still times out while an HTTP share\n'
  printf '  on the same address answers it, that is an Orvlet bug: please report it.\n'
fi
check "model list (HTTP status)" 200 "${out%% *}"
seen=${out#* }
printf "This device's address as seen by the share: %s\n" "${seen:-unknown (no connection)}"
model=
if [ -s "$d/models.json" ]; then
  model=$(tr ',{' '\n\n' < "$d/models.json" | sed -n 's/^[[:space:]]*"id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)
fi
printf 'First model: %s\n' "${model:-none}"

nokey=$(curl -sS --connect-timeout 10 --max-time 20 --cacert "$pem" --pinnedpubkey "sha256//$pin" -o /dev/null -w '%{http_code}' "$base/models" 2>/dev/null)
check "request without the key is refused" 401 "$nokey"
curl -sS --connect-timeout 10 --max-time 20 -o /dev/null -H @"$d/auth" "$base/models" 2>/dev/null
check "the share is untrusted without the exported certificate (curl exit 60)" 60 "$?"

if [ -n "$model" ]; then
  printf '{"model":"%s","messages":[{"role":"user","content":"Reply with exactly: ORVLET_LAN_PEER_ACCEPTED"}],"max_tokens":32,"temperature":0,"stream":true,"chat_template_kwargs":{"enable_thinking":false}}' "$model" > "$d/chat.json"
  curl -sS --connect-timeout 10 -N --max-time 180 --cacert "$pem" --pinnedpubkey "sha256//$pin" -H @"$d/auth" -H 'Content-Type: application/json' \
    -H 'Accept: text/event-stream' --data-binary @"$d/chat.json" -o "$d/chat.sse" "$base/chat/completions" 2>/dev/null
  check "streamed chat (curl exit)" 0 "$?"
  grep -q '^data: \[DONE\]' "$d/chat.sse" 2>/dev/null
  check "streamed chat ended with [DONE]" 0 "$?"
  text=$(sed -n 's/.*"content"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$d/chat.sse" | tr -d '\n' | cut -c1-200)
  printf 'Streamed answer: %s\n' "$text"
  [ -n "$text" ]
  check "the shared model answered with text" 0 "$?"
else
  check "a loaded model is listed" yes no
fi

if [ "$failed" -eq 0 ]; then
  printf 'Peer HTTPS check passed. On the sharing Mac, confirm this address appears in the clients list.\n'
else
  printf 'Peer HTTPS check failed.\n'
fi
exit "$failed"
