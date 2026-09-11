# Going to mainnet

The order matters. Three things on this list cannot be undone, and they are marked.

Everything here has been exercised on devnet except where it says otherwise.

---

## 0. What is still true about this code

Say these out loud before spending real money on them.

- **It has not been audited.** 132 tests pass and a full session has run end to end on
  devnet many times. That is evidence it works, not evidence it cannot be robbed.
- **`server-season.ts` has no unit tests.** It is the largest piece of logic in the system
  and the only one covered solely by running it.
- **The operator can see moves before the window shuts.** It cannot rig a draw — the seed
  comes from a slot hash fixed after the moves are locked — but it knows what people played
  before they are revealed. That belongs in the published rules.
- **A lobby needs 12 people.** There are no bots outside a demo build, by design. See §6.

---

## 1. The token

The mint is the one decision the program will not let you revisit.

- [ ] **Create the mint** yourself. Do not use `bootstrap --create-mint` — it exists for
      throwaway devnet tokens and leaves the operator holding mint authority.
- [ ] **No freeze authority.** `bootstrap` refuses a mint that has one. Whoever holds it can
      freeze a winner's payout account, which quietly undoes everything else about not being
      able to touch player money.
- [ ] **No transfer fee.** `bootstrap` refuses this too. The pot is measured by what arrives
      in the vault, so a fee-on-transfer token overstates every payout it then cannot make.
- [ ] **Revoke mint authority** before launch, and be seen to. A game whose house can print
      the entry fee is not a game.
- [ ] `DECIMALS` must match the mint exactly. `bootstrap` checks; a mismatch is a factor of
      a million on every figure on screen, not a rounding error.

## 2. The wallets

- [ ] **Treasury is a WALLET, not a token account.** The program takes any token account
      that wallet owns. That indirection is deliberate — pinning one exact account would
      mean closing it wedges every future session at `finalize`, with the winners' money
      still in the vault.
- [ ] **Create the treasury's associated token account** before the first session ends.
      `bootstrap` refuses to proceed without it, because the alternative is discovering it
      at `finalize` with a full vault.
- [ ] Treasury should be a multisig or a cold wallet. It is the only address in the system
      that receives money you control.
- [ ] **Operator is a hot key on a server.** Give it SOL for fees and nothing else. It
      cannot move the pot: the vault is owned by the session PDA and no operator-only
      instruction transfers a token to the operator.
- [ ] Operator and treasury must never be the same key.

## 3. Build and deploy

- [ ] **`cargo build-sbf --arch v3`.** Not optional. Agave 4 refuses an older sbpf binary
      outright, and the build defaults to v0 — so a plain `cargo build-sbf` produces
      something undeployable. `anchor build` also produces v0 and will silently overwrite a
      good binary; if you run it, rebuild with `--arch v3` afterwards and `touch` a source
      file first or cargo will consider the crate fresh and do nothing.
- [ ] Verify before deploying: `od -An -tx1 -j48 -N4 target/deploy/last_three.so` must print
      `03 00 00 00`.
- [ ] `solana program deploy --url mainnet-beta`. Budget about **2.3 SOL** of rent for a
      450 KB program, and roughly double that in flight — the buffer account is the same
      size before it is reclaimed.
- [ ] **⚠ IRREVERSIBLE — guard `target/deploy/last_three-keypair.json`.** This is the
      program's **upgrade authority**. Whoever holds it can replace the deployed program
      with anything at all, including a version that drains every vault. It is more
      dangerous than the operator key and it is a file sitting in a build directory. Move it
      to cold storage, and consider `solana program set-upgrade-authority` to a multisig —
      or revoking upgradeability entirely once you are confident.

## 4. Configure

```
cp .env.example .env    # then edit; .env is gitignored and must stay that way
npm run bootstrap -- --dry-run     # preflight only, no writes
npm run bootstrap
```

`bootstrap` is idempotent: run against an initialized program it prints the config and
changes nothing.

- [ ] **⚠ IRREVERSIBLE — `initialize` fixes the mint forever.** Config stores it and there
      is no instruction to change it. Getting this wrong means redeploying to a new program
      address and abandoning the old one.
