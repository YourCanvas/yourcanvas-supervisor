<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/your-canvas-dark.png">
    <img src="docs/images/your-canvas-light.png" alt="Your Canvas" width="230">
  </picture><br>
  Supervisor
</h1>

<p align="center">
  <a href="https://yourcanvas.ai/download/"><img src="https://img.shields.io/badge/beta-FFD84A" alt="Download the beta"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-AGPL--3.0--or--later-5E5A52" alt="AGPL-3.0-or-later"></a>
  <img src="https://img.shields.io/badge/Node-26%2B-2A7146" alt="Node 26 or later">
</p>

<p align="center"><b>One home for your engines and all your paired devices.</b></p>

<p align="center">
  <a href="https://yourcanvas.ai/download/">Get the app</a> · <a href="#develop">Develop</a> · <a href="https://github.com/YourCanvas/yourcanvas#source-code">All repositories</a>
</p>

The supervisor starts both engines, watches their health and pairs your devices. Each device uses one HTTPS connection point on your home computer.

```mermaid
flowchart LR
    A[Paired device] -->|HTTPS| B[Supervisor]
    B --> C[Assistant engine]
    B --> D[Connection engine]
```

## Develop

Use Node 26 or later and pnpm 12. The fast tests simulate both engines and the virtual machine.

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test:prepare
pnpm test
```

The preparation step downloads the two pinned Let's Encrypt Pebble tools and verifies their checksums. The certificate tests use them locally. To work offline, set `YCE_PEBBLE_DIR` to a directory containing both tools before preparing and running the tests.

## Run a home from source

Clone the supervisor, both engines and the [client](https://github.com/YourCanvas/yourcanvas-client) side by side. Docker builds the two disk images. **Use a separate development home** with its own `--home`, `--port` and `--engine-port` to protect an existing installation.

- [Mac setup](docs/guide-mac.md) covers Apple Silicon, macOS 26, libkrun 1.19.x and vmnet-helper.
- [Linux and Raspberry Pi setup](docs/running-on-a-pi.md) covers KVM, libkrun and passt. A [prebuilt server package](docs/guide-home-server.md) is also available.
- [Connect your assistant](docs/guide-sign-in.md) when you want to use AI.

<details>
<summary>Test with both engines</summary>

Install Google Chrome and run `pnpm install` in the connection engine checkout. Back here, run `node src/main.ts prepare` to build the missing images.

Run `pnpm test:heavy` for the whole setup, then `pnpm test:krun:heavy` for the engine machine itself.

</details>

[Client API](docs/front-door.md) · [Engine machine](krun/README.md) · [Settings and files](docs/running-on-a-mac.md) · [Design decisions](docs/decisions.md)

---

[Contributing](CONTRIBUTING.md) · [Report a security issue privately](SECURITY.md) · [AGPL-3.0-or-later](LICENSE)

[App store permission](LICENSE-APP-STORE) · [Extension permission](LICENSE-EXTENSIONS) · [Third-party notices](NOTICE)
