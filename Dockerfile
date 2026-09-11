# The House, as a long-lived process.
#
# Built from the repository ROOT, not from `web/`. The app imports the game logic straight
# out of `../backend` (`externalDir: true`) and reads the program's IDL from
# `../target/idl` at startup, so a build context of `web/` alone produces an image that
# compiles and then cannot run.
#
# One instance. Not a preference — the House advances a wall clock and signs transactions
# for whatever it finds due, guarded by an in-process lock. Two replicas are two Houses
# with no knowledge of each other, both posting commit roots for the same round, and their
# move stores diverge so the Merkle root stops matching the moves.

FROM node:20-slim

# better-sqlite3 is a native addon with no prebuilt binary for this image, so it is
# compiled during `npm ci`. Without these the install fails on node-gyp.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Manifests first, so a change to source code does not invalidate the dependency layer.
COPY backend/package.json backend/package-lock.json backend/
RUN cd backend && npm ci

COPY web/package.json web/package-lock.json web/
RUN cd web && npm ci

COPY backend backend
COPY web web
# The IDL and the generated TypeScript declarations that `backend/src/solana.ts` imports.
# Nothing else under target/ belongs in an image — least of all `deploy/*-keypair.json`,
# which is the program's upgrade authority.
COPY target/idl target/idl
COPY target/types target/types

# No secrets are needed to build: `loadConfig()` runs on the first request, not at import,
# and every API route is dynamic. The operator key arrives from the environment at runtime.
RUN cd web && npx next build

ENV NODE_ENV=production
# Belt and braces. `DEMO` already requires NODE_ENV !== "production" AND this flag, and
# both must be wrong before the faucet or the test key can exist.
ENV LAST_THREE_DEMO=0

# Working directory decides two runtime paths: the move store at `./.data/moves.db` and the
# IDL at `../target/idl`. Mount the volume on /app/web/.data.
WORKDIR /app/web

# Railway supplies PORT. The fallback keeps `docker run` usable without it.
CMD ["sh", "-c", "npx next start -p ${PORT:-3400}"]
