# Move pipeline

The off-chain half of CULL: collect sealed moves, put one Merkle root on chain per
round, resolve the game, and hand the survivor set to `settle_round`.

```
lock_field / open_commit    on chain, window opens
players sign moves          ed25519 over a readable message — no fee, no transaction
post_commit_root(root)      one transaction, whole field — window shut
draw_seed()                 the round's randomness, from a slot that had not happened yet
post_reveal(uri)            full move set + tree published
settle_round(...)           resolved here, verified against the ladder
```

The order of the middle two is the fairness property, not a formality — see below.

Every round is 60 seconds, so a five-round game finishes in about five minutes.

## Why moves are signed and not transacted

Naive on-chain commit–reveal is 100 players × 5 rounds × 2 transactions — a thousand
wallet approvals a player physically clicks through. Retention dies in round two.

Instead a player signs a message with their wallet — ed25519, no transaction, no fee, and
the text says in plain words what is being sealed. The signature makes the operator unable
to **alter** a move; the Merkle root, posted before anything resolves, makes the operator
unable to **change the set** afterwards. One transaction per round covers the whole field.

## Why the randomness comes from a slot hash, not the root

Three of the five games need randomness — where the doll turns, who is drawn against
whom, which panes are tempered — and so do tie-breaks.

Every draw derives from the round's **seed**, which the program fixes after the moves are
locked, from the hash of the first slot following the commit. It is unknown while the
window is open, unknown to the house while it still holds the moves, and reproducible by
anyone afterwards. "You put me against the strongest team" is an answerable accusation.

It deliberately does *not* come from the commit root, which is the tempting shortcut: the
house computes the root, so a house that also runs players could alter one of their moves,
recompute, and grind until the draw suited it. The root fixes what was played; the seed
fixes what happens; the split is what makes the game fair against the house and not only
against the players. The root README has the mechanism.

`resolveRound` takes the seed as an argument and always has, which is why moving the
randomness from the root to a slot hash changed `games.ts` not at all.

The tie-break in particular is *not* the commit timestamp. Ranking ties by who sealed
first rewards whoever automated their submission to fire the instant the window opens —
exactly the bot behaviour the seat design discourages, and a rule that quietly punishes
the humans you want.

## The games

One sealed choice per round, resolving in seconds. The sequence depends on how many
rounds the field earns, and it always ends on the bridge:

| rounds | sequence |
| --- | --- |
| 1 | Glass Bridge |
| 2 | Red Light → Glass Bridge |
| 3 | Red Light → Honeycomb → Glass Bridge |
| 4 | Red Light → Honeycomb → Marbles → Glass Bridge |
| 5 | Red Light → Honeycomb → Tug of War → Marbles → Glass Bridge |

| game | the choice | the tension |
| --- | --- | --- |
| **Red Light, Green Light** | how far to run, 1–100 | the doll turns at a point nobody knows yet; further ranks higher, past the line is out |
| **Honeycomb** | which shape to cut | circle survives 75% of the time and ranks last; umbrella survives 20% and carries the rest to the top |
| **Tug of War** | how hard to pull, 1–10 | teams of four drawn *after* the window shuts — your fate is not only yours |
| **Marbles** | odd or even | one opponent, named after you commit |
| **Glass Bridge** | eight left/right guesses | the three who get furthest live |

Tug of War scores a team by the **mean** pull, not the sum, so a short team is not doomed
by arithmetic before anyone pulls.

## The ladder

`ladder.ts` decides the shape of a game from the size of the field, and it is the file to
read before changing any of the economics.

- `roundsFor(field)` — 1 to 5 rounds, scaling with `log2(field / 3)`.
- `buildLadder(field)` — a geometric ladder from the field down to three. Rungs round to
  the **nearest even** number, not down: rounding 5.4 down to 5 and then to 4 produced a
  final round that eliminated a single player.
- `refundRungFor(ladder)` — the rung at which a player gets their entry back. Capped at a
  third of the field, so an overshooting rung is skipped rather than eating the podium's
  pot.
- `economics(...)` — the whole table in the root README.

## Moves are durable before they are acknowledged

