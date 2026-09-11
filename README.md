# CULL — the program

A lobby fills, the doors shut, and whoever is inside plays elimination games until three
are left. This repo is the on-chain half: the pot, the round state machine, and
settlement.

Chain: **Solana**. An Anchor program in `programs/last-three`. Everything below runs today
against a local validator; nothing has been deployed to devnet or mainnet.

```
lobby closes ──▶ 43 → 22 → 12 → 6 → 3
                  R1   R2   R3   R4
```

The ladder is **not fixed in advance**. It is built from whoever actually turned up, so a
lobby of 20 plays three rounds and a lobby of 250 plays five. A game runs about five
minutes: 60 seconds per round, plus a short results pause. When it ends, the next lobby
opens — the game is a loop, not an event.

## The economics

Every player pledges the same entry into a shared pot. The house takes **3%**. The top
three split the rest 50 / 30 / 20 — and everyone who survives as far as the *refund rung*
gets their entry back, which is what turns a 3%-of-players hit rate into something a
player will sit down for twice.

| field | rounds | ladder | entries returned | any payout | 1st place |
| --- | --- | --- | --- | --- | --- |
| 12 | 2 | 12 → 6 → 3 | 3 | 50% | 43,200 |
| 20 | 3 | 20 → 10 → 6 → 3 | 3 | 30% | 82,000 |
| 32 | 4 | 32 → 18 → 10 → 6 → 3 | 7 | 31% | 120,200 |
| 50 | 5 | 50 → 28 → 16 → 10 → 6 → 3 | 7 | 20% | 207,500 |
| 100 | 5 | 100 → 50 → 24 → 12 → 6 → 3 | 21 | 24% | 380,000 |
| 250 | 5 | 250 → 104 → 42 → 18 → 8 → 3 | 39 | 17% | 1,017,500 |

*10,000-token entry, 3% rake, no house seed. Regenerate with `backend/src/ladder.ts`.*

Two things the rake is not: it is not the business on its own, and it is not free to
raise. The **hold requirement** — tokens a player must hold but never spends — is the
demand the platform actually creates, and it only exists while people keep playing. A
rake high enough to empty a bankroll in a hundred games buys a few hours of revenue and
costs the holding. `MAX_RAKE_BPS` caps it at 10% so a misconfigured session cannot go
further; 3% is the number this is tuned for.

## Either token program

The program takes the **token interface**, not a fixed token program, so the mint can be
classic SPL or Token-2022. That is not future-proofing for its own sake: most memecoins
minted today are Token-2022, and a program pinned to `TokenkegQ…` rejects them on *every*
instruction — pledging, payouts, the rake. Since `Config.mint` is frozen at `initialize`
and there is no way to change it, discovering that afterwards means redeploying.

Two consequences worth knowing:

- **The token program is read from the mint, never assumed.** An associated token address
  derived against the wrong program is a different address — not an error, just an account
  nobody's money is in. The House reads the mint's owner once, at attach.
- **Transfers are `transfer_checked`.** It is what Token-2022 expects, and it makes the
  mint and its decimals something the token program verifies rather than something this
  program has to be trusted to have got right.

What the mint still must not do is **charge a transfer fee** — the pot is measured by what
lands in the vault, so a fee would make it promise more than it can pay.

## One program, many sessions

A session is a **PDA**, not a deployment. `open_session` derives the next one from an
incrementing id, and the pot is an SPL token account owned by that session PDA.

This matters more than it sounds. The obvious design — a fresh contract per game — costs a
full redeploy every five minutes for a program that never changes. As a PDA it costs one
account. It also means a player approves nothing: an SPL transfer names the owner as the
authority in the instruction itself, so joining is **one transaction**, not approve-then-
join.

## What the program does — and deliberately does not

**It does not score the games.** Who beat the doll, who cut the shape, who got furthest
across the bridge — that is decided off chain from moves the players signed, and the
operator submits the survivor set each round.

What the program does is make that submission **verifiable and non-retroactive**:

| Attack | What stops it |
| --- | --- |
| Change a player's move after the window shuts | Merkle root is posted before anything resolves; the tree is published at reveal |
| Resurrect an eliminated player | `settle_round` requires every survivor to have survived round *n−1* |
| Seat a confederate mid-game | Survivors must already hold a seat in **this** session |
| List one survivor twice to pad the count | Same check — the first pass advances them, so a repeat fails |
| Quietly change how many advance | `lock_field` fixes the ladder once, before round one, and validates it |
| Open a second lobby beside a live one | `open_session` requires the previous session to be terminal, and requires it to be *named* |
| Point the rake somewhere else | `finalize` only accepts a token account owned by `terms.treasury`, which only the authority can change |
| Rig the randomness | Every draw derives from a slot hash from after the moves were locked, which the operator could not know while it still held them |
| Re-roll a bad draw | `draw_seed` is single-use, and the slot it reads is the first after the commit, not one the caller picks |
| Publish a result for a draw that could still move | `post_reveal` refuses a round whose seed has not been drawn |
| Pay a settlement nobody could contest | Dispute window before any settlement is built upon or paid |
| Walk away and strand every pledge | `force_abort` is permissionless once the session overruns its ceiling |
| Walk away without paying | Every payout is permissionless — anyone, including the player, can send it |
| One winner blocks the other two | One payout per instruction, so a failure is that seat's alone |
| Send a payout somewhere else | The destination is pinned to the account the entry was pledged from, and the caller does not get to name it |
| Move the pot | Nobody holds a key to it. The vault's authority is the session PDA, and only the program can sign for it |

