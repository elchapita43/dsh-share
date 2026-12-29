<h1 align="center">dsh-share</h1>

<p align="center"><strong>Share DeepSeek Harness plugins across your Tailscale devices.</strong></p>

<p align="center">
  <a href="https://github.com/elchapita43/dsh-share/releases/download/v0.3.0-beta/dsh-share-0.3.0-beta.tgz"><strong>Download the beta</strong></a> ·
  <a href="#install">Install</a> ·
  <a href="#sharing-and-trust">Sharing and trust</a> ·
  <a href="docs/CONTRACT.md">Protocol</a> ·
  <a href="LICENSE">MIT license</a>
</p>

I use DeepSeek Harness on three computers. When I edit a plugin on my Mac, I want the same code on my PCs, with each machine’s settings left alone. That’s why I built dsh-share.

<p align="center">
  <img src="docs/media/demo.gif" width="880" alt="In the dsh-share tab, share a local plugin, push it to Studio PC, then fetch dsh-notes from the Network Library.">
</p>

*Demo recorded in DeepSeek Harness with two local test profiles and simulated Tailscale discovery. The plugin transfers and installs are real.*

## Install

1. Connect both computers to the same [Tailscale network](https://tailscale.com/download). Both need DeepSeek Harness (DSH) running.
2. Download [dsh-share-0.3.0-beta.tgz](https://github.com/elchapita43/dsh-share/releases/download/v0.3.0-beta/dsh-share-0.3.0-beta.tgz) on each computer. Keep it in a stable folder and leave it compressed.
3. In DSH, open **Plugins → Add plugin** and select the archive. Restart DSH if prompted.
4. Open **Plugins → dsh-share**. On the machine with your plugin, choose **This machine → Share**. On the other computer, open **Network Library → Refresh**, find the plugin and select **Fetch**.

If you use the DSH CLI, run this from the download folder on each machine.

```sh
dsh plugin --profile desktop add ./dsh-share-0.3.0-beta.tgz
```

The package and CLI still use the identifier `dshshare`. Users upgrading from an internal build should review their sharing choices. The beta resets previously shared plugins to private and keeps trust, Block and Freeze settings.

## Choose how to sync

| You want to… | Use | What happens |
| --- | --- | --- |
| Try one plugin | **Fetch once** | Install the selected revision without trusting future changes. |
| Send an edit now | **Push** | Select one or more devices. Each checks its own rules and reports the result. |
| Keep up with a device | **Trust and sync** | Install its shared plugins and accept future updates and pushes. |
| Check for changes | **Sync now** | Pull changes from all trusted devices. |
| Stay on a working version | **Freeze** | Keep the installed copy and skip updates here. |
| Remove a plugin here | **Block** | Remove it from this profile and prevent automatic reinstall. |

Automatic checks run at startup and hourly while DSH is open. You can change the interval or choose **Manual only**. Both machines must be online at the same time. Push requires the receiving device to trust the sender.

<details>
<summary><strong>See the Network Library and Push controls</strong></summary>

**Network Library** shows the plugins each device shares. Search by device or plugin name.

![Searchable list of shared plugins on Studio PC with Fetch buttons](docs/media/library.png)

**This machine** lets you choose where a plugin goes.

![Push dialog with Studio PC selected](docs/media/push.png)

</details>

## Sharing and trust

**Local plugins start private.** Selecting **Share** lets any reachable device on your Tailnet read that plugin’s code and portable settings. **Keep private** stops sharing and incoming changes here. Other devices keep copies they already have.

Received plugins start in **Receive only** mode. They can receive updates from trusted sources and stay hidden from other devices until you choose **Share**. Turning off **Keep new plugins private by default** enables automatic sharing for newly discovered plugins, including those you receive.

> [!IMPORTANT]
> DSH host plugins run with your user permissions. Only install code you trust. Review local plugin folders and settings before sharing. The filters skip common credential files and sensitive fields, but secrets embedded in source or custom settings can still travel.

The plugin listens on your Tailscale IPv4 address on TCP port `49243`. Restrict access with Tailscale grants and the local firewall if you share a Tailnet. Only one profile per machine can serve on this port.

## What happens when you edit a plugin?

For a custom plugin, install its folder in the active profile first. Editing the linked files changes the shared snapshot even if the version stays the same.

```sh
dsh plugin --profile desktop add "link:/absolute/path/to/my-plugin"
```

- **One copy changed.** Trusted peers can pick up the update. Existing settings stay local. A first install starts with the sender’s portable settings.
- **Two copies changed independently.** Sync pauses for that plugin. Choose a copy in **This machine**. Other plugins continue syncing.
- **Different copies meet for the first time.** You choose which one to keep. Neither device’s clock decides.

Registry plugins use the exact installed npm version and require registry access. Linked folders and Git installs travel as code snapshots. An incoming update can replace a profile link with a managed archive. The original checkout stays intact. DSH’s built-in packages and dsh-share itself are excluded.

## Troubleshooting and backups

If another computer is missing, check that Tailscale and the DSH plugin are running on both devices. Check port access, then press **Refresh**. Restart DSH when the tab reports a profile change.

The plugin backs up the profile manifest, settings and lockfile under `.dshshare/backups/` before installation and restores them on failure. If pnpm leaves partial package files, close DSH and run `pnpm install --ignore-scripts` in the profile directory.

<details>
<summary><strong>Local CLI and offline backups</strong></summary>

Run from a checkout. Add `--profile desktop` or `--json` as needed.

```sh
node bin/dshshare.mjs doctor
node bin/dshshare.mjs list
node bin/dshshare.mjs status
node bin/dshshare.mjs export --all --out backup.json
node bin/dshshare.mjs import --from backup.json --dry-run
node bin/dshshare.mjs import --from backup.json
```

Treat manual exports as sensitive. They can include private plugins, local paths and unfiltered settings. Only import backups you trust.

</details>

## Beta testing

The DSH interface was tested on macOS with Harness 0.4.0-rc.2. The integration suite uses temporary profiles, loopback HTTP peers and real pnpm installs. [CI](https://github.com/elchapita43/dsh-share/actions/workflows/sync.yml) runs the sync suite on Windows and Linux. A live Mac-to-Windows transfer over Tailscale is still pending.

To build from source, use Node 24 and pnpm 10.23.

```sh
pnpm install --frozen-lockfile --ignore-scripts
npm test
npm pack
```

[Report an issue](https://github.com/elchapita43/dsh-share/issues) with the OS, DSH version and steps to reproduce. Remove credentials and private paths first.

Released under the [MIT License](LICENSE). Independent community plugin.
