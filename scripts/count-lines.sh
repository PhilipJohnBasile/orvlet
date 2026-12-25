#!/bin/bash
# Over the scanning project 400 to do .ts The documents (excluding node_modules, dist, rpc, bundled-resources)

find . -name "*.ts" \
  -not -path "*/node_modules/*" \
  -not -path "*/dist/*" \
  -not -path "*/rpc/*" \
  -not -path "*/bundled-resources/*" \
  -not -path "*/.e2e-home/*" \
  -exec wc -l {} + \
  | awk '$1 > 400 {print $1, $2}' \
  | sort -rn