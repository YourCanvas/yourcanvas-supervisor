# What the measurements taught

## Argon2id for "encrypt your sign-ins" (25 November 2026)

One derivation with the parameters in `src/encryption.ts` (`argon2Sync` of Node 26.13.1), timed five times after one
warm-up by a one-file script, removed afterwards:

| Host | Milliseconds |
|---|---|
| Mac, Apple M4 Max | 20, 21, 20, 21, 21 |
| Raspberry Pi 4 (Cortex-A72, 4 GB), with the engine machine of the try-out running beside it | 459, 518, 449, 446, 561 |

On the Pi with other parameters, for comparison: 1 lane 628 to 669 ms; 2 passes 356 to 403 ms; 1 pass 265 to 313 ms.

- Half a second on the Pi, once after each restart and at each change of the switch, is well under the two seconds
  that would call for other parameters: the plan's parameters stay, the same on both.
- The derivation runs synchronously in the supervisor's one process: for that half second the front door and the
  socket answer nothing else. Typed once after a restart, that is fine; an unlock from a device,
  with a brake on guessing, keeps it so.
- The 64 MiB fit beside the Pi's engine machine of 2048 MiB.
