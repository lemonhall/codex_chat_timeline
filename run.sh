#!/usr/bin/env bash
set -euo pipefail

# One-command launcher for macOS/Linux.
node "$(dirname "$0")/server.mjs"
