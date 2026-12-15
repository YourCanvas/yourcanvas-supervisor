# Contributing to yourcanvas-supervisor

Thank you for helping. The supervisor guards the front door, paired devices, saved logins, and updates on a person's home, so we keep changes careful and small.

## Before you start

- **Bugs.** Open an issue first, unless the fix is small and obvious.
- **New features or front-door changes.** Open an issue to agree on scope before writing code.
- **Shared contracts or signing formats.** Those belong in [yourcanvas-protocol](https://github.com/YourCanvas/yourcanvas-protocol).
- **Sources and widgets.** They live in [yourcanvas-gallery](https://github.com/YourCanvas/yourcanvas-gallery). Ask for a source, or share a source or widget you made, through its [issue forms](https://github.com/YourCanvas/yourcanvas-gallery/issues/new/choose).
- **Security issues.** Never open a public issue. Follow [`SECURITY.md`](SECURITY.md).

## Sign-off and licence

There is no CLA. Every commit needs a sign-off under the Developer Certificate of Origin (see [`DCO`](DCO)).

```sh
git commit -s -m "Preserve sealed files during setup"
```

A check on every pull request verifies the `Signed-off-by` line. By signing off, you license your contribution under AGPL-3.0-or-later together with the additional permissions in [`LICENSE-APP-STORE`](LICENSE-APP-STORE) and [`LICENSE-EXTENSIONS`](LICENSE-EXTENSIONS). Only bring in permissive third-party code (such as MIT, Apache-2.0, BSD, or ISC) and keep its notices in [`NOTICE`](NOTICE).

AI-assisted contributions are welcome. You are responsible for reading, testing, and signing off every line you submit. [`AGENTS.md`](AGENTS.md) holds the repository rules for coding agents.

## Local checks

You need Node 26 or later and pnpm 12. Always run tests and local experiments against a temporary `--home` folder, never your own live home.

```sh
pnpm install
pnpm typecheck
pnpm lint
pnpm test
```

When changing the engine machine or host setup, also run `pnpm test:heavy` or `pnpm test:krun:heavy` after `prepare`.

## Pull requests

- Keep one problem per pull request, without unrelated cleanup.
- Explain what you changed and how you verified it.
- Flag changes to pairing, device keys, encryption at rest, Connect, updates, or the libkrun launcher, and never weaken a security test.
- Update `README.md` or `docs/` when behaviour changes.