The operator is trusted for exactly one thing: **applying the game rules honestly to
moves everyone can already see.** Everything structural is enforced on chain. The moves
themselves are published at reveal, so the arithmetic is checkable by anyone.

What this does *not* prevent is the operator reading moves before the window shuts and
telling a confederate. That belongs in the published game rules, not in a comment.

### Where the randomness comes from

Two separate commitments, and the split between them is the point.

The **commit root** fixes *what was played*. It goes on chain before anything is revealed,
so no player can change a move after the window shuts.

The root cannot also decide *what happens*. The operator collects the moves and computes
the root, so an operator that runs players could alter one of their moves, recompute, and
keep grinding until the doll turned somewhere convenient — and `post_commit_root` accepts
whatever it is handed. A root-seeded game is fair against players and rigged against them
by the house.

So the **seed** is drawn separately, from a slot that did not exist when the root was
posted:

```
seed = keccak(commit_root ‖ slot ‖ slot_hash)
```

Three properties carry it:

- **The slot is not a choice.** It is the *first* slot after the commit — not the most
  recent, which a caller could shop for by waiting and simulating until a favourable hash
  appeared. There is exactly one valid answer.
- **`draw_seed` is permissionless and single-use.** Anyone may call it, so the operator
  cannot sit on a round whose outcome it has quietly worked out; and a drawn seed can never
  be redrawn, because a redraw is a re-roll.
- **`post_reveal` refuses a round with no seed.** The ordering is enforced on chain rather
  than left to the operator's good manners: no result can be published for a draw that was
  still free to move.

`draw_seed` reads the SlotHashes sysvar, which keeps roughly the last 512 slots — about
three minutes against a one-minute round. Past that the seed can no longer be derived and
the session has to be aborted, which returns every pledge. That is a liveness failure, not
a way to take anything.

What none of this prevents is the operator reading moves before the window shuts and
telling a confederate. That belongs in the published game rules.

## Layout

| | |
| --- | --- |
| `programs/last-three/src/lib.rs` | Every instruction, and the accounts each one takes |
| `programs/last-three/src/state.rs` | `Config`, `Session`, `Seat`, `Round`, `Terms` — and the constants |
| `programs/last-three/src/errors.rs` | Every refusal, by name |
| `backend/` | The game logic: the ladder, the five games, the round runner, the move store |
| `web/` | The app, and the House that drives the loop |

Constants worth knowing: `WINNERS = 3`, `MIN_FIELD = 12` (below that there is no game to
run), `MAX_ROUNDS = 5`, `MAX_RAKE_BPS = 1000`.

Accounts, all PDAs: `config` · `session/<id>` · `vault/<id>` · `seat/<id>/<player>` ·
`round/<id>/<round>`.

## Session lifecycle

```
open_session ──▶ Registration ──claim_seat ×N──┐
                      ▲                         │
                      │           lock_field(ladder, refund_rung)
                seed_pot (optional)             │
        ┌──────────── open_commit ◀─────────────┘
        ▼
     Commit ──post_commit_root──▶ Reveal ──draw_seed──▶ ──post_reveal──▶ Settle ─┐
        ▲                          what was played    what happens   ──settle_round
        └──────────────── survivors > 3, dispute window elapsed ──────────────────┘
                                                                                 │
                            3 remain, window elapsed ──finalize──▶ Finished ◀─────┘
                                                                       │
                                                      pay_prize · pay_refund (pushed)
```

`lock_field` is the hinge. It takes the ladder and the refund rung, checks them against
the field that actually showed up — strictly narrowing, starting at the field, ending at
three — and opens round one in the same transaction. It **validates rather than
computes**: the shape of a game is the operator's call, but a ladder that does not
describe a real elimination is rejected.

Escape hatches: `abort` (operator) and `force_abort` (anyone, past the deadline) send the
session to `Aborted`, after which every seat can `withdraw_refund`.

## Operator sequence

| Call | When |
| --- | --- |
| `open_session()` | Opens the lobby. Refuses while the previous session is live. |
| `seed_pot(amount)` | Optional. House money into the pot — marketing spend, not a business. |
| `lock_field(ladder, refund_rung)` | Doors shut. Fixes the ladder and opens round one. |
| `post_commit_root(root)` | Window shuts. Fixes what was played. |
| `draw_seed()` | Fixes what happens. Permissionless, and must land before any reveal. |
| `post_reveal(uri)` | Publish the full move set + tree so players can check the result |
| `settle_round(survivors)` | Final round: in finishing order — index 0 takes 50% |
| `open_commit()` or `finalize()` | Dispute window must elapse first |
| `pay_prize` · `pay_refund` | Straight after `finalize`, one per seat. Nobody claims anything. |

