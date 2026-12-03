use anchor_lang::prelude::{pubkey, Pubkey};

// The Stake Pool program the staker calls. The devnet stake pool runs under its own deployment of it.
#[cfg(feature = "devnet")]
pub const STAKE_POOL_PROGRAM_ID: Pubkey = pubkey!("5d33x6gSAps926kRDBuM4DwXXZq3sJrVU9tsH5ReTXpE");
#[cfg(not(feature = "devnet"))]
pub const STAKE_POOL_PROGRAM_ID: Pubkey = pubkey!("SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy");

pub const ANCHOR_DISCRIMINATOR: usize = 8;

pub const ONE_SOL: u64 = 1_000_000_000; // 1 SOL in lamports

/// Minimum amount of staked lamports required in a validator stake account to
/// allow for merges without a mismatch on credits observed
pub const MINIMUM_ACTIVE_STAKE: u64 = 1_000_000;
