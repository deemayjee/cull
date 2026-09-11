/**
 * The line between a demo and a deployment.
 *
 * Some of what makes this playable on a laptop is catastrophic in production: a faucet
 * that mints to anyone who asks, an endpoint that hands the browser a private key, sixty
 * house-run bots, and an operator key sitting in a JSON file next to the source.
 *
 * Deleting that code is not the protection it looks like. Someone adds a debug faucet
 * six months from now, forgets, and ships it. So the rule is enforced here instead, and
 * it fails closed: demo features require an explicit opt-in **and** a non-production
 * build. Neither alone is enough, and the default in every other case is off.
 */
export const DEMO =
  process.env.NODE_ENV !== "production" && process.env.LAST_THREE_DEMO === "1";

/** Throw rather than serve, for routes that must never exist in a deployment. */
export function demoOnly(what: string): void {
  if (!DEMO) throw new Error(`${what} is disabled outside a demo build`);
}
