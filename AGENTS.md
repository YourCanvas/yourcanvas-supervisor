# AGENTS.md

The Your Canvas supervisor: a service on the host (an Apple Silicon Mac, or Linux such as a Pi) that starts and watches
the connection engine (in its libkrun engine machine) and the assistant engine, and is the one front door for a client.
It never modifies an engine; approvals, tasks, runs, sessions and the engines' homes are theirs, not the supervisor's.

Real accounts are at stake: a person's signed-in sessions live in their home's engine machine (`engine-machine/data.img`),
and the default home may be a person's live one, run by the installed app from
`~/Library/Application Support/yourcanvas/runtime/current` (job `ai.yourcanvas.supervisor`).

| Rule | Enforced by (rules a check holds whole are not listed) |
|---|---|
| Never start, stop, remove or wipe an engine machine, Docker container or volume you did not create | Tests: `test/support/sandbox.ts` fails a run that calls `docker`, `launchctl`, `systemctl` or `security`. Outside tests: this line |
| Never run `install`, `uninstall`, `start`, `stop`, `erase` or `reset-pairing` from a checkout without `--home <a folder of your own>` | `src/main.ts` refuses a home set up for another release (`test/command-line.test.ts`). Not caught: a home set up for this checkout, or the installed app's own `yourcanvas` |
| Never contact a real site or a vendor's sign-in or model address | Tests: `test/support/sandbox.ts` (`test/no-network.test.ts`). Outside tests: this line |
| No token, key, pairing code or credential, nor part of one, in output, a log, a test result or a commit | `test/secret-canary.test.ts` (the log and the command line's output). Commits: this line |
| `docs/decisions.md` holds the owner's decisions; reopening one is the owner's call | This line |
| The heavy and krun suites (`package.json`) only when asked; they need built engine machines and minutes | This line |
| Never push to `origin` | This line |
