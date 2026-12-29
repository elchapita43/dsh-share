# dsh-share protocol v1

## Scope

The DSH Host owns the current profile, startup check, timer and listener. The React tab registers in `plugins.tab`. Requests from the local UI use the authenticated DSH web server at `/plugins/dshshare/state`. A separate listener serves inventories, downloads and pull requests on Tailscale IPv4 port 49243. Unloading the plugin closes that listener and stops the timer. No agent sessions or OS jobs are created.

## Peer reads

Use `tailscale status --json` to map online node IDs to IPs. Requests use the header `X-DSHShare: dshshare/1`. The receiver checks the source address against a fresh Tailscale status. Browser origins, redirects and arbitrary writes are rejected.

- `GET /v1/plugins` returns a list of name, version, hash, source machine, observed time, parent content hash and revision counters. At most 2,048 entries and 2 MiB per response.
- `GET /v1/bundle/{encoded name}/{hash}` returns one matching entry. The source checks the hash again. A changed or missing copy returns 404. The receiver limits responses to 64 MiB and expanded archives to 128 MiB.

A registry entry carries a pinned version. A local or Git snapshot carries an npm-layout tarball, size and SHA-256 checksum. The archive name is derived locally. Identity covers package name, version and uncompressed tar bytes for snapshots. Host paths, timestamps, transport compression and settings stay out of identity. The receiver validates archive layout and package identity, then constructs the dependency locally.

## Selective transfers

- **Visibility** is local to the profile. Both inventory and archive reads enforce it, even if the requester already knows the hash. Devices remember each plugin’s initial visibility when first observed. Local plugins start private. A private copy cannot be pushed or updated over the network. Newly received copies default to receive-only. They accept updates but stay out of inventory, downloads and outbound pushes. The local automatic sharing option changes the initial visibility of new plugins.
- **Fetch** checks the selected device ID against a fresh Tailnet map and checks its current inventory for the exact name and hash. A local one-time confirmation permits only this transfer. Browsing and refreshing never install packages.
- **Push** sends a bodyless `POST /v1/request/{encoded name}/{hash}` to each chosen device. The receiver maps the socket IP to a single online peer. It requires an existing trusted source ID, rechecks local policy, and independently fetches the inventory and matching archive from that peer. The request cannot specify a source URL or change trust. Busy receivers reject simultaneous requests. The sender reports results per destination.
- A transfer compares the offered revision with the installed one before applying a change. A divergence waits for a choice. The recipient preserves local settings and rejects stale offers. Other plugins are unaffected by the transfer.

## Reconciliation

Each profile persists a random device ID and per-plugin counters in `.dshshare/state.json`. Each edit increments this device's counter. Compare all reachable trusted inventories before writing. A revision supersedes another when all its counters are at least as high and one is higher. Identical live copies combine their counters. A direct edit of an already chosen copy can catch up even before the editor sees the decision.

Different surviving copies enter the conflict list. Keep the choices across restarts and temporary disconnects. Recheck them when the user chooses. A resolution takes the maximum of both histories and increments the resolving device's counter. Ignore local policy and settings differences when comparing content. A blocked package is absent from the peer inventory.

## Profile changes

Use the active profile directory from DSH. Serialize local operations and acquire the manager's package.json lock before writes. Recheck local content after downloading. Append new bundles without disturbing existing order. Copy portable settings only for new packages. Preserve the original patch text on update. Write archives under `.dshshare/vendor/` and back up profile files before invoking pnpm. Only advance accepted revisions after a successful install.

The independent offline file format remains `dshshare.bundle` version 1. It is intended for trusted backups. It includes verbatim patch rows, local source details and, for local packages, code archives.