`store.ts` exists for one reason. Almost all of a game is recoverable from the contract —
the ladder, the open round, who survived what. The moves are not: a player signs them
off-chain, and once `postCommitRoot` puts their Merkle root on chain those signatures are
the only copy of the preimages behind it. Lose them and the round can never be revealed,
never be settled, and never be checked by anyone.

So `submit()` writes to the store before the in-memory map, and both before it resolves:
a move the player was told was accepted is a move that survives. `seal()` records the
root before sending the transaction, for the same reason.

`restore()` is the other half. A round caught mid-window comes back with its moves; a
round already sealed rebuilds the *identical* tree, because `sealRound` orders by player
address rather than by arrival, so the root does not depend on when moves came in or on
what order the database returns them. That is what makes a round that was sealed but not
settled recoverable rather than lost.

SQLite, one file, `synchronous = FULL` — WAL's default of `NORMAL` skips the fsync on
commit, which is the entire guarantee. `MoveStore` is an interface, so Postgres is a
second adapter rather than a rewrite, and it is what a multi-instance deployment needs.

## Layout

| | |
| --- | --- |
| `games.ts` | The five games, their encodings, and how each round resolves |
| `ladder.ts` | Round count, ladder, refund rung, prize maths |
| `merkle.ts` | Leaf and tree construction |
| `signing.ts` | Move signing, and every check a move must pass before the root is posted |
| `primitives.ts` | keccak and little-endian encoding, with no chain library behind it |
| `runner.ts` | Round lifecycle, enforcing the ordering above |
| `store.ts` | Durable moves — SQLite, plus an in-memory store for tests |
| `solana.ts` | The chain layer: PDAs, the Anchor client, chunked settlement |
| `demo/` | Builds, deploys and funds a whole game against a local validator |

`primitives.ts` is why the game logic survived a change of chain. `ladder.ts` needed **zero
changes** going from the EVM to Solana, and `games.ts` needed a hash swap — because neither
of them has ever imported a chain library. Everything that knows Solana exists is in
`solana.ts` and `signing.ts`.

## One bug worth remembering

`gameFor(round, rounds)` — **the round count is required, not defaulted.** The game a
round plays depends on the length of the whole sequence: round 4 of a four-round game is
the Glass Bridge, but round 4 of the five-round sequence is Marbles. It defaulted to five
at three separate call sites, and the decisive one was inside `validatePick` — so in any
four-round game the validator checked every move against the wrong game and rejected all
of them.

Two of the three were easy to spot. The third was found only by grepping every call site,
and without it the fix would not have worked. `PickContext.rounds` is now mandatory so the
mistake is a type error rather than a silent wrong answer.

## Run a whole game

```bash
npm run session
```

Spawns a validator, builds and deploys the program, mints a token, funds bots and sets the
terms. It opens **no session** — the web app does that, and every one after it, so the demo
exercises the same path production will rather than a shortcut only the demo takes.
Ctrl-C tears the chain down.

## Tests

```bash
npm test
```

125 tests. The one that matters is `test/program.test.ts`: it spawns its own validator,
preloads the program, and plays whole sessions through it — every attack the program is
supposed to refuse, plus the money arithmetic at the end. It runs on its own ports, so it
passes while a game is running.

It found a real hole on its first run. `open_session` guards against a second lobby beside
a live one, but the guard sat on an **optional** account — and an omitted optional account
is a constraint that never runs, so the operator could open one by naming nothing.

Run `cargo build-sbf --arch v3` in the repo root first; the suite loads the built program
and refuses to start without it. The arch matters — see the root README.

One thing worth knowing about the tree: unlike the EVM version, **nothing verifies a Merkle
proof on chain**. The program stores the root as a commitment and the tree is published at
reveal, so proofs are checked off chain by anyone who cares. That removes a whole class of
drift — there is only one implementation of the leaf format now — and it moves the burden
of checking onto the reveal being published, which is the operator's obligation.

## Before a real game

- **There is no HTTP surface here.** `submit()` is a method, not an endpoint — the web
  app calls it in-process.
- **Bots are not resisted.** The 60 "players" in the demo are keys the house drives, and
  nothing currently distinguishes them from people.