- [ ] `DISPUTE_WINDOW=3600`, not the 30 used on devnet.
- [ ] `BURN_INTERVAL=86400`, not the 300 used on devnet.
- [ ] `PUBLIC_RPC_URL` set to something safe to publish. It is handed to every browser.
      Leave it unset and it falls back to the public cluster rather than to `RPC_URL` —
      a forgotten variable costs throughput instead of leaking your API key.
- [ ] `RPC_URL` on a paid endpoint. The public cluster endpoints rate-limit per IP and
      cannot carry a game loop plus its players; this was not a theory on devnet.

## 5. Harden

- [ ] **Move the authority to a multisig.**

      ```
      npm run admin -- show                          # confirm what is there now
      npm run admin -- set-authority <multisig> --yes
      ```

      **⚠ IRREVERSIBLE from this key.** Only the new authority can hand it back. If the
      address is wrong, or is a multisig you cannot actually sign with, the terms are frozen
      forever. `admin` refuses without `--yes` for this reason.

      `initialize` leaves authority and operator as the same key. Until you do this, a
      stolen hot key can retune the rake and point it somewhere else. `admin show` warns
      while that is still true.

- [ ] Operator key in a secret store, injected as an environment variable. Never a file
      beside the code.
- [ ] Know how to rotate it: `npm run admin -- set-operator <pubkey>`. The old key stops
      being able to run a session immediately.
- [ ] **Publish the burn reserve address.** It accumulates between burns and someone will
      eventually ask why those tokens are still there. The answer is that burning is its
      only exit — no instruction in the program transfers out of it, for anyone — and that
      is only convincing if people can watch it drain.
- [ ] Rate-limit `/api/move` and `/api/state`. Neither is authenticated, and `/api/state`
      advances the game clock on every call.
- [ ] Monitoring on: `houseError` non-null, `payingOut` non-zero for more than a few
      minutes, burn reserve not falling, operator SOL balance.

## 6. The cold start

A lobby needs `MIN_FIELD` = 12 and there are no bots in a production build. The first
twelve real players will not arrive at the same moment, so an empty lobby is what a new
visitor sees — and it is the state that decides whether they come back.

Options, in the order I would try them:

1. **Announce a start time.** Cheapest, and it works if there is an audience.
2. **Run `npm run bots` against mainnet with real wallets you fund.** Honest only if you
   say so publicly. The House itself never plays — these are separate wallets holding real
   tokens and taking real losses, which is a different thing from the house playing against
   its customers, but only if everyone knows.
3. **Lower `MIN_FIELD`.** A program change, so a redeploy.

## 7. Deploying the House

One long-lived process. It is not serverless-compatible and the reasons are structural, not
configuration: the House is a stateful singleton, its game loop is driven by reads and
guarded by an in-process lock, and signed moves live in SQLite on disk.

- [ ] **One replica. No autoscaling.** Two Houses both post commit roots for the same round
      and their move stores diverge, so the Merkle root stops matching the moves.
- [ ] **A persistent volume** mounted at the move store (`/app/web/.data` in the Docker
      image). Losing it mid-round means a round that cannot be revealed.
- [ ] Restarts are safe. The House resumes from chain state, not from local memory — it will
      pick up a session mid-flight, finalize one that was left settled, and sweep unpaid
      seats before opening the next lobby.

---

## Emergencies

| What happened | What to do |
| --- | --- |
| Operator key leaked | `npm run admin -- set-operator <new>`. It cannot have moved the pot. |
| Session stuck past its deadline | `force_abort` is permissionless. Every entry and gate comes back. |
| A payout failed | `pay_seat` is permissionless — the house, or the player, can send it. |
| Treasury token account closed | Recreate it. `finalize` takes any token account the treasury wallet owns. |
| Burn reserve not draining | `crank_burn` is permissionless and rate-limited on chain. A missed crank is not a lost burn; the reserve grows and the next crank takes its share. |
| Terms are wrong | `npm run admin -- set-terms`. Sessions already open keep the terms they opened with. |
