import * as anchor from "@coral-xyz/anchor";
import { assert } from "chai";
import { Staker } from "../../target/types/staker";
import { getEvent } from "./events";

/**
 * Awaits `promise`, which must reject, and checks the failure. When the program raised an Anchor
 * error, `expected` must be its code (`"NotAuthorized"`) or number: nothing else is consulted. When
 * it did not (an SPL or system program failure surfaced through the logs), a string must appear in
 * the error message or the program logs (`"already in use"`) and a number must be the custom
 * program error code (`0` for "account already in use" from the system program).
 * Returns the error for further assertions.
 */
export async function expectError(promise: Promise<unknown>, expected?: string | number): Promise<any> {
  let error: any;
  try {
    await promise;
  } catch (e) {
    error = e;
  }
  if (error === undefined) {
    assert.fail(expected === undefined ? "expected the transaction to fail" : `expected the transaction to fail with ${expected}`);
  }
  if (expected === undefined) return error;

  const code: string | undefined = error?.error?.errorCode?.code;
  const number: number | undefined = error?.error?.errorCode?.number;
  const logs: string[] = error?.logs ?? error?.transactionLogs ?? error?.simulationResponse?.logs ?? [];
  const text = [error?.transactionMessage, error?.message, String(error), ...logs].filter(Boolean).join("\n");

  const isAnchorError = code !== undefined;
  const matches = isAnchorError
    ? (typeof expected === "number" ? number : code) === expected
    : typeof expected === "number"
      ? new RegExp(`custom program error: 0x${expected.toString(16)}(?![0-9a-fA-F])`).test(text)
      : text.includes(expected);
  assert.isTrue(
    matches,
    `expected a failure matching ${JSON.stringify(expected)}, got ${code ?? number ?? "no Anchor error"}:\n${text}`
  );
  return error;
}

/** Renders an event field the way the suite compares them: keys and BNs by string, enums by shape. */
function render(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (typeof value === "object" && typeof (value as { toString?: unknown }).toString === "function") {
    const s = (value as { toString: () => string }).toString();
    if (s !== "[object Object]") return s;
  }
  return JSON.stringify(value);
}

/**
 * Asserts that transaction `signature` emitted `eventName`, with each field of `fields` equal to
 * the event's (public keys, BNs and numbers by value, enum variants by shape). Returns the event.
 */
export async function assertEvent(
  program: anchor.Program<Staker>,
  signature: string,
  eventName: string,
  fields: Record<string, unknown> = {}
): Promise<anchor.Event> {
  const event = await getEvent(program, signature, eventName);
  assert.ok(event, `transaction ${signature} did not emit ${eventName}`);
  for (const [name, expected] of Object.entries(fields)) {
    const actual = (event.data as Record<string, unknown>)[name];
    assert.isDefined(actual, `event ${eventName} has no field ${name}`);
    assert.strictEqual(render(actual), render(expected), `event ${eventName}.${name}`);
  }
  return event;
}

/** Asserts that an Anchor account does not exist (closed or never created). */
export async function assertAccountClosed(fetch: Promise<unknown>, label: string): Promise<void> {
  try {
    await fetch;
  } catch (e) {
    assert.include(String(e), "Account does not exist", label);
    return;
  }
  assert.fail(`${label}: account should not exist`);
}
