<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://github.com/chengzhi-c/pi-desktop-wtq-pool/raw/main/docs/logo-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://github.com/chengzhi-c/pi-desktop-wtq-pool/raw/main/docs/logo.png">
    <img src="https://github.com/chengzhi-c/pi-desktop-wtq-pool/raw/main/docs/logo.png" width="240" alt="WTQ Pool">
  </picture>
</p>

<h1 align="center">WTQ Pool</h1>

<p align="center"><sub>PI-Desktop edition · <a href="https://github.com/chengzhi-c/dsh-wtq-pool">DeepSeek Harness edition</a></sub></p>

<p align="center"><b>Use WorkBuddy, Trae and Qoder accounts and Doubao Work models in PI-Desktop.</b></p>

<p align="center">
  <b>English</b> | <a href="README.md">简体中文</a>
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#usage">Usage</a> ·
  <a href="#doubao-work">Doubao Work</a> ·
  <a href="#features">Features</a> ·
  <a href="#settings">Settings</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="https://github.com/chengzhi-c/pi-desktop-wtq-pool/issues">Issues</a>
</p>

<p align="center">
  <a href="https://github.com/chengzhi-c/pi-desktop-wtq-pool/releases"><img src="https://img.shields.io/github/v/release/chengzhi-c/pi-desktop-wtq-pool?style=flat-square&amp;label=release" alt="release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/chengzhi-c/pi-desktop-wtq-pool?style=flat-square" alt="MIT license"></a>
  <a href="https://github.com/chengzhi-c/pi-desktop-wtq-pool/stargazers"><img src="https://img.shields.io/github/stars/chengzhi-c/pi-desktop-wtq-pool?style=flat-square" alt="GitHub stars"></a>
</p>

> For educational use only. Unofficial clients may trigger account restrictions. Review the risks and follow the relevant service terms.

WTQ Pool groups models by source and region. For each of the four sources, you can choose an account or let the plugin select one automatically.

## Install

