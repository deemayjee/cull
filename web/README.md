# CULL — the app

A playable game against a real local chain. Pledge into the pot, play the rounds, watch
the cut land.

```bash
# terminal 1 — spawns a validator, builds and deploys, mints, funds bots
cd backend && npm run session

# terminal 2 — opens the first lobby, and every one after it
cd web && npm run dev     # → http://localhost:3400
```

Ctrl-C in terminal 1 tears the chain down. Re-run it for a fresh chain — you do not need to
restart it between games, because the sessions keep coming on their own.

## Demo build vs deployment

Four things make this playable on a laptop and would be catastrophic in production: a
faucet that mints to anyone who asks, an endpoint that hands the browser a private key,
sixty house-run bots, and an operator key sitting in a JSON file beside the source.

They are not deleted, because deletion is not protection — someone adds a debug faucet
six months from now and ships it. They are gated in `lib/mode.ts`, and the gate **fails
closed**: demo features need an explicit opt-in *and* a non-production build, and the
default in every other case is off.

| | demo (`npm run dev`) | deployment (`npm run build && npm start`) |
| --- | --- | --- |
| `POST /api/faucet` | mints | **404** |
| `testKey` in `/api/config` | served | **absent**, so the browser never offers it |
| house bots | fill the lobby | **none** |
| configuration | `.session.json`, keys in plaintext | **environment only** |

A production server with nothing configured refuses rather than falling back:
`RPC_URL is not set — a deployment is configured by environment`. It will not read
`.session.json` even if the file is sitting right there.

### Deploying

Set `RPC_URL`, `PROGRAM_ID`, `MINT`, `TREASURY`, `CAPACITY`, `HOLD`, `ENTRY_FEE`,
`RAKE_BPS`, `DECIMALS` and `OPERATOR_KEY` — `.env.example` in the repo root documents each
one. Everything but the last is public; the last should come from a secret store, and it
is the reason configuration moved out of a file.

### Two consequences worth deciding on

**No bots means no lobby.** `MIN_FIELD` is 12, so a deployment needs twelve real players
before a game can start. Nothing here solves a cold start.

**Bots in production would be worse.** The house running players is the house playing its
own customers, and it takes a share of the pot either way. The seed is no longer something
the operator can grind — it comes from a slot hash drawn after the moves are locked (see
the root README) — so this is now a conflict-of-interest problem rather than a rigging one.
It is still a good enough reason for the flag to default off rather than be a tuning knob.

## What is real here

All of it. The browser signs moves with ed25519, the operator seals them into a Merkle root
and posts it on chain, the round's randomness is drawn from a slot that had not happened
when that root went up, settlement writes the survivor set to the real program, and every
prize and returned entry is sent automatically the moment the session closes. The game
logic is imported straight from `../backend/src` rather than copied, so the pipeline you
play against is the one the 125 backend tests cover.

The only fiction is the opponents: 60 of the players are bots the house drives.

## The house runs itself

There is no operator button. `lib/server-season.ts` is a timer-driven state machine —
lobby, window, results, finished — advanced lazily on every read, so it needs no
background interval and survives Next's hot reloads.

| phase | seconds | what happens |
| --- | --- | --- |
| `lobby` | 60 | Bots walk in one at a time so the pot visibly climbs. You pledge whenever. |
| `window` | 60 | Everyone commits a move. Bots move immediately; you have the whole minute. |
| `results` | 9 | Root posted, moves revealed, survivors written on chain. |
| `finished` | 20 | `finalize`, then every prize and every returned entry is **sent** — and then the next lobby opens. |

The loop has no end. When a session finishes and the podium has been shown, the house opens
the next one and starts again.

A step that fails is recorded and retried on the next tick rather than taking the reads
down with it — one bad transaction used to 503 every poll and brick the whole app.

### The house asks the chain, it does not trust its own memory

Everything the house believes about a game in progress is re-derived from the contract,
because it repeatedly turned out that a call could succeed on chain and still throw
locally. Every such case wedged the game permanently until the recovery path stopped
guessing:

