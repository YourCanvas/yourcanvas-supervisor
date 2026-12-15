# Run Your Canvas on a home server

Your Canvas on a Linux machine at home, such as a Raspberry Pi, so it keeps going while your computer is off; you use
it from your computer over the home network. Tried on a Raspberry Pi 4 (4 GB) with Ubuntu 22.04 on arm64; other Linux
machines with KVM work the same way, and x64 is started by every release's check, but the full setup by a person is tried on arm64 only.

It needs a 64-bit Linux with glibc 2.34 or later (Ubuntu 22.04, Debian 12 and later), `/dev/kvm`, 4 GB of memory and
about 4 GB of free disk. Nothing else to install: no compiler, Docker, git or Node.

## Set it up

Log in to the server as yourself, over ssh or at its screen, and run (`linux-x64` for an Intel or AMD server):

```sh
curl -fsSLO https://yourcanvas.ai/releases/latest/yourcanvas-server-linux-arm64.tar.xz
tar -xJf yourcanvas-server-linux-arm64.tar.xz && ./yourcanvas-server/setup
```

To check the download first: the release's `SHA256SUMS` beside it, and `sha256sum -c --ignore-missing SHA256SUMS`.

`setup` says what it will do and checks the server can run it; when it cannot, it stops before changing anything and
says why. Then it shows the few steps only root can do, and asks once to run them with `sudo` (which asks for your
password itself; `setup` never sees it). Without sudo it shows the commands for someone who has root, and goes on once
they are done. Then it fetches and checks the two disk images of the release (Claude Code comes at your first sign-in; about a minute and a
half on a Pi 4), sets Your Canvas to start with the server, and gives you a pairing link.

Open the link on your computer, in a browser, or paste it on the Mac app's pairing screen. The browser warns once
about the server's own certificate: its fingerprint must be the `certificate=` in the link. The link holds a one-time
pairing code: open it on your own device only, and share it with nobody. Then the app walks you through your first
canvas.

Run `setup` again any time: it changes nothing that is right and puts back what is missing. Once a device is paired it
gives no new link; add every other device from a paired one: **Settings › Home & devices › Add a device**.

You can reach your canvas away from home over your own VPN. Prefer to leave the setup to us? **Connect**
is coming soon as a paid option. It’s currently available by invitation.

### Use your VPN

If your VPN reaches the server's usual address, the existing pairing works. If it gives the server a separate
address, such as a Tailscale or NetBird IP, add it from the server. Replace `pi4.example.net` with your server's
VPN name or private IPv4 address. Leave out the port.

```sh
yourcanvas addresses
yourcanvas addresses --add pi4.example.net
```

Allow your phone to reach the home's HTTPS port over the VPN. The default is TCP 7443. You do not need to
open a public port. Open the paired app once on the home network so it can learn the extra address. Then try
it on mobile data with the VPN on.

For the first device, `yourcanvas pairing-link --via pi4.example.net` gives a one-time link using that address.
Keep the link private. Browsers stay on the address they paired with. To stop using the extra address, run
`yourcanvas addresses --remove pi4.example.net`.

### The steps only root can do

`setup` asks only for those your server still needs:

| Step | Why | Undone by `setup --remove` with |
|---|---|---|
| `gpasswd -a <you> kvm` | Your Canvas works in two small virtual machines, which open `/dev/kvm`. | `gpasswd -d <you> kvm` |
| `loginctl enable-linger <you>` | It keeps running while you are logged out, and starts when the server starts. | `loginctl disable-linger <you>` |
| `systemctl restart user@<your uid>.service` | Your service manager started before you joined `kvm` and takes the group only when it starts again. Your login stays. | Nothing to undo |

### Other ports

Something else on the server on port 7443 (where your devices reach Your Canvas) or 7110 (the engine's own, on the
server only)? `setup` says so; choose others with `--port <number>` and `--engine-port <number>`.

## Remove it

```sh
./yourcanvas-server/setup --remove
```

It stops Your Canvas, removes its job, the images it fetched, and the steps it made as root (asked as before), and
says where your data stays: `~/.local/share/yourcanvas-supervisor`, your sites' sessions, sign-ins and tasks. Delete
that folder and `yourcanvas-server` yourself when you no longer want them.

## Every day

`yourcanvas` is the rest of the command line: `status`, `logs` (`-f` follows), `stop`, `start`. `setup` puts it in
`~/.local/bin`, which most distributions put on your PATH from your next login. The folder you unpacked may go once
`setup` has run. To update: the app, from any device, or `yourcanvas update`, or unpack a newer package and run its
`setup`. To go back to the version before (kept 7 days): the app's Settings, or `yourcanvas restore`. The app restarts
your home and shows its log too, from any device.
The service's own output is in `journalctl --user -u yourcanvas-supervisor`. On a machine with less than 8 GiB the
engine machine gets 2048 MiB; `engineMachine.memoryMiB` in the configuration sets another.

Lost every device? `yourcanvas reset-pairing` on the server revokes them all and keeps everything
else; then `setup` gives a link once more. With encryption on it asks for your password or recovery phrase first. Lost
both of those too? `yourcanvas stop`, then `yourcanvas erase` empties the server's Your Canvas for good, sessions
included; then `yourcanvas start` and `setup`.

To encrypt your sign-ins on the server: `yourcanvas encrypt on` there. You choose a password and
write down a recovery phrase of 12 words. After each restart the server then stays locked, and tasks wait, until you
run `yourcanvas unlock` there and type the password. Lose both the password and the phrase and the sign-ins are gone.

Next: [Sign in your assistant](guide-sign-in.md).

Every command, setting and file: [running-on-a-mac.md](running-on-a-mac.md) (the same on Linux) and
[running-on-a-pi.md](running-on-a-pi.md), which also builds it from source.