1. Download `io.github.chengzhi-c.pi-desktop-wtq-pool-<version>.piplug` from [Releases](https://github.com/chengzhi-c/pi-desktop-wtq-pool/releases).
2. In PI-Desktop, open **Extensions**, open the top-right more menu, select **Install package**, and choose the downloaded file.
3. Re-enable WTQ Pool or restart PI-Desktop to refresh its providers.

Requires PI-Desktop 0.16.0 or later for the renderer extension used by the composer balance control. After upgrading from 1.1.x to 1.2.0, provider IDs changed to `wtqpool-*`; select your models again.

## Usage

Run `WTQ Pool: Open panel` (`wtqpool.open`) from the command palette. In PI-Desktop 0.22 or later you can also press `Alt+Space` to open the launcher and search for WTQ Pool.

Sign in to WorkBuddy, Trae or Qoder, then select **Detect accounts again** in the panel. WorkBuddy supports multiple sign-ins. In China, sign in to Trae CN or TRAE SOLO CN. Each account appears once. Enterprise Flagship users can also use a Trae CLI sign-in to access models. Qoder and Trae support multiple saved accounts in the plugin. Saved accounts remain available when the desktop app switches accounts, and each account can be enabled, disabled, removed from the pool or restored.

WorkBuddy 5.6+ `$wbEncrypted` sign-ins require a key from the local WorkBuddy installation. On Windows, the plugin uses a signed executable with a supported public key on a fixed local drive; elevated processes skip decryption. On macOS, it runs the local app to read the key without verifying its signature; root processes on macOS and Linux also skip decryption. Use a trusted installation.

- **Pool**. Choose a source. WorkBuddy, Trae and Qoder have domestic and international regions. Doubao Work groups settings by account. Expand a row for balances and actions. Set a WorkBuddy credit reserve to 0 and save to clear it.
- **Models**. Use **Fetch list** for WorkBuddy, **Refresh models** for Doubao Work and the top **Refresh** button for Trae and Qoder. Search for models, select up to 64 per group, adjust supported options under **Advanced** and click **Save**. **Discard changes** restores the saved settings.
- **Connection check**. Click **Run connection check** to review sources, usable accounts, models and local gateways. Expand **Details** or copy the report.
- **Growth centre**. Read the WorkBuddy activity status and expand an account to manage streak rewards, make-up days, draws and trips.

**Check in every account** is available for domestic WorkBuddy, domestic Trae and Doubao Work. **Daily check-in** is off by default with a preset time of 09:00 Beijing time. Enter one or more whole hours, such as `9,21`, and save. Trae shares the device ID by default. Enable **Per-account check-in** to use a separate ID for each account. Scheduled runs and **Run now** in Daily check-in or Growth centre may start trips, use make-up cards and spend lottery chances.

WorkBuddy **Refresh now** renews plugin-managed sign-ins issued at least six hours ago or expiring within five minutes. The desktop app renews sign-ins it manages.

### Add an account

- **Qoder**: choose a region, select **Add account**, and authorize on the official website. Repeat for additional accounts. **Save / import** also saves the current desktop sign-in or imports JSON.
- **Trae**: select **Save / import** → **Save current sign-in**, switch accounts in Trae, and save again. JSON import is also available. Saved copies use the existing account selection and failover rules.
- When accounts are read, saved Trae/Qoder credentials expiring within five minutes renew if a usable refresh token is available. Renewal failures appear on the account card; credentials without refresh tokens remain usable until expiry.

JSON files are limited to 32 KiB in UTF-8 bytes and accept one account, an array, or `{credentials: [...]}`. Trae accepts native sign-in objects (`token`, `userId`, `account`) or plugin credentials (`accessToken`, `userId`, `edition`); SOLO accounts need `edition: "solo"` or `"solo-sg"`. International Trae renewal also needs the original sign-in's HTTPS `host` on a `trae.ai` domain.

Qoder accepts native sessions (`token`, `user.id`) or plugin credentials (`token`, `userID`, `region`). Renewal needs both `refreshToken` (or `refresh_token`) and `machineID` (also accepts `machineId` and `machine_id`). **Add account** browser authorization supplies these fields. Imported accounts must match the selected region.

**Save current sign-in** counts unique accounts and reports entries skipped for missing user IDs. Viable imported, authorized, and renewed copies are preserved; import or authorize again to replace them. If the connection check reports a damaged saved-account file, restore `source-signins/trae.json` or `qoder.json` in the plugin data directory from a backup, or move the damaged file aside and import again.

**WorkBuddy**: add an account through the official sign-in page, or import an `.info` file containing `{auth, account}`. Run this from a source checkout:

```powershell
$storageFile = Join-Path $env:APPDATA "PI-Desktop\storage-location.json"
$piData = if (Test-Path $storageFile) { (Get-Content $storageFile -Raw | ConvertFrom-Json).roots.data } else { Join-Path $HOME ".pi-desktop" }
$pluginData = Join-Path $piData "plugins\data\io.github.chengzhi-c.pi-desktop-wtq-pool"
$accountFile = Read-Host "Sign-in file path"
node .\tools\import-signins.cjs --data $pluginData --from $accountFile
```

Optional arguments: `--region cn|global|all`, `--dry-run`, `--force`.

Files in `signins/` (WorkBuddy) and `source-signins/` (Trae/Qoder) contain usable access and refresh tokens; protect them as account passwords. Trae/Qoder **Delete** deletes only the plugin copy; the current desktop sign-in remains visible. Desktop sign-ins are saved only when requested. Deleting a panel-managed sign-in requires a second confirmation; the desktop app's active sign-in cannot be deleted from the panel.

Expand an account in the growth centre to see this month’s login status. Green marks active days and gray marks inactive days. Hover over a day to see its date. The growth centre supports streak and travel rewards, destination selection, a single lottery draw and make-up check-ins. **Run now** handles cat travel and growth rewards in one pass. Actions that spend cards, trips or lottery chances require confirmation. Feature availability varies by region.

## Doubao Work

Click **Add account** and sign in on the official page with a QR code or verification code. The plugin verifies the account and encrypts the saved sign-in. Expand the account card and click **Refresh credits** to see credits by category, expiry and reset times, and today’s check-in reward. Click **Check in** to claim it or **Recheck** to verify a pending claim. **Check in every account** beside the source heading claims the reward for every account.

Adding a Doubao account and signing in require Chrome, Edge, or another Chromium browser on this machine. Set `DOUBAO_BROWSER_PATH` to choose one explicitly. Existing saved sessions can still query accounts, models, chats, and credits while the browser is unavailable. Daily check-in runs in an isolated Chromium browser.

Under **Models**, click **Refresh models**, select the models you want and save. The heading identifies the selected account. Model choices and advanced settings are saved separately for each account. Under **Advanced**, set an alias and default thinking level, and adjust the context window and output budget independently. The budget is a length hint and replies may exceed it. Restart PI-Desktop if the model picker does not update.

Under **Use credits from**, choose an account or select **Automatic (follow account usage)** to distribute requests through the account pool using the source's configured distribution. Automatic mode publishes the union of models enabled on each account, and each request uses the target account's own model settings. A conversation stays with the account assigned to its first turn across plugin reloads. After switching accounts manually, start a new conversation; switch back to the original account to continue an earlier one.

The Doubao catalogue provides dialogue models and PI Task models. Version 1.4.9 is the first PI Task integration. Switching between dialogue and task modes starts a new Doubao conversation with the current context. Dialogue-model tool calls use the standard `tool_calls` interface and are dispatched by PI-Desktop according to the current tool declarations. When history is unchanged, a conversation sends only new messages. Changes to history, system prompt or model resend the full context. Image input is checked by default when the account catalogue marks it as supported. Change this setting under Models → Advanced → Images.

## Features

- Sort accounts by credit balance or name. WorkBuddy, Trae and Qoder also support sorting by token expiry. Select a row for details, or expand and collapse all accounts at once.
- Under **Account usage**, choose **Priority**, **Round-robin** or **Expiring credits first**. Priority starts at the selected account, proceeds down the list and wraps to the top.
- Click the credit balance in the PI-Desktop composer to switch accounts for any of the four sources. **Auto-select** clears a preference even when only one selected account remains. With multiple Doubao accounts, the balance previews the account for a new chat. **Enable & switch** enables the current model on the target account.
- Doubao Work publishes dialogue and PI Task models from the account catalogue. Each model uses the request mode specified in the catalogue.
- Model catalogues load at startup and refresh on demand when their cache expires; disabled or signed-out accounts are not probed.
- Gateways stream `chat.completion.chunk` events over SSE by default. For Doubao Work, set `stream: false` to receive a single `chat.completion` response.

PI encodes thinking **Off** and **Omit** identically; both disable thinking on Qoder models that support turning it off.

PI-Desktop 0.25.0-beta.4 supports plugin-declared reasoning-effort capabilities, which WTQ Pool declares for WorkBuddy DeepSeek and Doubao Work models. PI-Desktop 0.24.0-beta.1 ignores the selected level.

### Failover and recovery

| Condition | Handling |
| --- | --- |
| Invalid request, or Trae/Qoder model missing from the catalogue | Return 400 or 404 without sending a chat request |
| WorkBuddy rate limit, upstream 5xx or host unavailable | Try the next account; rate limits follow the upstream wait time or configured cooldown |
| WorkBuddy exhausted credits | Hold the account for up to six hours; a positive balance or manual cooldown reset releases the hold |
| WorkBuddy expired sign-in | Hold the account for up to six hours; a successful refresh, a new sign-in or manual cooldown reset releases the hold |
| WorkBuddy plan excludes a model (11158) | Disable that model on the account for 24 hours; return 400 if no account supports it |
| Trae/Qoder authentication failure, rate limit, exhausted credits or empty response | Try the next sign-in and lower its priority for the cooldown; a sole sign-in is still used |
| Trae/Qoder upstream 5xx | Return the upstream failure |

Trae and Qoder cooldowns default to 60 seconds and can be set up to 24 hours. An expired WorkBuddy sign-in triggers one refresh and retry; domestic WorkBuddy error 11128 retries once after adjusting the conversation format.

## Settings

The host settings page provides the options below; their definitions and defaults are in [`manifest.json`](manifest.json).

| Setting | Default | Purpose |
| --- | --- | --- |
| `enabled` | `true` | Enable the gateways |
| `sourceWorkbuddy` / `sourceTrae` / `sourceQoder` / `sourceDoubao` | `true` | Enable the corresponding source |
| `distribution` | `priority` | WorkBuddy routing: `priority`, `round-robin` or `expiry` |
| `cooldownSeconds` | `60` | Rate-limit cooldown |
| `authFile` | `""` | WorkBuddy sign-in file; empty enables discovery |
| `showComposerPoints` | `true` | Show the current account's credits in the composer |

The panel lets you set routing by source, enable regions, choose a preferred account per region and hide composer credits. All four sources default to **Priority**.

## Ports

| Source | Domestic | International |
| --- | ---: | ---: |
| WorkBuddy | `41831` | `41841` |
| Trae | `41851` | `41861` |
| Qoder | `41871` | `41881` |
| Doubao Work | `41891` | — |

If the connection check reports an occupied port, stop using the affected models, free the port, and restart PI-Desktop. The DeepSeek Harness edition uses a separate range starting at `42831`; the editions keep settings and credentials separately. Sharing a credential can let refresh-token rotation invalidate an older copy in another edition or the desktop app.

## Privacy and network access

Conversation content is sent to the selected vendor and is not saved as local history. Doubao Work stores conversation association metadata in `doubao-work/conversation-bindings.json`: a SHA-256 digest of the host session key, Doubao userId, conversation identifier, sectionId, localConversationId, message index, model and tool signature, and HMAC digests of context messages keyed by the current account's `sessionid` or `sessionid_ss` cookie. The file does not store message bodies, cookies or tokens. The plugin stores Doubao Work browser sessions encrypted in `doubao-work/doubao-work-accounts.json` using AES-256-GCM. The encryption key is stored in `doubao-work/doubao-work-session.key`, so protect the plugin data directory with the local account's file permissions. The official sign-in page uses `accounts.doubao.com` and `www.doubao.com`. Doubao model, chat, credit and check-in requests send the selected session to `www.doubao.com`. Generation stops on `710022004`. Check the official Doubao site for verification prompts. For this error, the plugin may retry account verification, model catalog, credit and check-in status queries, image upload preparation, and local task acknowledgments, result uploads and completion notices once on the official site in a temporary headless browser. That browser profile is deleted after the request. Check-in uses an isolated Chromium browser. `DOUBAO_BROWSER_PATH` can select a browser path explicitly. Image bytes are uploaded with Doubao's short-lived credentials to hosts under `byteimg.com`, `bytedance.com`, `bytedancevod.com`, `bytecdn.cn`, `volces.com` or `doubao.com`. Requests also carry the selected vendor's account and device identifiers (account uid, machine id, device id). Doubao task requests also include the computer name and the absolute path of a temporary workspace, which may contain the system username. Doubao cloud conversations remain under the selected Doubao account. PI-Desktop manages host-session deletion outside this plugin, and the plugin has no host-session deletion callback, so deleting a PI-Desktop host session does not remove its local binding. Removing an account in the plugin deletes its saved session and settings and clears the userId, cloud conversation identifiers and other cloud-context details from its local bindings. Each affected PI session keeps only the SHA-256 digest of its host session key to block the old session from being routed to another account. The old session is rejected and requires a new conversation; new conversations use the currently available account pool. This action does not delete the Doubao cloud conversation. Remove it in the Doubao client or website if needed.

When Doubao Work tools are enabled, tool names, tool descriptions, parameter JSON Schemas, and annotations inside them such as defaults, examples, and comments are sent to `www.doubao.com` so the model can select and populate tools. Do not place credentials or unrelated internal information in those fields.

WorkBuddy, Trae and Qoder sign-in files and archives contain usable tokens, have no additional encryption and rely on OS file permissions. Archives are retained for 30 days after the later access-token or refresh-token expiry; records without an expiry are cleared when the account is deleted. Reading a Qoder sign-in on macOS accesses the login Keychain and may prompt for access.

PI-Desktop does not sandbox plugin processes at the OS level. Gateways listen on `127.0.0.1`, but other local processes can call them and spend account quota. On Windows, restrict the plugin data directory ACL to the current user.

Credentials are sent only to these hosts:

- WorkBuddy: `copilot.tencent.com`, `www.codebuddy.cn`, `www.codebuddy.ai`, `www.workbuddy.ai`
- Trae: renewal uses the credential’s HTTPS `trae.cn` / `trae.com.cn` / `trae.ai` domain or subdomain; chat and usage use `api.trae.cn`, `solo.trae.cn`, `trae-api-cn.mchost.guru`, `coresg-normal.trae.ai`, `growsg-normal.trae.ai`
- Qoder: browser authorization uses `qoder.cn` / `qoder.com`; token and model requests use `gateway.qoder.com.cn`, `openapi.qoder.com.cn`, `api3.qoder.sh`, `openapi.qoder.sh`
- Doubao Work: official sign-in uses `accounts.doubao.com` and `www.doubao.com`; model, chat, credit and check-in requests use `www.doubao.com`

## Preview

[Light preview](https://chengzhi-c.github.io/pi-desktop-wtq-pool/?lang=en) · [Dark preview](https://chengzhi-c.github.io/pi-desktop-wtq-pool/?lang=en&theme=dark)

The live panel uses sample data held in memory. Switching accounts, saving model settings and claiming rewards affect only the current page. Reload to reset the demo. Sign in and import files in the installed plugin. The in-app panel follows PI-Desktop's theme and language.

Run `node docs/serve.cjs 8123` from the repository root and open the [local preview](http://127.0.0.1:8123/?lang=en).

![Account pool](https://github.com/chengzhi-c/pi-desktop-wtq-pool/raw/main/docs/preview-pool.png)

![Growth centre](https://github.com/chengzhi-c/pi-desktop-wtq-pool/raw/main/docs/preview-growth.png)

## Development

```sh
npm ci
npm run typecheck
npm run build
npm test
```

The test suite requires Node 22.15 or newer. After editing `src/`, run `npm run build` to update `lib/`. Run `npm run pack -- --devkit ../PI-Desktop` to build, copy runtime files and bundled documentation into an allowlisted staging directory, and use the official devkit to write the package and SHA-256 file under `dist/`. `--devkit` selects a PI-Desktop source checkout with its plugin devkit built. `--temp-dir <directory>` selects the staging root, which defaults to the system temporary directory. See the [plugin development guide](https://github.com/vastsa/PI-Desktop/blob/HEAD/docs/plugin-development.md).

## Credits

| Project | Contribution |
| --- | --- |
| [eric8bit/pi-desktop-workbuddy](https://github.com/eric8bit/pi-desktop-workbuddy) | PI-Desktop WorkBuddy porting source |
| [XDTrees/dsh-workbuddy-xdpool](https://github.com/XDTrees/dsh-workbuddy-xdpool) | WorkBuddy account-pool base |
| [corrinehu/dsh-workbuddy-connect](https://github.com/corrinehu/dsh-workbuddy-connect) | Loopback endpoint security model |
| [dingminhua/dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy) | WorkBuddy API and error-classification reference |
| [dingminhua/dsh-connect-trae](https://github.com/dingminhua/dsh-connect-trae) | Trae protocol reference |
| [eghrhegpe/dsh-connect-qoder](https://github.com/eghrhegpe/dsh-connect-qoder) | Qoder protocol reference |
| [ardeyouxipianyi/workbuddy2api-hub](https://github.com/ardeyouxipianyi/workbuddy2api-hub) | Growth-centre and credential-retention reference |

## License

This project is licensed under MIT; see [LICENSE](./LICENSE).
