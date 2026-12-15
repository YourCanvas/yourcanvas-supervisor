# What is decided

The decisions in force, one line each, with who made them and when: those of the owner, the votes, and the
alternatives turned down. "The coordinator" decided for the owner. Reopening a decision is the owner's call. The
coordinator's choices that the code and its tests now hold, and replaced decisions, are in git history. What a client
must hold to is in `docs/front-door.md`.

## The product around the supervisor

- Two engines, each in its own repo, the supervisor a third; the engines stay unmodified processes with their own
  homes; the supervisor starts them and never changes how they work (owner, 22 November 2026).
- One web client, as T3 Code does: served at `/` of the front door to any browser, or by a client program on the
  person's computer that keeps the device key and reaches a supervisor on this or another host (owner, 22 November 2026).
- The client is built in `../yourcanvas-client`; the supervisor serves its built files from the folder the configuration
  names (owner, 22 November 2026).
- The host is a person's Mac, Linux on Intel or ARM, or Windows 11 through WSL2; Apple Silicon Macs with macOS 26 or
  later (libkrun runs on Apple Silicon only; before 26 the engine machine's network needs root) (owner, 22 November and
  7 December 2026).
- The connection engine runs in a libkrun virtual machine, never in Docker, behind the narrow interface
  `src/engine-machine.ts`; tests use a plain child process as a stand-in (owner, 22 November 2026).
- Licence AGPL-3.0-or-later with the app-store and extensions permissions, `NOTICE` and the DCO, as the four AGPL repos
  (owner, 24 November 2026).
- One format, one way: no compatibility shims before go-live; stores and home files change only forward (owner,
  30 November and 7 December 2026); the home takes every protocol from `OLDEST_PROTOCOL` to `PROTOCOL`, and the front
  door answers an unknown command or route with "home is older", never a bare 404 or 405 (owner, 7 December 2026).
- `@yourcanvas/protocol` holds the signing, the certificate's DER, the release key, the gallery keys and the engines'
  contracts; no copy here (owner, 28 November 2026).
- The home's log a device reads (`GET /supervisor/log`, and so Export diagnosis) ends with the token use of the last
  100 AI runs from the assistant engine's log, scrubbed the same way, none of its other lines; kept for diagnosis
  only, as the app shows no AI costs (owner, 9 December 2026; the way through this log: developer, the same day).

## Walls

- Only a person's paired device approves an action, by its own signature, checked by the connection engine; the
  supervisor approves nothing and never changes a signed request (owner, 22 November 2026).
- The supervisor keeps the one list of devices (`devices.json`, readable while locked, names included); the connection
  engine holds the keys in memory only, given by the supervisor (owner, 28 and 29 November 2026).
- No silent device: every pairing, code, revoke and reset, and the devices found at each start, are in the operator log;
  keys changed at the engine are logged, shown as `keysChanged` and given again; every client tells its person of each
  device added or gone since it last looked, one written into `devices.json` by hand included (owner, 29 November 2026).
- The front door checks every signed request itself, for the supervisor and both engines; `/host/` is refused (owner,
  29 November 2026).
- A program of the host's own user can reach the supervisor's socket (`reset-pairing`, `this-machine`, `logins.sock`
  inside a window); accepted for the host's own user (owner, 25 November 2026).

## The engine machine

- On Linux the same kind `krun` with KVM, libkrun built from source and passt per machine, nothing of the host
  forwarded in; not QEMU (owner and coordinator, 22 November 2026).
- The guest's clock is kept by libkrun's own time sync (`TIMESYNC=1`): no code of ours and no time server in the guest;
  it replaces the launcher's wake notification (owner, 3 December 2026).
- The connection engine's code is the runtime's, shared read-only; the root disk holds only Linux, Chromium, Node and
  the guest's start (owner, 30 November 2026).
- No Docker Sandboxes (`sbx`) for the engine machine or the agent VM: libkrun stays (owner, 6 December 2026).
- The Zig pin stays: it is how the Mac cross-compiles libkrun's static Linux guest `init`, with its time sync
  (coordinator, for the owner, 6 December 2026).
- DHCP stays: macOS's vmnet gives the guest its address only by DHCP, so the guest has one network path on both systems
  (coordinator, for the owner, 6 December 2026).

## Pairing and devices

- Pairing, Add a device, revoking and the pairing reset are the supervisor's; pairing codes are in memory only, ten
  minutes, one at a time; no pairing without a code (owner, 28 and 29 November 2026).
- `pairing-link` on the host is for the first device only; every later device is added from a paired one; a revoked
  last device does not open it again, only a pairing reset does (owner, 24 and 25 November 2026; strictest).
- The host key is the one key the connection engine trusts beforehand; the engine gets the whole key list at each of its
  starts and each change; no answer within five seconds stops the machine (owner, 29 November 2026).
- Revoking takes everything that hung on the device before its answer, and its streams end at once (owner, 25 and
  29 November 2026).
