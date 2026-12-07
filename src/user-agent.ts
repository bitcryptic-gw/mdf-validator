/**
 * user-agent.ts — identify the validator to the sites it probes.
 *
 * Override with MDF_VALIDATOR_UA when a run needs a specific string (the
 * ProofLines interop run uses its own). Not a secret, so an env var is fine.
 *
 * The version comes from version.ts: the UA said 0.2.0 through the whole 0.3.0
 * release because it was a second literal. One constant, two readers.
 */
import { VERSION } from "./version.ts";

export const USER_AGENT =
  process.env.MDF_VALIDATOR_UA ?? `mdf-validator/${VERSION} (+https://github.com/bitcryptic-gw/mdf)`;
