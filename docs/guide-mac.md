# Try Your Canvas on your Mac

From nothing to your first canvas, on a Mac with Apple Silicon and macOS 26. You need no administrator rights.
To use Your Canvas, install it from a release (see the
[yourcanvas](https://github.com/YourCanvas/yourcanvas) repo). Building from source, below, is for development; the
first time it takes about half an hour, most of it waiting.

If the Your Canvas app already set up this Mac, use `--home <another folder>` and `--port` and `--engine-port` with
`install`: the same job label and default home are the app's.

## 1. Once: what your Mac needs

- Homebrew ([brew.sh](https://brew.sh)), then `brew install libkrun vmnet-helper` (libkrun 1.19.x, not 2.0).
- Node 26 or later, and pnpm 12.
- Docker Desktop, started while `prepare` builds the two disk images; nothing runs in it after that.

## 2. Get the code

The four repos side by side in one folder, under these names (the supervisor finds the others beside it):

```sh
mkdir yourcanvas && cd yourcanvas
git clone https://github.com/YourCanvas/yourcanvas-supervisor
git clone https://github.com/YourCanvas/yourcanvas-connection-engine
git clone https://github.com/YourCanvas/yourcanvas-assistant-engine
git clone https://github.com/YourCanvas/yourcanvas-client
```

## 3. Prepare and start

```sh
cd yourcanvas-supervisor
pnpm install --frozen-lockfile
node src/main.ts prepare
node src/main.ts install
node src/main.ts status
```

- `prepare` checks each piece and builds what is missing, and says how long each step takes: about twenty minutes on
  a new Mac, nearly all of it the two disk images. When it names something missing that it does not build, install
  that and run it again. `prepare --check` only checks.
- `install` writes a first configuration, makes the supervisor a background job of your user (it starts at login)
  and starts it.
- Run `status` until both engines say "running", about ten seconds after the first start.

## 4. Open Your Canvas

**As an app.** In `yourcanvas-client`:

```sh
pnpm install
pnpm desktop
```

At its first start the app finds the supervisor on this Mac and pairs by itself; then it walks you through your first
canvas. `pnpm desktop` runs from the terminal. For an app of its own, `pnpm desktop:pack --adhoc` makes
`build/mac-arm64/Your Canvas.app`, which opens on this Mac only. Closed, the window hides and the app stays in the menu
bar; Quit there stops it.

**In a browser.** In `yourcanvas-client`, `pnpm install` and `pnpm build`. Then in
`~/Library/Application Support/yourcanvas-supervisor/supervisor.json`, under `"frontDoor"`, set `"client"` to the full
path of the client's `dist` folder, and in `yourcanvas-supervisor`:

```sh
node src/main.ts stop && node src/main.ts start
node src/main.ts pairing-link
```

Open the link in your browser. It warns once about the supervisor's own certificate: its fingerprint must be the
`certificate=` in the link. The link holds a one-time pairing code: open it on your own device only, and share it with
nobody.

`pairing-link` gives a link for your first device only. Once one is paired (the app pairs itself at its first start),
add every other device from it: **Settings › Home & devices › Add a device** shows a link for one new device, for ten minutes.
Lost every device? `node src/main.ts reset-pairing` in a terminal on this Mac revokes them all and keeps everything
else (your sessions, sign-ins, tasks); then `pairing-link` gives a link for one first device again. With encryption on
it asks for your password or recovery phrase first. Lost both of those too? `stop`, then `erase` empties this Mac's
Your Canvas for good, sessions included; then `start` and `pairing-link`.

## 5. Sign in your assistant

So it can build widgets and run tasks that need AI: [Sign in your assistant](guide-sign-in.md). Widgets that need no AI
work without it.

## Every day

In `yourcanvas-supervisor`: `node src/main.ts status`, `logs` (`-f` follows), `stop`, `start`, and `uninstall`, which
removes the job and keeps your data. Other devices at home reach it at the Mac's address on the home network, which
the pairing link names; it follows a new address, or another Wi-Fi, by itself. To name it yourself, add names to
`"frontDoor"."names"` (the pairing link uses the first), then `stop` and `start`.

Away from home, you can use your own VPN today. **Connect** will handle remote access for you without VPN
or router setup. It’s available by invitation now and coming soon as a paid option.

To add a VPN address, use **Settings › Home & devices › Home addresses** on the Mac that runs the home. The
[local command](guide-home-server.md#use-your-vpn) works too. A VPN address added this way leaves automatic
home network detection in place.

Every command, setting and file: [running-on-a-mac.md](running-on-a-mac.md).