### Nobody claims anything

Winning is the end of the game, not the start of an errand. The house sends every prize and
every returned entry the moment a session closes, and a player signs nothing to be paid.

Pushing money is normally the riskier choice, because a payment that fails takes the whole
transaction with it. Three things make it safe here, and all three are load-bearing:

- **The destination is pinned at pledge time.** `claim_seat` records the token account the
  entry came from, and that is the only account a payout will go to. It provably exists and
  provably belongs to them, so there is no address to get wrong — and no way for a caller,
  operator included, to redirect anyone's money.
- **One payout per instruction.** Batching is a fee optimisation, never a shared fate. The
  house bundles a few per transaction and retries a failed bundle one at a time, so an
  unreachable account costs that seat alone.
- **Anyone may send one.** `pay_prize` and `pay_refund` take no player signature and no
  operator signature — just a fee payer. If the house stops, the player sends their own,
  and nobody's money depends on the operator being up.

That last point is what the old pull-based design was protecting, and it survives intact.

### Settlement is chunked

A Solana transaction caps at 1232 bytes, and fifty seat addresses do not fit. Survivors
arrive as `remaining_accounts`, twenty at a time, and each call advances a cursor in the
session account. **The round is settled only when the cursor reaches the rung** — a half-
recorded round is not a round, and nothing downstream may treat it as one.

### Move leaves

```
inner = keccak(session_u64 ‖ round_u16 ‖ player_32 ‖ borsh(move) ‖ salt_32)
leaf  = keccak(inner)
node  = keccak(sorted(a, b))
```

Flat little-endian, double-hashed, sorted pairs. `move` is a `string[]` whose shape
depends on the game; `backend/src/games.ts` owns the encoding, and `backend/src/merkle.ts`
owns the tree.

Players sign a move with **ed25519 over a human-readable message** — no transaction, no
fee. Sealing a move should cost nothing but a click.

## Develop

```bash
cargo build-sbf --arch v3        # the arch is not optional — see below
cd backend && npm test           # 116 tests
```

`test/program.test.ts` is the one that matters: it spawns its own validator, preloads the
program, and plays whole sessions through it — every attack in the table above, plus the
money arithmetic. It runs on its own ports, so it passes while a game is running.

### `--arch v3` is not optional

`cargo build-sbf` defaults to sbpf **v0**, and Agave 4 refuses to deploy it:

```
Detected sbpf_version required by the executable which are not enabled
```

The instinct is to reach for an older format. It is the wrong direction — new deploys
require the *newer* version. Build v3 and it deploys in one shot.

Two traps around this. `anchor build` is the only way to regenerate `target/types/`, and it
builds **v0**, quietly overwriting a good binary with an undeployable one. And a follow-up
`cargo build-sbf --arch v3` can no-op, because cargo sees the crate as fresh and keeps the
artifact it already has. Touch a source file before rebuilding, and check the arch:

```bash
od -An -tx1 -j48 -N4 target/deploy/last_three.so   # 03 00 00 00 = v3
```

## Deploy

Terms and addresses live in `.env.example`; copy it to `.env` (gitignored) and fill in the
blanks. Every name in it is read by `loadConfig()` in `web/lib/server-season.ts`, and a
missing one is a startup error rather than a silent default.

```bash
cargo build-sbf --arch v3
solana program deploy target/deploy/last_three.so \
  --program-id target/deploy/last_three-keypair.json --url devnet
```

Then `initialize` once, with the terms. After that the House runs the loop.

Three keys go in, and they are three different things:

| | | |
| --- | --- | --- |
| `MINT` | the memecoin players hold and pledge | classic SPL **or** Token-2022; no transfer fee, no rebasing, no freeze authority you keep |
| `TREASURY` | the **wallet** that owns the rake | multisig or cold |
| `OPERATOR_KEY` | opens rounds, posts roots, settles | **hot key on a server** |

The authority that sets terms is a fourth, and is not in the file: it is whatever key
called `initialize`. It should be a multisig. It appoints the operator and can replace it;
the operator can never change the terms.

**The pot has no owner.** The vault is an SPL token account whose authority is the session
PDA, so only the program can sign for it — `claim_seat` pulls each entry in, and winners
and refund claimants pull their share out. Nobody can move it, the operator included. A
stolen operator key can run the game badly; it cannot point the rake somewhere else and
wait for players.

**`TREASURY` is a wallet, not a token account.** `finalize` takes any token account that
wallet owns and hands it the associated one. The indirection is deliberate: pinning one
exact account would mean closing that account wedges `finalize` forever, with the winners'
money still in the vault.

**`OPERATOR_KEY` must not be the treasury.** It signs a transaction every few seconds, so
it cannot be a multisig or a hardware wallet — there is nothing to approve each one. It
lives hot, and it should hold lamports for fees and nothing else.

## Status

V1, unaudited, never deployed off a local validator. The seed is out of the operator's
hands and payouts are pushed; what is left before real money is an external review, and a
token whose behaviour matches what the pot assumes.
