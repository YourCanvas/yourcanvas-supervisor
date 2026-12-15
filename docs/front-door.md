# The front door: what a client must hold to

The supervisor's one HTTPS listener, for the connection engine, the assistant engine (`/assistant/`) and the supervisor
(`/supervisor/`). Its routes are `x-supervisor` in `@yourcanvas/protocol/contracts/openapi.json`, held by
`test/front-door.test.ts`. A refusal a person meets is a code of `@yourcanvas/protocol/contracts/codes.json`, never a
sentence. This file keeps only what the code cannot show.

## Protocol numbers

- The core (`x-core`) answers at any protocol number or none, so a client outside the range can still pair, unlock,
  update and go back.

## Three ways to use one client

- In a browser (the page from the door at `/`, the device key a non-exportable WebCrypto key; the person accepts the
  certificate's warning once), in a client program (the page on its own loopback address, the program keeps the key
  and pins the certificate), or in the phone app (the bundled page on `APP_ORIGINS`, the key in iOS's Keychain, the
  certificate pinned in the webview). All send the same requests.
- A client program pins the SHA-256 of the certificate's DER exactly and ignores names and authorities; with the
  operator's own certificate (`trust=ca`) it checks the chain and the name against the system's authorities.
- A client program sends the `Host` of the selected verified address, and never its page's own `Origin`.
- The client's build must give every changing file but `index.html` a hashed name in `assets/`: those are cached for
  good.

## Pairing

- The pairing code and the fingerprint ride in the link's fragment, so a browser never sends them; a client program
  pins the certificate before its first request.
- A pairing link has one direct address. The phone and desktop apps learn the current list from authenticated
  `GET /supervisor/state` responses over a trusted connection. Every direct route uses the original certificate
  fingerprint, or a name covered by the home's own certificate. Connect has its own address and pins. A browser
  stays on the origin it paired with.

## Home addresses

- `GET /supervisor/addresses` lists the direct routes. Only a paired desktop confirmed on the private supervisor
  socket and connected over loopback sees suggestions or can use `POST /supervisor/addresses`. Connect never counts
  as loopback. A server operator can use [the local command](guide-home-server.md#use-your-vpn).
- An extra name must resolve to private or shared IPv4 addresses of the home computer. The supervisor checks
  each through TLS on the home's port without sending an application request. The Windows desktop and the
  limited task that keeps the home running report private host addresses over the local control socket every
  minute. Each report expires after three minutes. A report alone never adds a route or grants editing rights.
- An approved address that temporarily goes offline stays in the device list of routes. The home stops accepting
  it until it passes the checks again. A certificate mismatch withdraws the route. Removing an extra address
  stops accepting it immediately and the next authenticated refresh removes it from paired apps.

## Revoking

- An action the device approved before and that runs goes on; accounts, sessions, tasks and the host's account stay.
- An engine that does not take the new key list in time starts again empty: behind with nothing, never with a revoked
  device.

## Locked

- The password goes over the door's TLS to the supervisor and nowhere else; it is not hashed on the device.
- Whether a device runs on the host itself (`thisMachine`) is said by the host's client program over the supervisor's
  socket, never read from a loopback address: a tunnel or a relay on the host gives one too.

## "Encrypt your sign-ins" from a device

- Heavy things (`on`, `off`, `password`, `phrase`, and saving, replacing or removing a saved login): the client puts
  its own step of the person's system before sending; the supervisor's check is the password or the signature.
- The recovery phrase is shown once, on a trusted surface, and two of its words are asked back from the person's paper.
- Remember on this device: the secret lives only in the system's protected store, through Electron's `safeStorage`
  (the desktop app on a Mac, and on Linux with a keyring; not on Windows); a browser never remembers.

## Connect

- The relay passes the device's TLS on by its name and reads nothing; everything on the home network answers through
  Connect too: a phone is a full device.
- Before sending anything a device checks the certificate's public key against `connectKey`, and its chain, name and
  dates against the system's authorities; a browser can only do the second.
- Connect's files stay in the clear (`docs/decisions.md`). The cost: whoever takes the host's disk can stand in for the
  home on Connect until the name is removed on the account site, but cannot read the sealed sign-ins.

## The Your Canvas account

- The account's token and the gallery's JWT never come through the front door and are in no log line or error; only
  the supervisor's own code fetches the JWT.

## A source's icon

- Unsigned, as an `<img>` cannot sign and the icons are public pictures; looked up in the kept list only.
