# Security Policy

TetherBench is an early alpha. The current Gateway is an unauthenticated development prototype and must remain bound to loopback; it is not safe to expose to a LAN or the Internet.

Do not include credentials, private keys, production firmware, or device secrets in issues, commits, test fixtures, or logs.

## Reporting a vulnerability

Verified repository state as of 2026-12-02 (`gh api repos/loopgap/TetherBench/...`):

| Setting | State |
|---|---|
| GitHub private vulnerability reporting | **disabled** — the "Report a vulnerability" button does not exist |
| Secret scanning | enabled |
| Secret scanning push protection | enabled |
| Dependabot security updates | disabled |

Because private vulnerability reporting is not enabled, there is currently no
private channel on GitHub. Until it is turned on, report suspected
vulnerabilities to the maintainer (`loopgap`) through their GitHub profile
contact details. **Do not open a public issue containing a working exploit,
reproduction steps against a deployed instance, or any secret** — describe the
concern in a public issue only at the level of "this area may be unsafe", and
share details privately.

Enabling private vulnerability reporting is the maintainer's decision and
requires repository-owner authorization; it is listed as an open item in
`docs/roadmap.md` rather than being assumed done.

## Scope of the current threat model

The prototype is loopback-only and unauthenticated, so its access control *is*
the loopback binding: any local process that can reach the port may enumerate
devices, acquire or release sessions, and delete devices. The exclusive session
lock is mutual courtesy between cooperating clients, not a security boundary —
`GET /api/v1/devices` exposes `sessionActive`, and `DELETE /api/v1/devices/{id}`
force-releases any held session. This is documented and intended for the alpha;
it is not a defect, and it is why the Gateway must never be exposed beyond
`127.0.0.1`.

Production device identity, pairing, authorization, transport security, signed firmware, and rollback policy are not implemented by the current prototype. See `docs/architecture/overview.md` for the trust boundaries and `docs/roadmap.md` for the planned security work.
