use crate::error::ErrorCode;
use anchor_lang::prelude::*;
use solana_stake_interface as stake;

/// Rejects a validator whose pool stake is deactivating or inactive (e.g. after the
/// permissionless `DeactivateDelinquent`). The Stake Pool only checks that the validator list
/// entry is `Active`, and a transient created on such a validator can never merge, so every
/// merge-mode `UpdateValidatorListBalance` would fail on it. The Stake Pool's CPI, which callers
/// make after this, checks that this is the validator's stake account.
pub(crate) fn require_validator_stake_active(validator_stake_account: &AccountInfo) -> Result<()> {
    require_keys_eq!(
        *validator_stake_account.owner,
        stake::program::ID,
        ErrorCode::ValidatorStakeNotActive
    );
    match stake::state::StakeStateV2::deserialize(
        &mut &validator_stake_account.try_borrow_data()?[..],
    ) {
        Ok(stake::state::StakeStateV2::Stake(_, validator_stake, _))
            if validator_stake.delegation.deactivation_epoch == u64::MAX =>
        {
            Ok(())
        }
        _ => err!(ErrorCode::ValidatorStakeNotActive),
    }
}