- `startSession` reads the phase before calling `lock_field`, which is a one-shot — a
  transient after it landed used to leave the house convinced the lobby was still open,
  and every retry died on a lock that had already succeeded.
- `afterResults` decides whether the game is over from `settled_round`, not from a local
  counter. A round that opened on chain but threw before its window went up was otherwise
  indistinguishable from a finished game, and the house would try to `finalize` a session
  with a round still in flight.
- `resume()` picks a game up wherever the chain left it: the ladder, the open round, and
  the survivors of the last settled round. The moves come from `.data/moves.db`, written
  before a player is ever told a move was accepted — so a `kill -9` mid-round loses
  nothing, and a round that was sealed but not settled rebuilds to the same root and
  carries straight to settlement.

## Two things that will bite anyone reading this code

Both are the same shape: a package that behaves differently depending on which loader is
looking at it.

**Anchor's CommonJS means two opposite things.** Node's ESM loader hands the whole module
back as `default` and offers no named exports; webpack, which bundles this file into the
Next server, puts the named exports on the namespace and leaves `default` undefined. A
plain default import works under one and throws under the other, so `solana.ts` takes
whichever the loader actually filled in. The failure mode is nasty: the backend's own tests
pass while every API route 500s at import time, and because the throw happens during module
evaluation the route's error handler never runs — the browser gets an HTML error page and
reports `Unexpected token '<'`.

**Webpack applies Anchor's browser mapping while building for the server.** Anchor maps
`NodeWallet` to an empty stub for browsers, and webpack honours that even when the target
is Node, so `new Wallet(...)` becomes "Wallet is not a constructor" on a path that only
ever runs in Node. `next.config.mjs` requires Anchor at runtime instead of bundling it —
the same treatment `better-sqlite3` needs, and for the same reason: the import arrives from
`../backend`, so Next's own matcher never sees the package.

## The wallet

Wallet Standard discovery (`lib/wallet.ts`) — the same idea as EIP-6963 on the EVM side and
there for the same reason: a single `window.solana` slot means whichever extension loads
last wins and the others become invisible. Extensions register asynchronously and some
register late, so the page keeps listening rather than reading once at mount.

There is an irony worth recording. The first user-facing bug this project ever hit was
Phantom refusing a custom EVM chain. Phantom is a Solana wallet, and the audience this game
is for mostly holds one. On this chain it is a first-class citizen.

## Screens

| | |
| --- | --- |
| `Lobby` | The countdown, the pot climbing, one button — and **one transaction**. An SPL transfer names the owner as authority in the instruction, so there is no allowance to grant first: the approve-then-join step is structurally absent, not worked around. Signed in the browser, so the bunk is the player's action and never the operator's. |
| `Arena` | Per-game controls: a run-distance track for Red Light, shape cards for Honeycomb, eight left/right panels for the Bridge. |
| `Results` | The verdict, the reveal, and the board centred on the cut line rather than the top. |
| `Finished` | The podium, your own run, and your money — already sent. There is no claim button unless the push could not reach you. |

## API

| | |
| --- | --- |
| `GET /api/state` | Everything the page renders. Advances the house clock as a side effect. |
| `POST /api/move` | A signed move for the open round. |
| `POST /api/faucet` | Local only. Hands a fresh wallet enough to hold and to pledge. |
| `POST /api/tx` | An unsigned transaction for the browser to sign. Pledging, normally — the two payout actions are a fallback for a push that could not land. |
| `GET /api/config` | RPC, program id, the live session, the mint. |

## Not built

- **Spectator betting.** Never started.
- **A deployment.** The program builds and deploys cleanly now, but it has only ever been
  deployed to a local validator. The faucet and the bot keys are local-only by
  construction, so a real deployment starts with no players at all.
- **A headless smoke test.** There was one, driving a whole game through the HTTP API the
  way the browser does. It died with the pick-based design and has been removed rather
  than left to rot; the four routes above are currently only exercised by playing.
