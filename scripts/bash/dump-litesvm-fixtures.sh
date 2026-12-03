#!/usr/bin/env bash
#
# Dumps the on-chain programs the LiteSVM tests load (see tests/litesvm/index.ts) into
# tests/litesvm/fixtures. Run it to refresh the fixtures after a mainnet upgrade of either program.
#
# Usage: just dump-fixtures               # from mainnet-beta
#        RPC_URL=<url> just dump-fixtures

set -euo pipefail

OUT_DIR="$(cd "$(dirname "$0")/../.." && pwd)/tests/litesvm/fixtures"
RPC_URL="${RPC_URL:-mainnet-beta}"

mkdir -p "$OUT_DIR"

dump_program() {
  echo "Dumping program $1 -> $2"
  solana program dump "$1" "$OUT_DIR/$2" --url "$RPC_URL"
}

dump_program SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy spl_stake_pool.so
dump_program metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s mpl_token_metadata.so

echo "Done. Fixtures saved to $OUT_DIR"
echo "Checksums (record them in $OUT_DIR/README.md):"
shasum -a 256 "$OUT_DIR"/*.so
