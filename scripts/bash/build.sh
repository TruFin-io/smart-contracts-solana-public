#!/usr/bin/env bash

# This script builds the Staker program for a cluster.
#
# The devnet stake pool runs under its own deployment of the Stake Pool program, so a devnet build compiles
# STAKE_POOL_PROGRAM_ID for it (the `devnet` feature).
#
# USAGE:
#   ./scripts/bash/build.sh [CLUSTER] [ANCHOR_FLAGS...]
#
# ARGUMENTS:
#   CLUSTER          Target cluster: localnet, devnet or mainnet (default: mainnet)
#   ANCHOR_FLAGS     Any additional flags to pass to anchor build
#
# EXAMPLES:
#   ./scripts/bash/build.sh                     # Build for mainnet
#   ./scripts/bash/build.sh devnet              # Build for devnet
#   ./scripts/bash/build.sh mainnet --verifiable

set -euo pipefail

readonly RED='\033[0;31m'
readonly GREEN='\033[0;32m'
readonly BLUE='\033[0;34m'
readonly NC='\033[0m' # No Color

print_info()    { echo -e "${BLUE}[INFO]${NC} $1"; }
print_success() { echo -e "${GREEN}[SUCCESS]${NC} $1"; }
print_error()   { echo -e "${RED}[ERROR]${NC} $1"; }

CLUSTER="mainnet"
ANCHOR_EXTRA_FLAGS=()

if [ $# -gt 0 ] && [[ "$1" != -* ]]; then
  CLUSTER="$1"
  shift
fi
ANCHOR_EXTRA_FLAGS=("$@")

case "$CLUSTER" in
  localnet|devnet|mainnet) ;;
  *)
    print_error "Unknown cluster: $CLUSTER"
    print_error "Valid clusters: localnet, devnet, mainnet"
    exit 1
    ;;
esac

BUILD_CMD=(anchor build --program-name staker)
if [ ${#ANCHOR_EXTRA_FLAGS[@]} -gt 0 ]; then
  BUILD_CMD+=("${ANCHOR_EXTRA_FLAGS[@]}")
fi
if [ "$CLUSTER" = "devnet" ]; then
  BUILD_CMD+=(-- --features staker/devnet)
fi

print_info "Cluster: $CLUSTER"
print_info "Running: ${BUILD_CMD[*]}"
echo ""

if ! "${BUILD_CMD[@]}"; then
  echo ""
  print_error "Build failed"
  exit 1
fi

echo ""
print_success "Build completed successfully for $CLUSTER"
