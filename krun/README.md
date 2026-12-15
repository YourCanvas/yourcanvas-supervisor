# krun: the engine machine as a libkrun VM on an Apple Silicon Mac or on Linux with KVM

The supervisor's engine machine of the kind `krun` (`src/krun-machine.ts`). The guest (root disk, init, firewall)
is the connection engine's, in its repo's `vm/`; this folder is the host's side. The
same code on both platforms, but for the library it is built against and the network card's helper:

| | Apple Silicon Mac | Linux with KVM (such as a Raspberry Pi 4) |
|---|---|---|
| libkrun 1.19 (not 2.0) | Homebrew's; in the app's runtime built from source with `BLK=1 NET=1`, beside libkrunfw | built from source with `BLK=1 NET=1`, the one the agent VM uses too (`docs/running-on-a-pi.md`) |
| The launcher | signed ad hoc with the hypervisor entitlement (in the app: Developer ID, hardened runtime); linked with an rpath to that libkrun and libkrunfw | linked with an rpath to that libkrun; `/dev/kvm` must be the user's |
| The network card | vmnet-helper (beside the launcher in the app's runtime, else Homebrew's) in shared mode (the Mac's NAT), isolated from other VMs; its unixgram socket | passt, one per machine, its unixstream socket |

- `launcher.c`: the VM's process, which fixes the machine's shape: the root disk read-only, the data disk with full
  sync (a flush reaches the host's drive), libkrun's socket layer (TSI) off, and only the ports and the one read-only
  folder it is given.
- `machine.ts`: starts the network helper, the launcher, and the forwarder that gives the engine's port to the host's
  loopback only. passt forwards nothing of the host in; each of the guest's connections out is a socket passt opens on
  the host, so sites see the home's own address. A killed launcher leaves the data disk as a power cut would; the next
  start checks it.

No admin rights to run it: on a Mac vmnet-helper needs none from macOS 26 on; on Linux passt runs as the user, and
only membership of the group `kvm` is root's to give, once (`docs/running-on-a-pi.md`).

## Commands

Once, on a Mac the Homebrew packages: `brew install libkrun vmnet-helper` (libkrun 1.19.x with libkrunfw); on Linux
libkrun and passt from source (`docs/running-on-a-pi.md`).

Build (both write to `~/.cache/yce-machine`, or the folder given; the supervisor's `engineMachine.built`; the
supervisor's `prepare` runs both when a piece is missing):

```sh
cd ../yourcanvas-connection-engine && sh vm/build.sh
cd ../yourcanvas-supervisor && sh krun/build.sh
```

Start, stop: the supervisor, with `engineMachine: { "kind": "krun" }` in its configuration; the kind's settings are in
`src/krun-machine.ts`, a new profile's language and time zone in `docs/running-on-a-mac.md`. The machine's sockets and
logs are in `<supervisor home>/engine-machine/`: `console.log` is the connection engine's own log (it holds the first
pairing code), `launcher.log` the launcher's.

## Tests

- `pnpm test:krun:heavy` boots the real machine (build it first; `YCE_MACHINE` and `YCE_ENGINE_REPO` choose the built
  folder and the connection engine's checkout, default `~/.cache/yce-machine` and the sibling repo). About eight
  minutes. The test webmail and the test's own gallery (`krun/test/support.ts`) reach a machine only that a test makes.
- On a Linux host the same heavy tests run; those that sign in from Google Chrome on the host need it at
  `/usr/bin/google-chrome`. The landing repo's `heavy` workflow runs them every week on a Linux x64 runner.

## Measured on a Raspberry Pi 4 (22 November 2026, 4 GB, Ubuntu 22.04, kernel 5.15, 4 processors)

With 2048 MiB for the guest: the launcher's Pss, and the host's available memory (of 3788
MB) beside it. Agent VMs ran one after another beside the two open profiles (each about 175 MiB; a real agent run
takes up to 384 MiB, the assistant engine's `docs/linux-host.md`).

| | The machine | The host's available memory |
|---|---|---|
| Idle, the engine running | 627 MB | 2310 MB |
| One profile open on the test webmail | 912 MB | 2053 MB |
| Two profiles open, an agent VM beside it | 1048 MB | 1883 MB (least 1725 MB) |
| One minute after they closed | 538 MB | 2417 MB |
| Five minutes after they closed | 462 MB | 2474 MB |

So the default on a host under 8 GiB is 2048 MiB: the engine and four or five accounts with their browsers open at
once (about 285 MB the first, less for the next), and with the machine full and a real agent run beside it the host
keeps about 600 MB. An account whose browser is closed takes nothing. 3072 MiB would leave the Pi too little.

Other numbers: the root disk builds on the Pi in about 13 minutes (1.3 GB on disk); the supervisor has both engines
running about 20 s after its start (the connection engine about 10 s), a graceful stop takes 1.7 s; the browser
suite inside the machine (4 GiB guest) passed 63 of 63 in 685 s, the launcher at most 1.7 GB resident. The firewall
test passes there as on the Mac (passt's DNS forward answered; the gateway, the Pi's addresses and the private
ranges refused), and the only listener on the host is the forwarder on 127.0.0.1.

## Measured (22 November 2026, Apple M4 Max, macOS 26, 4 processors and 4 GiB for the guest)

Memory is the launcher's `phys_footprint` (what Activity Monitor shows), with two webmail
users signed in: the engine reads both inboxes (each keeps its browser), then the engine is stopped (closing both
browsers) and started again without browsers.

| | Three runs |
|---|---|
| Idle, the engine running | 889 / 831 / 943 MB |
| Two profiles open on the test webmail | 1874 / 1841 / 1876 MB |
| One minute after they closed | 688 / 771 / 801 MB |
| Five minutes after they closed | 677 / 768 / 801 MB |

Other numbers, from the heavy tests: start until `/health` answers about 1.8 s (a blank data disk formatted
included); a graceful stop with one browser open about 1.4 s; the browser suite inside the machine 62 of 62 (one
run of three had one timing failure), about 190 s.