- One Forget: forgetting a device on Settings › Devices revokes it and takes its rememberer (owner, 25 November 2026).
- A pairing reset keeps everything (sessions, sign-ins, saved logins), revokes every person's device, restarts the
  connection engine and signs the host out of its Your Canvas account (owner, 25 November 2026; the sign-out strictest).

## "Encrypt your sign-ins"

- One optional switch (named "Encrypt everything" until 28 November 2026): off, nothing is encrypted; on, one password
  and a 12-word recovery phrase, without both the data is gone; the password is typed once per host restart, never per
  approval; only an empty or blank password is refused (owner, 24 and 25 November 2026).
- It seals the host key, the assistant engine's device key and harness sign-ins, the saved logins and the account
  token, and since 9 December 2026 the person's instructions and memory for the assistant (`memory.json`, owner) and
  the assistant's conversations (the assistant engine converts them with its own converter, which `sealAll` and
  `openAll` run last; owner, 9 December 2026), and says what it does not: "Not encrypted: the sessions of your sites,
  as in any browser, and your canvases, tasks and log." (owner, 28 November 2026; conversations left that list
  on 9 December 2026).
- No "lock now", time window, hint or strength meter (coordinator, 25 November 2026).
- A rememberer per device: only that paired device unlocks with it; it counts for the brake; it goes when the switch is
  turned off, its device stops remembering or is revoked (owner, 25 November 2026).

## Saved logins

- The saved logins are the host's (plain 0600 with the switch off, sealed with it on); a locked host gives nothing
  (owner, 25 November 2026).
- A saved password is never shown again: a device lists, saves, replaces and removes (owner, 25 November 2026).
- No offer to save a password after a person's own sign-in; a password is saved only from the account's row on
  Sources (owner, 25 November 2026).

## MCP servers of others

- The connection engine is the MCP client of a person's servers at an address; the host sends each of its requests on,
  so a server's key never enters the engine machine and the machine never reaches the home network (owner,
  6 December 2026).
- One address per server, with its key and whether it may be on the home network (owner, 6 December 2026).
- A sign-in may use the one address at home the record allows, since Home Assistant signs in on its own address;
  allowing none was turned down (coordinator, 6 December 2026).
- Discovery reads first the resource-metadata address a server announces in its 401 to an MCP start without a token
  (as the MCP authorization spec requires), with the same checks (HTTPS, the home-network rule, the metadata's
  `resource` matching the server); well-known stays the fallback (owner, 7 December 2026; replaces "well-known only"
  of 6 December 2026).
- A client a person made at a provider signs in for the server they gave it for; a second server that names the same
  issuer uses it only once the person says so in the app, asked once per server (owner, 7 December 2026).
- The return address is `https://yourcanvas.ai/oauth/return` for every provider, not a loopback address, which works
  only when the browser runs on the host (coordinator, 6 December 2026).
- `mcp.json` is format 2, and format 1 is not read any more (owner, 8 December 2026; replaces "format 1 reads as 2" of
  6 December 2026).
- An account Via MCP signs in with `openid email` beside the server's scopes; the host keeps the ID token's verified
  email (`iss`, `aud`/`azp`, `exp`, `email_verified`; the signature is not checked, TLS to the token endpoint vouches,
  OpenID Connect Core 3.1.3.7) and keeps nothing for another account or no verified email. A call for the account goes
  only with that sign-in, and is refused unsent when the account's name differs (owner, 10 December 2026).

## The gallery and the account

- The configuration names no sources and no catalogue; the connection engine's catalogue is the gallery's signed bundle
  (owner, 26 November 2026; coordinator, 27 November 2026).
- The supervisor fetches; neither the page nor the engine machine talks to the gallery; the bundle is handed over as it
  came and the engine judges it (owner, 26 November 2026).
- The widget list is format 2, and format 1 is not read any more: each widget an id with its files, one per format, so
  an older app keeps the widgets it can read (owner, 3 December 2026).
- Sources' icons come from the gallery's own host, named by the sha256 the list gives, never SVG (owner,
  28 November 2026).
- Discover is ready at home: the supervisor asks the gallery for the list every five minutes plus up to a minute at
  random (If-None-Match, gzip within the size bound), verifies it as before, keeps it, and hands it to the assistant
  engine at each of its starts and with each new serial (`gallery.take`); a device no longer asks for a fresh copy
  (owner, 8 December 2026).
- The heavy tests give a supervisor run from a checkout a test gallery with `run --test-hooks <file>`: its keys for
  the engine, its certificate, host services. Only a flag, never the configuration, the home or the environment; the
  hooks module lives under `test/`, which release packages leave out, and a release version refuses the flag. Each
  run with it says so in the log, and a heavy test that cannot prove its account fails (coordinator, 9 December 2026).
- The host signs in to the Your Canvas account and holds the session; the token never reaches a page and is kept as the
  saved logins are (owner, 26 November 2026).

