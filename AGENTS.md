- NEVER push directly to `main` or `release/*` branches.

- Follow the [Homey](#homey) section below.
- Always run `bun check` and `bun test` after changes to check for errors
  - Run `bun fix` to auto-fix errors from `bun check`. All errors must be fixed before committing.
- For files exporting a class extending Homey, use the `.mts` extension.
- App logic should be in the `/src` folder.
- Tests should be in the `/tests` folder.

- Tests must never import `.ts` files directly, wrappers are NOT allowed.
- Tests must run through `.mts` files only (exclude `app.mts`).

- Branches with name `release/X.Y.Z` should merge to `main`.
- All other branches should merge to the latest `release/X.Y.Z`-branch.

- Store release notes in `.homeychangelog.json`.
- Each version must have a single-line entry keyed by `X.Y.Z`.
- Keep changelog text concise, user-visible, and limited to a single sentence.
- After each change, reflect the change in the latest changelog entry.

## Homey

This is a Homey app (Apps SDK v3). Homey is a smart home platform for controlling home automation devices.

### MCP servers

Two MCP servers are used in this repo:

- `homey-sdk-docs`: the official Homey Apps SDK documentation from https://apps.developer.homey.app.
- `homey`: the test Homey itself (devices, flows, zones and more). It is configured in T3 Code for this project.

#### `homey-sdk-docs`: ALWAYS check the docs first

- Before implementing anything in this repo, search `homey-sdk-docs` for the relevant SDK APIs, manifest fields, capabilities and CLI commands. Then perform the task. Do not rely on memory for Homey APIs.
- If `homey-sdk-docs` is not available, set it up as a streamable HTTP server named `homey-sdk-docs` with the URL `https://apps.developer.homey.app/~gitbook/mcp`:
  - T3 Code: add it with T3 Code's MCP server settings for this project. Agents need a full-access thread for this, so otherwise ask the user to add it.
  - Claude Code: `claude mcp add --transport http homey-sdk-docs https://apps.developer.homey.app/~gitbook/mcp`
  - Codex: `codex mcp add homey-sdk-docs --url https://apps.developer.homey.app/~gitbook/mcp`
  - Start a new session afterwards so the server loads. Until it is available, read the docs at https://apps.developer.homey.app.

#### `homey`: the test Homey

- Use it to inspect the test Homey when [testing on a real Homey](#testing-on-a-real-homey), for example to list this app's devices and read their capability values.
- It acts on the user's real home. Only read from it, unless the user asks you to change something. Never rename, move or delete devices, and never create, change or delete flows, variables, moods or schedules on your own.
- Never write its URL or credentials, or the Homey's name, ID or IP address, in repo files. If it is not available, ask the user to set it up; do not configure it yourself.

### Example apps

- [community.unraid.api](https://github.com/ruaan-deysel/community.unraid.api)
- [com-homey-unifinetwork](https://github.com/steffjenl/com-homey-unifinetwork) (advanced)

## Testing on a real Homey

- Prove runtime behavior on the test Homey, not only with mocked tests.
- The test Homey is the one already selected in the Homey CLI. Check it with `homey select current`, and never change the selection. If no Homey is selected, stop and ask the user.
- Never write the Homey's name, ID or IP address in commits, PRs, issues or other repo files. They are private.
- The test Homey runs the App Store version of this app, with real devices. Keep it installed:
  - NEVER use `homey app run`: quitting it uninstalls the app from the Homey.
  - NEVER use `--clean`, and NEVER uninstall the app (`homey api apps uninstall-app`). Both delete the user's devices or settings.
- Use the latest Homey CLI under Node, e.g. `bunx homey@latest`. Do not use `bunx --bun`, because uploads fail under Bun. The CLI version pinned in this project fails to upload to the Homey with "A homey delegation token must be bound to one Homey".

### Steps

1. Note the installed version: `bunx homey@latest api apps get-app --id no.kallerud.computer --json --jq '{version,origin,channel}'`.
2. Install the build under test: `bunx homey@latest app install`. It replaces the installed version, and the devices should stay (check them in step 3). It does not stream logs, so collect evidence from device state, capability values or the network (for example a packet capture on another host on the LAN).
3. Check the app and its devices (with the `homey` MCP server if it is available, otherwise with the CLI):
   - `bunx homey@latest api apps get-app --id no.kallerud.computer --json --jq '{version,origin,enabled,crashed}'`
   - `bunx homey@latest api devices get-devices --json --jq '[.[] | select(.driverId | contains("no.kallerud.computer")) | {name, available, connected: .capabilitiesObj.connected.value}]'`
4. When done, restore the App Store version: `bunx homey@latest api apps install-from-app-store --id no.kallerud.computer --wait-for-install`. Then repeat step 3 and confirm that `origin` is `appstore` and every device is available again.
5. Remove any temporary diagnostic code before committing.
