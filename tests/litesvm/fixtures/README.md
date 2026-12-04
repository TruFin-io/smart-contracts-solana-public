# LiteSVM program fixtures

On-chain programs loaded into every test VM (see `tests/litesvm/index.ts`), dumped from
mainnet-beta with `just dump-fixtures` (scripts/bash/dump-litesvm-fixtures.sh). The Staker program itself is not a fixture:
the tests load the freshly built `target/deploy/staker.so`.

| file | program | dumped | sha256 |
|---|---|---|---|
| `spl_stake_pool.so` | SPL Stake Pool `SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy` | 2026-11-16 | `71f5918f08cb9314b814ca6ffce4bf31ffbb7887bbd7e87cf0b79907ebc71ba3` |
| `mpl_token_metadata.so` | Metaplex Token Metadata `metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s` | 2026-11-10 | `31f0a627dba051a938de650464e55cc5397a4be0fd496929c1f9cf02fe5e9011` |

Refresh after a mainnet upgrade of either program: run the dump script, which prints the new
checksums, and update this table in the same commit so the change is reviewable.
