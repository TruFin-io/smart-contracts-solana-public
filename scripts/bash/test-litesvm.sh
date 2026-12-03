#!/usr/bin/env bash
#
# Runs the LiteSVM test suite against the last build (`just build`).
#
#   scripts/bash/test-litesvm.sh            every tests/*.test.ts
#   scripts/bash/test-litesvm.sh staking    tests/staking.test.ts only

set -euo pipefail
cd "$(dirname "$0")/../.."

name="${1:-*}"

# `bun run` honours the `#!/usr/bin/env node` shebang of ts-mocha, so the tests run on whichever
# Node is first on PATH. Fail early when it is older than the Node 24 the repo pins (.nvmrc,
# package.json engines): an older Node once crept onto the CI PATH from a third-party action.
node_version="$(node --version)"
IFS=. read -r node_major _ <<< "${node_version#v}"
if (( node_major < 24 )); then
  echo "error: Node.js >= 24 is required to run the tests, found ${node_version} ($(command -v node))" >&2
  exit 1
fi

# Node >= 22.18 strips TypeScript types natively, which lets mocha's import()-first file loading
# bypass ts-node and fail on the CommonJS test files ("Cannot use import statement outside a
# module"). Disabling it sends the files back through ts-node, as before.
export NODE_OPTIONS="${NODE_OPTIONS:-} --no-experimental-strip-types"

exec bun run ts-mocha -p ./tsconfig.json -t 1000000 tests/${name}.test.ts
