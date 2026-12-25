#!/bin/sh
# Copies the release runner to a local folder and signs it ad hoc with the virtualization entitlement.
# For local development and acceptance tests only; packaged builds sign with the app's identity.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
destination=${1:?usage: sign-dev-helper.sh <output-folder>}
mkdir -p "$destination"
install -m 0755 "$here/.build/release/orvlet-isolated-vm" "$destination/orvlet-isolated-vm"
codesign --force --sign - --options runtime --entitlements "$here/orvlet-isolated-vm.entitlements" "$destination/orvlet-isolated-vm"
codesign -d --entitlements - --xml "$destination/orvlet-isolated-vm" >/dev/null
echo "$destination/orvlet-isolated-vm"
