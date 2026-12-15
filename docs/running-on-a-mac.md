# Running it on a Mac

From an empty home to a paired client on an Apple Silicon Mac with macOS 26. No administrator rights anywhere.

## Once: what the Mac needs

- Homebrew, then `brew install libkrun vmnet-helper` (libkrun 1.19.x, not 2.0).
- Node 26 and pnpm 12.
- Docker Desktop: to build the two disk images below; nothing runs in it after that (a harness is signed in from the
  client in a throw-away agent VM, `../yourcanvas-assistant-engine/docs/harness-sign-in.md`).
- The three repos side by side, each on `main`: `yourcanvas-supervisor`, `yourcanvas-connection-engine`,
  `yourcanvas-assistant-engine` (and `yourcanvas-client` for the web UI).

## The commands

In `yourcanvas-supervisor`:

```sh
pnpm install --frozen-lockfile  # its one package, @yourcanvas/protocol; again after a pull that changes the pin
node src/main.ts prepare        # checks each piece and builds what is missing; says how long each step takes
node src/main.ts install        # writes a first configuration, makes the job (a launchd user agent) and starts it
node src/main.ts status         # until both engines say "running" (about ten seconds after the first start)
node src/main.ts pairing-link   # a link with a one-time pairing code: give it to the person's device only
```

`node src/main.ts help` lists every command; `help <command>` gives its options, exit codes and an example.

- `pairing-link` is for the first person's device only: once one is paired it is refused, and every later device is
  added from a paired one (**Settings › Home & devices › Add a device**, `POST /supervisor/devices/code`). It does not need
  the connection engine to run. `reset-pairing`, in a terminal, after you type "reset pairing", revokes every
  person's device, keeps everything else and opens `pairing-link` for one first device again
  (`docs/decisions.md`, "Pairing and devices"). With encryption on it also asks for the password or the recovery
  phrase, unlocks a locked host with it first, and every device forgets the password it remembered.
- `erase`, in a terminal, with the supervisor stopped (`stop`), after you type "erase everything": everything but
  `supervisor.json` is gone, your sites' sessions and every device included. The way back when you lost both the
  password and the recovery phrase; then `start` and `pairing-link`.
- `encrypt on`, in a terminal: a password, typed twice, and a recovery phrase of 12 words shown once, two of which you
  type back from paper; then the harness sign-ins and the engines' device keys are sealed. From then on the host starts
  locked after each restart, neither engine running, until it is unlocked from a paired device or with `unlock` (the
  password; `unlock --phrase`: the phrase and a new password), behind a brake on guessing (`docs/front-door.md`,
  "Locked"). `encrypt status` says which; `encrypt off` asks for the password and writes everything plain again.
  Without the password and the phrase the sealed files are lost (`docs/decisions.md`, "Encrypt your sign-ins").
- `save-login --account <id>`, in a terminal: the username, then the password without echo, for the guided fill of
  that account (its id as the connection engine gives it, `GET /accounts`). It replaces one saved before, is never
  shown again, and stays on this host (`docs/decisions.md`, "Saved logins").

- `prepare` on a new Mac takes about twenty minutes, nearly all of it the two images; `prepare --check` only
  checks. It builds the engine machine's launcher (`krun/build.sh`) and root disk (the connection engine's
  `vm/build.sh`), the assistant engine's packages (`pnpm install --frozen-lockfile`) and its agent VM's starter and
  guest image (its `agentvm/build.sh`; the image fetches Codex and OpenCode), and each of these two again once a file
  in `agentvm/` it is built from changed after it. Claude Code, which its licence keeps out of the image, is not
  prepare's: the assistant engine fetches it beside the image at its first sign-in or run (about 380 MB), checked
  against the checksum it pins (29 November 2026). Nothing else is fetched.
- The harnesses are signed in from the client (**Assistant**), each once; what you will see is in
  `../yourcanvas-assistant-engine/docs/harness-sign-in.md`.
- At its first start the supervisor pairs itself and the assistant engine with the connection engine, as engine
  devices, without a person (`logs` says so). The person's device pairs with the link's code.
- The link opens the client in a browser when the front door serves one: build it (`pnpm build` in
  `yourcanvas-client`), set `frontDoor.client` to its `dist` folder in the configuration, then `stop` and `start`.
  Without one, `/` says that no client is installed; a client program takes the same link.
- To reach it from the home network set `frontDoor.network` to `true`. Leave `frontDoor.names` empty for automatic
  discovery or list the exact hosts you want to use. The first is the default for pairing. Restart after editing.
- `addresses --add <host>` adds an extra address without changing those settings or restarting. `addresses` lists
  addresses and `addresses --remove <host>` removes an extra. `front-door-ways.json` stores the approved extras.
  The update snapshot includes it, but a rollback keeps the current list so removed addresses stay removed.

**A newer connection engine:** in its checkout take the new `main`, then `stop` and `start`: the machine runs the
checkout's code (`engineMachine.code`, by default the checkout beside the supervisor's, shared read-only). Only a
change of its `vm/` or `image/` needs a new root disk: remove `~/.cache/yce-machine/engine-root.img` and run `prepare`. The data disk, with the sessions, stays.

If the Your Canvas app already set up this Mac, use `--home <another folder>` and `--port` and `--engine-port` with
`install`: the same job label and default home are the app's.

**A new profile's language and time zone** are `engineMachine.language` and `engineMachine.timeZone` in the
configuration (such as `"nl-NL"` and `"Europe/Amsterdam"`). `install` writes in the Mac's own of that moment; a
configuration without them takes the Mac's own at each start. Each profile keeps the ones it was made with, in the
connection engine's store, so neither a later change here nor a home moved in from elsewhere changes a profile's.

## The supervisor home

`~/Library/Application Support/yourcanvas-supervisor` unless `--home` names another; only its owner can enter it.

`src/home.ts` lists its files. Two more:

| File | What it is |
|---|---|
| `supervisor.out` | What the job's supervisor writes to its output, as launchd keeps it. |
| `before-update/` | Only during an update, and after one to a locked host until it is unlocked and answers a device: the copy of the assistant engine's home, the data disk and the home's JSON files from before it, as APFS clones (`src/update-copy.ts`). |

Outside the home: the sockets while it runs, in `/tmp/ycs-…` (the command line's way in, the saved
logins' and the engine machine's), `~/Library/LaunchAgents/ai.yourcanvas.supervisor.plist` (the job), `~/.cache/yce-machine` (the
launcher and the root disk, about 1.2 GB on disk), `~/.cache/yce-agentvm` (the agent VM's starter, guest image and
Claude Code beside it, about 1.3 GB on disk), and the Docker images the builds leave as their cache (`yce-machine`, `yce-agentvm`, about
1.3 and 1.1 GB; `docker rmi` them to free the space, the next build takes longer).
