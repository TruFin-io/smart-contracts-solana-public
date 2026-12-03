#!/usr/bin/env bash
#
# Prints the versions of the tools the build and the tests depend on.

set -uo pipefail

show() {
  local version
  version=$($2 2>/dev/null | head -1) || version="not installed"
  printf "%-8s %s\n" "$1" "${version:-not installed}"
}

show node   "node --version"
show bun    "bun --version"
show just   "just --version"
show rustc  "rustc --version"
show cargo  "cargo --version"
show solana "solana --version"
show anchor "anchor --version"
