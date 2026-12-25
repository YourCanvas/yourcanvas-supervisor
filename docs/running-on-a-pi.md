# Running it on a Raspberry Pi

From an empty folder to a client on a Mac paired over the home network, on a Raspberry Pi 4 (4 GB) with Ubuntu 22.04
on arm64, as the supervisor runs there as a systemd user service. Tried on 22 November 2026; the numbers are in
`krun/README.md`. Everything but step 1 runs as the Pi's own user, without root, inside one folder (`$Y` below; on
the test Pi `~/yc-tryout`). Other Linux hosts with KVM work the same way; x64 is started by every release's check, but the full setup by a person is tried on arm64 only.

## From a release's server package, without building

A release has a server package per processor, `yourcanvas-server-<version>-linux-<arch>.tar.xz` (the landing repo's
workflow; the layout is at the top of `src/server-package.ts`): Node, this supervisor, the assistant engine with its
packages, the screens, the launcher and the starter with libkrun and libkrunfw beside them, passt, and the list of its
release. It needs glibc 2.34 or later (Ubuntu 22.04, Debian 12) and `libatomic1` (only a minimal system such as WSL's
Ubuntu lacks it), nothing else: no compiler, Docker, git, pnpm or Node. `setup` asks for what remains of step 1 (the group and lingering) and does step 6; steps 2 to 5 fall
away.

```sh
sha256sum -c --ignore-missing SHA256SUMS                  # the release's sums, beside the package
tar -xJf yourcanvas-server-<version>-linux-arm64.tar.xz   # about 8 s on the Pi; 210 MB
./yourcanvas-server/setup                                 # as the person, logged in over ssh or at the screen
```

`setup` (`src/setup.ts`; `package/setup` checks the processor, the C library and the libraries Node needs, such as
`libatomic1`, before Node starts) first copies the package into its place, `~/.local/share/yourcanvas/runtime/<version>`, with the link `current` to it, and goes on from
there; the folder you unpacked can go afterwards. It does all of what follows, for the home
`~/.local/share/yourcanvas-supervisor` (`--home` names another):

1. It checks the server in sentences (processor, glibc, `/dev/kvm`, memory, free disk, the person's service manager,
   ports 7443 and 7110 or `--port` and `--engine-port`) and stops before changing anything when one fails.
2. The root steps this system still needs, shown with their undo and asked once (`docs/guide-home-server.md` has the
   table): `gpasswd -a <user> kvm`, `loginctl enable-linger <user>`, and `systemctl restart user@<uid>.service` when
   the running service manager lacks the group. With sudo, which asks for the password itself; without it the
   commands for someone with root, and it goes on once they are done (it looks every two seconds). What it made is kept in the package's `setup.json`, for `--remove`.
3. `prepare` from the package: the two images of its release fetched from the address its list names, or from
   `--from` (a folder, or an address), checked and unpacked (Claude Code comes later: the assistant engine fetches it
   at its first sign-in or run).
4. The configuration: a first one as `install` writes it, with the front door on the network and the package's
   screens; an existing one keeps everything it has but gets what is missing of those. It names no names: the
   supervisor works them out from the network (the address of the default route, then `<hostname>.local`) at each
   start and again when a request names a new one, so a new address from the router still answers. Names in
   `"frontDoor"."names"` are your own, and win.
5. The job, with the system's PATH (the package brings every program), installed and started, and the first pairing
   link once both engines run; once a person's device is paired, no link but "Add a device".

Run again, it changes nothing that is right. `setup --remove`, asked on the terminal, removes the job, the place with
every release and its images, and the root steps of `setup.json` still in place; the home stays, and it says where.

### A newer release

`yourcanvas update` (on the PATH once `setup` ran; `--from` names a folder or an address) fetches, checks and switches
to the newest release; the new release checks itself and goes back by itself. `yourcanvas restore` goes back to the
release before, while it is kept (`docs/decisions.md`, "Releases and updates"). Refused while the home is locked.
`setup` from a newer package does the same, and any paired device can update or go back too. The other commands are
`yourcanvas <command>`, as `sv` below.

## 1. Once, as root

What only root can do, and why:

| Command | Why |
|---|---|
| `sudo apt install build-essential git curl libclang-dev` | A compiler for the launcher, libkrun and passt; libclang for libkrun's build. |
| Docker Engine (`docs.docker.com/engine/install/ubuntu`), then `sudo usermod -aG docker $USER` | The two disk images are built in Docker. |
| `sudo usermod -aG kvm $USER` | The engine machine and the agent VM are KVM virtual machines: `/dev/kvm` must be the user's to open. |
| `sudo loginctl enable-linger $USER` | The job keeps running, and starts at boot, while nobody is logged in. |

Then log in again, and restart the user's own service manager, which keeps the groups it started with (on the test
Pi it had run since before the user joined `kvm` and `docker`, and the job could not open `/dev/kvm`):

```sh
sudo systemctl restart user@$(id -u).service       # or reboot
```

Check, in a new login: `test -r /dev/kvm -a -w /dev/kvm && docker info > /dev/null && echo usable`, and that the
service manager has both groups: `id -G $USER` and `grep Groups /proc/$(pgrep -u $USER -x systemd)/status` name the
same numbers.

Where Ubuntu or Debian has passt (Ubuntu 24.04, Debian 12 and later), `sudo apt install passt` replaces step 4.

