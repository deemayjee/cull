/**
 * Program IDL in camelCase format in order to be used in JS/TS.
 *
 * Note that this is only a type helper and is not the actual IDL. The original
 * IDL can be found at `target/idl/last_three.json`.
 */
export type LastThree = {
  "address": "6DxmNdFbsHS6WEhCzc5zDZWPdbeXgubPftdEv3KD4mR8",
  "metadata": {
    "name": "lastThree",
    "version": "0.1.0",
    "spec": "0.1.0",
    "description": "Elimination game: pledge into a pot, survive the rounds, three walk out."
  },
  "docs": [
    "Last Three — an elimination game.",
    "",
    "Players pledge into a pot, the field locks when the lobby clock runs out, and a ladder",
    "of elimination rounds cuts it down to three.",
    "",
    "Four things a reader should know before anything else:",
    "",
    "1. ONE PROGRAM, MANY SESSIONS. Sessions run back to back — one ends, the next lobby",
    "opens — so a session is a PDA, not a deployment. A player approves nothing and",
    "holds one seat account per session they enter.",
    "",
    "2. THE FIELD IS NOT FIXED. Whoever is in when the lobby closes plays, so the ladder is",
    "set by `lock_field` rather than up front. The program does not build the ladder — it",
    "validates one — because choosing the shape of a cut is arithmetic that belongs off",
    "chain and checking it is not.",
    "",
    "3. MORE THAN THREE PEOPLE GET PAID. Everyone who survives to the refund rung gets their",
    "entry back. At one session every five minutes a 97% wipeout empties every bankroll in",
    "an evening; the refund tier creates fewer losers rather than more winners.",
    "",
    "4. The program does NOT score the games. It makes the operator's submitted survivor set",
    "verifiable and non-retroactive: moves are sealed behind a Merkle root posted before",
    "anything is revealed, survivors must already have been alive, the ladder is immutable",
    "once locked, and settlement carries a dispute window before anything is paid."
  ],
  "instructions": [
    {
      "name": "abort",
      "discriminator": [
        73,
        205,
        102,
        177,
        241,
        200,
        145,
        80
      ],
      "accounts": [
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "session",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  115,
                  101,
                  115,
                  115,
                  105,
                  111,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "session.id",
                "account": "session"
              }
            ]
          }
        },
        {
          "name": "operator",
          "signer": true,
          "relations": [
            "config"
          ]
        }
      ],
      "args": []
    },
    {
      "name": "claimSeat",
      "docs": [
        "Take a bunk: prove you hold the token, and pledge your entry into the pot.",
        "",
        "The hold is checked on top of the entry, so someone who spends everything on the",
        "entry is not eligible — the hold is meant to be held, not spent."
      ],
      "discriminator": [
        47,
        217,
        3,
        139,
        51,
        238,
        55,
        107
      ],
      "accounts": [
        {
          "name": "session",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  115,
                  101,
                  115,
                  115,
                  105,
                  111,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "session.id",
                "account": "session"
              }
            ]
          }
        },
        {
          "name": "seat",
          "docs": [
            "One per player per session. `init` is the duplicate check: a second claim from the",
            "same wallet fails because the address is already taken."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  115,
                  101,
                  97,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "session.id",
                "account": "session"
              },
              {
                "kind": "account",
                "path": "player"
              }
            ]
          }
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "session.id",
                "account": "session"
              }
            ]
          }
        },
        {
          "name": "playerTokens",
          "writable": true
        },
        {
          "name": "mint",
          "docs": [
            "Pinned to the vault's own mint: an entry must be paid in the token of the game."
          ]
        },
        {
          "name": "player",
          "writable": true,
          "signer": true
        },
        {
          "name": "tokenProgram"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "crankBurn",
      "docs": [
        "Destroy a share of the burn reserve.\n\n    Permissionless and rate-limited, which together are the point: the schedule is enforced\n    by the chain rather than by the house remembering to run something, and if the house\n    stops running entirely any holder can keep the burn going.\n\n    The amount is a *share of the balance*, so nothing here needs to know how busy the game\n    has been. A quiet day leaves a small reserve and burns little; a busy one leaves a large\n    reserve and burns proportionally more. A crank skipped for three days is not a burn\n    lost — the reserve simply grew, and the next crank takes its share of the larger pile."
      ],
      "discriminator": [
        51,
        203,
        144,
        198,
        171,
        213,
        49,
        54
      ],
      "accounts": [
        {
          "name": "config",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "burnReserve",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  117,
                  114,
                  110
                ]
              }
            ]
          }
        },
        {
          "name": "mint",
          "docs": [
            "Writable because burning destroys supply, and supply is a field on the mint itself."
          ],
          "writable": true
        },
        {
          "name": "caller",
          "docs": [
            "Anyone. They pay the fee and receive nothing."
          ],
          "signer": true
        },
        {
          "name": "tokenProgram"
        }
      ],
      "args": []
    },
    {
      "name": "drawSeed",
      "docs": [
        "Fix the round's randomness to something nobody could have chosen.\n\n    This is the instruction that makes the game fair against the HOUSE rather than only\n    against the players.\n\n    The commit root alone is not enough. The operator collects the moves, computes the\n    root, and decides when to post it — so if the root seeded the draws, an operator that\n    also controls players could alter one of their moves, recompute, and keep grinding\n    until the doll turned somewhere convenient. The root fixes what was played. It cannot\n    fix what happens.\n\n    So the seed mixes in the hash of a slot that did not exist when the root was posted:\n\n        seed = keccak(commit_root ‖ slot ‖ slot_hash)\n\n    The slot is not a choice either. It is the FIRST slot after the commit — not the most\n    recent one, which the caller could shop for by waiting and simulating until a\n    favourable hash came up. There is exactly one valid answer, and it becomes knowable\n    only after the moves are already locked.\n\n    Permissionless on purpose: anyone may draw it, so the operator cannot sit on a round\n    whose outcome it has quietly worked out."
      ],
      "discriminator": [
        190,
        124,
        125,
        7,
        74,
        109,
        102,
        159
      ],
      "accounts": [
        {
          "name": "session",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  115,
                  101,
                  115,
                  115,
                  105,
                  111,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "session.id",
                "account": "session"
              }
            ]
          }
        },
        {
          "name": "round",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  111,
                  117,
                  110,
                  100
                ]
              },
              {
                "kind": "account",
                "path": "session.id",
                "account": "session"
              },
              {
                "kind": "account",
                "path": "session.current_round",
                "account": "session"
              }
            ]
          }
        },
        {
          "name": "slotHashes",
          "docs": [
            "too large to deserialise inside a program."
          ],
          "address": "SysvarS1otHashes111111111111111111111111111"
        },
        {
          "name": "caller",
          "docs": [
            "Anyone. Drawing the seed is deterministic, so there is nothing to gain by being the",
            "one who calls it — and letting anyone call it means the operator cannot sit on a",
            "round while it works out what the outcome would be."
          ],
          "signer": true
        }
      ],
      "args": []
    },
    {
      "name": "finalize",
      "docs": [
        "Confirm the last settlement, take the rake, and open claims.",
        "",
        "The pot splits three ways: the house rake, one entry back for everyone who reached",
        "the refund rung but missed the podium, and the rest to the three."
      ],
      "discriminator": [
        171,
        61,
        218,
        56,
        127,
        115,
        12,
        217
      ],
      "accounts": [
        {
          "name": "session",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  115,
                  101,
                  115,
                  115,
                  105,
                  111,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "session.id",
                "account": "session"
              }
            ]
          }
        },
        {
          "name": "round",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  111,
                  117,
                  110,
                  100
                ]
              },
              {
                "kind": "account",
                "path": "session.id",
                "account": "session"
              },
              {
                "kind": "account",
                "path": "session.settled_round",
                "account": "session"
              }
            ]
          }
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "session.id",
                "account": "session"
              }
            ]
          }
        },
        {
          "name": "treasuryTokens",
          "writable": true
        },
        {
          "name": "burnReserve",
          "docs": [
            "Where the burn share lands. Pinned by its seeds, so a caller supplying the accounts",
            "cannot route a session's burn anywhere else."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  117,
                  114,
                  110
                ]
              }
            ]
          }
        },
        {
          "name": "mint",
          "docs": [
            "Read-only: nothing is destroyed here any more, only moved. The mint is writable in",
            "`crank_burn` alone, which is the one place supply actually changes."
          ]
        },
        {
          "name": "caller",
          "docs": [
            "Permissionless: anyone may close out a session whose window has passed."
          ],
          "signer": true
        },
        {
          "name": "tokenProgram"
        }
      ],
      "args": []
    },
    {
      "name": "forceAbort",
      "docs": [
        "Permissionless abort once a session has overrun its ceiling.",
        "",
        "Without this, an operator who walks away keeps every entry forever — and because",
        "`open_session` refuses while a session is live, it would also block the game from",
        "ever running again."
      ],
      "discriminator": [
        194,
        165,
        158,
        89,
        69,
        29,
        29,
        205
      ],
      "accounts": [
        {
          "name": "session",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  115,
                  101,
                  115,
                  115,
                  105,
                  111,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "session.id",
                "account": "session"
              }
            ]
          }
        },
        {
          "name": "caller",
          "signer": true
        }
      ],
      "args": []
    },
    {
      "name": "initialize",
      "discriminator": [
        175,
        175,
        109,
        31,
        13,
        152,
        155,
        237
      ],
      "accounts": [
        {
          "name": "config",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "mint"
        },
        {
          "name": "burnReserve",
          "docs": [
            "Created once, here, and never closed. Its authority is the config PDA and no",
            "instruction in this program transfers out of it, so the only way a token leaves is",
            "`crank_burn` destroying it."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  117,
                  114,
                  110
                ]
              }
            ]
          }
        },
        {
          "name": "authority",
          "writable": true,
          "signer": true
        },
        {
          "name": "tokenProgram"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "terms",
          "type": {
            "defined": {
              "name": "terms"
            }
          }
        },
        {
          "name": "burnRateBps",
          "type": "u16"
        },
        {
          "name": "burnInterval",
          "type": "i64"
        }
      ]
    },
    {
      "name": "lockField",
      "docs": [
        "Lobby time is up: fix the ladder to whoever turned up, and open round one.",
        "",
        "Validates rather than computes. The shape of a cut is the operator's call; a ladder",
        "that does not describe a real elimination is rejected."
      ],
      "discriminator": [
        9,
        184,
        14,
        170,
        243,
        239,
        12,
        114
      ],
      "accounts": [
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "session",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  115,
                  101,
                  115,
                  115,
                  105,
                  111,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "session.id",
                "account": "session"
              }
            ]
          }
        },
        {
          "name": "operator",
          "signer": true,
          "relations": [
            "config"
          ]
        }
      ],
      "args": [
        {
          "name": "ladder",
          "type": {
            "vec": "u16"
          }
        },
        {
          "name": "refundRung",
          "type": "u16"
        }
      ]
    },
    {
      "name": "openCommit",
      "docs": [
        "Open the move window for the next round."
      ],
      "discriminator": [
        52,
        159,
        111,
        48,
        76,
        38,
        160,
        67
      ],
      "accounts": [
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "session",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  115,
                  101,
                  115,
                  115,
                  105,
                  111,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "session.id",
                "account": "session"
              }
            ]
          }
        },
        {
          "name": "operator",
          "signer": true,
          "relations": [
            "config"
          ]
        }
      ],
      "args": []
    },
    {
      "name": "openSession",
      "docs": [
        "Open the next lobby.",
        "",
        "Refuses while the previous session is still live, because two open lobbies would",
        "split the field and neither would reach MIN_FIELD. `force_abort` guarantees a stuck",
        "session can always be moved on by anyone, so this can never wedge the game for good."
      ],
      "discriminator": [
        130,
        54,
        124,
        7,
        236,
        20,
        104,
        104
      ],
      "accounts": [
        {
          "name": "config",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "session",
          "docs": [
            "The session about to open. Its address pins the id, so a stale operator cannot",
            "open the same session twice or skip one."
          ],
          "writable": true
        },
        {
          "name": "vault",
          "docs": [
            "The pot. Owned by the session PDA, so nobody can move it — operator included."
          ],
          "writable": true
        },
        {
          "name": "previous",
          "docs": [
            "Refuses while the previous session is still live: two open lobbies would split the",
            "field and neither would reach MIN_FIELD."
          ],
          "optional": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  115,
                  101,
                  115,
                  115,
                  105,
                  111,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "config.current_session",
                "account": "config"
              }
            ]
          }
        },
        {
          "name": "mint"
        },
        {
          "name": "operator",
          "writable": true,
          "signer": true,
          "relations": [
            "config"
          ]
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        },
        {
          "name": "tokenProgram"
        },
        {
          "name": "rent",
          "address": "SysvarRent111111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "paySeat",
      "docs": [
        "Pay a seat everything it is owed, in one payment.\n\n    Pushed, not claimed: winning is the end of the game, not the start of an errand. The\n    house sends these the moment a session closes and a player never signs anything to be\n    paid. What a seat is owed is always its escrow, plus a prize if it made the podium, or\n    its entry back if it reached the refund rung.\n\n    ONE instruction and ONE flag for all of it, on purpose. Splitting the escrow from the\n    prize would allow a seat to be paid its winnings and still be waiting on its gate — the\n    worst partial failure available, and the one that would stop a player entering the next\n    lobby.\n\n    Three properties make pushing money safe here, and all three are load-bearing:\n\n    1. The destination was pinned when they pledged, so a caller cannot choose it. The\n       operator cannot redirect a payment by naming a different account.\n    2. It is PERMISSIONLESS. Anyone may call it for anyone — including a player for\n       themselves if the house ever stops. Nobody's money waits on the operator.\n    3. It is ONE SEAT AT A TIME, so an unreachable account fails its own payment and\n       nobody else's."
      ],
      "discriminator": [
        82,
        63,
        125,
        128,
        241,
        231,
        27,
        230
      ],
      "accounts": [
        {
          "name": "session",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  115,
                  101,
                  115,
                  115,
                  105,
                  111,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "session.id",
                "account": "session"
              }
            ]
          }
        },
        {
          "name": "seat",
          "docs": [
            "Re-derived from the player it names, so a seat cannot be passed off as another."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  115,
                  101,
                  97,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "session.id",
                "account": "session"
              },
              {
                "kind": "account",
                "path": "seat.player",
                "account": "seat"
              }
            ]
          }
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "session.id",
                "account": "session"
              }
            ]
          }
        },
        {
          "name": "playerTokens",
          "writable": true
        },
        {
          "name": "mint"
        },
        {
          "name": "caller",
          "docs": [
            "Anyone. They pay the fee and get nothing — usually the house, sometimes the player",
            "themselves if the house has stopped running."
          ],
          "signer": true
        },
        {
          "name": "tokenProgram"
        }
      ],
      "args": []
    },
    {
      "name": "postCommitRoot",
      "docs": [
        "Shut the window by pinning the Merkle root of every sealed move.",
        "",
        "The root fixes WHAT was played. It does not decide what happens — see `draw_seed`."
      ],
      "discriminator": [
        140,
        95,
        18,
        182,
        54,
        151,
        140,
        4
      ],
      "accounts": [
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "session",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  115,
                  101,
                  115,
                  115,
                  105,
                  111,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "session.id",
                "account": "session"
              }
            ]
          }
        },
        {
          "name": "round",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  111,
                  117,
                  110,
                  100
                ]
              },
              {
                "kind": "account",
                "path": "session.id",
                "account": "session"
              },
              {
                "kind": "account",
                "path": "session.current_round",
                "account": "session"
              }
            ]
          }
        },
        {
          "name": "operator",
          "writable": true,
          "signer": true,
          "relations": [
            "config"
          ]
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "root",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    },
    {
      "name": "postReveal",
      "docs": [
        "Publish where the full move set and Merkle tree can be read and verified."
      ],
      "discriminator": [
        255,
        232,
        63,
        30,
        154,
        164,
        231,
        86
      ],
      "accounts": [
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "session",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  115,
                  101,
                  115,
                  115,
                  105,
                  111,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "session.id",
                "account": "session"
              }
            ]
          }
        },
        {
          "name": "round",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  111,
                  117,
                  110,
                  100
                ]
              },
              {
                "kind": "account",
                "path": "session.id",
                "account": "session"
              },
              {
                "kind": "account",
                "path": "session.current_round",
                "account": "session"
              }
            ]
          }
        },
        {
          "name": "operator",
          "signer": true,
          "relations": [
            "config"
          ]
        }
      ],
      "args": [
        {
          "name": "uri",
          "type": "string"
        }
      ]
    },
    {
      "name": "seedPot",
      "docs": [
        "Add house money to a session's pot. Optional — a pot is player-funded by default,",
        "and a seed makes the game better than fair, which is marketing spend."
      ],
      "discriminator": [
        91,
        243,
        201,
        36,
        239,
        117,
        149,
        10
      ],
      "accounts": [
        {
          "name": "session",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  115,
                  101,
                  115,
                  115,
                  105,
                  111,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "session.id",
                "account": "session"
              }
            ]
          }
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "session.id",
                "account": "session"
              }
            ]
          }
        },
        {
          "name": "from",
          "writable": true
        },
        {
          "name": "mint",
          "docs": [
            "Pinned to the vault's own mint, so nothing else can be paid in."
          ]
        },
        {
          "name": "payer",
          "signer": true
        },
        {
          "name": "tokenProgram"
        }
      ],
      "args": [
        {
          "name": "amount",
          "type": "u64"
        }
      ]
    },
    {
      "name": "setAuthority",
      "discriminator": [
        133,
        250,
        37,
        21,
        110,
        163,
        26,
        121
      ],
      "accounts": [
        {
          "name": "config",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "authority",
          "signer": true,
          "relations": [
            "config"
          ]
        }
      ],
      "args": [
        {
          "name": "authority",
          "type": "pubkey"
        }
      ]
    },
    {
      "name": "setBurnSchedule",
      "docs": [
        "Retune the burn schedule.",
        "",
        "Separate from `set_terms` because it is a different kind of decision: terms price a",
        "game, this paces a supply. Neither can touch the reserve's balance."
      ],
      "discriminator": [
        98,
        116,
        226,
        154,
        34,
        75,
        225,
        109
      ],
      "accounts": [
        {
          "name": "config",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "authority",
          "signer": true,
          "relations": [
            "config"
          ]
        }
      ],
      "args": [
        {
          "name": "burnRateBps",
          "type": "u16"
        },
        {
          "name": "burnInterval",
          "type": "i64"
        }
      ]
    },
    {
      "name": "setOperator",
      "discriminator": [
        238,
        153,
        101,
        169,
        243,
        131,
        36,
        1
      ],
      "accounts": [
        {
          "name": "config",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "authority",
          "signer": true,
          "relations": [
            "config"
          ]
        }
      ],
      "args": [
        {
          "name": "operator",
          "type": "pubkey"
        }
      ]
    },
    {
      "name": "setTerms",
      "docs": [
        "Fix the terms every future session opens with.",
        "",
        "Sessions already open keep the terms they were opened with."
      ],
      "discriminator": [
        198,
        18,
        197,
        226,
        220,
        230,
        87,
        173
      ],
      "accounts": [
        {
          "name": "config",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "authority",
          "signer": true,
          "relations": [
            "config"
          ]
        }
      ],
      "args": [
        {
          "name": "terms",
          "type": {
            "defined": {
              "name": "terms"
            }
          }
        }
      ]
    },
    {
      "name": "settleRound",
      "docs": [
        "Record survivors, a batch at a time.\n\n    A transaction cannot carry fifty pubkeys and the seat account for each, so settlement\n    is chunked. Each call advances a cursor; the round is settled only when the cursor\n    reaches the rung, and nothing is paid until then.\n\n    Survivors arrive as `remaining_accounts` — the seat PDA of each, in finishing order for\n    the final round, because index 0 takes the top share."
      ],
      "discriminator": [
        40,
        101,
        18,
        1,
        31,
        129,
        52,
        77
      ],
      "accounts": [
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "session",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  115,
                  101,
                  115,
                  115,
                  105,
                  111,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "session.id",
                "account": "session"
              }
            ]
          }
        },
        {
          "name": "round",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  111,
                  117,
                  110,
                  100
                ]
              },
              {
                "kind": "account",
                "path": "session.id",
                "account": "session"
              },
              {
                "kind": "account",
                "path": "session.current_round",
                "account": "session"
              }
            ]
          }
        },
        {
          "name": "operator",
          "signer": true,
          "relations": [
            "config"
          ]
        }
      ],
      "args": []
    }
  ],
  "accounts": [
    {
      "name": "config",
      "discriminator": [
        155,
        12,
        170,
        224,
        30,
        250,
        204,
        130
      ]
    },
    {
      "name": "round",
      "discriminator": [
        87,
        127,
        165,
        51,
        73,
        78,
        116,
        174
      ]
    },
    {
      "name": "seat",
      "discriminator": [
        90,
        228,
        22,
        90,
        162,
        86,
        173,
        26
      ]
    },
    {
      "name": "session",
      "discriminator": [
        243,
        81,
        72,
        115,
        214,
        188,
        72,
        144
      ]
    }
  ],
  "errors": [
    {
      "code": 6000,
      "name": "notAuthority",
      "msg": "only the authority may do that"
    },
    {
      "code": 6001,
      "name": "notOperator",
      "msg": "only the operator may do that"
    },
    {
      "code": 6002,
      "name": "wrongPhase",
      "msg": "the session is not in the phase this requires"
    },
    {
      "code": 6003,
      "name": "previousSessionLive",
      "msg": "the previous session is still running"
    },
    {
      "code": 6004,
      "name": "rakeTooHigh",
      "msg": "a rake above 10% is not allowed"
    },
    {
      "code": 6005,
      "name": "badPayout",
      "msg": "the payout split must sum to 100%"
    },
    {
      "code": 6006,
      "name": "badLadder",
      "msg": "that ladder does not describe an elimination down to three"
    },
    {
      "code": 6007,
      "name": "badRefundRung",
      "msg": "the refund rung must be a real rung above the podium"
    },
    {
      "code": 6008,
      "name": "seatTaken",
      "msg": "this wallet already holds a seat in this session"
    },
    {
      "code": 6009,
      "name": "sessionFull",
      "msg": "the session is full"
    },
    {
      "code": 6010,
      "name": "fieldTooSmall",
      "msg": "too few players to run a session"
    },
    {
      "code": 6011,
      "name": "holdTooSmall",
      "msg": "you do not hold enough to enter"
    },
    {
      "code": 6012,
      "name": "alreadySettled",
      "msg": "that round is already settled"
    },
    {
      "code": 6013,
      "name": "notSettled",
      "msg": "the previous round is not settled yet"
    },
    {
      "code": 6014,
      "name": "tooManySurvivors",
      "msg": "more survivors were recorded than the ladder allows"
    },
    {
      "code": 6015,
      "name": "notAlive",
      "msg": "that player is not alive going into this round"
    },
    {
      "code": 6016,
      "name": "disputeWindowOpen",
      "msg": "the dispute window has not closed"
    },
    {
      "code": 6017,
      "name": "roundsRemain",
      "msg": "rounds remain"
    },
    {
      "code": 6018,
      "name": "notAWinner",
      "msg": "you are not on the podium"
    },
    {
      "code": 6019,
      "name": "noRefundDue",
      "msg": "no refund is due"
    },
    {
      "code": 6020,
      "name": "alreadyClaimed",
      "msg": "already claimed"
    },
    {
      "code": 6021,
      "name": "deadlineNotReached",
      "msg": "the session has not overrun its deadline"
    },
    {
      "code": 6022,
      "name": "terminal",
      "msg": "the session is already over"
    },
    {
      "code": 6023,
      "name": "wrongSession",
      "msg": "that account does not belong to this session"
    },
    {
      "code": 6024,
      "name": "wrongTokenAccount",
      "msg": "a payout may only go to the account the entry was pledged from"
    },
    {
      "code": 6025,
      "name": "seedAlreadyDrawn",
      "msg": "this round's seed is already drawn and cannot be drawn again"
    },
    {
      "code": 6026,
      "name": "seedNotDrawn",
      "msg": "this round has no seed yet — nothing may be revealed before it is drawn"
    },
    {
      "code": 6027,
      "name": "seedTooEarly",
      "msg": "no slot has passed since the commit; the seed cannot be drawn yet"
    },
    {
      "code": 6028,
      "name": "seedUnavailable",
      "msg": "the slot the seed depends on has aged out of the sysvar"
    },
    {
      "code": 6029,
      "name": "uriTooLong",
      "msg": "the reveal URI is too long"
    },
    {
      "code": 6030,
      "name": "burnTooSoon",
      "msg": "the burn interval has not elapsed since the last one"
    },
    {
      "code": 6031,
      "name": "burnReserveEmpty",
      "msg": "the burn reserve is empty"
    },
    {
      "code": 6032,
      "name": "badBurnSchedule",
      "msg": "the burn rate must be between 1 and 10000 bps and the interval positive"
    },
    {
      "code": 6033,
      "name": "overflow",
      "msg": "arithmetic overflowed"
    }
  ],
  "types": [
    {
      "name": "config",
      "docs": [
        "One per deployment. Holds the roles, the token, and the terms."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "authority",
            "docs": [
              "Sets the terms and appoints the operator. Should be a multisig."
            ],
            "type": "pubkey"
          },
          {
            "name": "operator",
            "docs": [
              "Runs sessions: opens them, posts roots, records survivors. A hot key.",
              "",
              "Deliberately cannot change the terms. A stolen operator key can run the game",
              "badly; it cannot point the rake somewhere else and wait for players."
            ],
            "type": "pubkey"
          },
          {
            "name": "mint",
            "docs": [
              "The token players hold and pledge."
            ],
            "type": "pubkey"
          },
          {
            "name": "terms",
            "type": {
              "defined": {
                "name": "terms"
              }
            }
          },
          {
            "name": "currentSession",
            "docs": [
              "The newest session. Zero means none has ever been opened."
            ],
            "type": "u64"
          },
          {
            "name": "burnRateBps",
            "docs": [
              "How much of the burn reserve each crank destroys, in basis points.",
              "",
              "A share of the balance rather than a fixed number of tokens, and that choice is the",
              "whole mechanism: the reserve throttles itself. Twice the sessions means twice the",
              "inflow means twice the daily burn, with nobody retuning anything. A fixed daily",
              "figure is only correct at one exact volume — under it the reserve drains and the",
              "burn stalls, over it the reserve grows without bound.",
              "",
              "At 2000 (20%) the reserve settles at five days of inflow and a burn halves every",
              "three days."
            ],
            "type": "u16"
          },
          {
            "name": "burnInterval",
            "docs": [
              "Seconds between cranks. 86,400 for a daily burn."
            ],
            "type": "i64"
          },
          {
            "name": "lastBurnAt",
            "docs": [
              "When the reserve was last drawn down. Set at `initialize`, so the first burn is one",
              "interval after launch rather than immediately."
            ],
            "type": "i64"
          },
          {
            "name": "burnedTotal",
            "docs": [
              "Every token this deployment has actually destroyed, across all sessions.",
              "",
              "Distinct from the per-session `burned`, which counts what was *routed* to the",
              "reserve. This counts what has left the supply."
            ],
            "type": "u64"
          },
          {
            "name": "burnBump",
            "docs": [
              "The reserve's own PDA bump, so `finalize` need not rederive it."
            ],
            "type": "u8"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "phase",
      "type": {
        "kind": "enum",
        "variants": [
          {
            "name": "registration"
          },
          {
            "name": "commit"
          },
          {
            "name": "reveal"
          },
          {
            "name": "settle"
          },
          {
            "name": "finished"
          },
          {
            "name": "aborted"
          }
        ]
      }
    },
    {
      "name": "round",
      "docs": [
        "One round of one session."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "session",
            "type": "u64"
          },
          {
            "name": "round",
            "type": "u16"
          },
          {
            "name": "commitRoot",
            "docs": [
              "Every move sealed into one hash, posted before anything is revealed."
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "commitSlot",
            "docs": [
              "The slot the root landed in. The seed is drawn from a slot after this one, which",
              "is why the operator cannot know it while it still has the moves in hand."
            ],
            "type": "u64"
          },
          {
            "name": "seed",
            "docs": [
              "The round's randomness: where the doll turns, who is drawn against whom, which",
              "panes hold. Zero until `draw_seed`, and nothing may be revealed before it is set."
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "revealUri",
            "docs": [
              "Where the full move set and Merkle tree can be read."
            ],
            "type": "string"
          },
          {
            "name": "settledAt",
            "docs": [
              "When the round finished settling. Zero until the last survivor is recorded."
            ],
            "type": "i64"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "seat",
      "docs": [
        "One player in one session.",
        "",
        "A per-player account rather than a map inside the session: the player pays their own",
        "rent, and the session never has to grow to hold a hundred of anything."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "session",
            "type": "u64"
          },
          {
            "name": "player",
            "type": "pubkey"
          },
          {
            "name": "seatNo",
            "docs": [
              "1-based, in the order seats were claimed."
            ],
            "type": "u16"
          },
          {
            "name": "lastSurvivedRound",
            "docs": [
              "The last round this player came through. A player is alive iff this equals the",
              "session's settled round."
            ],
            "type": "u16"
          },
          {
            "name": "entry",
            "docs": [
              "What they pledged, so an aborted session can hand it straight back."
            ],
            "type": "u64"
          },
          {
            "name": "escrow",
            "docs": [
              "The gate, held by the vault for the length of the session and returned at the end.",
              "",
              "Escrowed rather than merely checked. A balance check is a turnstile: one bag of",
              "tokens can walk from wallet to wallet inside a lobby, claiming a seat with each,",
              "because nothing stops it moving on. Tokens sitting in the vault cannot be forwarded.",
              "",
              "It is NOT part of the pot. Nothing is staked on it, no rake is taken from it, and",
              "it comes back whether the player wins, loses, or the session is abandoned."
            ],
            "type": "u64"
          },
          {
            "name": "payoutTokens",
            "docs": [
              "Where their money goes back to: the exact token account the entry came from.",
              "",
              "Pinned at pledge time so payouts can be pushed rather than claimed. It provably",
              "exists and provably belongs to them — it just paid the entry — so there is no",
              "address for anyone to get wrong or redirect, including the operator."
            ],
            "type": "pubkey"
          },
          {
            "name": "paid",
            "docs": [
              "One payment per seat, covering everything owed at once — the escrow, plus a prize",
              "or a returned entry if either is due. A single flag because a seat that got its",
              "prize but not its gate back would be the worst possible partial failure."
            ],
            "type": "bool"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "session",
      "docs": [
        "One game. An index, not a deployment — sessions run back to back in this program."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "id",
            "type": "u64"
          },
          {
            "name": "phase",
            "type": {
              "defined": {
                "name": "phase"
              }
            }
          },
          {
            "name": "terms",
            "docs": [
              "Frozen at open."
            ],
            "type": {
              "defined": {
                "name": "terms"
              }
            }
          },
          {
            "name": "ladder",
            "docs": [
              "ladder[0] is the field size, ladder[n] the number left after round n, and the last",
              "rung is always WINNERS. Empty until the field locks."
            ],
            "type": {
              "vec": "u16"
            }
          },
          {
            "name": "refundRung",
            "docs": [
              "Index into the ladder. Everyone alive at that rung is paid at least their entry",
              "back."
            ],
            "type": "u16"
          },
          {
            "name": "currentRound",
            "type": "u16"
          },
          {
            "name": "settledRound",
            "type": "u16"
          },
          {
            "name": "settleCursor",
            "docs": [
              "How many survivors have been recorded for the round being settled.",
              "",
              "Settlement is chunked: a transaction cannot carry fifty pubkeys and their seat",
              "accounts, so the operator records survivors a batch at a time and this counts them",
              "in. The round is settled only when it reaches the rung."
            ],
            "type": "u16"
          },
          {
            "name": "seatCount",
            "type": "u16"
          },
          {
            "name": "aliveCount",
            "docs": [
              "Survivors of the last settled round; the field going into the next one."
            ],
            "type": "u16"
          },
          {
            "name": "pot",
            "type": "u64"
          },
          {
            "name": "seeded",
            "docs": [
              "House money added on top of what players pledged."
            ],
            "type": "u64"
          },
          {
            "name": "rakeTaken",
            "type": "u64"
          },
          {
            "name": "escrowed",
            "docs": [
              "Gates held for the field, returned seat by seat when the session closes. Tracked",
              "apart from the pot because none of it is at stake."
            ],
            "type": "u64"
          },
          {
            "name": "burned",
            "docs": [
              "This session's contribution to the burn, moved into the reserve at finalize.",
              "",
              "Not destroyed here — the reserve is drained on its own daily schedule, so the tokens",
              "leave the supply over the following days rather than the instant the game ends.",
              "Recorded per session anyway so each game's share is auditable on its own, rather than",
              "being visible only as a supply that shrinks for unattributable reasons."
            ],
            "type": "u64"
          },
          {
            "name": "payoutPool",
            "docs": [
              "What the podium splits. Fixed at finalize."
            ],
            "type": "u64"
          },
          {
            "name": "refundPool",
            "docs": [
              "What the refund tier draws on. Fixed at finalize."
            ],
            "type": "u64"
          },
          {
            "name": "openedAt",
            "type": "i64"
          },
          {
            "name": "deadline",
            "type": "i64"
          },
          {
            "name": "winners",
            "docs": [
              "The podium in finishing order, recorded as the final round is settled."
            ],
            "type": {
              "array": [
                "pubkey",
                3
              ]
            }
          },
          {
            "name": "bump",
            "type": "u8"
          },
          {
            "name": "vaultBump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "terms",
      "docs": [
        "What a session is opened with.",
        "",
        "Copied into the session when it opens, so retuning the terms never reprices a session",
        "people have already pledged into."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "treasury",
            "docs": [
              "Where the rake lands."
            ],
            "type": "pubkey"
          },
          {
            "name": "holdRequirement",
            "docs": [
              "The gate. Escrowed into the vault for the length of a session and returned at the",
              "end — held, not spent, and not part of the pot."
            ],
            "type": "u64"
          },
          {
            "name": "entryFee",
            "docs": [
              "Pledged into the pot on entering. Forfeited unless you reach the refund rung."
            ],
            "type": "u64"
          },
          {
            "name": "rakeBps",
            "docs": [
              "House cut of the final pot, in basis points."
            ],
            "type": "u16"
          },
          {
            "name": "burnBps",
            "docs": [
              "Burned out of the final pot, in basis points.",
              "",
              "Capped together with the rake, because from a player's seat the two are the same",
              "thing — money leaving the pot. What differs is who receives it: the house, or every",
              "holder at once."
            ],
            "type": "u16"
          },
          {
            "name": "capacity",
            "docs": [
              "Seats available. The field can be anything from MIN_FIELD up to this."
            ],
            "type": "u16"
          },
          {
            "name": "disputeWindow",
            "docs": [
              "Seconds a settlement must stand before anything is built on it or paid."
            ],
            "type": "i64"
          },
          {
            "name": "maxDuration",
            "docs": [
              "Seconds after which anyone may abort a session that has overrun."
            ],
            "type": "i64"
          },
          {
            "name": "payoutBps",
            "docs": [
              "Podium split in finishing order, in basis points. Sums to BPS."
            ],
            "type": {
              "array": [
                "u16",
                3
              ]
            }
          }
        ]
      }
    }
  ]
};
