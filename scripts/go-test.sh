#!/usr/bin/env bash
set -e

pattern=$(go run scripts/quarantine.go -mode skip)
if [[ -n "$pattern" ]]; then
  exec go test -skip "$pattern" ./...
fi
exec go test ./...
