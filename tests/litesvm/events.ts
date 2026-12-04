/**
 * Anchor event helpers. The Staker program emits events through event-CPI, so an event is the
 * data of an inner instruction (8-byte event-CPI discriminator, then the Borsh-encoded event),
 * which the LiteSVM connection exposes through `getTransaction` the way the RPC does.
 */
import * as anchor from "@coral-xyz/anchor";
import { Staker } from "../../target/types/staker";

/** The first event named `eventName` emitted by the transaction `signature`, or undefined. */
export async function getEvent(
  program: anchor.Program<Staker>,
  signature: string,
  eventName: string
): Promise<anchor.Event | undefined> {
  const result = await program.provider.connection.getTransaction(signature, {
    commitment: "confirmed",
    maxSupportedTransactionVersion: 0,
  });
  if (!result || !result.meta || !result.meta.innerInstructions) {
    throw new Error(`Transaction ${signature} not found or invalid.`);
  }
  return result.meta.innerInstructions
    .flatMap(({ instructions }) => instructions)
    .map((instruction) => {
      const ixData = anchor.utils.bytes.bs58.decode(instruction.data);
      return program.coder.events.decode(anchor.utils.bytes.base64.encode(ixData.subarray(8)));
    })
    .find((event) => event !== null && event.name === eventName);
}