## The home network and Connect

- One home can advertise several direct addresses, including a private VPN address, without requiring Connect.
  The local desktop or the home’s operator approves each extra address. The supervisor must verify that the
  address belongs to this computer and serves this home’s certificate. Changing the addresses keeps the
  pairing and certificate intact. Removing an address survives a rollback (owner, 15 December 2026).
- The home network keeps the host's self-signed HTTPS; an operator may give the front door a certificate of its own
  (owner, 29 November 2026).
- Connect stays invitation-only (owner, 3 December 2026).
- Connect's files lie in the clear also with the switch on, so a locked host can be unlocked from far away (vote,
  30 November 2026).

## Releases and updates

- An image another release holds with the same size and SHA-256 is hard-linked, not fetched (owner, 30 November 2026).
- No root step for user namespaces on Ubuntu 24.04: the package's passt seals itself without one (owner,
  26 November 2026).
- Before `current` moves, one set (the assistant engine's home, the data disk, the home's JSON files) is copied into
  `<home>/before-update` with everything stopped; a failed copy starts the old release again (vote, 30 November 2026).
- The release before and the copy of the data stay as one pair until the next update, 7 days, or less free disk than
  the margin; the new release checks itself and goes back by itself; a going back runs by a journal resumed at every
  start; update and go back are commands of the home from any device, the tray and the command line (owner,
  8 December 2026; replaces "the copy goes once the new release runs steadily" of 30 November 2026).
- `switch` returns once the new release serves: its supervisor answers, both engines run without a restart, and the
  connection engine has the key list with the assistant engine on it. The new release's own check goes on after that,
  with both engines steady for 15 s (60 s before); a release that fails it after the switch returned goes back by
  itself, and its update's run says so, so the app tells the person. Both engines start and stop at once where the
  engine machine's address is known before it starts (owner, 8 December 2026; replaces the switch's wait for the whole
  check).
- Every home updates the same way, a Mac's too: `update` fetches the home's package (`yourcanvas-server-<v>-<mac|linux>-<arch>`)
  by its map, and the route runs it outside the job (a unit of its own on Linux, a process in a session of its own on a
  Mac); one update at a time (`updates/update.lock`), never to an older release than the one that runs. The Mac app
  no longer brings its home's release (owner, 8 December 2026; replaces "a Mac home is updated by its app" of the
  same day).
- An image that changed is rebuilt from the one the home runs: its map from the release, what changed in ranges of its
  pack, every chunk and the whole checked against the signed list. It comes whole on a first setup, from a folder, from
  a server without ranges, or when most of it changed; what is on its way stays in one folder beside it, removed before
  each try (owner, 9 December 2026).
- `yourcanvas` is on the person's PATH without admin rights: a script in `~/.local/bin` (on a Mac also a line in
  `~/.zprofile`), written for the default home only (owner, 8 December 2026).
- `yourcanvas` has real help (`help`, `-h`, `--help`, `help <command>`, `<command> --help`, and no command at all),
  before any home is read; each command takes only its own options, and a wrong command line exits 2. The help text
  is in `src/help.ts`. Without a home the script on PATH, and the app's `.cmd` on Windows, print the same overview; a
  script is renewed only where it carries our mark (owner, 8 December 2026).
- A locked home does not update; it checks a new release only once unlocked (owner, 7 December 2026).
- An urgent release (`urgent` in the signed list) is taken by a home by itself once unlocked, never one a going back
  set aside; other releases wait for the person (owner, 8 December 2026).
- A home looks for a new release every hour, not every six (vote, 9 December 2026).
- A home JSON file without `format` gets one, and a step, at its first change (vote, 30 November 2026).
- A task cut off mid-run fails, stops and tells the person; it is not run again. Before a restart, an update (an urgent
  one too), a going back the person asks for and a change of encryption, the home starts no new run and lets the
  running ones end, at most 5 minutes; a run that waits for the person's approval does not count. An update waits at
  its switch, so the download goes on meanwhile. A restart the person asks for says "Waiting for N tasks to finish"
  with "Restart now" (owner, 10 December 2026; the 5 minutes an engineering call).
- A running engine is looked at every 30 s; three looks in a row without an answer, or with its machine's clock more
  than a minute off the host's, stop it so that it starts again; a new release counts as running only once both
  engines answer healthy. A Linux engine machine keeps its own time when the host's clock jumps (measured on a Pi,
  10 December 2026), and a fresh start sets it anew (coordinator, for the owner, 10 December 2026).
- An update's run and the update and going-back locks name their process by pid and this boot of the computer, so a
  pid reused after a restart never holds them (coordinator, for the owner, 10 December 2026).

## Words

- What a person reads calls the engines with their supervisor **your home**, not "home server"; code and docs about
  the code may keep the old words, and "a home server" for hardware such as a Pi stays (owner, 6 December 2026).
