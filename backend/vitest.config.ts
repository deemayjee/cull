import { defineConfig } from "vitest/config";

/**
 * The unit suites finish in under a second. `program.test.ts` spawns a validator and plays
 * whole sessions through it, so it needs room — the timeouts below are for that one file
 * and cost the others nothing.
 *
 * It also runs single-threaded on purpose: two files opening sessions against one program
 * would fight over `config.current_session`, and the failures would look like game bugs
 * rather than test bugs.
 */
export default defineConfig({
  test: {
    testTimeout: 120_000,
    hookTimeout: 300_000,
    fileParallelism: false,
  },
});