## 2. The folder and its environment

```sh
Y=$HOME/yourcanvas
mkdir -p $Y/bin $Y/src
cat > $Y/env.sh << EOF
Y=$Y
export PATH=\$Y/node/bin:\$Y/bin:\$PATH
export YCE_MACHINE=\$Y/machine YCE_AGENTVM=\$Y/agentvm
sv() { node \$Y/yourcanvas-supervisor/src/main.ts "\$@" --home \$Y/home; }
EOF
. $Y/env.sh
```

Every shell below starts with `. ~/yourcanvas/env.sh`. `YCE_MACHINE` and `YCE_AGENTVM` are where `prepare` builds
the two machines' files; `install` keeps them in the first configuration, since the job runs without them.

Node 26 from nodejs.org (not in Ubuntu), and pnpm:

```sh
cd $Y && curl -fsSLO https://nodejs.org/dist/v26.15.1/node-v26.15.1-linux-arm64.tar.xz
mkdir node && tar -xJf node-v26.15.1-linux-arm64.tar.xz -C node --strip-components 1 && rm node-v26.15.1-linux-arm64.tar.xz
npm install -g --prefix $Y pnpm@12.21.0
```

## 3. libkrun 1.19.8, with block devices and networking

One libkrun for both machines, in `$YCE_AGENTVM/libkrun` (`../yourcanvas-assistant-engine/docs/linux-host.md`, step 2, with
`NET=1` added: the engine machine has a network card). Rust from rustup, into the folder:

```sh
export RUSTUP_HOME=$Y/rust/rustup CARGO_HOME=$Y/rust/cargo
curl -fsSL https://sh.rustup.rs | sh -s -- -y --no-modify-path && . $Y/rust/cargo/env
P=$YCE_AGENTVM/libkrun && mkdir -p $P/lib64 && cd $Y/src
curl -fsSL https://github.com/containers/libkrunfw/releases/download/v5.6.4/libkrunfw-$(uname -m).tgz | tar -xz
cp -P lib/*-linux-gnu/libkrunfw.so* $P/lib64/
git clone -q --depth 1 --branch v1.19.8 https://github.com/containers/libkrun && cd libkrun
make BLK=1 NET=1 && make install PREFIX=$P BLK=1 NET=1
```

About three minutes on the Pi once the crates are fetched, and about 430 MB of memory.

## 4. passt

The engine machine's network card on Linux (`krun/README.md`). Built from source onto the PATH, no root:

```sh
cd $Y/src && git clone -q --depth 1 --branch 2026_10_02.cba3570 https://passt.top/passt && cd passt
make passt && cp passt $Y/bin/
```

About a minute on the Pi.

## 5. The repos and the client

The three repos side by side in `$Y`, each on `main`: `yourcanvas-supervisor`, `yourcanvas-connection-engine`,
`yourcanvas-assistant-engine`. The client is built on a Mac (`pnpm build` in `yourcanvas-client`) and its `dist`
copied over:

```sh
# on the Mac, in yourcanvas-client:
pnpm build && ssh <pi> 'mkdir -p yourcanvas/client' && scp -r dist/. <pi>:yourcanvas/client/
```

## 6. Prepare, install, pair

On the Pi:

```sh
. ~/yourcanvas/env.sh && cd $Y/yourcanvas-supervisor
pnpm install --frozen-lockfile
sv prepare          # builds the launcher, the root disk (about 13 minutes), the assistant engine's packages, the agent
                    # VM's starter and guest image (about 8 minutes); Claude Code the assistant engine fetches at
                    # its first sign-in or run; prepare --check only checks
sv install          # a first configuration, the systemd user service, started
```

Then open the front door to the home network and serve the client: in `$Y/home/supervisor.json` set

```json
"frontDoor": { "port": 7443, "network": true, "names": [], "client": "/home/<user>/yourcanvas/client" }
```

without names: the supervisor works them out from the network, so they follow a new address (names of your own win;
the pairing link uses the first). Then:

```sh
sv stop && sv start
sv status           # until both engines say "running" (about 15 seconds after a start)
sv pairing-link     # a link with a one-time pairing code: for the first person's device only
```

Open the link on the Mac, in a browser: it warns once about the front door's own certificate (compare its
fingerprint with the link's `certificate=`), then the client pairs. A client program takes the same link.

- The engine machine gets 2048 MiB on a host with less than 8 GiB (`engineMachine.memoryMiB` sets another).
- The harnesses are signed in from the client (**Assistant**), each once (`../yourcanvas-assistant-engine/docs/harness-sign-in.md`), in a
  throw-away agent VM on the Pi (not tried on Linux yet).
- Other commands as on a Mac (`docs/running-on-a-mac.md`): `sv logs` (`-f` follows), `sv status --json`,
  `sv uninstall` (removes the service; the home stays).

## Where things are

The home's files are those of `docs/running-on-a-mac.md`, but `supervisor.out`: the job's own output goes to the
journal (`journalctl --user -u yourcanvas-supervisor`). Outside the home: `~/.config/systemd/user/
yourcanvas-supervisor.service` (the job; the user manager reads only there), `$Y/machine` (the launcher and the root
disk, about 1.3 GB), `$Y/agentvm` (libkrun, the starter, the guest image and Claude Code beside it, about 1.2 GB), and the Docker images the
builds leave as their cache (`yce-machine`, `yce-agentvm`).
