# Security policy

Your Canvas works with people's signed-in accounts and AI logins. We take every security report seriously and appreciate your help.

## Reporting a vulnerability

**Please do not open a public issue, discussion, or pull request.** Report privately through GitHub instead. Open the **Security** tab of this repository and choose **Report a vulnerability**. If you cannot use GitHub, email [security@yourcanvas.ai](mailto:security@yourcanvas.ai).

Please include these details.

- What you found and where (version, platform, and component).
- Steps to reproduce, or a proof of concept.
- What an attacker could do with it.

## What happens next

We are a small team, so these are goals rather than guarantees.

- We aim to confirm that we received your report within 7 days.
- We share updates when we have findings, a fix, or a new timeline.
- We aim to fix confirmed vulnerabilities within 90 days, and critical ones sooner.
- We coordinate the disclosure date with you. If we miss our goals, you are not asked to stay silent indefinitely.
- We credit you in the advisory or release notes, if you would like that.

There is no bug bounty yet.

## Supported versions

Before version 1.0, only the latest release receives security fixes. See [`SUPPORT.md`](https://github.com/YourCanvas/yourcanvas/blob/main/SUPPORT.md) in the main repository for release support details.

## Especially interesting

- Reaching the front door, host routes, or Connect relay without a paired device key, or pairing without a valid code.
- Bypassing or weakening encryption at rest, unlock rate limiting, or recovery phrase handling.
- Leaking saved logins, host keys, MCP server keys, or OAuth tokens into the engine machine, pages, or logs.
- Bypassing signed release manifest, chunk-sync, or update verification, or tampering with a home update or rollback.
- Escaping the libkrun engine machine boundary or forwarding host resources into the guest.

## Usually out of scope

- Attacks that require an already compromised device or operating system.
- Denial of service against your own installation.
- Missing security headers or best practices without a concrete impact.
- Social engineering of maintainers or users.

## Safe harbor

For good-faith research that follows this policy, we will not start legal action over claims that are ours to make. We cannot speak for third parties, such as the sites and services Your Canvas connects to.

- Only test installations you control, and accounts and data you are allowed to use.
- Do not deliberately access, change, or keep other people's data, and do not degrade services for others.
- If you come across someone else's data by accident, stop that test, do not use or share the data, and report it to us privately.
- Report privately and give us time to fix the issue, as described above. Missing our response goals does not by itself remove this protection.
