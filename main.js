"use strict";

/**
 * pi-desktop-wtq-pool - PI-Desktop plugin entry.
 *
 * PI-Desktop port of `dsh-workbuddy-xdpool` (MIT). Same behaviour as the
 * original, rewritten against the PI-Desktop plugin host:
 *
 *   1. discover EVERY desktop sign-in on this machine (read-only): WorkBuddy,
 *      Trae and Qoder,
 *   2. serve each gateway (domestic / international) from its own loopback
 *      OpenAI-compatible endpoint,
 *   3. publish every live endpoint as its own provider in this plugin's own
 *      manifest (`contributes.providers`) - the only provider channel the host
 *      exposes,
 *   4. rotate to the next account whenever the upstream answers 429.
 *
 * The host spawns plugins in a Node utility process with a stripped
 * environment, so every path is rebuilt from the home directory rather than
 * from %LOCALAPPDATA%/APPDATA% (see lib/accounts.js).
 *
 * Upstream traffic uses the platform `fetch` in that process rather than the
 * host's `net.fetch` bridge: the bridge buffers a response into text, and the
 * provider contract needs the upstream SSE body relayed as it arrives. Nothing
 * leaves this machine except to the vendors' own endpoints.
 */

const path = require("node:path");
const fs = require("node:fs");
const net = require("node:net");
const { Buffer } = require("node:buffer");
const { randomUUID } = require("node:crypto");
const { AsyncLocalStorage } = require("node:async_hooks");

const { WorkBuddyAccountPool, candidateAuthDirs, ownSignInDir, writeOwnSignIn } = require("./lib/accounts");
const { atRestKeyFailure } = require("./lib/at-rest");
const {
  MAX_MODEL_ID_LENGTH,
  WorkBuddyCatalog,
  applyOverride,
  catalogFromUpstream,
  hasOverride,
} = require("./lib/catalog");
const { createWorkBuddyShim } = require("./lib/shim");
const { accountLogTag } = require("./lib/log");
const {
  CHECKIN_POLL_MS,
  checkinSlotId,
  dueCheckinSlot,
  normaliseCheckinHours,
  zonedDay,
  zonedDayHour,
} = require("./lib/checkin-time");
const { WorkBuddyUpstreamClient, regionOf, upstreamErrorKind, readErrorBody } = require("./lib/upstream");
const { discoverTraeCredentials, traeAccountKey, traeRegionOfCredential, traeStorageCandidates, traeWindowsAppNames, resetTraeCredentialCache } = require("./lib/trae-discovery");
const { createTraeGateway } = require("./lib/trae-gateway");
const { resolveTraeIdentity, pickTraeStorageIdentity, traeCheckinDeviceIdOf } = require("./lib/trae-identity");
const { TraeSoloUpstreamClient, TRAE_CHECKIN_DEVICE_CLAIMED, traeVariantFor } = require("./lib/trae-upstream");
const { discoverQoderCredentials, resetQoderCredentialCache } = require("./lib/qoder-credentials");
const { createQoderGateway } = require("./lib/qoder-gateway");
const { QoderUpstreamClient } = require("./lib/qoder-client");
const { createDoubaoWorkGateway, DEFAULT_DOUBAO_OUTPUT_BUDGET, DOUBAO_THINKING_LEVELS } = require("./lib/doubao-work");
const { DoubaoBrowserLogin, doubaoCheckinSupported, readDoubaoAccounts, saveDoubaoAccounts } = require("./lib/doubao-login");
const { readDoubaoWorkCheckin, claimDoubaoWorkCheckin } = require("./lib/doubao-checkin");
const { DoubaoConversationStore } = require("./lib/doubao-conversations");
const { safeMessage, redactSecrets, liftUpstreamMessage } = require("./lib/loopback");
const { startDeviceLogin, pollDeviceLogin } = require("./lib/login");
const { startQoderLogin, pollQoderLogin } = require("./lib/source-login");
const { SourceSignInStore, parseSourceSignIns, sourceSignInId, sourceSignInRegion } = require("./lib/source-signins");
const { createSourcePool, sourceAccountId, uniqueSourceLabels } = require("./lib/source-pool");

/** The ids this plugin used before it was renamed, newest first; only the migration reads them. */
const PREVIOUS_PLUGIN_IDS = ["io.github.chengzhi-c.pi-desktop-xdpool", "local.pi-desktop-xdpool", "local.pi-desktop-workbuddy", "local.pi-workbuddy-xdpool"];
const PLUGIN_ID = "io.github.chengzhi-c.pi-desktop-wtq-pool";
/** The one background service the manifest declares. */
const SERVICE_ID = "provider-host";
/**
 * The command-palette entry that opens this panel.
 *
 * PI-Desktop 0.22 moved plugin panels into the global launcher and dropped the
 * "open panel" button from the plugin card. A command keeps the panel reachable
 * without knowing the shortcut: it is listed in the command palette and matched
 * by the keywords declared beside it in the manifest.
 */
const OPEN_PANEL_COMMAND = "wtqpool.open";

/** The two gateways, matching the provider ids written into the manifest. */
const REGIONS = ["cn", "global"];
const PROVIDER_ID_BY_REGION = { cn: "wtqpool-cn", global: "wtqpool-global" };
const PROVIDER_NAME_BY_REGION = {
  cn: "WB CN",
  global: "WB Intl",
};
/** The settings key each source's switch is stored under. */
const SOURCE_SETTING_KEYS = {
  workbuddy: "sourceWorkbuddy",
  trae: "sourceTrae",
  qoder: "sourceQoder",
  doubao: "sourceDoubao",
};
/**
 * The settings key behind one source name, or undefined for anything else.
 *
 * The own-property test is load-bearing: a bare `SOURCE_SETTING_KEYS[source]`
 * answers for `toString`, `constructor` and `__proto__` from the prototype, so a
 * crafted `source` would save under a junk key instead of being refused.
 */
function sourceSettingKey(source) {
  return typeof source === "string" && Object.hasOwn(SOURCE_SETTING_KEYS, source)
    ? SOURCE_SETTING_KEYS[source]
    : undefined;
}
/** Whether one source is switched on in settings. Unknown sources stay off, so a typo can never enable a gateway. */
function sourceEnabled(source) {
  const key = sourceSettingKey(source);
  return key !== undefined && settings.enabled !== false && settings[key] !== false;
}
/**
 * Regions switched off on their own, as `source:region` keys.
 *
 * The source switch covers a whole vendor; this covers one edition of it, so a
 * region whose sign-in is expired or unwanted can be parked without silencing
 * the other one. A parked region gets no gateway, no scan and no provider row.
 */
function disabledRegionKeys() {
  const value = settings.disabledRegions;
  return Array.isArray(value) ? value.filter((key) => typeof key === "string" && key !== "") : [];
}

/** Whether one source region may run: its source is on and the region is not parked. */
function regionEnabled(source, region) {
  return sourceEnabled(source) && !disabledRegionKeys().includes(sourceRegionKey(source, region));
}

/** Regions whose source is switched on and which are not parked. */
function activeRegions() {
  return REGIONS.filter((region) => regionEnabled("workbuddy", region));
}

function workbuddyAccountEnabled(account) {
  return regionEnabled("workbuddy", regionOf(account.credential.domain))
    && !core.pool.isDisabled(account.id) && core.pool.list().some((entry) => entry.id === account.id);
}
/**
 * Preferred loopback port, one per gateway.
 *
 * The host reads a provider's base URL from the manifest BEFORE the plugin
 * process starts, so the published row is only correct if the endpoint comes
 * back on the same port every run - an ephemeral port would leave the row
 * pointing at nothing. They sit outside the range the single-account connector
 * uses (41811/41812, 41821/41822) so both plugins can be installed at once.
 *
 * These are the *preferred* ports and the only ones ever published: a run that
 * cannot reclaim its port still declares it, because the manifest has to
 * describe the address the NEXT run will bind.
 */
const REGION_PORTS = { cn: 41831, global: 41841 };

/**
 * Trae's gateways, kept beside the WorkBuddy pair rather than inside it.
 *
 * Trae's regions are `cn` / `ai` - a different pair from WorkBuddy's
 * `cn` / `global` - and its credentials never enter the WorkBuddy account
 * pool, so they get their own map, ports and provider ids. The two existing
 * WorkBuddy rows above are untouched: nothing migrates and nothing is renamed.
 */
const TRAE_REGIONS = ["cn", "ai"];
const TRAE_PROVIDER_ID_BY_REGION = { cn: "wtqpool-trae-cn", ai: "wtqpool-trae-ai" };
const TRAE_PROVIDER_NAME_BY_REGION = {
  cn: "Trae CN",
  ai: "Trae Intl",
};
/** Fixed ports, clear of 41811/41812, 41821/41822 and the WorkBuddy pair. */
const TRAE_PORTS = { cn: 41851, ai: 41861 };
const traeGateways = new Map();
/** Regions whose source is switched on and which are not parked. */
function activeTraeRegions() {
  return TRAE_REGIONS.filter((region) => regionEnabled("trae", region));
}
/**
 * Qoder's gateways, kept beside the WorkBuddy pair rather than inside it.
 *
 * Qoder's regions are `cn` / `global` - the same pair as WorkBuddy's - but
 * its credentials never enter the WorkBuddy account pool, so they get their
 * own map, ports and provider ids all the same. Nothing above is touched.
 */
const QODER_REGIONS = ["cn", "global"];
const QODER_PROVIDER_ID_BY_REGION = { cn: "wtqpool-qoder-cn", global: "wtqpool-qoder-global" };
const QODER_PROVIDER_NAME_BY_REGION = {
  cn: "Qoder CN",
  global: "Qoder Intl",
};
/** Fixed ports, clear of 41811/41812, 41821/41822 and the two pairs above. */
const QODER_PORTS = { cn: 41871, global: 41881 };
const DOUBAO_WORK_PROVIDER_ID = "wtqpool-doubao-work";
const DOUBAO_WORK_PROVIDER_NAME = "Doubao Work";
const DOUBAO_WORK_PORT = 41891;
const DOUBAO_WORK_SOURCE = "doubao-work";
const DOUBAO_WORK_REGION = "work";
const DOUBAO_WORK_KEY = sourceKey("doubao", DOUBAO_WORK_REGION);
const DOUBAO_WORK_START_HINT = "Check Doubao Work storage and port " + DOUBAO_WORK_PORT;
let doubaoWorkGateway;
let doubaoWorkLogin;
let doubaoWorkAccountState;
let doubaoSelectionRequest = 0;
let doubaoWorkAccountDirectory;
const doubaoWorkCheckins = new Map();
const doubaoQuotaRequests = new Map();
const doubaoCatalogRequests = new WeakMap();
const doubaoCatalogErrors = new WeakMap();
/** Every provider id this plugin publishes, whatever the source. */
const OWN_PROVIDER_IDS = new Set([
  ...Object.values(PROVIDER_ID_BY_REGION),
  ...Object.values(TRAE_PROVIDER_ID_BY_REGION),
  ...Object.values(QODER_PROVIDER_ID_BY_REGION),
  DOUBAO_WORK_PROVIDER_ID,
]);
/**
 * Whether a host provider id names one of this plugin's own rows.
 *
 * The host rows carry their owner in the id (`plugin:<plugin-id>:<provider-id>`),
 * while the declaration uses the bare provider id. Both spellings have to count
 * as ours: treating the prefixed one as foreign would put every one of this
 * plugin's own model names into the external collision set.
 */
function isOwnProviderId(providerId) {
  const id = String(providerId ?? "");
  if (OWN_PROVIDER_IDS.has(id)) return true;
  // The host spells an owned row `plugin:<this plugin>:<provider>`. Matching
  // just the tail treated any other plugin that reused a `wtqpool-*` id as
  // ours, which put its same-named models back in the collision-free set.
  const prefix = "plugin:" + PLUGIN_ID + ":";
  return id.startsWith(prefix) && OWN_PROVIDER_IDS.has(id.slice(prefix.length));
}
/** region -> { region, gateway, baseUrl, portFallback, lastError }. */
const qoderGateways = new Map();
/** Token snapshots fence delayed authentication failures after a newer discovery. */
const sourceCredentialTokens = new Map();
const sourceCredentialReads = new Map();
let sourceCredentialReadSequence = 0;
/** Regions whose source is switched on and which are not parked. */
function activeQoderRegions() {
  return QODER_REGIONS.filter((region) => regionEnabled("qoder", region));
}

async function discoverSourceCredentials(source, regions) {
  const generation = loadGeneration;
  const signal = sourceAccess.signal;
  const active = regions.filter(region => regionEnabled(source, region));
  if (active.length === 0) return { credentials: [], failures: [] };
  const sequence = ++sourceCredentialReadSequence;
  for (const region of active) sourceCredentialReads.set(sourceRegionKey(source, region), sequence);
  const found = source === "trae" ? await discoverTraeCredentials(undefined, active) : await discoverQoderCredentials(undefined, active);
  if (generation !== loadGeneration || signal.aborted) return { credentials: [], failures: [] };
  const credentials = dataPath === "" ? found.credentials : await sourceSignInStore().discover(
    source, found.credentials, active, signal,
  );
  if (generation !== loadGeneration || signal.aborted) return { credentials: [], failures: [] };
  const currentRegions = active.filter(region => sourceCredentialReads.get(sourceRegionKey(source, region)) === sequence);
  const activeCredentials = [];
  const live = new Set();
  for (const credential of credentials) {
    const region = sourceSignInRegion(credential);
    if (!active.includes(region)) continue;
    activeCredentials.push(credential);
    // Only the latest read of a region may replace its token snapshot.
    if (!currentRegions.includes(region)) continue;
    const id = sourceSignInId(credential);
    const key = accountStateKey(source, region, id);
    live.add(key);
    const token = "token" in credential ? credential.token : credential.accessToken;
    if (sourceCredentialTokens.has(key) && sourceCredentialTokens.get(key) !== token) {
      clearSourceAuthenticationFailure(source, region, id);
    }
    sourceCredentialTokens.set(key, token);
  }
  for (const key of sourceCredentialTokens.keys()) {
    if (currentRegions.some(region => key.startsWith(sourceRegionKey(source, region) + "\n")) && !live.has(key)) sourceCredentialTokens.delete(key);
  }
  return {
    credentials: activeCredentials,
    failures: found.failures.filter(failure => active.includes(
      "edition" in failure ? traeRegionOfCredential(failure) : failure.region,
    )),
  };
}

/**
 * How hard one run tries to reclaim its preferred port.
 *
 * A busy preferred port is almost always the previous instance still exiting,
 * which is a wait of milliseconds rather than a permanent condition. Giving up
 * instantly made a run fall back to a spare port and publish it, which
 * stranded the host on an address nothing listens on.
 */
const PORT_RESERVE_ATTEMPTS = 6;
const PORT_RESERVE_INTERVAL_MS = 250;

/** Levels the host's thinking picker accepts, in the order it shows them. */
const HOST_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Bounds the host's manifest validator enforces. */
const MAX_MODELS = 64;
/** Ids one gateway's stored selection may name, well past the published cap. */
const MAX_STORED_MODEL_IDS = 512;
const MAX_TOKEN_BUDGET = 0xffffffff;
/**
 * Highest credit floor the panel may store: the reserve is compared against a
 * real balance, so a floor past any balance parks the account for good.
 */
const MAX_CREDIT_RESERVE = 1e9;
const CONSERVATIVE_CONTEXT_WINDOW = 128000;
const DEFAULT_MAX_TOKENS = 32000;
const CATALOG_TTL_MS = 30 * 60 * 1000;
/**
 * How long a failed roster read waits before the next attempt.
 *
 * A failed read must not be stamped as freshly read: that parks the static
 * fallback - and with it the wrong model list, for the gateways and for the
 * host's picker - for the whole TTL after one slow start.
 */
const CATALOG_RETRY_MS = 15 * 1000;
/** How many times a roster that could not be read is asked for again. */
const MODEL_RETRY_ATTEMPTS = 4;
/** Used until a shim binds: the host rejects a provider with no base URL. */
const PLACEHOLDER_BASE_URL = "http://127.0.0.1:1/v1";

/**
 * How long one account's billing answers (credits, check-in) are reused.
 *
 * The panel renders from these cached answers and they refresh behind the first
 * paint, so opening it never waits on a billing call per account.
 */
const PROBE_TTL_MS = 60000;
/**
 * How long a failed billing read is reused.
 *
 * A failure at startup is usually transient, and holding it for the full cache
 * window left the readout on "—" until the next TTL or a manual refresh.
 */
const PROBE_RETRY_MS = 15000;
/** How often the desktop sign-ins are re-read while the service runs. */
const ACCOUNT_WATCH_MS = 60000;
/**
 * Bound on one model-catalog request, so a stalled host cannot stall a load.
 *
 * Ten seconds is well past a healthy roster read, and it also has to fit the
 * budget the host gives `onLoad`: the two regions are read at once, so this
 * timeout is the ceiling on init rather than twice it.
 */
const MODELS_TIMEOUT_MS = 10000;
/**
 * The share of `onLoad`'s and the service's own budgets a roster read may take.
 *
 * The host waits 15 s for `onLoad` and 5 s for the service to start, and both
 * run before the panel can be opened. A read that outruns its share is left to
 * finish behind the answer: the declaration still publishes from what it has,
 * and the refresh that follows `service.start` fills the roster in.
 */
const LOAD_ROSTER_BUDGET_MS = 6000;
const SERVICE_ROSTER_BUDGET_MS = 3000;
/**
 * The share of the same two budgets the steps in front of the roster read may
 * take: the gateway reconcilers, the account scan, and the runtime starts.
 *
 * Those steps are disk and port work that can stall on a pathological machine,
 * and without a bound of their own they could spend the whole hook before the
 * roster read even starts. A step that outruns the budget keeps running behind
 * the answer; the refresh after `service.start` reconciles whatever it missed
 * and republishes the declaration.
 */
const LOAD_BOOTSTRAP_BUDGET_MS = 5000;
const SERVICE_BOOTSTRAP_BUDGET_MS = 1500;
/**
 * One whole refresh pass.
 *
 * The host allows a panel call 30 s. Every stage inside a pass is sized against
 * this one deadline, and the port reservations in front of it are capped by
 * their own attempt count - a few seconds at worst when another process holds
 * the preferred ports - which is what keeps the sum inside the host's budget.
 */
const REFRESH_PASS_BUDGET_MS = 18000;
/**
 * How long a started panel login stays pollable.
 *
 * The browser half is the user's to finish, so it is measured in minutes
 * rather than the seconds a network call gets. Past it the state is dropped and
 * the panel asks the user to start again: the upstream keeps answering
 * `login ing...` for a state that will never complete, so a poll with no
 * deadline would look alive forever.
 */
const DEVICE_LOGIN_TTL_MS = 15 * 60 * 1000;
/**
 * One account-directory walk, on its own clock.
 *
 * A walk reads every `.info` in every auth directory and, on a cold key, asks
 * the OS for the at-rest key, which is the slow part. The host allows a panel
 * call 30 s and the pass that follows has 18 s of its own, so this is sized to
 * leave the walk the larger share and let the pass take what is left.
 */
const POOL_SCAN_BUDGET_MS = 8000;

const unreadSettings = Object.freeze({ enabled: false });
const SETTINGS_RETRY_MS = 1000;
let settings = {};
let sourceAccess = new AbortController();
/**
 * Bumped by every local mutation of `settings`.
 *
 * A refresh pass reads the document from the host and then awaits for seconds;
 * a save landing in that window is newer than the document the read returns.
 * Comparing this counter across the read is what stops the pass from reverting
 * a switch the user just flipped.
 */
let settingsRevision = 0;
/** Orders overlapping reads, so a slower older response cannot replace a newer one. */
let settingsReadSequence = 0;
let dataPath = "";
let sourceSignIns = null;
function sourceSignInStore() {
  if (dataPath === "") throw panelError("no plugin data directory for saved accounts", "NO_DATA_DIR");
  sourceSignIns ??= new SourceSignInStore(dataPath);
  return sourceSignIns;
}
const qoderLogins = new Map();
/** The package root, so the declaration can rewrite this plugin's manifest. */
let packageRoot = "";
/** One runtime per gateway: its shim and catalog. */
const runtimes = new Map();
/** Runtime binds in flight, by region, so two callers share one bind. */
const runtimeStarts = new Map();
/**
 * Gateway closes `reconcileRuntimes` started but could not wait for.
 *
 * That function runs synchronously inside settings application, yet a source
 * toggled off and straight back on starts a new gateway while the old one's
 * close is still releasing the port. `startRuntimes` drains this list first, so
 * the new bind lands on a port the old shim has actually let go of instead of
 * falling back to a temporary one nothing was told about.
 */
const pendingRuntimeStops = [];
/**
 * Why one gateway's last start attempt failed, by region.
 *
 * A gateway that could not bind has no runtime at all, which is the same shape
 * as one that has not been started yet - and the two mean opposite things to
 * everything downstream. Without this map a failed start read as "still
 * warming" for as long as the source stayed switched on: its saved roster was
 * republished over a port nothing was listening on, and the panel reported no
 * drift while every request to that address was refused.
 */
const gatewayStartFailures = new Map();

/**
 * The same record for Trae and Qoder, keyed `source:region`.
 *
 * `gatewayStartFailures` is keyed by region alone because WorkBuddy is the only
 * source whose regions collide. Trae and Qoder needed their own map and did not
 * have one: a failed start left `spec.gateways` without an entry, which
 * `warmingGatewayIds` read as "still on its way", so the saved roster was
 * republished against a port nothing was listening on while the doctor and the
 * panel both reported the session healthy.
 *
 * Entries are cleared wherever the gateway is installed or removed, so a
 * switched-off source never reads as a failed one.
 */
const sourceStartFailures = new Map();
/** One in-flight source-gateway start per region, shared by overlapping passes. */
const sourceGatewayStarts = new Map();
/** Source-gateway closes still releasing their ports, keyed by source and region. */
const sourceGatewayStops = new Map();

function sourceKey(source, region) {
  return sourceRegionKey(source, region);
}

/**
 * True while no background service is running.
 *
 * `onServiceStop` clears `runtimes`, but a refresh pass already in flight goes on
 * to create its own runtimes and writes them back - and `runtimes.clear()` has
 * already run, so nothing would ever close those shims again. Every creator reads
 * this flag first, the way it reads `runtime.stopped` after an await.
 */
let serviceStopped = true;
/**
 * Counts activations, so a pass from a retired one can tell that it is stale.
 *
 * A refresh suspends at network awaits, and unload cannot wait for it. Without
 * this the pass resumes after teardown and re-creates what teardown just closed:
 * it binds a fresh gateway on the port and fills maps that were cleared - all
 * ownerless, because unload has already run. Every pass therefore carries the
 * generation it started in and stops at its own await points once that number
 * moves.
 */
let loadGeneration = 0;

/**
 * True while `generation` is still the live activation.
 *
 * Every long pass checks this after an await before it touches shared state, so
 * a pass that outlived its activation gives up instead of re-opening gateways
 * and timers the teardown has already closed.
 */
function stillLoaded(generation) {
  return !serviceStopped && generation === loadGeneration;
}
/** Shared upstream client and account pool, built in onLoad. */
const core = { client: null, pool: null };

/** Handle for the one deferred refresh, so a burst of opens coalesces. */
let refreshTimer = null;
/** The background refresh in flight, so two passes never overlap. */
let refreshInflight = null;
/**
 * A refresh asked for while a pass held the slot.
 *
 * The pass that is running read settings and rosters when it started, so a
 * change that arrived after that point was otherwise dropped and took effect on
 * the next unrelated pass. One follow-up consumes every such request.
 */
let refreshPending = false;
/** The host settings listener, kept so onUnload can detach it. */
let settingsChangedHandler = null;

/** The daily check-in timer, and what it has already collected. */
let autoCheckinTimer = null;
/**
 * Timer that re-reads the desktop sign-ins while the service runs.
 *
 * Once a minute because a switch in the client overwrites the global sign-in
 * file in place: the pool only has the account if it read the file before that.
 */
let accountWatchTimer = null;
/**
 * True while a check-in pass is running, whichever entry point started it.
 *
 * One flag for all three — the scheduled tick, the host command and the panel's
 * "run now" — because two passes writing `autoCheckinLast` would leave the log
 * describing whichever finished last rather than what the user asked for.
 */
let checkinPassRunning = false;
/** Which pass owns the running flag; see `runCheckinPass`. */
let checkinPassToken = 0;
/**
 * True while the growth centre runs on its own, from the panel's card.
 *
 * Separate from `checkinPassRunning` because the two are different passes over
 * the same accounts: a growth run started beside a check-in pass would stack
 * two unpaced request clusters on one account, which is what the upstream
 * reads as a burst. The card refuses while either is running.
 */
let growthPassRunning = false;
/** Which run owns `growthPassRunning`, on the same rule as `checkinPassToken`. */
let growthPassToken = 0;
/**
 * The last standalone growth run, in the shape the scheduled pass records its
 * own growth half in. In memory only: after a restart the card falls back to
 * the growth half of the last scheduled pass, which is persisted with it.
 */
let growthLast = null;
/**
 * The growth centre's last successful read, kept so a repaint or a fresh panel
 * paints it instead of asking the user to read again.
 *
 * In memory only: the card re-reads on entry once the figure is a couple of
 * minutes old anyway, so a copy on disk bought one narrow case and brought a
 * stale-account path with it.
 */
let growthRead = null;
/**
 * Which read the answer in flight belongs to.
 *
 * A read walks several accounts and can take seconds, so a user can park a region
 * while it runs. Comparing this counter around the await is what stops that
 * answer - computed against the pool as it was - from being written back over the
 * drop that just happened.
 */
let growthReadEpoch = 0;
/** Which read started last; only that answer may update the cache. */
let growthReadSequence = 0;

/**
 * Forget the cached read because the accounts behind it changed.
 *
 * Parking a region or switching the WorkBuddy source off changes which accounts
 * a read would return, so the rows in hand describe a pool that no longer
 * exists - and they are recent enough to look current. Dropping them makes the
 * next entry re-read; keeping them showed an account the user had just switched
 * off.
 */
function dropGrowthRead() {
  growthRead = null;
  // Bumped so a read already in flight cannot write its answer back over the drop:
  // it was computed against the pool that existed before the user's change.
  growthReadEpoch += 1;
}

/**
 * Drop the Trae/Qoder state keyed to the previous activation's sign-ins.
 *
 * Called from both load and unload: a reload can start a new activation while
 * this one is still closing, and the load path must not inherit its holds.
 */
function resetSourceActivationState() {
  sourceSignIns = null;
  traeAccountRows = [];
  qoderAccountRows = [];
  traeLabelOverrides.clear();
  qoderProfileLabels.clear();
  sourceFailureHold.clear();
  sourceCreditExpiry.clear();
  sourceRotation.clear();
}
/**
 * Set when the plugin is going away, so a pass already in flight stops early.
 *
 * Nothing awaits `runCheckinPass` - Trae alone paces its accounts five seconds
 * apart - so without this a pass kept calling the upstream after the shutdown
 * was asked for, for accounts whose result nobody will ever read.
 */
let checkinAbort = new AbortController();
const checkinScope = new AsyncLocalStorage();
function currentCheckinSignal() {
  return checkinScope.getStore() ?? checkinAbort.signal;
}
/** Slots this process has collected, as `YYYY-MM-DDTHH` in the campaign's zone. */
const autoCheckinSlots = new Set();
/**
 * Where the collected slots outlive the process, and for how long.
 *
 * The set above is memory only, so a restart after 09:00 read as a fresh day:
 * the earliest hour was unconsumed and the whole pass ran again. The filename
 * and shape are the ones the DSH twin writes, so two plugins installed side by
 * side agree on what today has already collected.
 */
const CHECKIN_SLOTS_FILE = "checkin-slots.json";
const CHECKIN_SLOTS_KEEP_DAYS = 3;
/** The last automatic pass, for the panel's status line. */
let autoCheckinLast = null;
/** The last token keep-alive pass, for the panel's status line. */
let keepAliveLast = null;
/**
 * Cat-travel pacing: one pass per account, same throttle as the upstream's own
 * scheduler. A single `travelOne` already fans out to several RPCs, so a tight
 * loop would look like a burst to the upstream.
 */
const TRAVEL_ACCOUNT_DELAY_MS = 800;
/** Pause between Qoder account probes. */
const QODER_PROBE_DELAY_MS = 1000;
/**
 * Pause between two WorkBuddy accounts' check-ins.
 *
 * The same pacing the other sources get: a pass over several accounts with no
 * gap between them is a burst from the upstream's side, and the growth pass
 * that follows walks the same accounts again seconds later.
 */
const CHECKIN_ACCOUNT_DELAY_MS = 700;
/** Trae's check-in pace: 5 s between accounts, ±2 s jitter (the spacing its endpoint is proven with). */
const TRAE_ACCOUNT_DELAY_MS = 5000;
const TRAE_ACCOUNT_JITTER_MS = 2000;
/** Between the check-in burst and the growth burst on the same accounts. */
const GROWTH_AFTER_CHECKIN_MS = 1500;
/** Between one domestic account and the next inside the growth pass. */
const GROWTH_ACCOUNT_DELAY_MS = 400;

function log(level, message) {
  try {
    // Logs leave the process and are routinely pasted into reports. The shared
    // redactor strips credentials, paths and addresses before this point.
    const text = redactSecrets(String(message));
    console.log("[wtq-pool] " + level + ": " + text);
  } catch {
    /* logging must never break a request */
  }
}

/**
 * One gateway logger line from what a gateway passed it.
 *
 * The gateways call `warn(message, error)`, and an adapter that took only the
 * first argument threw away the only explanation a closed socket or a failed
 * upstream read ever had. Detail goes through the same redaction every other
 * error text gets, so nothing unredacted reaches the log through it.
 */
function gatewayLogLine(prefix, args) {
  return prefix + args.map(safeMessage).join(" ");
}

function regionOfKey(value) {
  return value === "global" ? "global" : "cn";
}

// ---------------------------------------------------------------- settings

/**
 * Take over the settings file written under one of this plugin's former ids,
 * newest first.
 *
 * The host derives the plugin data directory from the plugin id, so renaming
 * the plugin would otherwise start it with an empty settings file and the model
 * selection, per-model reasoning levels and usage mode the user had saved would
 * look lost.
 *
 * Only the settings file is carried over, and only when this id has none of its
 * own: a normal load never reads the old directory, and a second load is a
 * no-op. The old copy stays in place rather than being moved, so reverting the
 * rename would still find it.
 */
/** Returns true when this load had to take over a previous id's file. */
async function adoptPreviousDataDir() {
  if (dataPath === "") return false;
  const own = path.join(dataPath, "settings.json");
  if (fs.existsSync(own)) return false;
  const source = PREVIOUS_PLUGIN_IDS
    .map((id) => path.join(path.dirname(dataPath), id, "settings.json"))
    .find((candidate) => fs.existsSync(candidate));
  if (source === undefined) return false;
  try {
    fs.mkdirSync(dataPath, { recursive: true, mode: 0o700 });
    fs.copyFileSync(source, own);
    log("info", "carried settings over from the previous plugin id");
    return true;
  } catch (error) {
    log("warn", "could not carry settings over from the previous id: " + safeMessage(error));
  }
  return false;
}

/**
 * Read the settings document.
 *
 * `undefined` means the read failed, which is not the same answer as an empty
 * document and must not be treated as one - see {@link adoptHostSettings}.
 */
async function loadSettings() {
  try {
    const document = await pi.plugin.getSettings();
    return document !== null && typeof document === "object" && !Array.isArray(document) ? document : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Replace this process's settings with a fresh read, unless that read failed or
 * a local write landed while it was in flight. Returns whether it replaced them.
 *
 * Two failures are ruled out here. A failed read is not an empty document:
 * returning `{}` let one transient host RPC error wipe this process's copy of
 * `disabledAccountIds`, `removedAccounts`, `creditReserves`, `modelSelection`
 * and the parked regions, and because the panel's save helpers spread that copy
 * before writing one key, the next save made the loss permanent. A read that
 * raced a save is also older than that save by definition, so taking it reverted
 * the switch the user had just flipped.
 */
async function adoptHostSettings() {
  const readSequence = ++settingsReadSequence;
  const revision = settingsRevision;
  const generation = loadGeneration;
  const next = await loadSettings();
  if (readSequence !== settingsReadSequence) return false;
  if (generation !== loadGeneration) return false;
  if (next === undefined) {
    log("warn", "could not read settings; keeping the last known document");
    return false;
  }
  if (settingsRevision !== revision) return false;
  replaceSettings(next);
  return true;
}

function replaceSettings(next) {
  const before = settings;
  settings = next;
  if (!sourceEnabled("doubao")) cancelDoubaoWorkCheckins();
  if (["enabled", ...Object.values(SOURCE_SETTING_KEYS)].some(key => (before[key] !== false) !== (next[key] !== false))
    || JSON.stringify(before.disabledRegions ?? []) !== JSON.stringify(next.disabledRegions ?? [])) {
    resetDiscoveryCaches();
  }
}

function requireSettingsForEdit() {
  if (settings === unreadSettings) throw panelError("waiting for the host settings", "SETTINGS_UNAVAILABLE");
}

/**
 * Persist a partial settings patch once the first document is available.
 * A rejected write returns false so the caller can report the failure.
 *
 * Every write goes through `enqueueWrite`, because a dictionary-shaped setting
 * is read as a whole, edited and written back as a whole. Two of those in
 * flight at once had the second one overwrite the first with the stale copy it
 * read, and the panel answered success for a change that was gone.
 */
async function saveSettings(patch) {
  requireSettingsForEdit();
  const generation = loadGeneration;
  return enqueueWrite(async () => {
    if (generation !== loadGeneration) return false;
    try {
      await pi.plugin.setSettings(patch);
      if (generation !== loadGeneration) return false;
      replaceSettings({ ...settings, ...patch });
      settingsRevision += 1;
      return true;
    } catch (error) {
      log("warn", "could not save settings: " + safeMessage(error));
      return false;
    }
  });
}

/**
 * Serialise the settings writes, and re-read before each one runs.
 *
 * The queue is what makes a read-edit-write of a dictionary key safe: the work
 * inside it sees the document the previous write left behind, including one the
 * host's own settings UI made while this one was waiting. A rejected write does
 * not block the next one, because a failed save is a normal outcome the caller
 * already reports.
 */
let writeChain = Promise.resolve();
function enqueueWrite(work) {
  const run = writeChain.then(work, work);
  // The chain carries the outcome of the last write for the NEXT writer, so it
  // must never be a rejected promise itself.
  writeChain = run.then(() => undefined, () => undefined);
  return run;
}

function mutateSettings(key, mutate) {
  return mutateSettingsPatch(() => {
    const next = mutate(settings[key]);
    return next === undefined ? undefined : { [key]: next };
  });
}

/** Read the latest settings and commit related keys together inside the write queue. */
function mutateSettingsPatch(mutate) {
  const generation = loadGeneration;
  return enqueueWrite(async () => {
    if (generation !== loadGeneration) return false;
    // A read can lose to a newer concurrent read and answer false even though
    // the host is healthy. Retry once so the mutation does not write from the
    // stale local copy; a second failure refuses the edit.
    let adopted = false;
    for (let attempt = 0; attempt < 2 && !adopted; attempt += 1) {
      adopted = await adoptHostSettings();
      if (generation !== loadGeneration) return false;
    }
    if (!adopted) return false;
    const patch = mutate();
    if (patch === undefined) return true;
    try {
      await pi.plugin.setSettings(patch);
      if (generation !== loadGeneration) return false;
      replaceSettings({ ...settings, ...patch });
      settingsRevision += 1;
      return true;
    } catch (error) {
      log("warn", "could not save settings: " + safeMessage(error));
      return false;
    }
  });
}

/** Reconcile the saved settings after an edit in the host UI. */
async function onHostSettingsChanged(next) {
  if (next === null || typeof next !== "object" || Array.isArray(next)) return false;
  const generation = loadGeneration;
  // A notification can arrive after a local save even when its snapshot was
  // taken before the save. Read the committed document inside the write queue.
  return enqueueWrite(async () => {
    if (generation !== loadGeneration) return false;
    const before = sourceAccess;
    if (!(await adoptHostSettings())) {
      if (generation === loadGeneration) scheduleRefresh("settings");
      return false;
    }
    if (generation !== loadGeneration) return false;
    // A source switch in the host's own settings UI has to reach discovery the
    // same way the panel's does: the cached sign-in list was read while the
    // source was off, and the cache says nothing about that. Compare against
    // the copy before this event, including the re-read path above.
    const toggled = sourceAccess !== before;
    const applied = await applySettingsEverywhere(toggled);
    return applied !== false && generation === loadGeneration;
  });
}

/**
 * Apply the settings document already in `settings` to everything downstream.
 *
 * Shared by the host-driven change above and the panel's own switches, which
 * write the key first and then ask for the same reconciliation with no new
 * document to merge.
 */
async function applySettingsEverywhere(toggled) {
  const generation = loadGeneration;
  applySettingsToCore();
  // A plugin loaded disabled never reached the service-start path that begins
  // the watch, so a sign-in overwritten in that window was never adopted.
  if (settings.enabled === false) stopAccountWatch();
  else startAccountWatch();
  traeAccountRows = traeAccountRows.filter((row) => regionEnabled("trae", row.region));
  qoderAccountRows = qoderAccountRows.filter((row) => regionEnabled("qoder", row.region));
  // A parked region must lose its gateway now, not at the next refresh: its
  // port would otherwise stay bound and its endpoint would keep serving.
  // Skipped while no service runs - `applySettingsToCore` above already retired
  // what was there, and reconciling would start gateways for a stopped plugin.
  if (!serviceStopped) {
    await reconcileTraeGateways();
    if (!stillLoaded(generation)) return false;
    await reconcileQoderGateways();
    if (!stillLoaded(generation)) return false;
    await reconcileDoubaoWorkGateway();
    if (!stillLoaded(generation)) return false;
  }
  if (generation !== loadGeneration) return false;
  syncDeclaration();
  // The cached billing answers belong to the accounts the last switch left in
  // the pool, so only a switch invalidates them. Blanking them on every edit
  // made the panel show `—` for every account until the next probe refilled it,
  // which is what a cooldown edited in the host's own settings card used to do.
  if (toggled) probeCache.clear();
  // A source or region switched from the host's own settings card changes which
  // accounts a read would return, exactly as the panel's switch does. Without this
  // an answer already in flight writes its rows back as freshly read, and the
  // card shows accounts the user just parked for the whole throttle window.
  if (toggled) dropGrowthRead();
  scheduleRefresh("settings");
  return true;
}

/** Subscribe to the host's settings event, tolerating a host without it. */
function subscribeToHostSettings() {
  // A reload can arrive without the previous unload, so the handler this call
  // replaces has to be detached first: an orphaned closure kept reacting to
  // every host edit, running a second reconcile and a second declaration write,
  // and it survived the unload that followed.
  unsubscribeFromHostSettings();
  settingsChangedHandler = (next) => {
    // Reconciling the gateways awaits, so the promise is handled here rather
    // than returning anything meaningful to the event source.
    onHostSettingsChanged(next)
      .then((applied) => { if (applied) log("info", "settings changed in the host UI; selection re-applied") })
      .catch((error) => log("warn", "applying host settings failed: " + safeMessage(error)));
  };
  try {
    if (pi.events && typeof pi.events.on === "function") {
      pi.events.on("plugin:settingsChanged", settingsChangedHandler);
      return true;
    }
  } catch (error) {
    log("warn", "could not subscribe to settings changes: " + safeMessage(error));
  }
  settingsChangedHandler = null;
  return false;
}

/** Detach the host settings handler, if one is held. */
function unsubscribeFromHostSettings() {
  const handler = settingsChangedHandler;
  settingsChangedHandler = null;
  if (handler === null) return;
  try {
    if (pi.events && typeof pi.events.off === "function") pi.events.off("plugin:settingsChanged", handler);
  } catch (error) {
    log("warn", "could not unsubscribe from settings changes: " + safeMessage(error));
  }
}

function cooldownMs() {
  const value = Number(settings.cooldownSeconds);
  if (!Number.isFinite(value) || value <= 0) return 60000;
  return Math.max(1000, Math.min(24 * 60 * 60 * 1000, Math.round(value * 1000)));
}

/** The modes other than `priority`, which is what an unrecognised or absent value means. */
const WORKBUDDY_DISTRIBUTIONS = ["round-robin", "expiry"];

function distributionSetting() {
  const value = settings.distribution;
  return WORKBUDDY_DISTRIBUTIONS.includes(value) ? value : "priority";
}

/** Hours in force now: what the user configured, or the default. */
function checkinHours() {
  const raw = settings.autoCheckin?.hours;
  return normaliseCheckinHours(Array.isArray(raw) ? raw : []);
}

function autoCheckinEnabled() {
  return settings.autoCheckin?.enabled === true;
}

/** The day keys the slot file still keeps, in the check-in zone. */
function recentCheckinDays() {
  const days = [];
  for (let back = 0; back < CHECKIN_SLOTS_KEEP_DAYS; back += 1) {
    days.push(zonedDayHour(new Date(Date.now() - back * 86400000)).day);
  }
  return new Set(days);
}

/**
 * Read the slots earlier runs collected, keeping only the recent days.
 *
 * An absent or unreadable file is the same answer as a day with no entry, so it
 * leaves the set alone rather than being read as a day already spent.
 */
function loadCheckinSlots() {
  if (dataPath === "") return;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(dataPath, CHECKIN_SLOTS_FILE), "utf8"));
  } catch {
    return;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return;
  const kept = recentCheckinDays();
  for (const [day, slots] of Object.entries(parsed)) {
    if (!kept.has(day) || !Array.isArray(slots)) continue;
    for (const slot of slots) {
      if (typeof slot === "string" && slot !== "") autoCheckinSlots.add(slot);
    }
  }
}

/** Record the collected slots, pruned to the retention window. */
function saveCheckinSlots() {
  if (dataPath === "") return;
  const kept = recentCheckinDays();
  const byDay = {};
  for (const slot of autoCheckinSlots) {
    const day = slot.slice(0, 10);
    if (!kept.has(day)) continue;
    (byDay[day] = byDay[day] || []).push(slot);
  }
  // Declared out here, where the catch can see it: the cleanup it does on a
  // failed write is the whole point, and a staging name the catch cannot reach
  // leaves the file behind for as long as the plugin is installed.
  const target = path.join(dataPath, CHECKIN_SLOTS_FILE);
  const staging = target + ".tmp";
  try {
    // The host normally creates this directory; the one case it does not is a
    // data path taken over from a previous plugin id, whose copy is made by
    // `adoptPreviousDataDir`. Without this the slots would silently never persist.
    fs.mkdirSync(dataPath, { recursive: true, mode: 0o700 });
    // Written beside its target and renamed, like the declaration: a process
    // killed mid-write leaves the previous file whole rather than a truncated
    // one that reads as a day with no entries.
    fs.writeFileSync(staging, JSON.stringify(byDay, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fs.renameSync(staging, target);
  } catch (error) {
    // A write that failed halfway leaves the staging file behind, and nothing
    // ever renames or overwrites it: the data directory then keeps a stale
    // copy of a day's record next to the real one, for as long as the plugin
    // is installed.
    try {
      fs.rmSync(staging, { force: true });
    } catch {
      /* nothing to clean up */
    }
    // A file that cannot be written costs the next restart its memory of today,
    // which is one duplicate pass - not worth breaking a check-in over.
    log("warn", "could not record the collected check-in slots: " + safeMessage(error));
  }
}

function preferredAccountId(region) {
  const value = settings.preferredAccountIds?.[region];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** Storage key for one source region's picked account. */
function sourceRegionKey(source, region) {
  return source + ":" + region;
}

/** The account the user picked for one source region; "" means automatic. */
function preferredSourceAccount(source, region) {
  if (source === DOUBAO_WORK_SOURCE) {
    // In automatic mode activeAccountId only anchors the model editor, not a
    // picked account that would pin priority distribution.
    return sourceDistribution(source) === "priority" && doubaoWorkAccountState?.automatic !== true
      ? doubaoWorkAccountState?.activeAccountId || "" : "";
  }
  const value = settings.preferredSourceAccounts?.[sourceRegionKey(source, region)];
  const rows = source === "trae" ? traeAccountRows : qoderAccountRows;
  if (typeof value === "string") {
    const row = rows.find((entry) => entry.region === region && entry.label === value);
    return row !== undefined && sourceAccountEnabled(source, region, row.id) ? row.id : "";
  }
  return typeof value?.id === "string" && sourceAccountEnabled(source, region, value.id) ? value.id : "";
}

/** The picked account per active region of one source, for the panel's picker. */
function sourcePreferredMap(source) {
  const regions = source === "trae" ? activeTraeRegions() : activeQoderRegions();
  const map = {};
  for (const region of regions) {
    const stored = settings.preferredSourceAccounts?.[sourceRegionKey(source, region)];
    const preferred = preferredSourceAccount(source, region);
    map[region] = preferred || (typeof stored === "string"
      && !(source === "trae" ? traeAccountRows : qoderAccountRows).some((row) =>
        row.region === region && row.label === stored && !sourceAccountEnabled(source, region, row.id))
      ? stored : "");
  }
  return map;
}

/** An empty id clears the choice; a selected account must still be available. */
function sourceAccountMayBePreferred(source, region, id) {
  if (id === "") return true;
  const rows = source === "trae" ? traeAccountRows : qoderAccountRows;
  const now = Date.now();
  return rows.some((row) => row.region === region && row.id === id
    && sourceAccountState(source, region, id) === ""
    && !sourceCredentialExpired({ expiresAtMs: row.expiresAt }, now));
}

function preferredAccountPatch(current, region, accountId) {
  const next = {};
  for (const key of REGIONS) {
    const value = current && typeof current === "object" && !Array.isArray(current) ? current[key] : undefined;
    if (typeof value === "string" && value !== "") next[key] = value;
  }
  if (accountId === "") delete next[region];
  else next[region] = accountId;
  return next;
}

function savePreferredAccount(region, accountId) {
  return mutateSettings("preferredAccountIds", (current) => preferredAccountPatch(current, region, accountId));
}

function savePreferredSourceAccount(source, region, accountId) {
  return mutateSettings("preferredSourceAccounts", (current) => {
    if (!sourceAccountMayBePreferred(source, region, accountId)) {
      throw panelError("that account is no longer available for this source", "INVALID");
    }
    const next = { ...(current && typeof current === "object" && !Array.isArray(current) ? current : {}) };
    const key = sourceRegionKey(source, region);
    if (accountId === "") delete next[key];
    else next[key] = { id: accountId };
    return next;
  });
}

function sourceAccountStates() {
  const value = settings.sourceAccountStates;
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function sourceAccountState(source, region, id) {
  const state = sourceAccountStates()[accountStateKey(source, region, id)]?.state;
  return state === "disabled" || state === "removed" ? state : "";
}

function sourceAccountEnabled(source, region, id) {
  return sourceAccountState(source, region, id) === "";
}

/**
 * Whether a discovered account may be probed or counted as usable: switched on
 * in the panel and holding a sign-in that has not expired. The connection check
 * and the panel's balance probes share this one answer, so a source cannot be
 * reported healthy while every account is parked.
 */
function sourceAccountProbeable(source, region, id, credential, now) {
  return sourceAccountEnabled(source, region, id) && !sourceCredentialExpired(credential, now);
}

function sourceAccountsInPool(source, region, credentials, idOf) {
  return credentials.filter((credential) => sourceAccountEnabled(source, region, idOf(credential)));
}

function removedSourceAccounts(source) {
  return Object.values(sourceAccountStates())
    .filter((entry) => entry?.source === source && entry.state === "removed"
      && typeof entry.id === "string" && entry.id !== "")
    .map((entry) => ({
      id: entry.id,
      label: typeof entry.label === "string" && entry.label !== "" ? entry.label : entry.id,
      region: entry.region,
    }));
}

function traePerAccountCheckinDevice() {
  return settings.autoCheckin?.perAccountDevice === true;
}

/** Usage modes one source can follow. `expiry` spends the soonest one-off pack first. */
const SOURCE_DISTRIBUTIONS = ["round-robin", "expiry"];

/** How one source spreads requests when no account is picked for the region. */
function sourceDistribution(source) {
  const value = settings.sourceDistributions?.[source];
  return SOURCE_DISTRIBUTIONS.includes(value) ? value : "priority";
}

/** Soonest remaining one-off pack. Monthly and never-expiring pools do not count. */
function nearestPackExpiry(packages) {
  let best;
  const now = Date.now();
  for (const pack of packages || []) {
    if (pack.monthly === true || pack.neverExpires === true) continue;
    const when = pack.expiresAtMs;
    if (typeof when !== "number" || when <= now) continue;
    if (typeof pack.remain === "number" && pack.remain <= 0) continue;
    if (best === undefined || when < best) best = when;
  }
  return best;
}

/**
 * The account pool the Trae and Qoder gateways share.
 *
 * WorkBuddy's own pool cools an account the moment the upstream refuses it, so
 * the next request never pays the same failure twice. These two sources rotate
 * only inside one request, so their failure holds, pack expiries and rotation
 * cursor live here instead - the same decisions, kept apart from the pool that
 * makes them for WorkBuddy.
 *
 * The settings each decision reads stay the plugin's own, so they are handed to
 * the pool once, at load.
 */
const {
  sourceCreditExpiry,
  sourceRotation,
  sourceFailureHold,
  sourceCredentialExpired,
  accountStateKey,
  noteSourceFailure,
  clearSourceAuthenticationFailure,
  orderSourceCredentials: orderPoolCredentials,
} = createSourcePool({ cooldownMs, preferredSourceAccount, sourceDistribution, sourceRegionKey });

function noteSourceExpiry(source, region, id, packages) {
  const at = nearestPackExpiry(packages);
  const key = accountStateKey(source, region, id);
  if (at === undefined) sourceCreditExpiry.delete(key);
  else sourceCreditExpiry.set(key, at);
}

// Preview and dispatch can cross a pack deadline between balance reads.
function orderSourceCredentials(source, region, credentials, idOf, rotate) {
  if ((source === "trae" || source === "qoder") && sourceDistribution(source) === "expiry") {
    const rows = source === "trae" ? traeAccountRows : qoderAccountRows;
    for (const row of rows) {
      if (row.region === region) noteSourceExpiry(source, region, row.id, row.usage?.credits?.packages);
    }
  }
  return orderPoolCredentials(source, region, credentials, idOf, rotate);
}

async function sourceGatewayCredentials(source, region, purpose) {
  const { credentials } = await discoverSourceCredentials(source, [region]);
  const idOf = source === "trae" ? traeAccountId : qoderAccountId;
  const enabled = sourceAccountsInPool(source, region, credentials, idOf);
  // Keep an expired preference as the starting position, just like the preview.
  const ordered = orderSourceCredentials(source, region, enabled, idOf, purpose === "chat");
  const now = Date.now();
  const live = ordered.filter((credential) => !sourceCredentialExpired(credential, now));
  return source === "qoder" ? live.map(qoderClientCredential) : live;
}

/** Account ids switched off on the panel; the pool never picks them. */
function disabledAccountIds() {
  const value = settings.disabledAccountIds;
  if (!Array.isArray(value)) return [];
  return value.filter((id) => typeof id === "string" && id !== "");
}

/** Per-account credit floor from the panel, keyed by account id. */
function creditReserves() {
  const value = settings.creditReserves;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const clean = {};
  for (const [id, raw] of Object.entries(value)) {
    const floor = Number(raw);
    // Clamped to the same ceiling the panel's save path enforces: a hand-edited
    // document could otherwise store a floor past any balance a user could hold,
    // and the account would be parked for good with nothing to act on.
    if (id !== "" && Number.isFinite(floor) && floor > 0) clean[id] = Math.min(Math.floor(floor), MAX_CREDIT_RESERVE);
  }
  return clean;
}

/**
 * Accounts removed from the pool, with label and gateway kept so the panel can
 * still offer a restore after the account stops being scanned.
 */
function removedAccounts() {
  const value = settings.removedAccounts;
  if (!Array.isArray(value)) return [];
  return value.filter((entry) => entry !== null && typeof entry === "object"
    && typeof entry.id === "string" && entry.id !== ""
    && REGIONS.includes(entry.region));
}

/**
 * The saved model selection for one gateway.
 *
 * The original kept a single selection for the whole pool; the port keys it per
 * gateway so the two picker groups can be filtered independently. Absent means
 * "everything enabled" - an unconfigured install must never show an empty list.
 */
function selectionFor(region) {
  return gatewaySelectionFor(regionOfKey(region));
}

/** The stored selection for one raw gateway key, absent means "everything on". */
function gatewaySelectionFor(key) {
  const all = settings.modelSelection && typeof settings.modelSelection === "object" ? settings.modelSelection : {};
  const account = key.startsWith("doubao-work:")
    ? doubaoWorkAccountState?.accounts.find((row) => key === "doubao-work:" + row.id) : undefined;
  const saved = account ? account.selection ?? (account.id.startsWith("legacy-") ? all["doubao-work"] : undefined) : all[key];
  return normalizeSelection(saved);
}

const SELECTION_REVISIONS_KEY = "__revisions";

/** The per-gateway revision map kept beside the selections in the same setting. */
function selectionRevisions(current) {
  const raw = current && typeof current === "object" && !Array.isArray(current) ? current[SELECTION_REVISIONS_KEY] : undefined;
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, revision] of Object.entries(raw)) {
    if (key !== "" && Number.isSafeInteger(revision) && revision >= 0) out[key] = revision;
  }
  return out;
}

/** The revision of one gateway's stored selection, or 0 before revisions existed. */
function selectionRevisionFor(key) {
  const raw = settings.modelSelection && typeof settings.modelSelection === "object" ? settings.modelSelection : {};
  const revision = selectionRevisions(raw)[key];
  return revision === undefined ? 0 : revision;
}

/**
 * The panel's snapshot revision, or undefined for an older panel that sends none.
 * Anything else is malformed and refused rather than treated as an absent one.
 */
function parseSelectionRevision(value) {
  if (value === undefined || value === null) return undefined;
  return Number.isSafeInteger(value) && value >= 0 ? value : -1;
}

/**
 * The revision of one Doubao account's selection, or 0 for an older account.
 * An account written before revisions existed starts at the first save.
 */
function doubaoSelectionRevision(account) {
  const value = account?.selectionRevision;
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/**
 * A retired selection enables the full directory on desktop sources. Doubao
 * waits for a selected model to return. An explicit empty list stays empty.
 */
function effectiveEnabledIds(enabled, roster, staleEnablesAll) {
  if (enabled === undefined) return undefined;
  const kept = new Set(enabled.filter((id) => roster.has(id)));
  return staleEnablesAll && enabled.length && !kept.size ? undefined : kept;
}

/**
 * One source model as the panel edits it: the value in force, the value the
 * gateway reported, and whether the user changed it. The manifest declaration
 * and the status document both read this, so what the editor shows is what gets
 * published.
 */
function sourceModelView({ id, nativeName }, native, override = {}) {
  const editedLevels = Array.isArray(override.thinkingLevels)
    ? native.thinkingLevels.filter((level) => override.thinkingLevels.includes(level))
    : [];
  const levels = editedLevels.length ? editedLevels : native.thinkingLevels;
  const defaultThinkingLevel = [override.defaultThinkingLevel, native.defaultThinkingLevel]
    .find((level) => levels.includes(level)) ?? (override.defaultThinkingLevel || editedLevels.length ? levels[0] : undefined);
  const alias = typeof override.alias === "string" && override.alias.trim() !== "" ? override.alias.trim() : undefined;
  // The highest window the model accepts: its Max tier when the directory states
  // one, otherwise the default the row was built at. A stored override may reach
  // this but never past it, so a declaration cannot size the host's budget for
  // room the gateway would refuse.
  const nativeCeiling = Math.max(
    positiveInteger(native.contextWindow, CONSERVATIVE_CONTEXT_WINDOW),
    positiveInteger(native.maxContextWindow, 0),
  );
  // Field names are the pool's, not the gateways': one model shape means the
  // panel's editor reads a Trae row exactly as it reads a WorkBuddy one.
  //
  // Both the panel's editor and the manifest declaration read what follows, so
  // the host's own bounds are applied here: a hand-edited or legacy settings.json
  // with an out-of-range figure would otherwise be published verbatim, and the
  // host rejects a declaration that breaks its bounds. The catalog's figure is the
  // ceiling as well: `sourceModelView` is only reached from a live directory scan,
  // so `native` is what the gateway really accepts, and a larger declared window
  // would size the host's budget past what the gateway can take.
  //
  const declaredWindow = Math.min(
    positiveInteger(
      Number.isFinite(override.contextWindow) ? override.contextWindow : native.contextWindow,
      CONSERVATIVE_CONTEXT_WINDOW,
    ),
    nativeCeiling,
  );
  const defaultOutput = positiveInteger(native.maxTokens, DEFAULT_MAX_TOKENS);
  const outputCeiling = native.outputBudgetCeiling
    ?? native.outputTiers?.find((tier) => declaredWindow <= tier.contextWindow)?.maxTokens
    ?? defaultOutput;
  const requestedOutput = override.maxOutputTokens ?? (native.outputBudgetCeiling ? defaultOutput : outputCeiling);
  return {
    id,
    name: alias ?? nativeName,
    ...alias === undefined ? {} : { alias },
    nativeName,
    contextWindow: declaredWindow,
    maxOutputTokens: Math.min(
      positiveInteger(requestedOutput, defaultOutput),
      outputCeiling,
    ),
    nativeContextWindow: native.contextWindow,
    nativeMaxOutputTokens: defaultOutput,
    ...native.outputTiers ? { outputTiers: native.outputTiers } : {},
    ...native.outputBudgetCeiling ? { outputBudgetCeiling: outputCeiling } : {},
    // The model's real ceiling, which for a Max-capable model is above the
    // default tier. The editor sizes its field to this so the user can pick the
    // Max window; the declared value stays whatever is in force above.
    ...nativeCeiling > positiveInteger(native.contextWindow, CONSERVATIVE_CONTEXT_WINDOW)
      ? { maxContextWindow: nativeCeiling }
      : {},
    supportsImages: typeof override.supportsImages === "boolean" ? override.supportsImages : native.supportsImages,
    nativeSupportsImages: native.supportsImages,
    // The levels the gateway itself advertises, so the panel's editor can offer
    // the control on the same term the WorkBuddy roster does. Without them a
    // Trae or Qoder model that advertises a reason menu showed no way to edit
    // it, and the override the panel did save never reached the declaration.
    ...Array.isArray(native.thinkingLevels) && native.thinkingLevels.length > 0
      ? { nativeThinkingLevels: [...native.thinkingLevels] }
      : {},
    ...editedLevels.length > 0 ? { thinkingLevels: editedLevels } : {},
    defaultThinkingLevel,
    // The upstream cost, read-only: it is the gateway's price, not a setting, so
    // there is no override and no `nativeMultiplier` beside it. WorkBuddy models
    // carry the same field, which is what the panel's cost chip reads.
    ...native.multiplier === undefined ? {} : { multiplier: native.multiplier },
    ...native.requiredPlans === undefined ? {} : { requiredPlans: native.requiredPlans },
    advanced: Object.keys(override).length > 0,
  };
}
/** One gateway's models in that shape; `nativeOf` reports what the gateway itself said. */
function sourcePublishedModels(key, models, nativeOf) {
  const source = key.split(":")[0];
  const { enabledModelIds, ...selection } = gatewaySelectionFor(key);
  const catalog = sourceModelRoster(source, models);
  const enabled = effectiveEnabledIds(enabledModelIds, catalog, source !== "doubao-work");
  if (enabled) selection.enabledModelIds = [...enabled];
  const roster = Array.from(catalog.values(), (row) => {
    const native = nativeOf(row.model);
    const override = selection.overrides?.[row.id];
    if (source !== "doubao-work" || !override) return sourceModelView(row, native, override);
    // The editor compares drafts with saved choices even when the live menu shrinks.
    const { thinkingLevels, defaultThinkingLevel } = override;
    normalizeDoubaoOverride(override, native);
    const view = sourceModelView(row, native, override);
    view.savedThinking = { thinkingLevels, defaultThinkingLevel };
    return view;
  });
  return { roster, selection };
}

/**
 * Trae's internal slots, by the names the IDE gives them.
 *
 * They are the IDE's own, stable across versions, and are what distinguishes a
 * helper slot from a model — a helper sometimes carries a borrowed display name,
 * so the name alone cannot answer it. The IDE appends a variant suffix to some of
 * them over time (`fast_apply_new`), so the names are matched by prefix.
 */
const TRAE_INTERNAL_MODEL_ID_RE = /^(custom_model|search_agent|summary|fast_apply|title_generation|input_optimization|laziness_detection)(_|$)|_(subagent|agent)(_|$)|-(for-)?auto$/;

/**
 * Validate against the full selectable roster. The host cap applies after selection.
 */
function sourceModelRoster(source, models) {
  const roster = new Map();
  for (const model of models) {
    const id = String(model.id || "").trim();
    if (!id || id.length > MAX_MODEL_ID_LENGTH || roster.has(id)) continue;
    if (source === "trae" && TRAE_INTERNAL_MODEL_ID_RE.test(id)) continue;
    // Placeholder names come from the directory. A user's alias may be punctuation.
    const nativeName = typeof model.name === "string" && model.name !== "" ? model.name : id;
    if (!/[\p{L}\p{N}]/u.test(nativeName)) continue;
    roster.set(id, { id, nativeName, model });
  }
  return roster;
}

/**
 * Fold a stored selection into the shape the rest of the plugin reads.
 *
 * `overrides` is the only per-model shape written now, but a settings file from
 * an earlier version stores the same two edits as `imageModelIds` and
 * `contextBudgets`. Both are read and folded in, so upgrading never silently
 * discards edits the user already made.
 */
function normalizeSelection(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out = {};
  if (Array.isArray(value.enabledModelIds)) out.enabledModelIds = value.enabledModelIds;
  // Null prototype: an id of `__proto__` is an own key of a JSON-parsed document
  // but assigns the prototype on a plain `map[id] = …`, so that edit vanished
  // while both the save and the read reported success.
  const overrides = Object.create(null);
  if (value.overrides && typeof value.overrides === "object" && !Array.isArray(value.overrides)) {
    for (const [id, entry] of Object.entries(value.overrides)) {
      if (typeof id === "string" && id !== "" && entry && typeof entry === "object" && !Array.isArray(entry)) {
        overrides[id] = { ...entry };
        if (typeof entry.alias !== "string") delete overrides[id].alias;
      }
    }
  }
  for (const id of Array.isArray(value.imageModelIds) ? value.imageModelIds : []) {
    if (typeof id === "string" && id !== "") {
      overrides[id] = { ...(overrides[id] || {}), supportsImages: true };
    }
  }
  // An array is not a map: `Object.entries` over one folds its elements into the
  // keys "0" and "1", which would store overrides for model ids that do not
  // exist. The DSH entry refuses the shape for the same reason.
  const budgets = value.contextBudgets && typeof value.contextBudgets === "object" && !Array.isArray(value.contextBudgets) ? value.contextBudgets : {};
  for (const [id, budget] of Object.entries(budgets)) {
    // The same bar `parseOverride` applies on a panel save: a non-integer or an
    // unbounded value is refused there, so accepting one here reads back a
    // figure no save could have produced.
    if (typeof id === "string" && id !== "" && typeof budget === "number"
      && Number.isInteger(budget) && budget > 0 && budget <= MAX_TOKEN_BUDGET) {
      overrides[id] = { ...(overrides[id] || {}), contextWindow: budget };
    }
  }
  if (Object.keys(overrides).length > 0) out.overrides = overrides;
  return out;
}

/**
 * The selection actually applied to one gateway's catalog.
 *
 * A stored selection can name models the live roster no longer carries (the
 * upstream renames and retires models). Applying that verbatim would filter
 * every model out: the picker group would vanish, the panel would show nothing
 * enabled, and no save could be made to look like it took effect. When none of
 * the saved ids exist any more, the selection is treated as unset so the group
 * stays usable, and `selectionStale` tells the panel to say why.
 *
 * Takes the catalog explicitly rather than looking it up in `runtimes`: it is
 * called while a runtime is still being constructed, before it is registered.
 */
function savedSelectionMatches(region, catalog) {
  const enabled = selectionFor(region).enabledModelIds;
  if (!Array.isArray(enabled) || enabled.length === 0 || !catalog) return true;
  const selected = new Set(enabled);
  return catalog.current().some((model) => selected.has(model.id));
}

function effectiveSelectionFor(region, catalog) {
  const stored = selectionFor(region);
  if (selectionJudgeable(catalog) && savedSelectionMatches(region, catalog)) return stored;
  // Both fallbacks show every model but keep its overrides for declarations and conflict checks.
  return stored.overrides ? { overrides: stored.overrides } : {};
}

/**
 * Whether a saved selection can be judged against this roster at all.
 *
 * Only a roster the upstream answered with can retire an id. The static
 * fallback is this plugin's own guess, and judging against it reported every
 * model the vendor had added since as retired: the user's choice was replaced by
 * the fallback's list and the panel said so on every start, for as long as the
 * live read kept timing out.
 */
function selectionJudgeable(catalog) {
  return catalog !== undefined && catalog.hasLiveRoster() === true;
}

/** True when a gateway's stored selection no longer matches its live roster. */
function selectionStale(region, catalog) {
  return selectionJudgeable(catalog) && !savedSelectionMatches(region, catalog);
}

/**
 * Apply the user's selection to one gateway's catalog, after checking it
 * against the roster that gateway actually has.
 *
 * Called when settings change, when a runtime is built, and after the roster is
 * (re)read, because a selection is only meaningful relative to the current
 * catalog: a re-read can retire every id a saved selection names.
 */
function applyEffectiveSelection(region, runtime) {
  const target = runtime ?? runtimes.get(regionOfKey(region));
  if (!target) return;
  target.catalog.applySelection(effectiveSelectionFor(region, target.catalog));
  if (selectionStale(region, target.catalog)) {
    target.lastWarning = "the saved model selection no longer matches the live model list; showing every model";
  }
}

// ------------------------------------------------------------------ network

/** The port one gateway prefers, and the only address it ever publishes. */
function preferredPort(region) {
  const port = REGION_PORTS[region];
  return typeof port === "number" ? port : 0;
}

/**
 * A pause, for the retry loops below.
 *
 * The timer is unref'd: a pause nobody is waiting for any more - the plugin is
 * unloading, or the whole pass it belongs to has already been abandoned - must
 * not be the reason the process stays alive.
 */
function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    // Unref: a pause is never the reason a process should stay alive.
    if (typeof timer.unref === "function") timer.unref();
  });
}

/**
 * Wait for `work`, but no longer than `budgetMs`.
 *
 * Resolves to the value when the work finishes in time and `undefined` when the
 * budget runs out. The work is never cancelled - a plugin pass must finish what
 * it started - so the caller's job is to answer on time and let the late result
 * land in whatever cache the panel reads next.
 */
async function settleWithin(work, budgetMs) {
  let timer = null;
  const budget = new Promise((resolve) => {
    timer = setTimeout(() => resolve(undefined), budgetMs);
    if (typeof timer.unref === "function") timer.unref();
  });
  try {
    return await Promise.race([work, budget]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitForRuntimeStops(getStops = () => pendingRuntimeStops, deadline = Date.now() + PORT_RESERVE_ATTEMPTS * PORT_RESERVE_INTERVAL_MS) {
  while (true) {
    const stops = getStops();
    if (!stops || stops.length === 0) return;
    const left = deadline - Date.now();
    if (left <= 0 || await settleWithin(Promise.allSettled(stops), left) === undefined) return;
  }
}

/**
 * Try to bind one specific port once.
 *
 * Resolves the port on success and 0 on failure, so the caller can decide
 * whether to wait and try again instead of moving on immediately.
 */
function tryPort(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", () => {
      try {
        server.close();
      } catch {
        /* already gone */
      }
      resolve(0);
    });
    server.listen(port, "127.0.0.1", () => {
      const bound = server.address().port;
      server.close(() => resolve(bound));
    });
  });
}

/**
 * Ask the OS for the gateway's one preferred port.
 *
 * A port busy for a quarter of a second is the previous instance shutting
 * down. Giving up on the first refusal made a run bind an ephemeral port while
 * the declaration kept naming this one, leaving the host on an address nothing
 * listens on.
 *
 * Resolves 0 when the port stays taken. The shim then uses an ephemeral port
 * for this session, and the declaration still names the preferred port.
 */
function reservePort(port) {
  if (typeof port !== "number" || port <= 0) return Promise.resolve(0);
  return (async () => {
    for (let attempt = 0; attempt < PORT_RESERVE_ATTEMPTS; attempt += 1) {
      const bound = await tryPort(port);
      if (bound !== 0) return bound;
      if (attempt < PORT_RESERVE_ATTEMPTS - 1) await delay(PORT_RESERVE_INTERVAL_MS);
    }
    return 0;
  })();
}

// -------------------------------------------------------------- declaration

/** Thinking levels the picker may offer for one model, in host order. */
function thinkingLevelsFor(model) {
  const declared = Array.isArray(model.supportedEfforts)
    ? model.supportedEfforts.filter((level) => HOST_THINKING_LEVELS.includes(level))
    : [];
  if (declared.length === 0) return ["off"];
  // Only a declared set is a choice; "off" is offered only when the upstream
  // says thinking can be switched off. Otherwise the lowest declared level is
  // the floor and an invented "off" would promise a control that does nothing.
  const wanted = model.canDisableThinking === true ? ["off", ...declared] : declared;
  return HOST_THINKING_LEVELS.filter((level) => wanted.includes(level));
}
/**
 * Whether a level list is worth publishing.
 *
 * One real level is still a choice and keeps the model a reasoning one; a lone
 * "off" only says the model cannot think, which the host already reads from an
 * absent level list.
 */
function offersThinking(levels) {
  return levels.some((level) => level !== "off");
}

/** Model label as the picker shows it: name plus the upstream cost suffix. */
function modelDisplayName(model) {
  const label = model.name || model.id;
  if (typeof model.multiplier !== "number" || !Number.isFinite(model.multiplier)) return label;
  return label + " · x" + model.multiplier.toFixed(2);
}

/**
 * The label the picker shows.
 *
 * An alias the user typed is used verbatim: it is a name, not a catalog row, so
 * appending a cost suffix to it would edit the user's own text back. Without an
 * alias the catalog name keeps its suffix, which is the existing behaviour.
 */
function modelLabel(model) {
  const alias = typeof model.alias === "string" ? model.alias.trim() : "";
  return alias === "" ? modelDisplayName(model) : alias;
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return fallback;
  // Clamped to the ceiling the host's own validator enforces: a catalog figure
  // of 1e20 was rounded and published verbatim into the manifest.
  return Math.min(MAX_TOKEN_BUDGET, Math.round(number));
}

/** The models one gateway publishes, after the user's selection is applied. */
function declarationModels(region) {
  const catalog = runtimes.get(region)?.catalog;
  if (!catalog) return [];
  const models = [];
  for (const model of catalog.visible()) {
    const thinkingLevels = thinkingLevelsFor(model);
    const entry = {
      id: model.id,
      name: modelLabel(model),
      contextWindow: positiveInteger(model.contextWindow, CONSERVATIVE_CONTEXT_WINDOW),
      maxTokens: positiveInteger(model.maxOutputTokens, DEFAULT_MAX_TOKENS),
      supportsImages: model.supportsImages === true,
      ...offersThinking(thinkingLevels) ? { thinkingLevels, supportsReasoningEffort: true } : {},
    };
    // A default that is not one of the offered levels is dropped rather than
    // published: the host stores it verbatim and the picker would then open on
    // a level it does not list.
    if (typeof model.defaultThinkingLevel === "string"
      && thinkingLevels.includes(model.defaultThinkingLevel)) {
      entry.defaultThinkingLevel = model.defaultThinkingLevel;
    }
    models.push(entry);
    if (models.length >= MAX_MODELS) break;
  }
  return models;
}

/**
 * The model texts and ids published by providers outside this plugin.
 *
 * The composer slot hands this plugin the text on the host's model chip and
 * nothing else. A model another provider serves under the same name or id is
 * indistinguishable from one of this plugin's on that text, so a balance shown
 * for it would belong to an account that never serves the request. The host's
 * own ready-model list is the only place that distinction exists; it carries no
 * credentials, only provider and model metadata.
 *
 * The cache is read synchronously while the declaration is written and while a
 * chip is resolved; a background read replaces it. A failed read keeps the
 * previous answer rather than treating every name as free.
 */
const EXTERNAL_MODELS_TTL_MS = 60_000;
let externalModels = { texts: new Set(), ids: new Set(), providerIds: new Set(), at: 0, known: false, available: true };
let externalModelsInFlight = null;

/**
 * Whether the external set has been read at least once.
 *
 * A host with the API is not trusted until its list arrives: an empty set is
 * indistinguishable from "no other provider publishes this name", and treating
 * an unread list that way showed a balance on another provider's model. A host
 * without the API keeps the older best-effort behaviour, because hiding every
 * readout on a host that cannot answer is not a fix.
 */
function externalModelsReady() {
  return externalModels.available === false || externalModels.known !== false;
}

/** The set of chip texts another provider can print. */
function externalChipTexts() {
  return externalModels.texts;
}

/**
 * Refresh the external model list, at most once per TTL.
 *
 * A host without the model-list API leaves the cache empty: every name is then
 * treated as this plugin's own, which is the behaviour that existed before the
 * host exposed the list. A host that has it but refuses the read also keeps the
 * previous answer, so a transient failure cannot turn a known collision back on.
 */
function refreshExternalModels() {
  const now = Date.now();
  if (now - externalModels.at < EXTERNAL_MODELS_TTL_MS) return Promise.resolve(externalModels);
  if (externalModelsInFlight !== null) return externalModelsInFlight;
  if (!pi.models || typeof pi.models.list !== "function") {
    externalModels = { ...externalModels, available: false };
    return Promise.resolve(externalModels);
  }
  const generation = loadGeneration;
  const work = (async () => {
    try {
      const rows = await pi.models.list();
      const texts = new Set();
      const ids = new Set();
      const providerIds = new Set();
      for (const row of Array.isArray(rows) ? rows : []) {
        if (row === null || typeof row !== "object") continue;
        const providerId = typeof row.providerId === "string" ? row.providerId : "";
        if (providerId !== "") providerIds.add(providerId);
        if (providerId === "" || isOwnProviderId(providerId)) continue;
        const modelId = typeof row.modelId === "string" ? row.modelId.trim() : "";
        const alias = typeof row.alias === "string" ? row.alias.trim() : "";
        if (modelId !== "") ids.add(modelId.toLowerCase());
        // The chip prints an alias when the host has one and the model id until
        // it does. The host's own label is the third spelling: it rides on every
        // row of the list, and a picker built from it hands that text back.
        const shown = alias === "" ? modelId : alias;
        if (shown !== "") texts.add(shown.toLowerCase());
        const label = typeof row.label === "string" ? row.label.trim() : "";
        if (label !== "") texts.add(label.toLowerCase());
      }
      // A reload resets the cache; a read from the activation it replaced must
      // not put its names back.
      if (generation !== loadGeneration) return externalModels;
      externalModels = { texts, ids, providerIds, at: Date.now(), known: true, available: true };
    } catch (error) {
      log("warn", "could not read the host model list: " + safeMessage(error));
      if (generation !== loadGeneration) return externalModels;
      // A failed read keeps known collisions and leaves an unread list unknown;
      // only an absent API can establish that the host cannot provide a list.
      externalModels = { ...externalModels, at: Date.now(), available: true };
    }
    return externalModels;
  })();
  const run = work.finally(() => {
    // A later load may already own the slot; only this read's entry may clear it.
    if (externalModelsInFlight === run) externalModelsInFlight = null;
  });
  externalModelsInFlight = run;
  return run;
}

/**
 * The tag a pool's models carry when two of them publish one name.
 *
 * Derived from the source and region rather than the provider id, so the entry
 * that builds the label and the entry that reads it back compute the same text
 * from the only two facts they share.
 */
function modelTag(source, region) {
  if (source === "doubao-work") return "Doubao Work";
  if (source === "trae") return region === "ai" ? "Trae Global" : "Trae CN";
  if (source === "qoder") return region === "global" ? "Qoder Global" : "Qoder CN";
  return region === "global" ? "Global" : "CN";
}

/**
 * One published name with this row's own region tag removed.
 *
 * The declaration is written from two halves: the rosters this run read (whose
 * names are plain) and the rows kept for a warming gateway (whose names already
 * carry the tag from an earlier write). Stripping the tag before counting makes
 * the pass idempotent: run on its own output it returns the same labels, so a
 * pass that changed nothing compares equal and does not rewrite the manifest.
 * Only this row's own tag is removed, so a name that happens to end in
 * parentheses keeps it.
 */
function stripModelTag(name, tag) {
  if (tag === "" || !name.endsWith(")")) return name;
  const head = name.lastIndexOf(" (" + tag);
  if (head <= 0) return name;
  const tail = name.slice(head + tag.length + 2);
  return tail === ")" ? name.slice(0, head).trim() : name;
}

/**
 * Give every colliding published name its pool, so the chip can tell them apart.
 *
 * Both WorkBuddy regions can publish the same model name, so it reaches the host
 * twice. The host keys a model by provider and id and is happy with that, but
 * the chip beside the composer prints the alias and nothing else, so a repeated
 * name there cannot be traced back to one account pool.
 *
 * Only the names that actually collide are tagged, so a model one pool serves
 * alone keeps its text. Every spelling of a colliding name is tagged rather than
 * only the later ones: an untagged text would otherwise name the first pool by
 * position alone, and a chip the host had not re-imported yet would answer with
 * that pool's balance while another one is selected. Tagged on both sides, an
 * ambiguous name answers nothing, which is the rule this readout follows.
 *
 * The tag is the pool's, never the model id: a label that spells out an internal
 * id tells the user nothing they can act on, and the same two rows are already
 * separated by provider and id inside the host.
 *
 * A name another provider publishes outside this plugin is tagged the same way.
 * The chip cannot say which provider it belongs to, so a plain name shared with
 * a model this plugin does not serve would otherwise put one of its balances
 * beside someone else's model.
 */
function disambiguateModelLabels(providers) {
  const keyOf = (label) => String(label ?? "").trim().toLowerCase();
  const external = externalChipTexts();
  const flat = [];
  providers.forEach((provider, providerIndex) => {
    const route = routeOfProviderId(provider.id);
    const tag = route === undefined ? "" : modelTag(route.source, route.region);
    (provider.models || []).forEach((model, modelIndex) => {
      const raw = String(model.name || model.id || "").trim();
      flat.push({
        providerIndex,
        modelIndex,
        tag,
        base: stripModelTag(raw, tag),
        label: "",
      });
    });
  });
  const countOf = (labels) => {
    const counts = new Map();
    for (const label of labels) counts.set(keyOf(label), (counts.get(keyOf(label)) ?? 0) + 1);
    return counts;
  };
  const baseCounts = countOf(flat.map((row) => row.base));
  const ids = new Map(flat.map((row) => [keyOf(providers[row.providerIndex].models[row.modelIndex].id), row]));
  // A colliding name from a pool that has a tag takes it. Every other row keeps
  // the name the vendor published: an id in the label is not a name, and the two
  // rows are already separated by provider and id inside the host. The alias
  // still travels for every row, because the chip prints the alias and the
  // credit readout looks the model up by it.
  const out = providers.map((provider) => ({ ...provider, models: [...(provider.models || [])] }));
  for (const row of flat) {
    const models = out[row.providerIndex].models;
    const key = keyOf(row.base);
    const collides = baseCounts.get(key) > 1 || external.has(key);
    const otherId = ids.get(key);
    const idCollision = otherId !== undefined && otherId !== row;
    const label = collides && row.tag !== ""
      ? row.base + " (" + row.tag + ")"
      : idCollision ? row.base + " #" + String(providers[row.providerIndex].models[row.modelIndex].id || "").trim()
        : row.base;
    models[row.modelIndex] = { ...models[row.modelIndex], name: label, alias: label };
  }
  // One pool can publish two models under one name, and the pool tag cannot
  // separate them. The model id is already the host's key, so it becomes the
  // suffix that keeps the chip text resolvable to one row.
  const finalCounts = countOf(out.flatMap((provider) => (provider.models || []).map((model) => model.name || model.id || "")));
  for (const row of flat) {
    const models = out[row.providerIndex].models;
    const model = models[row.modelIndex];
    const key = keyOf(model.name || model.id || "");
    if ((finalCounts.get(key) ?? 0) < 2) continue;
    const id = String(model.id || "").trim();
    if (id === "") continue;
    const label = (model.name || id) + " #" + id;
    models[row.modelIndex] = { ...model, name: label, alias: label };
  }
  return out;
}

/**
 * One provider declaration, as the manifest carries it.
 *
 * The manifest is read before the next run starts, so it must name the
 * configured preferred port rather than a fallback selected for this run.
 */
function descriptorFor(region) {
  const preferred = preferredPort(region);
  const baseUrl = preferred > 0
    ? "http://127.0.0.1:" + preferred + "/v1"
    : PLACEHOLDER_BASE_URL;
  return {
    id: PROVIDER_ID_BY_REGION[region],
    name: PROVIDER_NAME_BY_REGION[region],
    baseUrl,
    apiStyle: "chat_completions",
    authKind: "none",
    models: declarationModels(region),
  };
}


/**
 * One value as JSON with every object's keys in sorted order.
 *
 * `JSON.stringify` on its own is a byte comparison: two declarations that mean
 * the same thing but list their keys in a different order - one written by an
 * earlier version of this plugin, or reformatted by any external tool - read as
 * changed, so `manifest.json` was rewritten on every pass and the panel footer
 * claimed "the model list was just updated" forever. Sorting the keys first
 * compares what the declaration says rather than how it is spelled.
 */
function canonicalJson(value) {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return "{" + keys.map((key) => JSON.stringify(key) + ":" + canonicalJson(value[key])).join(",") + "}";
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Write the current provider declaration into this plugin's own manifest.
 *
 * The host reads `contributes.providers` from the package manifest when the
 * plugin loads, and that is the only way a plugin can put a provider into the
 * model list. This is a local edit inside the plugin's own package; nothing
 * outside it is touched, and it only happens when the declaration changed.
 */
function writeDeclaration(provided) {
  if (packageRoot === "") return { ok: false, error: "the plugin package path is unknown" };
  // The labels reach the host from here and nowhere else, so this is the one
  // place a collision between two regions' catalogs can be settled.
  const descriptors = disambiguateModelLabels(provided);
  const manifestPath = path.join(packageRoot, "manifest.json");
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (error) {
    // No fs text: a read failure quotes the absolute install path, and the
    // report is copyable from the panel. The errno code is the actionable half.
    return { ok: false, error: "manifest.json could not be read (" + errorCodeOf(error) + ")" };
  }
  const previous = canonicalJson((manifest.contributes && manifest.contributes.providers) || []);
  const next = canonicalJson(descriptors);
  if (previous === next) return { ok: true, changed: false, providerCount: descriptors.length };
  manifest.contributes = manifest.contributes || {};
  manifest.contributes.providers = descriptors;
  const temporary = manifestPath + ".tmp";
  try {
    fs.writeFileSync(temporary, JSON.stringify(manifest, null, 2) + "\n", "utf8");
    fs.renameSync(temporary, manifestPath);
  } catch (error) {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      /* nothing to clean up */
    }
    return { ok: false, error: "manifest.json could not be written (" + errorCodeOf(error) + ")" };
  }
  // The copy just written is the truth now, so the next read is served from it
  // rather than from the disk this rename only just finished.
  manifestCache = manifest;
  return { ok: true, changed: true, providerCount: descriptors.length };
}

/**
 * Result of the last declaration write, for the panel footer.
 *
 * Starts as not-ok because nothing has been written yet: `ok: true` here read as
 * "the last write succeeded" before any write had been attempted, so a cold load
 * whose first pass failed showed the footer as up to date. The reason travels
 * with it, because a disabled plugin never writes at all and the panel and
 * doctor print the message verbatim - without it the report said "undefined".
 */
const runtimeState = { write: { ok: false, changed: false, error: "the declaration has not been published yet" } };

/**
 * Cache for the auxiliary per-account probes (credits, check-in).
 *
 * Keyed by account id. A panel open reads this cache and schedules the upstream
 * calls behind it, instead of blocking the first paint on 2 calls per account.
 */
const probeCache = new Map();
const accountProbeInflight = new Map();

/**
 * Publish every gateway that is actually usable.
 *
 * The host rejects a provider declaration with an empty model list AND rejects
 * the whole manifest with it, which would take the plugin down. A gateway that
 * is signed out, unreachable or still starting is therefore left out; the host
 * removes the provider row of a plugin that no longer declares it, which is
 * also how a signed-out edition disappears from the picker.
 */
function syncDeclaration() {
  if (settings === unreadSettings) return { ok: true, changed: false, skipped: "waiting for plugin settings" };
  const regions = activeRegions();
  const traeRegions = activeTraeRegions();
  const qoderRegions = activeQoderRegions();
  const doubaoEnabled = sourceEnabled("doubao");
  const activeIds = new Set([
    ...regions.map((region) => PROVIDER_ID_BY_REGION[region]),
    ...traeRegions.map((region) => TRAE_PROVIDER_ID_BY_REGION[region]),
    ...qoderRegions.map((region) => QODER_PROVIDER_ID_BY_REGION[region]),
    ...(doubaoEnabled ? [DOUBAO_WORK_PROVIDER_ID] : []),
  ]);
  if (serviceStopped) {
    const saved = manifestProviders();
    const enabled = saved.filter((provider) => activeIds.has(provider.id));
    if (enabled.length === saved.length) return { ok: true, changed: false, providerCount: enabled.length };
    return writeDeclaration(enabled);
  }
  // A deliberate switch-off must erase the declaration: leaving a provider row
  // for a source the user disabled would keep serving nothing from that row.
  if (activeIds.size === 0) {
    const result = writeDeclaration([]);
    runtimeState.write = result.ok
      ? { ...result, skipped: "every source is switched off; the declaration is cleared" }
      : result;
    return runtimeState.write;
  }
  const current = [];
  const add = (provider) => {
    if (provider.models.length > 0) current.push(provider);
  };
  // The host keeps the preferred port until reload, so a fallback port is unusable.
  for (const region of regions) {
    const runtime = runtimes.get(region);
    if (runtime?.signedIn && runtime.portFallback !== true) add(descriptorFor(region));
  }
  for (const region of traeRegions) {
    if (traeGateways.get(region)?.portFallback !== true) add(descriptorForTrae(region));
  }
  for (const region of qoderRegions) {
    if (qoderGateways.get(region)?.portFallback !== true) add(descriptorForQoder(region));
  }
  if (doubaoEnabled && doubaoWorkGateway?.port() === DOUBAO_WORK_PORT) {
    add(descriptorForDoubaoWork());
  }
  const currentIds = new Set(current.map((provider) => provider.id));
  // One warming gateway must not lose its saved roster when a sibling connects.
  // Retention is scoped to that case alone: a gateway whose runtime exists and
  // has answered is definitively signed out or unreachable, and keeping its row
  // published a stale model list for as long as the source stayed switched on -
  // which is what the rule above says must not happen.
  const warming = warmingGatewayIds();
  const retained = manifestProviders().flatMap((provider) => {
    if (!activeIds.has(provider.id) || currentIds.has(provider.id) || !warming.has(provider.id)) return [];
    const rebound = warmingDescriptor(provider);
    return rebound === undefined ? [] : [rebound];
  });
  const result = writeDeclaration([...current, ...retained]);
  runtimeState.write = result;
  return result;
}

/** Keep the saved models, but publish this version's provider name and address. */
function warmingDescriptor(provider) {
  for (const [region, id] of Object.entries(PROVIDER_ID_BY_REGION)) {
    if (id !== provider.id) continue;
    const runtime = runtimes.get(region);
    if (runtime?.baseUrl === PLACEHOLDER_BASE_URL || runtime?.portFallback === true) return undefined;
    const { name, baseUrl } = descriptorFor(region);
    return { ...provider, name, baseUrl };
  }
  for (const [region, id] of Object.entries(TRAE_PROVIDER_ID_BY_REGION)) {
    if (id !== provider.id) continue;
    if (traeGateways.get(region)?.portFallback === true) return undefined;
    const { name, baseUrl } = descriptorForTrae(region);
    return { ...provider, name, baseUrl };
  }
  for (const [region, id] of Object.entries(QODER_PROVIDER_ID_BY_REGION)) {
    if (id !== provider.id) continue;
    if (qoderGateways.get(region)?.portFallback === true) return undefined;
    const { name, baseUrl } = descriptorForQoder(region);
    return { ...provider, name, baseUrl };
  }
  if (provider.id === DOUBAO_WORK_PROVIDER_ID
    && doubaoWorkGateway?.port() === DOUBAO_WORK_PORT) return descriptorForDoubaoWork(provider.models);
  return undefined;
}

/**
 * The provider ids of the active gateways that are still warming up.
 *
 * "Warming" is the only reason a row is republished for a gateway that cannot
 * publish right now: its roster has not landed yet, so dropping the row would
 * cost a roster it already had. A gateway that has answered is signed out or
 * unreachable, and the rule on {@link syncDeclaration} says its row goes - and
 * so does one whose start failed, which used to read as warming forever.
 */
function warmingGatewayIds() {
  const ids = new Set();
  for (const region of activeRegions()) {
    const runtime = runtimes.get(region);
    // No runtime yet, or one mid-connect: the roster is still on its way. A
    // region whose start failed is not on its way - it is not coming.
    if (gatewayStartFailures.has(region)) continue;
    if (runtime?.portFallback === true) continue;
    if (runtime === undefined || runtime.connecting !== null) {
      ids.add(PROVIDER_ID_BY_REGION[region]);
    } else {
      const pool = core.pool?.status();
      if (pool?.lastScanAtMs === 0 && pool.scanning === true) ids.add(PROVIDER_ID_BY_REGION[region]);
    }
  }
  for (const [source, gateways, regions, idByRegion] of [
    ["trae", traeGateways, activeTraeRegions(), TRAE_PROVIDER_ID_BY_REGION],
    ["qoder", qoderGateways, activeQoderRegions(), QODER_PROVIDER_ID_BY_REGION],
  ]) {
    for (const region of regions) {
      // A region whose start failed is not on its way, exactly as above.
      if (sourceStartFailures.has(sourceKey(source, region))) continue;
      const entry = gateways.get(region);
      if (entry?.portFallback === true) continue;
      // No gateway yet, or one whose directory read has neither answered nor
      // failed: both are a roster still in flight.
      if (entry === undefined || (entry.gateway.models().length === 0 && entry.lastError === "")) {
        ids.add(idByRegion[region]);
      }
    }
  }
  if (sourceEnabled("doubao")
    && doubaoWorkGateway?.port() === DOUBAO_WORK_PORT
    && doubaoWorkGateway.models().length === 0
    && doubaoModelsLoading()) {
    ids.add(DOUBAO_WORK_PROVIDER_ID);
  }
  return ids;
}

/**
 * Ask one Trae/Qoder gateway for its directory once, and record what it said.
 *
 * The message is overwritten either way round: a directory that failed while
 * load was still opening the other gateways and answers a minute later must
 * not keep reporting the first failure for the rest of the process. That is
 * what WorkBuddy's `connect` also does, by clearing before every attempt.
 */
async function warmSourceDirectory(entry, signal, force = false) {
  if (entry.retired || (signal && signal.aborted)) return false;
  // The timeout is not optional: folded into the composite signal it would be
  // dropped for a caller that passes no lifecycle signal — the user-invoked
  // refresh — leaving that path bounded only by the outer pass budget. So it
  // always applies, and the lifecycle signal is added on top when there is one.
  const bounds = [AbortSignal.timeout(DIRECTORY_WARM_TIMEOUT_MS)];
  if (signal) bounds.push(signal);
  const requestSignal = bounds.length === 1 ? bounds[0] : AbortSignal.any(bounds);
  try {
    const warm = await fetch(entry.baseUrl + "/v1/models", {
      ...force ? { headers: { "Cache-Control": "no-cache" } } : {},
      signal: requestSignal,
    });
    const reason = warm.ok ? "" : safeMessage(liftUpstreamMessage(await readErrorBody(warm, DIRECTORY_ERROR_LIMIT, requestSignal)));
    if (warm.ok && warm.body !== null) await warm.body.cancel().catch(() => {});
    // A load that retired this pass while the response was in flight must not
    // write the next activation's manifest.
    if (entry.retired || (signal && signal.aborted)) return false;
    entry.lastError = warm.ok ? "" : "directory answered HTTP " + warm.status + (reason ? ": " + reason : "");
  } catch (error) {
    if (entry.retired || (signal && signal.aborted)) return false;
    // A read this pass gave up on is not a directory that failed: the gateway
    // is still holding a roster, or still fetching one, and a message the user
    // cannot act on is worse than no message.
    entry.lastError = !force && entry.gateway.models().length > 0 ? "" : "directory unavailable: " + safeMessage(error);
    if (entry.lastError !== "") log("warn", "[" + entry.source + ":" + entry.region + "] " + entry.lastError);
  }
  // A roster that lands after the load-time publish would otherwise leave its
  // provider row missing until some later pass happened to refresh: the group
  // reads as having disappeared across a restart. Publishing here is what makes
  // the row appear as soon as the directory really answered; a write that changes
  // nothing is a no-op.
  if (entry.retired || (signal && signal.aborted)) return false;
  entry.warmSettled = true;
  if (entry.lastError === "" && entry.gateway.models().length > 0) syncDeclaration();
  return entry.lastError === "";
}

/**
 * How long one directory read may take before a refresh pass gives up on it.
 *
 * The Trae directory walks several upstream endpoints behind the gateway's
 * `/v1/models`, and a gateway whose read has not been bounded leaves every
 * user-invoked refresh waiting on it. This is the ceiling on that wait, not on
 * the read itself: a gateway that stops here keeps fetching and every later
 * refresh sees the roster it lands with.
 */
const DIRECTORY_WARM_TIMEOUT_MS = 8000;
const DIRECTORY_ERROR_LIMIT = 4096;

/** Startup warm-up attempts and the gap between them, for a cold machine. */
const DIRECTORY_WARM_ATTEMPTS = 3;
const DIRECTORY_WARM_BACKOFF_MS = 1500;

/**
 * Aborted on unload, and re-created on the next load.
 *
 * The startup warm-up runs detached — it must not hold up the host's answer —
 * so nothing else owns its lifetime. Left alone it outlives the plugin: up to
 * three 8 s attempts plus backoff kept fetching a gateway that had already been
 * closed, and wrote `lastError` onto an entry no map held any more, which is how
 * the next load's log picked up warnings about a run that had just ended.
 */
let warmAbort = new AbortController();

/** Stop every warm-up still in flight. Called from `onUnload`. */
function abortWarmups() {
  warmAbort.abort();
}

/**
 * Warm one gateway's directory, retrying while a startup burst can be blamed.
 *
 * The first attempt runs while load is still reading every other source's
 * storage and opening its sockets, so one failure is not taken as the answer.
 * Whatever survives the retries stays on the entry until a later refresh
 * clears it.
 */
async function warmSourceDirectoryAtStartup(entry, signal) {
  for (let attempt = 1; attempt <= DIRECTORY_WARM_ATTEMPTS; attempt += 1) {
    if (entry.retired || (signal && signal.aborted)) return false;
    if (await warmSourceDirectory(entry, signal)) return true;
    if (attempt >= DIRECTORY_WARM_ATTEMPTS) break;
    // The pause is part of the chain an abort has to stop, so it races the signal
    // instead of sitting out its full gap after unload. The listener is removed
    // when the pause ends normally: an abort that never comes would otherwise
    // leave one behind per attempt on a signal the plugin keeps for its life.
    if (!signal) {
      await delay(DIRECTORY_WARM_BACKOFF_MS * attempt);
      continue;
    }
    await checkinPause(DIRECTORY_WARM_BACKOFF_MS * attempt, signal);
  }
  return false;
}

// ------------------------------------------------------------------ runtime

/**
 * Everything that separates Trae's gateways from Qoder's.
 *
 * Both sources run the same shape of gateway - one loopback endpoint per
 * region, a directory read warmed behind it, a declaration published from its
 * roster - and differ only in which table or reader answers a question. Those
 * answers are collected here so one implementation serves both: a change to how
 * a gateway starts, or to what it publishes, is made once instead of twice.
 */
const SOURCE_SPECS = {
  trae: {
    ports: TRAE_PORTS,
    providerIds: TRAE_PROVIDER_ID_BY_REGION,
    providerNames: TRAE_PROVIDER_NAME_BY_REGION,
    gateways: traeGateways,
    activeRegions: activeTraeRegions,
    createGateway: createTraeGateway,
    declarationModels: traeDeclarationModels,
    nativeOf: traeNativeOf,
    /** The user's alias, else the catalog name with its cost suffix - Trae's directory states a rate. */
    labelOf: modelLabel,
    /** Request identity is read from the machine's own Trae installs. */
    storageCandidates: () => traeStorageCandidates().filter((entry) => entry.source === "desktop"),
    failureKey: traeAccountId,
  },
  qoder: {
    ports: QODER_PORTS,
    providerIds: QODER_PROVIDER_ID_BY_REGION,
    providerNames: QODER_PROVIDER_NAME_BY_REGION,
    gateways: qoderGateways,
    activeRegions: activeQoderRegions,
    createGateway: createQoderGateway,
    declarationModels: qoderDeclarationModels,
    nativeOf: qoderNativeOf,
    /** No cost suffix: Qoder's directory publishes no rate. */
    labelOf: (view) => view.name,
    failureKey: qoderAccountId,
  },
};

/**
 * Create one gateway's runtime: its own loopback endpoint and its own directory.
 *
 * Each gateway is scoped to its own account slice of the pool, so a CN request
 * can never be served by a global account and vice versa - the two gateways are
 * not interchangeable - and a failing gateway cannot take the other one down.
 *
 * Credentials and identity come from the machine's own installs, read per
 * request rather than cached here, so switching the source off really does stop
 * the scanning. The directory is warmed through the gateway's own `/v1/models`
 * route right after start: until it answers there is no model list, and a
 * gateway with no models is simply not published.
 */
async function createSourceRuntime(source, region) {
  const spec = SOURCE_SPECS[source];
  const prefix = "[" + source + ":" + region + "] ";
  const preferred = spec.ports[region];
  // Reserved before the listener exists, for the same reason as WorkBuddy:
  // a run that can have the preferred port must have it, or the address in the
  // manifest would be describing a run that is not this one.
  const bound = await reservePort(preferred);
  // The candidate list is a directory scan, so it is read once per runtime
  // rather than once per credential: a request that walks five sign-ins would
  // otherwise pay for it five times.
  const desktopCandidates = spec.storageCandidates?.();
  const gateway = spec.createGateway({
    ...source === "qoder" ? { offWhenOmitted: true } : {},
    // Qoder's gateway scopes its upstream client by region; Trae's takes the
    // same option and ignores it.
    region,
    // Only this region's sign-ins: the two gateways are not interchangeable, so
    // a CN request must never be answered by an international token.
    credentials: (purpose) => sourceGatewayCredentials(source, region, purpose),
    // Qoder's gateway signs its own requests, so it is told nothing here.
    ...desktopCandidates === undefined ? {} : {
      identity: (credential) => resolveTraeIdentity(desktopCandidates, credential.edition),
    },
    listedIds: () => spec.declarationModels(region).map((model) => model.id),
    // The window the HOST is holding for this model, not the one this process has
    // just written. Max mode is billed on the larger tier's terms, so asking for it
    // has to match what the host actually sized a budget for: keying it on the live
    // directory opened it the moment a save was written (the host reads the manifest
    // only at its next launch) and shut it again whenever a directory function
    // happened to fail. See `captureHostWindows`.
    publishedWindowOf: (modelId) => hostWindowOf(spec.providerIds[region], modelId),
    onAttemptFailure: (credential, outcome) => {
      const id = spec.failureKey(credential, region);
      if (outcome.kind === "authentication"
        && sourceCredentialTokens.get(accountStateKey(source, region, id)) !== (credential.token ?? credential.accessToken)) return;
      noteSourceFailure(source, region, id, outcome.retryAfter, outcome.kind);
    },
    port: bound,
    logger: {
      info: (...args) => log("info", gatewayLogLine(prefix, args)),
      warn: (...args) => log("warn", gatewayLogLine(prefix, args)),
      error: (...args) => log("error", gatewayLogLine(prefix, args)),
    },
  });
  await gateway.ready;
  const entry = { region, gateway, baseUrl: gateway.baseUrl(), portFallback: bound !== preferred, preferredPort: preferred, lastError: "", source, warmSettled: false, retired: false };
  // The same report WorkBuddy's runtime gives for its own fallback: a silent one
  // left the panel's address-drift row as the only hint that the published port
  // was not the one being served.
  if (entry.portFallback) {
    log("warn", prefix + "preferred port " + preferred + " is held by another process; " +
      "serving this session on port " + gateway.port());
  }
  // Never let the directory read hold up init: the host gives the plugin only
  // seconds to answer it, and a slow or failing directory must not spend that
  // budget. The gateway is listening by now, so the roster lands behind the
  // answer - the message above reports a failure while one lasts, and every
  // refresh asks again.
  // A rejection here would be an unhandled one in the plugin's own process,
  // which is how a plugin dies; the warm-up itself never throws, and this keeps
  // a future edit from turning it into one.
  warmSourceDirectoryAtStartup(entry, warmAbort.signal).catch((error) => log("warn", prefix + "directory warm-up failed: " + safeMessage(error)));
  return entry;
}

function trackSourceWork(key, stopping) {
  const stops = sourceGatewayStops.get(key) ?? [];
  sourceGatewayStops.set(key, stops);
  stops.push(stopping);
  const forget = () => {
    const index = stops.indexOf(stopping);
    if (index !== -1) stops.splice(index, 1);
    if (stops.length === 0 && sourceGatewayStops.get(key) === stops) sourceGatewayStops.delete(key);
  };
  stopping.then(forget, forget);
  return stopping;
}

function retireSourceRuntime(entry) {
  entry.retired = true;
  return trackSourceStop(sourceKey(entry.source, entry.region), entry.gateway);
}

function trackSourceStop(key, gateway) {
  const stopping = (async () => {
    try {
      await gateway.close();
    } catch (error) {
      log("warn", "[" + key + "] gateway did not close cleanly: " + safeMessage(error));
    }
  })();
  return trackSourceWork(key, stopping);
}

/** Start and stop one source's gateways so its map matches the source switch exactly. */
async function reconcileSourceGateways(source) {
  const spec = SOURCE_SPECS[source];
  const generation = loadGeneration;
  if (!stillLoaded(generation)) return;
  const active = spec.activeRegions();
  for (const [region, entry] of Array.from(spec.gateways)) {
    if (!stillLoaded(generation) || serviceStopped) return;
    if (active.includes(region)) continue;
    spec.gateways.delete(region);
    sourceStartFailures.delete(sourceKey(source, region));
    await retireSourceRuntime(entry);
  }
  for (const region of active) {
    // A stopped service, a source switch flipped off while the directory read
    // was awaited, or a gateway another pass already installed: the entry this
    // call just created would otherwise keep the port bound with nobody left to
    // close it. Same resolution as `startRuntimes`.
    if (serviceStopped || !stillLoaded(generation) || !regionEnabled(source, region) || spec.gateways.has(region)) continue;
    const key = sourceKey(source, region);
    const deadline = Date.now() + PORT_RESERVE_ATTEMPTS * PORT_RESERVE_INTERVAL_MS;
    if (sourceGatewayStops.has(key)) await waitForRuntimeStops(() => sourceGatewayStops.get(key), deadline);
    if (!stillLoaded(generation) || !regionEnabled(source, region) || spec.gateways.has(region)) continue;
    // Two passes can reconcile the same source at once (a rescan beside the
    // background refresh). Without a shared promise both bind a gateway; the
    // loser's failure then overwrites the winner's health with EADDRINUSE. The
    // second caller waits for that start, so a rescan still sees the gateway.
    const pending = sourceGatewayStarts.get(key);
    if (pending !== undefined) {
      try {
        await pending;
      } catch {
        continue;
      }
      if (sourceGatewayStops.has(key)) await waitForRuntimeStops(() => sourceGatewayStops.get(key), deadline);
      if (!stillLoaded(generation) || !regionEnabled(source, region) || spec.gateways.has(region)) continue;
      const newer = sourceGatewayStarts.get(key);
      if (newer !== undefined && newer !== pending) {
        await newer.catch(() => {});
        continue;
      }
    }
    const starting = createSourceRuntime(source, region);
    sourceGatewayStarts.set(key, starting);
    try {
      const entry = await starting;
      if (!stillLoaded(generation) || !regionEnabled(source, region) || spec.gateways.has(region)) {
        await retireSourceRuntime(entry);
      } else {
        spec.gateways.set(region, entry);
        sourceStartFailures.delete(key);
      }
    } catch (error) {
      // A start from the activation being torn down must not put its failure on
      // the next activation's healthy gateway.
      if (stillLoaded(generation)) {
        // Recorded before the log line, so nothing downstream has to read the
        // log to tell a failed start from one that has not finished. See
        // `sourceStartFailures`.
        sourceStartFailures.set(key, safeMessage(error));
        log("warn", "[" + source + ":" + region + "] gateway could not start: " + safeMessage(error));
      }
    } finally {
      if (sourceGatewayStarts.get(key) === starting) sourceGatewayStarts.delete(key);
    }
  }
}

/** Start and stop Trae gateways so the map matches the source switch exactly. */
async function reconcileTraeGateways() {
  await reconcileSourceGateways("trae");
}

/** Start and stop Qoder gateways so the map matches the source switch exactly. */
async function reconcileQoderGateways() {
  await reconcileSourceGateways("qoder");
}

/** What a Trae gateway itself reported for one model. */
function traeNativeOf(model) {
  const devWindow = positiveInteger(model.contextWindow, CONSERVATIVE_CONTEXT_WINDOW);
  // The larger window the same model accepts with Max mode on. Trae sells Max as
  // a separate tier: the row states both, and the default is not the ceiling.
  const maxWindow = positiveInteger(model.maxContextWindow, 0);
  const maxTokens = positiveInteger(model.maxTokens, DEFAULT_MAX_TOKENS);
  // The serving route can change just above any regular or Max window.
  const variantWindows = (model.variants ?? []).flatMap((v) => [v.contextWindow, v.maxContextWindow]);
  const outputTiers = [...new Set([devWindow, maxWindow, ...variantWindows])]
    .filter((size) => size > 0)
    .sort((a, b) => a - b)
    .map((contextWindow) => ({
      contextWindow,
      maxTokens: positiveInteger(traeVariantFor(model, contextWindow)?.maxTokens, maxTokens),
    }));
  return {
    contextWindow: devWindow,
    maxTokens,
    ...outputTiers.length > 1 ? { outputTiers } : {},
    // The highest window this model accepts, so the panel's ceiling is the model's
    // real room rather than the default tier's.
    ...maxWindow > devWindow ? { maxContextWindow: maxWindow } : {},
    // The directory's own vision flag. An OpenAI image content block goes
    // through this gateway untouched (`prepareSoloBody` keeps the message list,
    // only turning a string into a text block), and a live request with a solid
    // red PNG came back naming the colour - so the flag is published as the
    // directory states it rather than guessed from a model name. A row that
    // states nothing stays false.
    supportsImages: model.supportsImages === true,
    // The levels this model advertises, in the host's own names, so the panel's
    // editor can offer the control and a stored override has something to edit.
    thinkingLevels: (model.reasoning ? model.reasoning.supported : [])
      .filter((level) => HOST_THINKING_LEVELS.includes(level)),
    defaultThinkingLevel: model.reasoning?.defaultEffort,
    // The directory's own effective (post-discount) rate, the same figure the
    // IDE prints beside a model. A row that states none stays unlabelled rather
    // than being given a guessed cost, so this is spread rather than defaulted.
    ...Number.isFinite(model.creditMultiplier) ? { multiplier: model.creditMultiplier } : {},
    ...model.requiredPlans === undefined ? {} : { requiredPlans: model.requiredPlans },
  };
}

/** The models one source's gateway publishes, after its directory has been read. */
function sourceDeclarationModels(source, region) {
  const spec = SOURCE_SPECS[source];
  const key = source + ":" + region;
  const gateway = spec.gateways.get(region)?.gateway;
  if (!gateway) return [];
  return declaredSourceModels(sourcePublishedModels(key, gateway.models(), spec.nativeOf), spec.labelOf);
}

function enabledSourceModels({ roster, selection }, limit = MAX_MODELS) {
  if (!selection.enabledModelIds) return roster.slice(0, limit);
  const models = [];
  const enabled = new Set(selection.enabledModelIds);
  for (const view of roster) {
    if (!enabled.has(view.id)) continue;
    models.push(view);
    if (models.length >= limit) break;
  }
  return models;
}

function declaredSourceModels(catalog, labelOf) {
  return enabledSourceModels(catalog).map((view) => {
    const levels = view.thinkingLevels ?? view.nativeThinkingLevels ?? [];
    const reasoning = offersThinking(levels);
    const published = reasoning ? levels : ["off"];
    const entry = {
      id: view.id,
      // Same label rule as WorkBuddy's declaration: the user's alias verbatim,
      // otherwise the catalog name - which keeps its cost suffix for a source
      // whose directory states a rate. See `labelOf`.
      name: labelOf(view),
      contextWindow: view.contextWindow,
      maxTokens: view.maxOutputTokens,
      supportsImages: view.supportsImages,
      // An empty list is read by the host as "offer every level". A lone
      // "off" is how a model with no levels is kept off that ladder.
      thinkingLevels: published,
      ...reasoning ? { supportsReasoningEffort: true } : {},
    };
    if (published.includes(view.defaultThinkingLevel)) {
      entry.defaultThinkingLevel = view.defaultThinkingLevel;
    }
    return entry;
  });
}

function traeDeclarationModels(region) {
  return sourceDeclarationModels("trae", region);
}

function qoderDeclarationModels(region) {
  return sourceDeclarationModels("qoder", region);
}

function doubaoWorkNativeModel(model) {
  const levels = model.reasoningLevels.map((level) => DOUBAO_THINKING_LEVELS[level.id]);
  const thinkingLevels = HOST_THINKING_LEVELS.filter((level) => levels.includes(level));
  const defaultThinkingLevel = DOUBAO_THINKING_LEVELS[model.defaultReasoningLevel];
  return {
    contextWindow: model.contextWindow,
    maxContextWindow: model.maxContextWindow,
    maxTokens: DEFAULT_DOUBAO_OUTPUT_BUDGET,
    outputBudgetCeiling: 1_000_000,
    supportsImages: model.supportsImages === true,
    thinkingLevels,
    defaultThinkingLevel: thinkingLevels.includes(defaultThinkingLevel) ? defaultThinkingLevel : thinkingLevels.at(-1),
  };
}

// The live menu can change between sign-ins. Normalize the copy used by both
// the panel and the declaration, leaving the saved preferences intact.
function normalizeDoubaoOverride(override, native) {
  if (override.supportsImages !== undefined && typeof override.supportsImages !== "boolean") delete override.supportsImages;
  if (Array.isArray(override.thinkingLevels)) {
    const allowed = native.thinkingLevels.filter((level) => override.thinkingLevels.includes(level));
    if (allowed.length) override.thinkingLevels = allowed;
    else delete override.thinkingLevels;
  }
  const levels = Array.isArray(override.thinkingLevels) ? override.thinkingLevels : native.thinkingLevels;
  if (!levels.includes(override.defaultThinkingLevel)) delete override.defaultThinkingLevel;
  if (!override.defaultThinkingLevel && levels.length && !levels.includes(native.defaultThinkingLevel)) {
    override.defaultThinkingLevel = levels[0];
  }
}

function doubaoWorkCatalogFor(models, account) {
  if (Array.isArray(account?.modelCatalog)) return account.modelCatalog;
  return account && account.id === doubaoWorkAccountState?.activeAccountId ? models : [];
}

function doubaoWorkCatalogEntries(models = doubaoWorkGateway?.models() || []) {
  const state = doubaoWorkAccountState;
  if (!state?.automatic || !state.accounts?.length) {
    const account = selectedDoubaoWorkAccount(state);
    return [{ account, models: doubaoWorkCatalogFor(models, account) }];
  }
  // Changing the edited account must not change which models fit the provider cap.
  return state.accounts
    .map((row) => ({ account: row, models: doubaoWorkCatalogFor(models, row) }))
    .filter((entry) => entry.models.length > 0);
}

function doubaoWorkAccountModels(models = doubaoWorkGateway?.models() || [], account = selectedDoubaoWorkAccount()) {
  const key = account ? DOUBAO_WORK_SOURCE + ":" + account.id : DOUBAO_WORK_SOURCE;
  const accountModels = doubaoWorkCatalogFor(models, account);
  if (!accountModels.length) return { key, roster: [], selection: { enabledModelIds: [] } };
  return { ...sourcePublishedModels(key, accountModels, doubaoWorkNativeModel), key };
}

function enabledDoubaoAccountModels(models, account) {
  // In automatic mode the provider cap applies to distinct IDs after merging accounts.
  return enabledSourceModels(doubaoWorkAccountModels(models, account), doubaoWorkAccountState?.automatic ? Infinity : MAX_MODELS);
}

function doubaoWorkModelContextWindows(models = doubaoWorkGateway?.models() || []) {
  const windows = new Map();
  for (const entry of doubaoWorkCatalogEntries(models)) {
    for (const model of enabledDoubaoAccountModels(entry.models, entry.account)) {
      const window = positiveInteger(model.contextWindow, 0);
      if (window <= 0) continue;
      windows.set(model.id, Math.min(windows.get(model.id) ?? window, window));
    }
  }
  return windows;
}

function doubaoWorkPublishedModels(models = doubaoWorkGateway?.models() || []) {
  const state = doubaoWorkAccountState;
  if (!state?.automatic || !state.accounts?.length) return doubaoWorkAccountModels(models);
  const merged = new Map();
  const levels = (view) => view.thinkingLevels ?? view.nativeThinkingLevels ?? [];
  for (const entry of doubaoWorkCatalogEntries(models)) {
    for (const view of enabledDoubaoAccountModels(entry.models, entry.account)) {
      const existing = merged.get(view.id);
      if (!existing) {
        if (merged.size < MAX_MODELS) merged.set(view.id, view);
        continue;
      }
      existing.supportsImages ||= view.supportsImages;
      existing.contextWindow = Math.max(existing.contextWindow, view.contextWindow);
      existing.thinkingLevels = HOST_THINKING_LEVELS.filter(level => levels(existing).includes(level) || levels(view).includes(level));
      existing.defaultThinkingLevel ??= view.defaultThinkingLevel;
    }
  }
  const roster = [...merged.values()];
  return {
    key: DOUBAO_WORK_SOURCE,
    roster,
    selection: { enabledModelIds: roster.map((view) => view.id) },
  };
}

function doubaoWorkModelLimits(models, session) {
  if (session) {
    const account = doubaoWorkAccountState?.accounts.find((row) => row.session === session || row.session?.userId === session.userId);
    if (!account) return new Map();
    const enabled = enabledDoubaoAccountModels(account.modelCatalog ?? models, account);
    return new Map(enabled.map((model) => [model.id, model]));
  }
  const enabled = enabledSourceModels(doubaoWorkPublishedModels(models));
  return new Map(enabled.map((model) => [model.id, model]));
}

function doubaoWorkPanelModels() {
  const account = selectedDoubaoWorkAccount();
  const models = doubaoWorkCatalogFor(doubaoWorkGateway?.models() || [], account);
  const published = doubaoWorkAccountModels(models, account);
  const automatic = doubaoWorkAccountState?.automatic;
  const enabled = enabledSourceModels(automatic ? doubaoWorkPublishedModels() : published);
  const nativeById = new Map(models.map((model) => [model.id, model]));
  const roster = published.roster.map((model) => {
    const native = nativeById.get(model.id);
    const options = native?.contextLengthOptions || [];
    return {
      ...model,
      ...(options.length > 0 ? { contextWindowOptions: options.map(({ tokens }) => ({ tokens })) } : {}),
    };
  });
  distinguishDoubaoModes(roster, enabled);
  const publishedModelIds = automatic ? enabled.map(model => model.id) : undefined;
  return { ...published, roster, publishedModelIds, models: enabled.length };
}

function selectedDoubaoWorkAccount(state = doubaoWorkAccountState) {
  return state?.accounts.find((account) => account.id === state.activeAccountId);
}

function doubaoWorkChatAccounts(modelId, boundUserId, advance = true, prepare) {
  const state = doubaoWorkAccountState;
  if (!state?.automatic) return;
  if (modelId && !doubaoWorkModelLimits().has(modelId)) return [];
  const ready = [], depleted = [];
  const now = Date.now();
  for (const account of state.accounts) {
    if (boundUserId && account.session.userId !== boundUserId) continue;
    const models = doubaoWorkCatalogFor(doubaoWorkGateway?.models() || [], account);
    const candidate = { id: account.id, session: account.session, models };
    if (modelId && models.length) {
      if (prepare) {
        candidate.target = prepare(account.session, models);
        if (!candidate.target) continue;
      } else if (!boundUserId && !doubaoWorkModelLimits(models, account.session).has(modelId)) continue;
    }
    const quota = account.quota;
    const packages = quota?.packages?.filter(pack => !pack.limit) ?? [];
    if (!packages.length) packages.push({ remain: quota?.total, expiresAtMs: quota?.nearestExpiryMs });
    noteSourceExpiry(DOUBAO_WORK_SOURCE, DOUBAO_WORK_REGION, account.id, packages);
    const exhausted = quota?.total === 0
      || packages.every((pack) => pack.remain === 0 || (pack.expiresAtMs > 0 && pack.expiresAtMs <= now));
    if (exhausted) depleted.push(candidate);
    else ready.push(candidate);
  }
  const order = (rows) => orderSourceCredentials(
    DOUBAO_WORK_SOURCE, DOUBAO_WORK_REGION, rows,
    (row) => row.id,
    advance ? true : "peek",
  );
  return ready.length ? order(ready).concat(depleted) : order(depleted);
}

function doubaoWorkPanelAccount(account, label = account.label) {
  const today = zonedDay();
  const running = doubaoWorkCheckins.has(account.id);
  const saved = account.checkin?.day === today ? account.checkin : undefined;
  return {
    id: account.id,
    label,
    active: account.id === doubaoWorkAccountState?.activeAccountId,
    ...(account.quota ? { quota: account.quota } : {}),
    ...(saved || running ? {
      checkin: {
        ...(saved?.checkedAt ? { checkedAt: saved.checkedAt } : {}),
        status: running ? "pending" : saved.status || (saved.todayCheckedIn ? "already" : saved.active ? "pending" : "unavailable"),
        active: running || saved.active === true,
        todayCheckedIn: !running && saved.todayCheckedIn === true,
        ...(running ? { running: true } : {}),
        ...(saved?.submitted ? { submitted: true } : {}),
        ...(saved?.code ? { code: saved.code } : {}),
        ...(saved?.dailyCredit === undefined ? {} : { dailyCredit: saved.dailyCredit }),
        ...(saved?.todayCredit === undefined ? {} : { todayCredit: saved.todayCredit }),
        ...(saved?.message ? { message: saved.message } : {}),
      },
    } : {}),
  };
}

function doubaoWorkAccountLabels(accounts) {
  return uniqueSourceLabels(accounts, (account) => account.label, (account) => account.id);
}

function doubaoWorkPanelRow(accountId) {
  const accounts = doubaoWorkAccountState?.accounts || [];
  const index = accounts.findIndex((account) => account.id === accountId);
  return index < 0 ? undefined : doubaoWorkPanelAccount(accounts[index], doubaoWorkAccountLabels(accounts)[index]);
}

function doubaoModelsLoading() {
  const state = doubaoWorkAccountState;
  return doubaoWorkGateway?.modelsLoading() === true || state?.accounts.some(
    (account) => (state.automatic || account.id === state.activeAccountId) && doubaoCatalogRequests.has(account.session)) === true;
}

function doubaoWorkPanelState() {
  const gateway = doubaoWorkGateway;
  const accounts = doubaoWorkAccountState?.accounts || [];
  const labels = doubaoWorkAccountLabels(accounts);
  const loading = doubaoModelsLoading();
  const failures = doubaoWorkAccountState?.automatic ? accounts.flatMap(({ session }, index) => {
    const message = doubaoCatalogErrors.get(session);
    return message ? [labels[index] + "：" + message] : [];
  }) : [];
  return {
    enabled: sourceEnabled("doubao"),
    login: doubaoWorkLogin?.status(),
    endpoint: gateway ? gateway.baseUrl() + "/v1" : "",
    accounts: accounts.map((account, index) => doubaoWorkPanelAccount(account, labels[index])),
    activeAccountId: doubaoWorkAccountState?.activeAccountId || null,
    selectionRevision: doubaoSelectionRevision(selectedDoubaoWorkAccount()),
    automatic: doubaoWorkAccountState?.automatic === true,
    distribution: sourceDistribution(DOUBAO_WORK_SOURCE),
    loading,
    checkinSupported: doubaoCheckinIsSupported(),
    ...doubaoWorkPanelModels(),
    error: loading ? "" : failures.join(" ") || gateway?.error() || sourceStartFailures.get(DOUBAO_WORK_KEY) || "",
  };
}

function copyDoubaoAccountState() {
  const state = doubaoWorkAccountState;
  if (!state) return;
  // Stage row edits for saving while preserving the session identities used by the gateway.
  return { ...state, accounts: state.accounts.map((row) => ({ ...row })) };
}

function saveDoubaoAccountUpdate({ id, session }, update) {
  const next = copyDoubaoAccountState();
  const account = next?.accounts.find((row) => row.id === id && row.session === session);
  if (!account) return false;
  update(account);
  saveDoubaoAccounts(doubaoWorkAccountDirectory, next);
  doubaoWorkAccountState = next;
  return true;
}

async function readDoubaoQuota(gateway, { session }, signal, withCheckin = false) {
  let request = doubaoQuotaRequests.get(session);
  if (!request) {
    request = { quota: gateway.refreshQuota(session, signal), readers: 0 };
    doubaoQuotaRequests.set(session, request);
  }
  // A quota-only reader can finish while the panel still awaits today's check-in.
  request.readers++;
  try {
    if (withCheckin) {
      request.daily ??= gateway.getDailyCheckin(session, signal).catch((error) => {
        request.daily = undefined;
        if (error?.name === "BrowserProfileCleanupError") throw error;
        return undefined;
      });
    }
    const [quota, daily] = await Promise.all([request.quota, withCheckin ? request.daily : undefined]);
    if (doubaoQuotaRequests.get(session) === request) return { quota, daily };
  } finally {
    if (--request.readers === 0 && doubaoQuotaRequests.get(session) === request) doubaoQuotaRequests.delete(session);
  }
}

function updateDailyCheckin(account, daily, day) {
  const saved = account.checkin?.day === day ? account.checkin : undefined;
  if (!daily || saved?.submitted || saved?.code === "CHECKIN_REWARD_FAILED") return;
  if (doubaoWorkCheckins.get(account.id)?.session === account.session) return;
  if (saved?.todayCheckedIn) {
    if (daily.checkedInToday && saved.todayCredit === undefined) account.checkin = { ...saved, checkedAt: new Date().toISOString(), todayCredit: daily.reward };
    return;
  }
  // A quota refresh only reads today's public state; it must not erase why the
  // last check-in failed unless the fresh read brings a new result.
  if (saved?.status === "error" && !daily.checkedInToday && !daily.rewardFailed) return;
  const done = daily.checkedInToday && !daily.rewardFailed;
  account.checkin = {
    day, checkedAt: new Date().toISOString(), status: daily.rewardFailed ? "error" : done ? "already" : "pending",
    active: !daily.rewardFailed, todayCheckedIn: done,
    ...(daily.rewardFailed ? { code: "CHECKIN_REWARD_FAILED" } : {}),
    ...(done ? { todayCredit: daily.reward } : { dailyCredit: daily.reward }),
  };
}

function cancelDoubaoWorkCheckins() {
  for (const { controller, task } of doubaoWorkCheckins.values()) {
    controller.abort();
    trackSourceWork(DOUBAO_WORK_KEY, task);
  }
  doubaoWorkCheckins.clear();
}

/** Whether the daily pass has a Doubao Work account to collect for. */
function doubaoCheckinAvailable() {
  return sourceEnabled("doubao") && doubaoCheckinIsSupported() && (doubaoWorkAccountState?.accounts?.length ?? 0) > 0;
}

function doubaoCheckinIsSupported() {
  return typeof doubaoCheckinSupported !== "function" || doubaoCheckinSupported() === true;
}

async function performDoubaoWorkCheckin(account, reviewOnly) {
  const accountId = account.id;
  const day = zonedDay();
  const previous = account.checkin?.day === day ? account.checkin : undefined;
  const pending = previous?.submitted === true || previous?.code === "CHECKIN_REWARD_FAILED" ? previous : undefined;
  if (previous?.todayCheckedIn || (reviewOnly && !pending)) return;
  const controller = new AbortController();
  const task = runDoubaoWorkCheckin(account, day, pending, reviewOnly, controller.signal).finally(() => {
    if (doubaoWorkCheckins.get(accountId)?.task === task) doubaoWorkCheckins.delete(accountId);
  });
  doubaoWorkCheckins.set(accountId, { controller, task, session: account.session });
  return task;
}

async function runDoubaoWorkCheckin(account, day, pending, reviewOnly, signal) {
  let submitted = pending?.submitted === true;
  try {
    const gateway = await startDoubaoWorkGateway(loadGeneration);
    if (signal.aborted) return;
    const markSubmitted = () => {
      signal.throwIfAborted();
      day = zonedDay();
      const saved = saveDoubaoAccountUpdate(account, (row) => {
        row.checkin = { day, checkedAt: new Date().toISOString(), status: "pending", active: true, todayCheckedIn: false, submitted: true };
      });
      if (!saved) throw new Error("豆包工作账号已删除，无法提交签到。");
      submitted = true;
    };
    const markClaimAborted = () => {
      submitted = false;
      saveDoubaoAccountUpdate(account, (row) => {
        if (row.checkin?.day !== day || row.checkin?.submitted !== true) return;
        delete row.checkin.submitted;
        row.checkin.checkedAt = new Date().toISOString();
        row.checkin.status = "pending";
        row.checkin.active = true;
        row.checkin.todayCheckedIn = false;
      });
    };
    let result;
    if (pending) {
      result = await readDoubaoWorkCheckin(account.session, account.session.userId, doubaoWorkAccountDirectory, signal);
      if (signal.aborted) return;
      if (result.status === "pending") {
        submitted = false;
        pending = undefined;
        if (reviewOnly && !result.message) result.message = "今日尚未签到，可重新签到。";
      }
    }
    const shouldClaim = !pending && !reviewOnly;
    if (shouldClaim) {
      result = await claimDoubaoWorkCheckin(account.session, account.session.userId, doubaoWorkAccountDirectory, markSubmitted, signal, markClaimAborted);
      if (signal.aborted) return;
    }
    const confirmed = result.status === "already" || result.status === "success";
    let quota;
    if (confirmed || shouldClaim) {
      // A panel reader may still be waiting for daily status with a pre-claim balance.
      doubaoQuotaRequests.delete(account.session);
      try { quota = (await readDoubaoQuota(gateway, account, signal))?.quota; }
      catch { if (confirmed) result.message = "签到已确认，积分刷新失败。"; }
      if (signal.aborted) return;
    }
    const saved = saveDoubaoAccountUpdate(account, (row) => {
      if (quota) row.quota = quota;
      row.checkin = {
        day,
        checkedAt: new Date().toISOString(),
        status: result.status,
        active: result.status !== "unavailable",
        todayCheckedIn: confirmed,
        ...(submitted && !confirmed ? { submitted: true } : {}),
        ...(pending?.code && !confirmed ? { code: pending.code } : {}),
        ...(result.message ? { message: result.message } : {}),
        ...(result.reward === undefined ? {} : confirmed ? { todayCredit: result.reward } : { dailyCredit: result.reward }),
      };
    });
    if (!saved) throw new Error("豆包工作账号已删除，签到结果未保存。");
  } catch (error) {
    if (signal.aborted) {
      if (error?.name === "BrowserProfileCleanupError") {
        saveDoubaoAccountUpdate(account, (saved) => {
          const dailyCredit = saved.checkin?.day === day ? saved.checkin.dailyCredit : undefined;
          saved.checkin = { day, checkedAt: new Date().toISOString(), status: "error", active: false, todayCheckedIn: false, dailyCredit, ...(submitted ? { submitted: true } : {}), message: safeMessage(error) };
        });
      }
      return;
    }
    saveDoubaoAccountUpdate(account, (saved) => {
      const message = safeMessage(error);
      const code = error?.code === "CHECKIN_REWARD_FAILED" ? error.code : pending?.code;
      const dailyCredit = account.checkin?.day === day ? account.checkin.dailyCredit : undefined;
      saved.checkin = { day, checkedAt: new Date().toISOString(), status: "error", active: false, todayCheckedIn: false, dailyCredit, ...(submitted ? { submitted: true } : {}), code, message };
    });
  }
}

function distinguishDoubaoModes(models, published = models) {
  const chatNames = new Set(published.filter(model => model.id.endsWith(":chat")).map(modelLabel));
  for (const model of models) {
    if (model.id.endsWith(":chat") || !chatNames.has(model.name)) continue;
    model.name += " (任务)";
    // The panel prefers the display alias. The editor reads the original from selection.overrides.
    if (model.alias) model.alias = model.name;
  }
}

function doubaoWorkDeclarationModels() {
  const models = declaredSourceModels(doubaoWorkPublishedModels(), modelLabel);
  distinguishDoubaoModes(models);
  return models;
}

/** One source's provider declaration, same shape as {@link descriptorFor}. */
function descriptorForSource(source, region, models) {
  const spec = SOURCE_SPECS[source];
  const preferred = spec.ports[region];
  return {
    id: spec.providerIds[region],
    name: spec.providerNames[region],
    baseUrl: "http://127.0.0.1:" + preferred + "/v1",
    apiStyle: "chat_completions",
    authKind: "none",
    models: models ?? spec.declarationModels(region),
  };
}

/** One Trae provider declaration, same shape as {@link descriptorFor}. */
function descriptorForTrae(region, models) {
  return descriptorForSource("trae", region, models);
}

/** One Qoder provider declaration, same shape as {@link descriptorFor}. */
function descriptorForQoder(region, models) {
  return descriptorForSource("qoder", region, models);
}

function descriptorForDoubaoWork(models = doubaoWorkDeclarationModels()) {
  return {
    id: DOUBAO_WORK_PROVIDER_ID,
    name: DOUBAO_WORK_PROVIDER_NAME,
    baseUrl: "http://127.0.0.1:" + DOUBAO_WORK_PORT + "/v1",
    apiStyle: "chat_completions",
    authKind: "none",
    models,
  };
}

function doubaoCatalogMessage(error) {
  return error?.name === "TimeoutError" ? "豆包模型刷新超时，请稍后重试。" : safeMessage(error);
}

function readDoubaoAccountCatalog(gateway, account) {
  const { session } = account;
  const pending = doubaoCatalogRequests.get(session);
  if (pending) return pending;
  const signal = AbortSignal.timeout(REFRESH_PASS_BUDGET_MS);
  const request = gateway.restoreModels(session, signal).catch((error) => {
    const message = doubaoCatalogMessage(signal.reason ?? error);
    doubaoCatalogErrors.set(session, message);
    log("warn", "[doubao] model directory could not be loaded for " + account.id + ": " + message);
  }).finally(() => doubaoCatalogRequests.delete(session));
  doubaoCatalogRequests.set(session, request);
  return request;
}

async function loadDoubaoModels(gateway, generation, refresh = false) {
  const state = doubaoWorkAccountState;
  if (!state?.automatic || !state.accounts.length) {
    return refresh ? gateway.refreshModels(AbortSignal.timeout(REFRESH_PASS_BUDGET_MS)) : gateway.restoreModels();
  }

  // A pool-wide gateway refresh can switch the editor to the first account that answers.
  const active = selectedDoubaoWorkAccount(state);
  const restoring = !gateway.modelsLoading() && !gateway.models().length;
  if (restoring && active?.modelCatalog?.length) gateway.setSession(active.session, active.modelCatalog);
  const targets = state.accounts.filter(account => account !== active && (refresh || !account.modelCatalog?.length));
  if (active && (refresh || restoring)) targets.unshift(active);
  for (const account of targets) {
    if (!stillLoaded(generation) || doubaoWorkGateway !== gateway || !doubaoWorkAccountState?.automatic) return;
    if (!doubaoWorkAccountState.accounts.some(row => row.session === account.session)) continue;
    await readDoubaoAccountCatalog(gateway, account);
  }
  if (refresh && targets.every(account => doubaoCatalogErrors.has(account.session))) {
    throw new Error(doubaoWorkPanelState().error);
  }
}

async function restoreDoubaoModels(gateway, generation) {
  try { await loadDoubaoModels(gateway, generation); }
  catch (error) { log("warn", "[doubao] model directory could not be loaded: " + safeMessage(error)); }
  if (stillLoaded(generation) && doubaoWorkGateway === gateway) syncDeclaration();
}

function publishDoubaoWorkModels() {
  const declaration = syncDeclaration();
  if (declaration.ok !== true) throw new Error(declaration.error || "Provider declaration could not be written");
  return declaration;
}

async function reconcileDoubaoWorkGateway() {
  if (!sourceEnabled("doubao")) return stopDoubaoWorkGateway();
  try {
    await startDoubaoWorkGateway();
  } catch (error) {
    log("warn", "[doubao] " + DOUBAO_WORK_START_HINT + " " + safeMessage(error));
  }
}

async function startDoubaoWorkGateway(generation = loadGeneration) {
  const key = DOUBAO_WORK_KEY;
  if (doubaoWorkGateway) return doubaoWorkGateway;
  if (!stillLoaded(generation) || !sourceEnabled("doubao")) return;
  const pending = sourceGatewayStarts.get(key);
  if (pending) return pending;
  const currentStart = () => stillLoaded(generation) && sourceGatewayStarts.get(key) === starting;
  const starting = (async () => {
    // Let the handle be registered before the first currentStart() check.
    await Promise.resolve();
    const closing = sourceGatewayStops.get(key);
    if (closing) {
      await Promise.allSettled(closing);
      if (!currentStart()) return;
    }
    if (dataPath === "") throw new Error("Doubao Work storage is unavailable");
    const directory = path.join(dataPath, "doubao-work");
    const accountState = readDoubaoAccounts(directory);
    if (!currentStart()) return;
    // Keep saved accounts visible and removable even if the loopback port is
    // occupied or the gateway fails to start.
    doubaoWorkAccountDirectory = directory;
    doubaoWorkAccountState = accountState;
    const bound = await reservePort(DOUBAO_WORK_PORT);
    if (!currentStart()) return;
    if (bound === 0) throw new Error("Doubao Work loopback port " + DOUBAO_WORK_PORT + " is already in use");
    const session = selectedDoubaoWorkAccount(accountState)?.session;
    const gateway = createDoubaoWorkGateway({
      port: bound,
      logger: { warn: (...args) => log("warn", ...args) },
      session,
      browserDirectory: directory,
      modelLimits: doubaoWorkModelLimits,
      chatAccounts: doubaoWorkChatAccounts,
      cachedModels: (session) => doubaoWorkAccountState?.accounts.find(row => row.session === session)?.modelCatalog,
      onCatalogAccount: (selected) => {
        const state = doubaoWorkAccountState;
        const row = state?.accounts.find((account) => account.session === selected);
        if (!state?.automatic || !row || gateway !== doubaoWorkGateway) throw new Error("豆包工作账号已切换，请刷新模型。");
        const next = { ...state, activeAccountId: row.id };
        saveDoubaoAccounts(directory, next);
        doubaoWorkAccountState = next;
      },
      onModelCatalog: (selected, models) => {
        if (gateway !== doubaoWorkGateway) return;
        const next = copyDoubaoAccountState();
        const row = next?.accounts.find((account) => account.session === selected);
        if (!next || !row || !doubaoWorkAccountDirectory) return;
        row.modelCatalog = [...models];
        row.selectionRevision = doubaoSelectionRevision(row) + 1;
        try {
          saveDoubaoAccounts(doubaoWorkAccountDirectory, next);
          doubaoWorkAccountState = next;
          doubaoCatalogErrors.delete(selected);
        } catch (error) {
          doubaoCatalogErrors.set(selected, safeMessage(error));
          log("warn", "[doubao] model directory could not be saved for " + row.id + ": " + safeMessage(error));
        }
      },
      onAccountFailure: (session, kind, retryAfter) => {
        const row = doubaoWorkAccountState?.accounts.find((account) => account.session === session);
        if (row) noteSourceFailure(DOUBAO_WORK_SOURCE, DOUBAO_WORK_REGION, row.id, retryAfter, kind);
      },
      onLoopbackRefresh: () => {
        if (gateway === doubaoWorkGateway) publishDoubaoWorkModels();
      },
      onSessionChanged: saved => {
        if (doubaoWorkAccountState?.accounts.some((account) => account.session === saved)) saveDoubaoAccounts(directory, doubaoWorkAccountState);
      },
    });
    const login = new DoubaoBrowserLogin(directory, saved => {
      const callbackGeneration = loadGeneration;
      if (!stillLoaded(callbackGeneration) || doubaoWorkGateway !== gateway) return;
      const current = copyDoubaoAccountState();
      if (!current) throw new Error("Doubao Work account storage is unavailable.");
      const existing = current.accounts.find((account) => account.session.userId === saved.userId);
      const account = existing || { id: randomUUID(), label: saved.name || "Doubao Work account", createdAt: new Date().toISOString(), session: saved };
      account.label = saved.name || account.label;
      account.session = saved;
      if (!existing) current.accounts.push(account);
      if (!current.activeAccountId || !current.accounts.some((row) => row.id === current.activeAccountId)) current.activeAccountId = account.id;
      saveDoubaoAccounts(directory, current);
      doubaoWorkAccountState = current;
      clearSourceAuthenticationFailure(DOUBAO_WORK_SOURCE, DOUBAO_WORK_REGION, account.id);
      if (current.activeAccountId === account.id) {
        gateway.setSession(saved);
        void restoreDoubaoModels(gateway, callbackGeneration);
      } else if (current.automatic) {
        void readDoubaoAccountCatalog(gateway, account)
          .then(() => { if (stillLoaded(callbackGeneration) && doubaoWorkGateway === gateway) syncDeclaration(); });
      }
    });
    try {
      await gateway.ready;
    } catch (error) {
      await gateway.close().catch(() => {});
      throw error;
    }
    if (!currentStart()) {
      await gateway.close();
      return undefined;
    }
    sourceStartFailures.delete(key);
    doubaoWorkGateway = gateway;
    doubaoWorkLogin = login;
    if (session) void restoreDoubaoModels(gateway, generation);
    return gateway;
  })();
  sourceGatewayStarts.set(key, starting);
  try {
    return await starting;
  } catch (error) {
    if (currentStart()) sourceStartFailures.set(key, safeMessage(error));
    throw error;
  } finally {
    if (sourceGatewayStarts.get(key) === starting) sourceGatewayStarts.delete(key);
  }
}

async function stopDoubaoWorkGateway() {
  cancelDoubaoWorkCheckins();
  const key = DOUBAO_WORK_KEY;
  const starting = sourceGatewayStarts.get(key);
  if (starting) {
    sourceGatewayStarts.delete(key);
    trackSourceWork(key, starting);
  }
  // A reload can install a new account and gateway while this one closes.
  const gateway = doubaoWorkGateway;
  const login = doubaoWorkLogin;
  doubaoWorkGateway = undefined;
  doubaoWorkLogin = undefined;
  doubaoWorkAccountState = undefined;
  doubaoWorkAccountDirectory = undefined;
  doubaoQuotaRequests.clear();
  sourceStartFailures.delete(key);
  if (gateway) trackSourceStop(key, gateway);
  await Promise.all([login?.cancel(), Promise.allSettled(sourceGatewayStops.get(key) ?? [])]);
}

/** One discovered Qoder sign-in, shaped as the client and gateway consume it. */
function qoderClientCredential(credential) {
  return {
    userID: credential.userID,
    token: credential.token,
    ...credential.expiresAtMs === undefined ? {} : { expiresAtMs: credential.expiresAtMs },
    ...credential.name === "" ? {} : { name: credential.name },
    ...credential.email === "" ? {} : { email: credential.email },
    ...credential.machineID === undefined ? {} : { machineID: credential.machineID },
  };
}

function qoderNativeOf(model) {
  return {
    // The window the model runs at, not the input budget inside it: Qoder's
    // catalog publishes `context_config` with the sizes and marks the one in
    // force; `max_input_tokens` is a separate input budget.
    contextWindow: positiveInteger(model.contextWindow ?? model.maxInputTokens, CONSERVATIVE_CONTEXT_WINDOW),
    // The directory publishes no output limit anywhere — all eleven of its
    // groups carry the same keys and none of them is one — so this is the
    // plugin's own ceiling rather than the model's, and the panel's per-model
    // override is where a user sets the real one.
    maxTokens: DEFAULT_MAX_TOKENS,
    // The directory marks vision-capable models; anything else stays false
    // rather than guessing from the model name.
    supportsImages: model.supportsImages === true,
    // The levels this model advertises, in the host's own names, so the panel's
    // editor can offer the control and a stored override has something to edit.
    thinkingLevels: qoderThinkingLevelsFor(model),
    // Qoder's default is inside the enabled-thinking table. Optional thinking has a separate switch.
    defaultThinkingLevel: model.alwaysThinking ? model.defaultEffort : undefined,
  };
}

/**
 * Thinking levels one Qoder model may offer, in host order.
 *
 * Qoder's ladder spells "off" as "none", which the host does not use, so the
 * table is filtered to the host's own names first. A row whose catalog entry
 * carries no level table only takes thinking on or off, which the declaration
 * publishes as a lone "off" - an absent list would open the host's whole
 * ladder on a model that has no levels to offer.
 */
function qoderThinkingLevelsFor(model) {
  const declared = Array.isArray(model.effortLevels)
    ? model.effortLevels.filter((level) => HOST_THINKING_LEVELS.includes(level))
    : [];
  if (declared.length === 0) return [];
  const wanted = model.alwaysThinking === true ? declared : ["off", ...declared];
  return HOST_THINKING_LEVELS.filter((level) => wanted.includes(level));
}

async function createRuntime(region) {
  const runtime = {
    region,
    baseUrl: PLACEHOLDER_BASE_URL,
    catalog: new WorkBuddyCatalog(region),
    signedIn: false,
    // Retired once `stopRuntime` has closed it; declared here so every reader sees
    // the field rather than reading `undefined` until the first close.
    stopped: false,
    lastError: "",
    lastWarning: "",
    portFallback: false,
    connecting: null,
    catalogFetchedAtMs: 0,
    catalogRetryAttempt: 0,
    catalogRetryTimer: undefined,
  };
  applyEffectiveSelection(region, runtime);
  // The preferred port is reserved before the listener is created, so a run
  // that can have it does have it - which is what keeps the address in the
  // manifest true.
  const preferred = preferredPort(region);
  const bound = await reservePort(preferred);
  // A port of 0 hands the shim an ephemeral port: the gateway still works this
  // session, but it is no longer the address the manifest names, so the state
  // is recorded rather than hidden.
  runtime.portFallback = bound === 0;
  if (runtime.portFallback) {
    log("warn", "[" + region + "] preferred port " + preferred + " is held by another process; " +
      "serving this session on an ephemeral port");
  }
  runtime.shim = createWorkBuddyShim({
    pool: core.pool,
    client: core.client,
    catalog: runtime.catalog,
    listedIds: () => declarationModels(region).map((model) => model.id),
    region,
    port: bound,
    logger: {
      info: (...args) => log("info", gatewayLogLine("[" + region + "] ", args)),
      warn: (...args) => log("warn", gatewayLogLine("[" + region + "] ", args)),
      error: (...args) => log("error", gatewayLogLine("[" + region + "] ", args)),
    },
  });
  await runtime.shim.ready;
  runtime.baseUrl = runtime.shim.baseUrl() + "/v1";
  return runtime;
}

/**
 * Start every active WorkBuddy gateway that is not running yet.
 *
 * One gateway's failure is logged and left out, on the same terms as the Trae
 * and Qoder reconciles: the shim's `listen` can lose the port race that
 * `reservePort` opened between reserving and binding, and that must not take the
 * whole plugin down - the other region still has a roster to publish, and a
 * plugin that fails to load publishes nothing at all. Read end to end the two
 * regions cost one bound rather than two, which is why the reads run together.
 */
async function startRuntimes() {
  const generation = loadGeneration;
  if (!stillLoaded(generation)) return;
  // Gateways a settings change retired may still be closing; their ports are
  // only reusable once those closes settle. See `pendingRuntimeStops`.
  if (pendingRuntimeStops.length > 0) {
    await waitForRuntimeStops();
    if (!stillLoaded(generation)) return;
  }
  for (const region of activeRegions()) {
    if (!stillLoaded(generation)) return;
    if (runtimes.has(region)) continue;
    try {
      const runtime = await startRuntimeOnce(region);
      await settleStartedRuntime(region, runtime, !stillLoaded(generation) || !activeRegions().includes(region));
    } catch (error) {
      // A rejected bind from the activation being torn down must not overwrite
      // the next activation's healthy record for the same region.
      if (stillLoaded(generation)) {
        gatewayStartFailures.set(region, safeMessage(error));
        log("warn", "[workbuddy:" + region + "] gateway could not start: " + safeMessage(error));
      }
    }
  }
}

/**
 * One bind per region, whoever asks first.
 *
 * A rescan and the refresh pass can both reach a region with no runtime at the
 * same moment. Each used to reserve the preferred port and bind its own shim,
 * so one of them lost the bind and recorded a start failure for a region that
 * was actually serving; the panel then showed address drift over a healthy
 * gateway. Sharing the in-flight promise makes the second caller the first
 * one's answer.
 */
function startRuntimeOnce(region) {
  const existing = runtimeStarts.get(region);
  if (existing !== undefined) return existing;
  // Deleted by identity: a teardown clears the whole map, so by the time this
  // one settles a newer activation's start may be the entry here, and removing
  // that would let a third caller bind the same region a second time.
  const started = createRuntime(region).finally(() => {
    if (runtimeStarts.get(region) === started) runtimeStarts.delete(region);
  });
  runtimeStarts.set(region, started);
  return started;
}

/**
 * Take ownership of a runtime that has finished binding, or release it.
 *
 * Both callers of `startRuntimeOnce` land here with the same object, so
 * "somebody already put a runtime in the map" cannot be read as "mine is not
 * wanted": the other caller's entry is this very runtime. Releasing on that
 * reading closed a gateway that was serving and left a stopped object in the map
 * no later pass would rebuild.
 *
 * `unwanted` covers the reasons nobody is waiting for a gateway at all: the
 * activation it was started for is gone, the service stopped, or the region was
 * switched off while the shim was binding.
 *
 * A runtime already in the map outranks `unwanted` for the two callers of one
 * activation, so a bind one of them registered is not closed by the other. A
 * reload clears both start maps, so a bind does not cross activations: the old
 * caller sees its generation stale and closes, and the new activation starts its
 * own. `runtimes.has` is every later pass's only re-entry test, so a stopped
 * entry there would take the region out until the next teardown.
 */
async function settleStartedRuntime(region, runtime, unwanted) {
  const held = runtimes.get(region);
  if (held === runtime) return true;
  // A runtime that another caller already released is not adopted, whoever asks:
  // that caller's activation had ended, so the map has to stay empty for a later
  // pass to rebuild from.
  if (runtime.stopped === true) return false;
  // Both remaining releases close the gateway and leave the map alone, so they are
  // one branch: `unwanted` says nobody is waiting for it, and `held` says another
  // runtime already serves the region. Neither can keep it.
  if (unwanted || held !== undefined) {
    await trackRuntimeStop(runtime);
    return false;
  }
  runtimes.set(region, runtime);
  gatewayStartFailures.delete(region);
  return true;
}

async function stopRuntime(runtime) {
  // Idempotent, because one release path can outlive another: a refresh pass that
  // gave up waiting registers an observer for the same bind a second caller may
  // have just released, and closing a closed shim depends on internals of `net`
  // rather than on anything this file states.
  if (runtime.stopped === true) return;
  runtime.stopped = true;
  runtime.signedIn = false;
  // A late, unowned bind must not clear a newer activation's failure.
  if (runtimes.get(runtime.region) === runtime) gatewayStartFailures.delete(runtime.region);
  try {
    if (runtime.shim) await runtime.shim.close();
  } catch (error) {
    log("warn", "[workbuddy:" + runtime.region + "] gateway did not close cleanly: " + safeMessage(error));
  }
}

function trackRuntimeWork(stopping) {
  pendingRuntimeStops.push(stopping);
  const forget = () => {
    const index = pendingRuntimeStops.indexOf(stopping);
    if (index !== -1) pendingRuntimeStops.splice(index, 1);
  };
  stopping.then(forget, forget);
  return stopping;
}

function trackRuntimeStop(runtime) {
  return trackRuntimeWork(stopRuntime(runtime));
}

function retireStartingGateways() {
  for (const starting of runtimeStarts.values()) trackRuntimeWork(starting);
  runtimeStarts.clear();
  for (const [key, starting] of sourceGatewayStarts) trackSourceWork(key, starting);
  sourceGatewayStarts.clear();
}

/**
 * Come back for a roster that could not be read.
 *
 * Retries are cheap: a gateway with no account answers without a request, and
 * one whose read succeeded skips it on the freshness check.
 *
 * The handles are tracked so a stop or an unload can clear them: a retry that
 * outlived its activation fired into the next one and triggered a full refresh
 * pass nobody asked for.
 */
const modelRetryTimers = new Set();
function scheduleModelRetries(runtime) {
  if (serviceStopped || runtime.stopped) return;
  // One pending attempt per gateway. The previous chain re-armed itself after
  // every try and each try triggered a refresh pass, whose failures started the
  // chain from attempt one again: a gateway stuck on a bad sign-in retried
  // without end instead of stopping at the attempt cap.
  if (runtime.catalogRetryTimer !== undefined || runtime.catalogRetryAttempt >= MODEL_RETRY_ATTEMPTS) return;
  const timer = setTimeout(() => {
    modelRetryTimers.delete(timer);
    runtime.catalogRetryTimer = undefined;
    if (runtime.stopped || serviceStopped) return;
    runtime.catalogRetryAttempt += 1;
    scheduleRefresh("model-list-retry");
  }, CATALOG_RETRY_MS);
  if (typeof timer.unref === "function") timer.unref();
  runtime.catalogRetryTimer = timer;
  modelRetryTimers.add(timer);
}

/** Drop every pending roster retry. */
function clearModelRetries() {
  for (const timer of modelRetryTimers) clearTimeout(timer);
  modelRetryTimers.clear();
  for (const runtime of runtimes.values()) runtime.catalogRetryTimer = undefined;
}

/**
 * Bring one gateway online: seed its catalog from that gateway's own account.
 *
 * The catalog is per gateway because the two do not advertise the same roster;
 * seeding both from one account showed a CN list on the international
 * provider. A gateway with no account keeps its static fallback, which is what
 * keeps its model list non-empty (and therefore publishable) before any
 * upstream call succeeds.
 */
async function connect(runtime, force) {
  // Stopped before this call began: everything below writes shared state this
  // runtime no longer owns. The two guards after the await catch the same stop
  // landing while the model fetch was in flight.
  if (runtime.stopped) return false;
  runtime.lastError = "";
  runtime.lastWarning = "";
  const regionAccounts = core.pool.list(runtime.region).filter((account) => !core.pool.isDisabled(account.id));
  if (regionAccounts.length === 0) {
    runtime.signedIn = false;
    runtime.lastError = "no " + runtime.region + " WorkBuddy sign-in found";
    // A region with no sign-in yet is not the same as one that will never have
    // one: the load-time account scan can still be running, and parking the
    // gateway for the whole TTL here left it serving the static fallback - the
    // wrong model list - for half an hour after every slow start. Only a
    // finished scan may park it.
    if (core.pool.status().lastScanAtMs === 0) {
      runtime.catalogFetchedAtMs = Date.now() - CATALOG_TTL_MS + CATALOG_RETRY_MS;
      scheduleModelRetries(runtime);
      return false;
    }
    // Mark this gateway as settled even though nothing was fetched: a gateway
    // with no account can never become "fresh" on its own, and without this the
    // panel would poll to its attempt cap every time it opens for a pool that
    // is legitimately empty on one side.
    runtime.catalogFetchedAtMs = Date.now();
    return false;
  }
  runtime.signedIn = true;
  // Cached opens reuse the roster; a manual refresh still bypasses its TTL.
  if (force === true || !catalogFresh(runtime)) {
    try {
      let models;
      let lastError;
      for (const account of regionAccounts) {
        if (runtime.stopped) return false;
        if (core.pool.isDisabled(account.id)) continue;
        const signal = AbortSignal.timeout(MODELS_TIMEOUT_MS);
        try {
          models = await core.pool.readAfterRefresh(account.id, (credential) =>
            core.client.fetchModels(credential, signal));
          break;
        } catch (error) {
          lastError = error;
        }
      }
      if (models === undefined) throw lastError;
      // Stopped while the fetch was in flight: the runtime is held by no map
      // any more, so nothing here may claim a roster for it.
      if (runtime.stopped) return false;
      runtime.catalog.update(catalogFromUpstream(models, runtime.region));
      runtime.catalogFetchedAtMs = Date.now();
      // A roster that read is the end of this gateway's failure streak, and the
      // retry still waiting for it has nothing left to do.
      runtime.catalogRetryAttempt = 0;
      if (runtime.catalogRetryTimer !== undefined) {
        clearTimeout(runtime.catalogRetryTimer);
        modelRetryTimers.delete(runtime.catalogRetryTimer);
        runtime.catalogRetryTimer = undefined;
      }
    } catch (error) {
      if (runtime.stopped) return false;
      runtime.lastWarning = "model list failed: " + safeMessage(error);
      // Keep the previous roster (or the static fallback), but do not count a
      // failed read as a fresh one: stamping it fresh parked that fallback - and
      // with it the wrong model list, for the gateways and for the host's
      // picker - for the whole TTL after one slow start. The next attempt comes
      // on the retry clock instead.
      runtime.catalogFetchedAtMs = Date.now() - CATALOG_TTL_MS + CATALOG_RETRY_MS;
      scheduleModelRetries(runtime);
    }
  }
  if (runtime.stopped) return false;
  // Re-check the saved selection against the roster now in force: a re-read may
  // have retired ids it names, and a failure leaves the previous roster up.
  applyEffectiveSelection(runtime.region, runtime);
  return true;
}

/** True while one gateway's model roster is still inside its cache lifetime. */
function catalogFresh(runtime) {
  if (runtime.catalogFetchedAtMs === 0) return false;
  return Date.now() - runtime.catalogFetchedAtMs < CATALOG_TTL_MS;
}

/**
 * Whether the panel should come back for a refreshed document.
 *
 * True while a pass is running (its result has not been rendered yet) and while
 * anything it would fill in is missing or stale: a stale model roster, or
 * billing probes that are cold or past their TTL. Scheduling is de-duplicated
 * separately in `scheduleRefresh`, so reporting an in-flight pass here is safe
 * and is what keeps the poll alive until the numbers actually land.
 */
function refreshNeeded() {
  if (settings === unreadSettings) return !serviceStopped;
  // A stopped service has nothing left to refresh, and the passes that would
  // have cleared this state are refused while it is stopped - so answering
  // "still detecting" here left the panel's header busy for good. A disabled
  // plugin is the same case: the panel's switches fold `enabled` into every
  // source, so no pass can clear what this reports.
  if (serviceStopped || settings.enabled === false) return false;
  if (refreshInflight !== null) return true;
  for (const runtime of runtimes.values()) {
    if (runtime.connecting) return true;
    if (!catalogFresh(runtime)) return true;
  }
  return probesStale() || sourceCheckinsStale() || cooldownPending();
}

/** True while any pool account's cached billing answers are missing or old. */
function probesStale() {
  const now = Date.now();
  const day = zonedDay();
  for (const account of core.pool.list()) {
    // A cooling account that is not held for a spent balance is read for its
    // check-in only (see statusDocument), so it can never have a full cache
    // entry: counting it would keep every state call reporting a detection pass
    // in progress while the cooling lasts. A switched-off account is skipped for
    // the same reason, and counting it held the panel's polling open for a row
    // that never probes. A spent hold is the exception: its balance read is what
    // releases it, so it must not stay stale.
    if ((account.cooldownUntilMs > now && core.pool.activeHold(account.id)?.reason !== "spent")
      || core.pool.isDisabled(account.id)
      || !regionEnabled("workbuddy", regionOf(account.credential.domain))) continue;
    const cached = probeCache.get(account.id);
    if (cached === undefined || cached.spentHold !== core.pool.spentHold(account.id)) return true;
    if (regionOf(account.credential.domain) === "cn" && cached.checkinDay !== day) return true;
    // A failed read carries no balance, so it is retried sooner than a good
    // one: otherwise the readout sits on "—" until the full cache window ends.
    const ttl = cached.value.creditsError !== undefined ? PROBE_RETRY_MS : PROBE_TTL_MS;
    if (now - cached.atMs >= ttl) return true;
    // A cooling account gets a check-in-only entry. Once its cooldown ends that
    // entry is still inside the TTL, so without this the scheduler treated it
    // as current and the card could keep an old balance or none until a manual
    // refresh. Only a full read clears the marker.
    if (cached.checkinOnly === true) return true;
  }
  return false;
}

function sourceCheckinsStale(day = zonedDay()) {
  const now = Date.now();
  return traeAccountRows.some((row) => row.region === "cn"
    && row.checkin !== undefined && row.checkin.day !== day
    && sourceAccountProbeable("trae", row.region, row.id, { expiresAtMs: row.expiresAt }, now));
}

function invalidateStaleSourceCheckins(day = zonedDay()) {
  for (const row of traeAccountRows) {
    if (row.region !== "cn" || row.checkin === undefined || row.checkin.day === day) continue;
    delete row.checkinError;
    row.checkin = { ...row.checkin, todayCheckedIn: false, deviceCheckedIn: false };
  }
}

/**
 * Whether anything the panel is showing is waiting on a cooldown to lapse.
 *
 * A pool whose every account is cooling answers "nothing to refresh", so the
 * panel stopped polling and the figures stayed stale until the user clicked
 * Refresh or the poll hit its attempt cap. The cooldown's own end is what
 * un-stales them, so it is the deadline the panel waits for.
 */
function cooldownPending() {
  const now = Date.now();
  for (const account of core.pool.list()) {
    if (account.cooldownUntilMs <= now) continue;
    // A cooling account that is switched off, or whose region is off, is never
    // probed, so its cooldown end would never refresh anything the panel shows.
    // Counting it held the panel's poll open for the whole cooldown.
    if (core.pool.isDisabled(account.id)
      || !regionEnabled("workbuddy", regionOf(account.credential.domain))) continue;
    return true;
  }
  return false;
}

/**
 * What a pass answers once its activation is gone.
 *
 * The document is deliberately not built: this plugin is no longer loaded, so
 * nobody is reading the answer, and reading the shared state it was built from
 * is exactly what must not happen during a teardown.
 */
function stalePass() {
  return { stale: true };
}

/**
 * Run a refresh behind the current turn, at most one at a time.
 *
 * Deferring it to the next tick is what keeps a panel open cheap: the caller
 * answers from cache first and the detection lands behind the rendered page.
 * This is the *background* flavour, so it respects each gateway's refresh
 * window instead of forcing a roster fetch that load already did.
 */
function scheduleRefresh(reason) {
  // A stopped service owns no gateways: the timer would fire, run a pass that
  // returns at its own guard, and hold the loop for nothing.
  if (serviceStopped || refreshTimer !== null) return;
  if (refreshInflight !== null) {
    // The panel polls `xd.state` while a pass is in flight and asks for a
    // refresh on every poll. That is not a new request: the pass it is watching
    // is the answer. Pending it here made one panel open run pass after pass,
    // and each pass re-probed every Trae and Qoder account.
    if (reason !== "panel") refreshPending = true;
    return;
  }
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    refreshAll(reason, false)
      .catch((error) => log("warn", "background refresh failed: " + safeMessage(error)))
      .finally(() => {
        if (!refreshPending || serviceStopped) return;
        refreshPending = false;
        // The follow-up runs on the same deferred clock as any other background
        // pass, so the slot this one just released is seen as free.
        scheduleRefresh("pending");
      });
  }, settings === unreadSettings ? SETTINGS_RETRY_MS : 0);
  if (typeof refreshTimer.unref === "function") refreshTimer.unref();
}

async function refreshRuntime(runtime, reason, force) {
  if (runtime.connecting !== null) {
    const inFlight = runtime.connecting;
    if (force !== true) return inFlight;
    // A forced pass may not collapse onto a background read that skipped the
    // roster because it was still fresh: waiting for it answers the click with
    // the figures it already had, and the button exists precisely for the case
    // where a background read failed. It waits for that read to end and then
    // runs its own, which is the one that re-reads.
    await inFlight.catch(() => {});
    // Another pass claimed the gateway while this one waited: that read is the
    // newest there is, so it is awaited rather than duplicated.
    if (runtime.connecting !== null) return runtime.connecting;
  }
  runtime.connecting = (async () => {
    try {
      const ok = await connect(runtime, force === true);
      return { ok, reason };
    } finally {
      runtime.connecting = null;
    }
  })();
  return runtime.connecting;
}

/**
 * Re-read settings, re-apply them, re-seed every gateway's catalog, then
 * republish. `force` decides whether each gateway's roster is refetched even
 * inside its refresh window: `true` for a user-invoked pass, `false` for the
 * background one that follows a panel open.
 *
 * Concurrent passes are collapsed: the background pass would otherwise
 * duplicate the work of the pass a Refresh click just started. The collapse
 * keeps awaiting the pass it found, whichever kind this call is, so a forced
 * click can never end up running a second pass beside the first. The one
 * exception is a forced click meeting a background pass: waiting for it to the
 * end would answer the click with figures it already had, so that click runs
 * its own pass. What it must not do is release the slot when its own work ends
 * - the background pass is still running, and a caller arriving in that window
 * would start a pass beside it. The slot therefore outlives both.
 */
async function refreshAll(reason, force, afterChange = false) {
  // A stopped service owns no gateways, so there is nothing to refresh and
  // nothing that may be created: answering the cached document is what the
  // caller expects (`xd.state` spreads it). Falls through to `statusDocument`
  // so the answer keeps the shape of every other pass. A disabled plugin is
  // the same case, and refusing the pass here keeps background triggers from
  // doing work every switch has already turned off.
  if (serviceStopped || (settings.enabled === false && settings !== unreadSettings)) return await statusDocument({ allowNetwork: false });
  // A pass already in flight is collapsed onto and awaited to the end. Two
  // forced clicks collapse the same way: the second one's figures would be the
  // first one's, and running both reconciled the same gateways twice and wrote
  // the declaration twice, in an order that need not match the last pass.
  let previous = null;
  if (refreshInflight !== null) {
    if (afterChange) {
      // A read started before an account write cannot answer that write.
      const generation = loadGeneration;
      await refreshInflight.promise.catch(() => {});
      if (!stillLoaded(generation)) return stalePass();
      return await refreshAll(reason, force);
    }
    if (force !== true || refreshInflight.force) return await refreshInflight.promise;
    previous = refreshInflight.promise.catch(() => {});
  }
  // The activation this pass belongs to. Every stage below checks it after its
  // await: unload bumps the counter, and a pass that resumes afterwards must not
  // re-open the gateways and timers it just closed.
  const generation = loadGeneration;
  const run = async () => {
    const wantForce = force === true;
    // One deadline for the whole pass. The host allows a panel call 30 s, and
    // the stages below would otherwise add their own budgets up to well past
    // that; each stage now gets what is left of this one and a stage that runs
    // out of time leaves its result for the next pass. The port reservations
    // before it are capped by their own attempt count, and cost a few seconds
    // at worst when another process holds the preferred ports.
    const deadline = Date.now() + REFRESH_PASS_BUDGET_MS;
    const left = () => Math.max(0, deadline - Date.now());
    const recoveringSettings = settings === unreadSettings;
    await adoptHostSettings();
    if (!stillLoaded(generation)) return stalePass();
    if (settings === unreadSettings) {
      refreshPending = true;
      return await statusDocument({ allowNetwork: false });
    }
    applySettingsToCore();
    if (recoveringSettings) startAccountWatch();
    // The pool was emptied by a switch-off, so the regions coming back have no
    // accounts to sign their gateways in with. `pool.acquire` scans lazily, but
    // only once a chat request arrives through a gateway - too late to publish a
    // model list, which is what the panel and the picker read.
    if (poolNeedsScan && activeRegions().length > 0) {
      poolNeedsScan = false;
      await settleWithin(core.pool.scan(), left());
      if (!stillLoaded(generation)) return stalePass();
    }
    for (const region of activeRegions()) {
      if (!stillLoaded(generation)) return stalePass();
      // Gateways a settings change retired may still be closing; their ports
      // are only reusable once those closes settle. `startRuntimes` drains the
      // same list before it binds, for the same reason - see
      // `pendingRuntimeStops`.
      if (pendingRuntimeStops.length > 0) {
        await waitForRuntimeStops();
        // Checked before the bind rather than only after it: a service that
        // stopped during the drain used to cost one full port reservation and
        // shim bind before the pass discovered it was stale.
        if (!stillLoaded(generation)) return stalePass();
      }
      if (runtimes.has(region)) continue;
      // A pass that runs out of budget mid-start must not leak what it built:
      // by the time `createRuntime` awaits it has already reserved a port and
      // bound a shim, and the late runtime arrives with nobody to own it. The
      // started work is kept so it can be released instead of abandoned.
      const started = startRuntimeOnce(region);
      let runtime;
      try {
        runtime = await settleWithin(started, left());
      } catch (error) {
        if (!stillLoaded(generation)) return stalePass();
        // A shim that could not bind (its port taken between the reservation and
        // the listen) rejects here. Letting it through failed the whole pass,
        // and with it the declaration write for every region that was fine.
        log("warn", region + " failed to start during refresh: " + safeMessage(error));
        gatewayStartFailures.set(region, safeMessage(error));
        continue;
      }
      if (runtime === undefined) {
        // The late arrival is released only when nobody registered it: a second
        // caller shares this promise, and its own `runtimes.set` is the one that
        // matters.
        started.then((late) => { if (runtimes.get(region) !== late) return trackRuntimeStop(late); }, () => { /* it failed; nothing was bound */ });
        continue;
      }
      // The stop can land while the shim binds: `runtimes.clear()` has already
      // run by then, so this runtime would stay open forever. Same rule as
      // `startRuntimes`, through the same helper: a stale generation is one more
      // reason nobody wants this gateway, and it resolves the same two races the
      // other caller does (switched off, or already registered by a reload).
      await settleStartedRuntime(region, runtime, !stillLoaded(generation) || !activeRegions().includes(region));
    }
    if (!stillLoaded(generation)) return stalePass();
    // Trae gateways follow the same switch, and are reconciled before the
    // declaration is written so their rows can join this run's publish.
    await settleWithin(reconcileTraeGateways(), left());
    if (!stillLoaded(generation)) return stalePass();
    // Qoder gateways follow the same switch on the same terms.
    await settleWithin(reconcileQoderGateways(), left());
    if (!stillLoaded(generation)) return stalePass();
    await settleWithin(reconcileDoubaoWorkGateway(), left());
    if (!stillLoaded(generation)) return stalePass();
    // The Trae and Qoder strips list their own local sign-ins, which no pool
    // cache holds; read them here so the panel can show who is found. A failed
    // read leaves the previous list rather than claiming "no sign-in".
    await settleWithin(refreshSourceAccounts(generation), left());
    if (!stillLoaded(generation)) return stalePass();
    // A gateway whose directory never answered - it failed, or the read that
    // runs behind init is still in flight - is asked again here, so a cold or
    // failing directory recovers on its own instead of being reported for the
    // rest of the process. Gateways that already hold a roster are left
    // alone, and the batch is concurrent, so the cost is one read.
    await settleWithin(Promise.all([...Array.from(traeGateways.values()), ...Array.from(qoderGateways.values())]
      .filter((entry) => wantForce || entry.lastError !== "" || entry.gateway.models().length === 0)
      .map((entry) => warmSourceDirectory(entry, undefined, wantForce))), left());
    if (!stillLoaded(generation)) return stalePass();
    // Concurrent, not one after the other: two rosters read end to end can
    // spend a whole panel call on their own.
    await settleWithin(Promise.all(Array.from(runtimes.values()).map((runtime) => refreshRuntime(runtime, reason, wantForce))), left());
    if (!stillLoaded(generation)) return stalePass();
    syncDeclaration();
    return await statusDocument({ allowNetwork: true, budgetMs: left() });
  };
  const entry = { promise: null, force: force === true };
  // A pass invoked directly (the panel's wait-for-refresh, a rescan, a manual
  // check-in run) leaves the deferred background timer armed, and that timer
  // fired a second full pass behind the one just run. Cancelled here, where the
  // direct pass starts, rather than inside the timer: the timer's whole job is
  // to be the deferred version of this call.
  if (refreshTimer !== null) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  entry.promise = (async () => {
    try {
      return await run();
    } finally {
      // The slot is released only once everything this pass started beside has
      // finished. Releasing it when this pass's own work ended is what let a
      // third caller start a pass while the background one was still running.
      if (previous !== null) await previous;
      if (refreshInflight === entry) refreshInflight = null;
      // A direct pass can receive a settings change after it read them too. The
      // follow-up runs once the slot is free, on the same terms as a background
      // one.
      if (refreshPending && !serviceStopped && stillLoaded(generation)) {
        refreshPending = false;
        scheduleRefresh("pending");
      }
    }
  })();
  refreshInflight = entry;
  return await entry.promise;
}

/**
 * The sign-ins found on this machine for the sources that are not pool
 * accounts, reduced to what the panel shows: a label, the region, and whether
 * the token is still fresh. No token material leaves this function.
 */
let traeAccountRows = [];
let qoderAccountRows = [];
let sourceAccountsReadSequence = 0;
let qoderProbeStart = 0;
const sourceRowReads = new WeakMap();
/** Disambiguated labels by `region + "\n" + user id`, so a gateway that only has
 *  a credential names the same row the panel does. Reset on every activation. */
let traeLabelOverrides = new Map();
const qoderProfileLabels = new Map();

/** Prefer Trae's email over generated usernames when naming an account. */
function traeBaseLabel(credential) {
  return credential.email || credential.accountName || credential.userId;
}

function traeAccountId(credential) {
  return sourceAccountId(traeRegionOfCredential(credential), traeAccountKey(credential));
}

function traeRowLabel(credential) {
  return traeLabelOverrides.get(traeAccountId(credential)) ?? traeBaseLabel(credential);
}

/**
 * The app one Trae sign-in came from.
 *
 * One account keeps a copy in every Trae app it was signed into (and one in the
 * CLI), and the scanner folds those copies into a single account. Naming the
 * copy that won is what makes that fold readable: without it the account just
 * looks like it lost a row.
 */
function traeAppLabelOf(credential) {
  if (credential.source === "cli") return "Trae CLI";
  return traeWindowsAppNames(credential.edition)[0];
}

/** The name one Qoder account is listed under before duplicates are resolved. */
function qoderBaseLabel(credential) {
  return (credential.name !== credential.userID ? credential.name : "") || credential.email
    || qoderProfileLabels.get(qoderAccountId(credential)) || credential.userID;
}

function qoderAccountId(credential, region = credential.region) {
  return sourceAccountId(region, credential.userID);
}

/**
 * How long the Trae and Qoder sign-in lists may take in total.
 *
 * Each account's probe is already bounded, but a machine with several sign-ins
 * to a source would add those bounds end to end, and the host allows a panel
 * call 30 s. Past this budget a row keeps the figures it already has. The
 * figure is deliberately a slice of a refresh pass rather than most of it: the
 * pass still has a roster read and a document to answer with.
 */
const SOURCE_ACCOUNTS_BUDGET_MS = 8000;

/**
 * How long one Trae or Qoder account's probe may take.
 *
 * Trae's probes read at once, so this bounds that whole list; Qoder paces its
 * reads, so the deadline above is what bounds that list instead.
 */
const SOURCE_PROBE_TIMEOUT_MS = 8000;

function traeCheckinEligible(credential) {
  return credential.source === "desktop" || credential.managed === true;
}

function traeCheckinReason(result) {
  return "code " + result.code + (result.message ? " " + safeMessage(result.message) : "");
}

/**
 * Read one Trae account's check-in state and quota for its card. Quota is the
 * verified pay endpoint (`web_user_ent_usage`, same surface dsh-connect-trae
 * ships); the check-in row is CN-only. A failed probe keeps the previous
 * row's figures — a flaky network is not "no quota".
 */
async function traeRowProbe(credential, previous, { active, fetchImpl }) {
  const checkinEligible = traeCheckinEligible(credential);
  const signal = AbortSignal.any([sourceAccess.signal, AbortSignal.timeout(SOURCE_PROBE_TIMEOUT_MS)]);
  try {
    const desktopCandidates = traeStorageCandidates().filter((entry) => entry.source === "desktop");
    let identityRead;
    const identity = () => identityRead ??= (credential.source === "desktop" ? pickTraeStorageIdentity : resolveTraeIdentity)(desktopCandidates, credential.edition);
    const client = new TraeSoloUpstreamClient({
      credential: async () => credential,
      fetchImpl,
      identity,
    });
    // The international region is subscription-based: it has no Work-credit
    // totals and no daily check-in, so its usage surface is the plan the pay
    // host reports. CN reads the check-in and the credit totals instead.
    if (traeRegionOfCredential(credential) !== "cn") {
      const pay = await client.fetchPayStatus(signal);
      return {
        checkin: undefined,
        usage: pay.plan === "" ? undefined : { plan: { name: pay.plan, inTrial: pay.inTrial } },
      };
    }
    const deviceId = checkinEligible && traePerAccountCheckinDevice()
      ? traeCheckinDeviceIdOf(await identity(), traeAccountId(credential)) : undefined;
    if (!active()) return previous;
    const [daily, quota] = await Promise.allSettled([
      checkinEligible
        ? client.fetchCheckinStatus(signal, deviceId).then((status) => ({ status, day: zonedDay() }))
        : undefined,
      client.fetchUsageSummary(signal),
    ]);
    const balance = quota.status === "fulfilled"
      ? { usage: { credits: traeSourceCredits(quota.value) } }
      : { usage: previous?.usage, usageError: true };
    if (daily.status === "rejected") return { ...balance, checkinError: safeMessage(daily.reason) };
    const { status, day } = daily.value ?? {};
    if (!status) return balance;
    if (status.code === TRAE_CHECKIN_DEVICE_CLAIMED) {
      return { ...balance, checkin: { active: true, todayCheckedIn: false, deviceCheckedIn: true, day } };
    }
    if (status.code !== 0) return { ...balance, checkinError: traeCheckinReason(status) };
    return {
      ...balance,
      checkin: {
        active: status.enable !== false,
        todayCheckedIn: status.checkedIn === true,
        deviceCheckedIn: status.didCheckedIn === true,
        day,
        credits: status.credits,
        // The member bonus is omitted because the status does not establish membership.
        amount: status.credits,
        unit: "credits",
      },
    };
  } catch {
    return { ...previous, usageError: true };
  }
}

/**
 * One Trae usage answer folded into the credit shape the panel renders, so a
 * source account and a pool account are drawn by the same code. Each pack
 * keeps its own expiry because that is the only place it exists: the daily
 * check-in reward lands as a pack of its own, so "when do the check-in credits
 * run out" is answered per row rather than per account.
 */
function traeSourceCredits(usage) {
  const packages = usage.packs.map((pack) => ({
    packageName: pack.name,
    remain: pack.remaining,
    size: pack.total,
    ...pack.expiresAtMs === undefined ? {} : { expiresAtMs: pack.expiresAtMs },
  }));
  return {
    total: usage.remainingAmount,
    packages,
  };
}

function qoderCreditUsage(packages) {
  // No quota is different from a reported pool with zero credits.
  if (packages.length === 0) return undefined;
  return { credits: { total: packages.reduce((sum, pack) => sum + pack.remain, 0), packages } };
}

function sourceUsageAt(source, usage, now) {
  const credits = usage?.credits;
  if (!credits) return usage;
  const packages = credits.packages.filter((pack) => pack.expiresAtMs === undefined || pack.expiresAtMs > now);
  if (packages.length === credits.packages.length) return usage;
  // Trae reports its account total independently of the visible packs.
  return source === "qoder" ? qoderCreditUsage(packages) : { credits: { ...credits, packages } };
}

/** Read one Qoder account's quota, reduced for the card. */
async function qoderRowProbe(credential, previous, { active, fetchImpl }) {
  const signal = AbortSignal.any([sourceAccess.signal, AbortSignal.timeout(SOURCE_PROBE_TIMEOUT_MS)]);
  try {
    const client = new QoderUpstreamClient({
      region: credential.region,
      credential: async () => qoderClientCredential(credential),
      fetchImpl,
    });
    const usage = await client.fetchUsage(signal);
    let profileLabel;
    if (!credential.name && !credential.email && !qoderProfileLabels.has(previous.id) && active()) {
      try {
        const profile = await client.fetchUserInfo(signal);
        profileLabel = profile.name || profile.email;
      } catch {}
    }
    const planExpiry = usage.expiresAtMs !== undefined
      ? { expiresAtMs: usage.expiresAtMs }
      : usage.neverExpires === true ? { neverExpires: true } : {};
    const packages = [
      ...usage.userQuota === undefined ? [] : [{
        nameKey: "credits.planQuota",
        remain: usage.userQuota.remaining,
        size: usage.userQuota.total,
        ...planExpiry,
      }],
      ...usage.addOnQuota === undefined ? [] : [{
        nameKey: "credits.addOnQuota",
        remain: usage.addOnQuota.remaining,
        size: usage.addOnQuota.total,
      }],
      ...usage.dedicatedPackages.map((pack) => ({
        packageName: pack.name,
        remain: pack.remaining,
        size: pack.total,
        ...pack.expiresAtMs === undefined ? {} : { expiresAtMs: pack.expiresAtMs },
      })),
    ];
    return { profileLabel, usage: qoderCreditUsage(packages) };
  } catch {
    return { usage: previous?.usage, usageError: true };
  }
}

/** The roster and composer share this row. Only its latest probe writes credits. */
async function refreshSourceRow(source, credential, row, current) {
  if (source === "trae") {
    row.loginSource = credential.source;
    row.app = traeAppLabelOf(credential);
  }
  const active = () => current() && sourceAccountProbeable(source, row.region, row.id, credential, Date.now());
  // Trae can await device identity and Qoder can retry a different usage endpoint.
  const fetchImpl = (url, init) => {
    if (!active()) throw new Error("Source account probe cancelled");
    return fetch(url, init);
  };
  const probeRow = source === "trae" ? traeRowProbe : qoderRowProbe;
  const read = probeRow(credential, row, { active, fetchImpl });
  sourceRowReads.set(row, read);
  const probe = await read;
  if (sourceRowReads.get(row) !== read) return;
  sourceRowReads.delete(row);
  if (!active()) return;
  row.usage = probe?.usage;
  row.usageError = probe?.usageError;
  row.checkin = probe?.checkin;
  if (source === "trae") row.checkinError = probe?.checkinError;
  if (source === "qoder" && probe?.profileLabel) {
    qoderProfileLabels.set(row.id, probe.profileLabel);
    row.label = probe.profileLabel;
  }
}

async function refreshSourceAccounts(generation = loadGeneration) {
  const sequence = ++sourceAccountsReadSequence;
  const signal = sourceAccess.signal;
  const current = () => stillLoaded(generation) && !signal.aborted && sequence === sourceAccountsReadSequence;
  // A region whose scan reported a failed read may still hold accounts it could
  // not open; keep that region's state until a complete scan says they are gone.
  const incomplete = new Set();
  try {
    const regions = activeTraeRegions();
    if (regions.length > 0) {
      const found = await discoverSourceCredentials("trae", regions);
      if (!current()) return;
      for (const failure of found.failures) incomplete.add(sourceRegionKey("trae", traeRegionOfCredential(failure)));
      const allLabels = uniqueSourceLabels(found.credentials, traeBaseLabel, (credential) => credential.userId);
      const overrides = new Map();
      // One index per pass: rescanning the previous list for every discovered
      // account made a refresh quadratic.
      const previousRows = new Map(traeAccountRows.map((row) => [row.id, row]));
      // These probes are independent, and none of them paces the upstream, so
      // they read at once rather than adding one bound per account: a machine
      // with several Trae sign-ins would otherwise spend the whole panel budget
      // here. `Promise.all` keeps the discovery order.
      const rows = await Promise.all(found.credentials.map(async (credential, index) => {
        const region = traeRegionOfCredential(credential);
        const id = traeAccountId(credential);
        const row = previousRows.get(id) || { id, region };
        const label = allLabels[index];
        overrides.set(id, label);
        row.label = label;
        Object.assign(row, {
          edition: credential.edition,
          managed: credential.managed === true,
          local: credential.local === true,
          refreshError: credential.refreshError,
          email: credential.email === label ? undefined : credential.email,
          expiresAt: credential.expiresAtMs,
        });
        // A parked or expired account keeps its display row, but its balance and
        // check-in state are not read: the pool never serves it.
        if (sourceAccountProbeable("trae", region, id, credential, Date.now())) {
          await refreshSourceRow("trae", credential, row, current);
        } else if (!traeCheckinEligible(credential)) {
          sourceRowReads.delete(row);
          delete row.checkin;
          delete row.checkinError;
        }
        return row;
      }));
      if (!current()) return;
      const now = Date.now();
      rows.forEach((row, index) => { row.expired = sourceCredentialExpired(found.credentials[index], now); });
      traeLabelOverrides = overrides;
      traeAccountRows = rows;
    } else {
      if (!current()) return;
      traeAccountRows = [];
    }
  } catch (error) {
    for (const region of activeTraeRegions()) incomplete.add(sourceRegionKey("trae", region));
    log("warn", "listing Trae sign-ins failed: " + safeMessage(error));
  }
  try {
    const regions = activeQoderRegions();
    if (regions.length > 0) {
      const found = await discoverSourceCredentials("qoder", regions);
      if (!current()) return;
      for (const failure of found.failures) incomplete.add(sourceRegionKey("qoder", failure.region));
      const allLabels = uniqueSourceLabels(found.credentials, qoderBaseLabel, (credential) => credential.userID);
      const previousRows = new Map(qoderAccountRows.map((row) => [row.id, row]));
      const rows = found.credentials.map((credential, index) => {
        const id = qoderAccountId(credential);
        const row = previousRows.get(id) || { id, region: credential.region };
        row.label = allLabels[index];
        row.managed = credential.managed === true;
        row.local = credential.local === true;
        row.refreshError = credential.refreshError;
        row.refreshErrorReason = credential.refreshErrorReason;
        row.email = credential.email;
        row.expiresAt = credential.expiresAtMs;
        return row;
      });
      // Pace Qoder reads and resume at the next eligible row when the budget runs out.
      const deadline = Date.now() + SOURCE_ACCOUNTS_BUDGET_MS;
      let remaining = rows.length;
      let needsDelay = false;
      while (remaining > 0) {
        if (!current()) return;
        if (Date.now() >= deadline) break;
        const index = qoderProbeStart % rows.length;
        const row = rows[index];
        const credential = found.credentials[index];
        const probeable = sourceAccountProbeable("qoder", row.region, row.id, credential, Date.now());
        if (probeable && needsDelay) {
          if (deadline - Date.now() <= QODER_PROBE_DELAY_MS) break;
          await delay(QODER_PROBE_DELAY_MS);
          needsDelay = false;
          continue; // Recheck this account after the wait.
        }
        qoderProbeStart = (index + 1) % rows.length;
        remaining -= 1;
        if (!probeable) continue;
        await refreshSourceRow("qoder", credential, row, current);
        needsDelay = true;
      }
      if (!current()) return;
      const labels = uniqueSourceLabels(found.credentials, qoderBaseLabel, (credential) => credential.userID);
      const now = Date.now();
      rows.forEach((row, index) => {
        row.label = labels[index];
        row.expired = sourceCredentialExpired(found.credentials[index], now);
      });
      qoderAccountRows = rows;
    } else {
      if (!current()) return;
      qoderAccountRows = [];
    }
  } catch (error) {
    for (const region of activeQoderRegions()) incomplete.add(sourceRegionKey("qoder", region));
    log("warn", "listing Qoder sign-ins failed: " + safeMessage(error));
  }
  if (!current()) return;
  pruneSourceState(incomplete);
  // Migrate exact legacy labels once; a now-ambiguous name cannot identify its old account.
  if (Object.values(settings.preferredSourceAccounts ?? {}).some((value) => typeof value === "string" && value !== "")) {
    await mutateSettings("preferredSourceAccounts", (stored) => {
      let next;
      for (const [source, rows] of [["trae", traeAccountRows], ["qoder", qoderAccountRows]]) {
        for (const row of rows) {
          const key = sourceRegionKey(source, row.region);
          if (typeof stored?.[key] === "string" && stored[key] === row.label) {
            next ??= { ...stored };
            next[key] = { id: row.id };
          }
        }
      }
      return next;
    });
  }
}

/** Release holds, pack expiries and rotation cursors for accounts that left a fully scanned roster. */
function pruneSourceState(incompleteRegions = new Set()) {
  const live = new Set();
  for (const row of traeAccountRows) live.add(accountStateKey("trae", row.region, row.id));
  for (const row of qoderAccountRows) live.add(accountStateKey("qoder", row.region, row.id));
  for (const row of doubaoWorkAccountState?.accounts || []) live.add(accountStateKey(DOUBAO_WORK_SOURCE, DOUBAO_WORK_REGION, row.id));
  const stale = (key) => {
    const split = key.indexOf("\n");
    if (split === -1) return false;
    return !incompleteRegions.has(key.slice(0, split)) && !live.has(key);
  };
  for (const key of [...sourceFailureHold.keys()]) {
    if (stale(key)) sourceFailureHold.delete(key);
  }
  for (const key of sourceCredentialTokens.keys()) {
    if (stale(key)) sourceCredentialTokens.delete(key);
  }
  for (const key of [...sourceCreditExpiry.keys()]) {
    if (stale(key)) sourceCreditExpiry.delete(key);
  }
  for (const key of [...sourceRotation.keys()]) {
    const split = key.indexOf("\n");
    if (split === -1) continue;
    const regionKey = key.slice(0, split);
    if (incompleteRegions.has(regionKey)) continue;
    let ids;
    try { ids = JSON.parse(key.slice(split + 1)); } catch { ids = undefined; }
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !live.has(regionKey + "\n" + id))) {
      sourceRotation.delete(key);
    }
  }
}

/**
 * Drop the Trae and Qoder credential-discovery caches.
 *
 * Discovery is cached for a short while, so a source switched on - or a
 * deliberate rescan - would otherwise be answered from a read taken while it was
 * off.
 */
function resetDiscoveryCaches() {
  sourceCredentialTokens.clear();
  sourceCredentialReads.clear();
  sourceAccess.abort();
  sourceAccess = new AbortController();
  resetQoderCredentialCache();
  resetTraeCredentialCache();
}

/** Push the settings that affect discovery, cooldown and the picker. */
function applySettingsToCore() {
  const authFile = typeof settings.authFile === "string" ? settings.authFile.trim() : "";
  const emptied = core.pool.applyConfig({
    regions: activeRegions(),
    authDirs: authFile === "" ? candidateAuthDirs() : [path.dirname(authFile)],
    cooldownMs: cooldownMs(),
    distribution: distributionSetting(),
    disabledAccountIds: disabledAccountIds(),
    creditReserves: creditReserves(),
  });
  core.pool.applyRemoved(removedAccounts().map((entry) => entry.id));
  for (const region of REGIONS) {
    core.pool.prefer(preferredAccountId(region), region);
    applyEffectiveSelection(region);
  }
  // A repointed auth file empties the pool, and nothing downstream reads the
  // disk on its own: without this both WorkBuddy provider rows dropped out of
  // the picker and the panel reported "no sign-in found" until a chat request
  // happened to scan, or the user pressed "Detect accounts again".
  if (emptied) poolNeedsScan = true;
  // A source switched off keeps no runtime, no accounts and no probes: the next
  // scan rebuilds from disk when it is switched back on.
  reconcileRuntimes();
  // The daily check-in timer follows the switch, so a settings change takes
  // effect without a reload.
  applyAutoCheckin();
}

/**
 * Retire runtimes whose source is switched off.
 *
 * Called on every settings application, so toggling the source needs no reload:
 * the gateway stops, its accounts leave the pool, and its probes are dropped.
 */
function reconcileRuntimes() {
  const active = new Set(activeRegions());
  for (const [region, runtime] of runtimes) {
    if (!active.has(region)) {
      // The close is recorded rather than awaited: this runs synchronously from
      // settings application, and `startRuntimes` drains the list before it
      // binds, which is where the port the close is releasing gets reused.
      trackRuntimeStop(runtime);
      runtimes.delete(region);
    }
  }
  if (active.size === 0 && core.pool) {
    core.pool.clear();
    probeCache.clear();
    // `pool.list()` does not read the disk, and nothing on the way back does
    // either - so without this the re-enabled gateways come up signed out and
    // the panel shows an empty strip until the user rescans by hand.
    poolNeedsScan = true;
  }
}

/**
 * True while the pool is empty because its last active region was switched off.
 *
 * A local directory read one pass later is what turns the pool back on; the flag
 * keeps that read to the passes that actually follow a switch-off, rather than
 * re-reading the disk on every pass for a machine with no sign-in at all.
 */
let poolNeedsScan = false;

// ------------------------------------------------------------------- status

/**
 * The errno code of a failure, and nothing else. An fs error quotes the
 * absolute path it hit, which is the install path when the write target is
 * this plugin's own manifest; the code is the part a report can act on.
 */
function errorCodeOf(error) {
  const code = error && typeof error === "object" ? error.code : undefined;
  return typeof code === "string" && code !== "" ? code : "unknown";
}

/**
 * Margin for the whole per-account probe batch inside one panel call.
 *
 * The host allows a panel call 30 s and a refresh pass spends part of that on
 * the roster, so the probes get the rest rather than all of it.
 */
const PROBE_BATCH_BUDGET_MS = 20000;

/** Fold one probe's answer into the row it was read for. */
function applyProbe(row, probe) {
  if (probe.pending === true) {
    row.probePending = true;
    return;
  }
  if (probe.credits !== undefined) row.credits = probe.credits;
  if (probe.creditsError !== undefined) row.creditsError = probe.creditsError;
  if (probe.checkin !== undefined) row.checkin = probe.checkin;
  if (probe.checkinError !== undefined) row.checkinError = probe.checkinError;
}

/**
 * One account's credits and check-in, served from cache while it is fresh.
 *
 * `allowNetwork: false` never waits on the upstream: a cold entry reports
 * `pending` so the panel can say it is still reading, and the caller refreshes
 * behind the first paint.
 */
async function accountProbe(account, allowNetwork, checkinOnly = false, options = {}) {
  if (allowNetwork !== true) return accountProbeRead(account, allowNetwork, checkinOnly, options);
  const key = loadGeneration + ":" + account.id + ":" + (checkinOnly ? "checkin" : "full");
  const pending = accountProbeInflight.get(key);
  if (pending !== undefined) return pending;
  const read = accountProbeRead(account, allowNetwork, checkinOnly, options);
  accountProbeInflight.set(key, read);
  try {
    return await read;
  } finally {
    if (accountProbeInflight.get(key) === read) accountProbeInflight.delete(key);
  }
}

async function accountProbeRead(account, allowNetwork, checkinOnly = false, { force = false } = {}) {
  const generation = loadGeneration;
  const region = regionOf(account.credential.domain);
  const day = region === "cn" ? zonedDay() : undefined;
  checkinOnly = checkinOnly && region === "cn";
  let cached = probeCache.get(account.id);
  if (cached !== undefined && cached.region !== region) {
    probeCache.delete(account.id);
    cached = undefined;
  }
  if (cached !== undefined && day !== undefined && cached.checkinDay !== day) {
    delete cached.value.checkin;
    delete cached.value.checkinError;
  }
  if (allowNetwork !== true) {
    return cached === undefined ? { pending: true } : cached.value;
  }
  // A check-in-only read (a cooling account that is not held for a spent
  // balance) writes a value without credits.
  // Treating that entry as fresh for the full read that follows kept the balance
  // blank until the next TTL, and `probesStale` stopped asking for it.
  const spentHold = core.pool.spentHold(account.id);
  const cachedFresh = cached !== undefined && cached.spentHold === spentHold
    && (day === undefined || cached.checkinDay === day)
    && Date.now() - cached.atMs < (cached.value.creditsError !== undefined ? PROBE_RETRY_MS : PROBE_TTL_MS);
  const cachedHasCredits = cached !== undefined
    && (cached.value.credits !== undefined || cached.value.creditsError !== undefined);
  if (!force && cachedFresh && (checkinOnly
    || (cached.checkinOnly !== true && cachedHasCredits))) return cached.value;
  // A sign-in the upstream refused is held, and the row carries the hold: no
  // read is spent on it, so the panel stops paying two upstream calls every
  // couple of minutes for an answer the account cannot give. The first refusal
  // itself is what placed the hold, through `readAfterRefresh` below.
  //
  // The answer is deliberately not cached. A hold is released by a new sign-in
  // or a refresh that works, and a cached empty row would keep showing a
  // recovered account as blank for as long as the probe entry lives.
  if (signInRefused(account)) return {};
  // A cold read needs an identity too, so deleting it after a claim invalidates the pending answer.
  if (cached === undefined) {
    cached = { region, atMs: 0, value: { pending: true } };
    probeCache.set(account.id, cached);
  }
  const reads = cached.reads ??= { next: 0, balance: 0, checkin: 0 };
  const balanceRead = checkinOnly ? reads.balance : ++reads.next;
  const value = {};
  // A cooling account may not spend a turn, but its check-in state is exactly
  // what the user opens the panel to see, and the daily reward is claimable
  // while it cools. The balance read is the one worth skipping: it costs an
  // upstream call and the account cannot serve a request anyway.
  if (!checkinOnly) {
    try {
      const credits = await core.pool.readAfterRefresh(account.id, (credential) =>
        core.client.fetchCredits(credential));
      value.credits = {
        ...credits.total === undefined ? {} : { total: credits.total },
        packages: (credits.packages || []).map((pack) => ({
          packageName: pack.packageName,
          ...pack.remain === undefined ? {} : { remain: pack.remain },
          ...pack.size === undefined ? {} : { size: pack.size },
          ...pack.monthly === undefined ? {} : { monthly: pack.monthly },
          ...pack.refreshAtMs === undefined ? {} : { refreshAtMs: pack.refreshAtMs },
          ...pack.expiresAtMs === undefined ? {} : { expiresAtMs: pack.expiresAtMs },
        })),
        ...credits.expiringSoon === undefined ? {} : { expiringSoon: credits.expiringSoon },
        ...credits.nearestExpiryMs === undefined ? {} : { nearestExpiryMs: credits.nearestExpiryMs },
      };
    } catch (error) {
      value.creditsError = safeMessage(error);
    }
    if (generation !== loadGeneration || !workbuddyAccountEnabled(account)) return { pending: true };
  }
  let checkinRead = reads.checkin;
  if (region === "cn") {
    checkinRead = ++reads.next;
    try {
      const checkin = await core.pool.readAfterRefresh(account.id, (credential) =>
        core.client.fetchCheckinStatus(credential));
      value.checkin = {
        active: checkin.active,
        todayCheckedIn: checkin.todayCheckedIn,
        streakDays: checkin.streakDays,
        dailyCredit: checkin.dailyCredit,
        todayCredit: checkin.todayCredit,
        isStreakDay: checkin.isStreakDay,
        nextStreakDay: checkin.nextStreakDay,
        streakBonusCredit: checkin.streakBonusCredit,
      };
    } catch (error) {
      value.checkinError = safeMessage(error);
    }
  }
  if (generation !== loadGeneration) return { pending: true };
  const latest = probeCache.get(account.id);
  if (latest !== cached) return latest?.value ?? { pending: true };
  // The account may have run out of credits while the balance or check-in was in flight.
  const balanceUpdated = !checkinOnly && balanceRead > reads.balance && spentHold === core.pool.spentHold(account.id);
  const checkinUpdated = checkinRead > reads.checkin;
  if (!balanceUpdated && !checkinUpdated) return cached.value;
  const stored = { ...cached.value };
  if (balanceUpdated) {
    delete stored.creditsError;
    if (value.credits !== undefined) {
      stored.credits = value.credits;
      if (typeof value.credits.total === "number") {
        core.pool.setCreditBalance(account.id, value.credits.total, value.credits.nearestExpiryMs);
      }
    } else {
      // Keep the last known balance alongside the refresh error.
      stored.creditsError = value.creditsError;
    }
    reads.balance = balanceRead;
    cached.spentHold = core.pool.spentHold(account.id);
    cached.checkinOnly = false;
  }
  if (checkinUpdated) {
    delete stored.checkin;
    delete stored.checkinError;
    if (value.checkin !== undefined) stored.checkin = value.checkin;
    else stored.checkinError = value.checkinError;
    reads.checkin = checkinRead;
    cached.checkinDay = day;
    if (checkinOnly && balanceRead === reads.balance) cached.checkinOnly = true;
  }
  delete stored.pending;
  cached.atMs = Date.now();
  cached.value = stored;
  // An account that left the pool (sign-in removed, region switched off) keeps
  // its entry otherwise: the map only ever grew, and every stale check walked
  // the dead entries with the live ones.
  if (probeCache.size > core.pool.list().length) {
    const live = new Set(core.pool.list().map((item) => item.id));
    for (const id of Array.from(probeCache.keys())) {
      if (!live.has(id)) probeCache.delete(id);
    }
  }
  return stored;
}

/**
 * Per-gateway roster warnings, for gateways that have one right now.
 *
 * Empty spread when nothing is wrong, so a healthy panel carries no
 * `warnings` key at all rather than an empty object to check.
 */
function catalogWarnings() {
  const warnings = {};
  for (const region of activeRegions()) {
    const runtime = runtimes.get(region);
    // A gateway that could not sign in at all reads as an empty tab with no
    // explanation; a roster that could not be re-read still serves a stale list.
    // Both are per-gateway facts the panel has no other way to learn.
    const message = runtime?.lastError || runtime?.lastWarning;
    if (typeof message === "string" && message !== "") warnings[region] = message;
  }
  return Object.keys(warnings).length === 0 ? {} : { warnings };
}

/**
 * Whether this account's sign-in is one the upstream has refused.
 *
 * The hold is the pool's own record that a refresh could not save the sign-in,
 * so every pass that walks the pool asks before it spends a call: a held
 * account cannot answer, and the panel row already says why.
 */
function signInRefused(account) {
  return core.pool.activeHold(account.id)?.reason === "session";
}

/**
 * The row fields that describe a hold the pool itself decided, if one is in
 * force for this account right now.
 *
 * Empty spread when the account is simply cooling on an upstream window: that
 * state already reads as one on the row, and its remedy is to wait. The reason
 * travels with it because a refused sign-in, a spent balance and a vendor
 * restriction need three different remedies, and the row prints the reason
 * rather than "rate-limited" for all three.
 */
function activeHoldOf(accountId, now) {
  const hold = core.pool.activeHold(accountId);
  if (hold === null || hold.untilMs <= now) return {};
  return { hold: hold.reason };
}

async function statusDocument(options) {
  // `allowNetwork: false` answers from the caches only, so a panel open paints
  // immediately; the caller schedules the real refresh behind it.
  const allowNetwork = options?.allowNetwork === true;
  // A caller inside a bounded pass hands over what is left of its deadline, so
  // the probe batch cannot outlast the pass that asked for it.
  const probeBudget = typeof options?.budgetMs === "number"
    ? Math.min(PROBE_BATCH_BUDGET_MS, Math.max(0, options.budgetMs))
    : PROBE_BATCH_BUDGET_MS;
  const now = Date.now();
  const accounts = [];
  const models = [];
  const selectionByRegion = {};
  const revisions = selectionRevisions(settings.modelSelection);
  const preferredAccountIds = {};
  /** region -> the account `pool.acquire` would pick next, for the "next up" row. */
  const runtimeNextUpId = new Map();
  /** Gateways whose stored selection names models the roster no longer has. */
  const staleSelectionRegions = [];
  /** Row -> the credits/check-in read that row is still waiting on. */
  const pendingProbes = [];

  for (const region of activeRegions()) {
    // Report the selection actually in force, not the raw stored one: if the
    // stored ids no longer exist upstream, the panel would otherwise open with
    // every model shown as disabled while the plugin is really serving all of
    // them. A 1.2.3 key is translated here for the same reason: the pool serves
    // its current id, so that is the row the document has to mark.
    preferredAccountIds[region] = core.pool.resolvedPreferredId(region) || "";
    const catalog = runtimes.get(region)?.catalog;
    if (selectionStale(region, catalog)) staleSelectionRegions.push(region);
    selectionByRegion[region] = effectiveSelectionFor(region, catalog);
    // Without a target model, only account-wide cooldowns can be previewed.
    // The pool's own eligibility, not a second filter here: it already drops
    // removed, switched-off and reserve-holding accounts, and a copy of that
    // rule in this file once marked a switched-off account as next up.
    const available = core.pool.available(now, undefined, region);
    const nextUp = core.pool.preview(available, region);
    runtimeNextUpId.set(region, nextUp === undefined ? undefined : nextUp.id);

    for (const account of core.pool.list(region)) {
      const cooling = account.cooldownUntilMs > now;
      const creditReserve = core.pool.creditReserve(account);
      const modelCooldowns = Object.entries(account.modelCooldowns)
        .filter(([, until]) => until > now)
        .sort((a, b) => a[1] - b[1])
        .map(([modelId, until]) => ({ modelId, until: new Date(until).toISOString() }));
      const row = {
        id: account.id,
        label: account.label,
        region,
        ...account.credential.expiresAtMs === 0
          ? {}
          : { expiresAt: new Date(account.credential.expiresAtMs).toISOString() },
        cooling,
        ...cooling ? { cooldownUntil: new Date(account.cooldownUntilMs).toISOString() } : {},
        ...modelCooldowns.length === 0 ? {} : { modelCooldowns },
        rateLimitHits: account.rateLimitHits,
        // The pool's own hold, when one is in force. A `session` hold is the one
        // the user has to act on - the sign-in was refused and only a new one
        // releases it - so the row says so instead of showing the raw upstream
        // sentence on every poll. `spent` needs no field of its own: the row
        // already reads as cooling, and a balance read releases it.
        ...activeHoldOf(account.id, now),
        active: runtimeNextUpId.get(region) === account.id,
        preferred: preferredAccountIds[region] === account.id,
        disabled: core.pool.isDisabled(account),
        // Kept only in the pool's archive: its sign-in was overwritten when the
        // app switched accounts, so the row stays visible but is never picked.
        ...account.archived === true ? { archived: true } : {},
        // A sign-in this plugin wrote, so the row may offer to delete the file.
        // A desktop app's own sign-in is never offered that: deleting it would
        // sign the user out of the app.
        ...core.pool.ownsSignIn(account) ? { own: true } : {},
        // The floor in force, including one stored under the 1.2.3 key.
        ...creditReserve === undefined ? {} : { creditReserve },
      };
      // Credits and check-in are read behind the row, not inside it: the batch
      // runs after every row is built, so one account's read cannot hold up the
      // next one's (see below).
      // A switched-off account is never picked, so probing it spent two upstream
      // calls a minute on a row that only exists so the user can switch it back
      // on; and because a stale probe kept `probesStale` true, it held the
      // panel's polling open with it.
      //
      // A cooling account is read for its check-in only. Skipping it entirely
      // left the row with no check-in state, and the panel renders that as "this
      // account has no check-in programme" with no claim button, over an account
      // whose daily reward is still unclaimed and still claimable.
      if (!row.disabled) {
        // A spent account keeps a full read even while cooling: that read is
        // what notices a top-up and releases the hold.
        const checkinOnly = cooling && core.pool.activeHold(account.id)?.reason !== "spent";
        pendingProbes.push(accountProbe(account, allowNetwork, checkinOnly).then((probe) => {
          applyProbe(row, probe);
        }));
      }
      accounts.push(row);
    }

    if (catalog) {
      const selection = selectionByRegion[region];
      const enabled = selection.enabledModelIds;
      const overrides = selection.overrides || {};
      for (const model of catalog.current()) {
        const override = overrides[model.id];
        const effective = applyOverride(model, override, catalog.hasLiveRoster());
        const levels = thinkingLevelsFor(effective);
        models.push({
          id: model.id,
          // The catalog name and the user's alias travel separately: the editor
          // shows the alias in its own field and the catalog name as that
          // field's placeholder, so an empty alias must not read as a rename.
          name: model.name,
          ...effective.alias === undefined ? {} : { alias: effective.alias },
          region,
          ...model.multiplier === undefined ? {} : { multiplier: model.multiplier },
          supportsImages: effective.supportsImages,
          contextWindow: effective.contextWindow,
          maxOutputTokens: effective.maxOutputTokens,
          // The catalog's own numbers, so the editor can offer a reset and mark
          // a field the user has changed.
          nativeContextWindow: model.contextWindow,
          nativeMaxOutputTokens: model.maxOutputTokens,
          nativeSupportsImages: model.supportsImages,
          nativeThinkingLevels: model.supportedEfforts === undefined || model.supportedEfforts.length === 0
            ? []
            : thinkingLevelsFor(model),
          thinkingLevels: levels,
          ...effective.defaultThinkingLevel === undefined
            ? {}
            : { defaultThinkingLevel: effective.defaultThinkingLevel },
          advanced: hasOverride(override),
          enabled: enabled === undefined || enabled.includes(model.id),
        });
      }
    }
  }

  // Credits and check-in are auxiliary: a failing query degrades to an error
  // field instead of failing the whole document, and a cold cache on the fast
  // path renders as "still reading" rather than a stall.
  //
  // Two things make this safe inside a panel call. The reads run at once, so a
  // machine with several accounts pays the slowest one and not their sum. And
  // they are bounded: the host allows a panel call 30 s, and one account's two
  // reads each have their own bound, so the batch is capped too. A read that
  // outlives the cap still lands in the cache, which is what lets the panel
  // come back with the numbers on its next pass instead of losing them.
  if (pendingProbes.length > 0) {
    await settleWithin(Promise.all(pendingProbes).catch(() => {}), probeBudget);
    // A full read can release a spent hold (the balance is back), and the row
    // was built before the read. Rewrite the hold fields from the live accounts
    // so the document that carries the released balance does not still say the
    // account is cooling.
    const liveAccounts = new Map(core.pool.list().map((account) => [account.id, account]));
    const heldNow = Date.now();
    // The "next up" row was chosen before the reads as well; a released hold can
    // make a different account the one the next request will use.
    const nextUpNow = new Map();
    for (const region of activeRegions()) {
      const available = core.pool.available(heldNow, undefined, region);
      const nextUp = core.pool.preview(available, region);
      nextUpNow.set(region, nextUp === undefined ? undefined : nextUp.id);
    }
    for (const row of accounts) {
      const account = liveAccounts.get(row.id);
      if (account === undefined) continue;
      const cooling = account.cooldownUntilMs > heldNow;
      row.cooling = cooling;
      if (cooling) row.cooldownUntil = new Date(account.cooldownUntilMs).toISOString();
      else delete row.cooldownUntil;
      const hold = core.pool.activeHold(account.id);
      if (hold === null || hold.untilMs <= heldNow) delete row.hold;
      else row.hold = hold.reason;
      row.active = nextUpNow.get(row.region) === row.id;
    }
  }

  invalidateStaleSourceCheckins();
  // Both sources report on the same shape: their own region pair, accounts,
  // account pick and published roster. The panel reads either row the same way.
  const accountRowsBySource = { trae: traeAccountRows, qoder: qoderAccountRows };
  const sourceDocument = (source) => {
    const spec = SOURCE_SPECS[source];
    const now = Date.now();
    const accounts = accountRowsBySource[source].flatMap((row) => {
      const state = sourceAccountState(source, row.region, row.id);
      if (state === "removed") return [];
      const usage = sourceUsageAt(source, row.usage, now);
      return [{ ...row, usage, disabled: state === "disabled", active: row.active === true && state === "" }];
    });
    return {
      regions: spec.activeRegions(),
      distribution: sourceDistribution(source),
      accounts,
      removedAccounts: removedSourceAccounts(source),
      preferred: sourcePreferredMap(source),
      gateways: Array.from(spec.gateways.values(), (entry) => {
        const key = source + ":" + entry.region;
        const published = sourcePublishedModels(key, entry.gateway.models(), spec.nativeOf);
        return {
          region: entry.region,
          port: entry.gateway.port(),
          selectionRevision: selectionRevisionFor(key),
          models: enabledSourceModels(published).length,
          portFallback: entry.portFallback,
          preferredPort: entry.preferredPort,
          lastError: entry.lastError,
          ...published,
        };
      }),
    };
  };

  // Only active gateways are offered: a source switched off removes its tabs
  // instead of showing an empty tab that can never fill.
  return {
    regions: activeRegions(),
    sources: { workbuddy: sourceEnabled("workbuddy"), trae: sourceEnabled("trae"), qoder: sourceEnabled("qoder"), doubao: sourceEnabled("doubao") },
    doubaoWork: doubaoWorkPanelState(),
    // Which regions the user parked, so the panel can still show them (and let
    // them be switched back on) after they leave `regions` above.
    disabledRegions: disabledRegionKeys(),
    // Each source reports beside the WorkBuddy tabs: its own regions, accounts
    // and published roster, never an empty tab that can never fill.
    trae: sourceDocument("trae"),
    qoder: sourceDocument("qoder"),
    enabled: settings.enabled !== false,
    // Declared but not yet registered by the host: the panel says how to make
    // the model groups appear instead of letting them be silently missing.
    unpublishedDeclarations: unpublishedDeclarations(),
    // The panel marks the ticks this run cannot publish, so it reads the same
    // ceiling the declaration applies instead of remembering a number of its own.
    modelCap: MAX_MODELS,
    distribution: distributionSetting(),
    showComposerPoints: settings.showComposerPoints === true,
    autoCheckin: {
      enabled: autoCheckinEnabled(),
      hours: checkinHours(),
      perAccountDevice: traePerAccountCheckinDevice(),
      ...autoCheckinLast === null ? {} : { last: autoCheckinLast },
    },
    // The growth card. The scheduled pass records its growth half inside
    // `autoCheckin.last`, so a standalone run is the only thing this adds; the
    // panel prefers it and falls back to that half, which is why both carry the
    // same shape.
    growth: {
      // A check-in pass runs the growth half itself, so from this card's point of
      // view the accounts are busy either way: entering the tab must not fire a
      // second read at the same accounts while that pass is in flight.
      running: growthPassRunning || checkinPassRunning,
      ...growthLast === null ? {} : { last: growthLast },
      // An empty cache and an invalidated read can both be null.
      readEpoch: growthReadEpoch,
      read: growthRead,
    },
    // The last by-hand keep-alive pass. There is no schedule behind it, so
    // this is the only record of when the accounts were last refreshed and
    // what that cost.
    keepAlive: keepAliveLast === null ? null : { ...keepAliveLast },
    preferredAccountIds,
    removedAccounts: removedAccounts().map((entry) => ({
      id: entry.id,
      label: typeof entry.label === "string" && entry.label !== "" ? entry.label : entry.id,
      region: entry.region,
    })),
    declaration: runtimeState.write,
    addressDrift: addressDrift(),
    shims: { cn: shimInfo("cn"), global: shimInfo("global") },
    // A gateway whose roster could not be re-read keeps serving the previous
    // list on purpose, but that list is then as old as the last success. Saying
    // so is what keeps the panel from presenting it as current.
    ...catalogWarnings(),
    accounts,
    models,
    selectionByRegion,
    selectionRevisions: revisions,
    staleSelectionRegions,
  };
}


/** The loopback origin of one gateway, or a not-running marker. */
function shimInfo(region) {
  const runtime = runtimes.get(region);
  try {
    if (!runtime || !runtime.shim) return { running: false };
    const port = runtime.shim.port();
    if (port === 0) return { running: false };
    return { running: true, baseUrl: runtime.shim.baseUrl() + "/v1" };
  } catch {
    return { running: false };
  }
}

/**
 * This plugin's own manifest, parsed once.
 *
 * Every read of `contributes.providers` used to hit the disk: one panel call
 * walked the same file up to six times, on a file this plugin had itself just
 * rewritten, so a read could also land between the `.tmp` write and the rename.
 * This plugin is the only writer, so the parsed copy is kept and dropped only
 * when a write changes it or a read fails.
 */
let manifestCache;
function readManifest() {
  if (manifestCache !== undefined) return manifestCache;
  try {
    manifestCache = JSON.parse(fs.readFileSync(path.join(packageRoot, "manifest.json"), "utf8"));
  } catch {
    // Not cached: a read that failed must be retried, not remembered.
    return undefined;
  }
  return manifestCache;
}

/**
 * The declared window the HOST is holding, per provider and model.
 *
 * The host reads `manifest.json` before this process starts and keeps that copy
 * until its next launch, so the figure it sized a context budget with is the one
 * that was on disk at load - not the one this process has written since. Max mode
 * is gated on this map rather than on the live directory: opening it because the
 * directory grew billed the larger tier for room the host never used, and keeping
 * it shut because a directory function happened to fail sent a prompt sized for a
 * window the upstream then refused.
 *
 * Captured once, at load, and never refreshed by our own writes: refreshing it
 * from `writeDeclaration` would only describe what the host will read next time,
 * which is the thing this map exists to tell apart.
 */
let hostPublishedWindows = null;

function captureHostWindows() {
  // The copy the HOST loaded, not the one on disk. The host reads the manifest
  // before this process starts and writes nothing back, while this process
  // rewrites it at the end of `onLoad` - so the file can already be one generation
  // ahead of what any request is actually being sized against. `getManifest()` is
  // the same accessor the declaration report uses.
  let manifest;
  try {
    manifest = pi.plugin.getManifest();
  } catch {
    manifest = undefined;
  }
  const providers = (manifest?.contributes?.providers) || manifestProviders();
  const map = new Map();
  for (const provider of providers) {
    if (provider === null || typeof provider !== "object" || typeof provider.id !== "string") continue;
    const models = new Map();
    for (const model of Array.isArray(provider.models) ? provider.models : []) {
      if (model === null || typeof model !== "object" || typeof model.id !== "string") continue;
      const window = positiveInteger(model.contextWindow, 0);
      if (window > 0) models.set(model.id, window);
    }
    map.set(provider.id, models);
  }
  hostPublishedWindows = map;
}

/** The window the host holds for one model, or undefined when it holds none. */
function hostWindowOf(providerId, modelId) {
  if (hostPublishedWindows === null) return undefined;
  return hostPublishedWindows.get(providerId)?.get(modelId);
}

function manifestProviders() {
  const manifest = readManifest();
  return (manifest?.contributes?.providers) || [];
}

function declaredProvider(region) {
  return manifestProviders().find((provider) => provider.id === PROVIDER_ID_BY_REGION[region]);
}

/** The published base URL of one Trae/Qoder gateway, by that source's id map. */
function declaredSourceBaseUrl(region, idByRegion) {
  const provider = manifestProviders().find((row) => row.id === idByRegion[region]);
  const baseUrl = provider?.baseUrl;
  return typeof baseUrl === "string" ? baseUrl : undefined;
}

/** Declared groups that are absent from the host's ready-model list. */
function unpublishedDeclarations() {
  const declared = manifestProviders();
  if (declared.length > 0 && !externalModels.known) return null;
  return declared
    .filter((provider) => !externalModels.providerIds.has(provider.id)
      && !externalModels.providerIds.has("plugin:" + PLUGIN_ID + ":" + provider.id))
    .map((provider) => provider.id);
}

function declaredBaseUrl(region) {
  const baseUrl = declaredProvider(region)?.baseUrl;
  return typeof baseUrl === "string" ? baseUrl : undefined;
}

/**
 * The base URL the host's own copy of the manifest declares for one region.
 *
 * The host builds its provider rows from the manifest it read at startup or at
 * the last enable, so that copy - not this plugin's - is what decides where
 * requests are sent. This plugin drops the row of a gateway that is down; the
 * host keeps serving the address it already has, which is exactly the state the
 * address-drift row exists to name.
 */
function hostDeclaredProviderBaseUrl(id) {
  try {
    const rows = (pi.plugin.getManifest()?.contributes?.providers) || [];
    const row = rows.find((provider) => provider?.id === id);
    return typeof row?.baseUrl === "string" ? row.baseUrl : undefined;
  } catch {
    return undefined;
  }
}

function hostDeclaredBaseUrl(region) {
  return hostDeclaredProviderBaseUrl(PROVIDER_ID_BY_REGION[region]);
}

function hostDeclaredSourceBaseUrl(region, idByRegion) {
  return hostDeclaredProviderBaseUrl(idByRegion[region]);
}

/**
 * Two published addresses, compared as origins.
 *
 * The manifest always publishes the `/v1` form, but what a gateway hands back
 * does not: the WorkBuddy shim's baseUrl() is stored with `/v1` appended, while
 * the Trae and Qoder gateways' baseUrl() is the bare origin main.js keeps for
 * its own `/v1/models` warm-up calls. Comparing those shapes verbatim reports
 * drift for a session that bound the right port on every row, which is how the
 * panel could tell the user to restart the app for hours with nothing to fix.
 * Only the suffix differs, so only the suffix is ignored here.
 */
function samePublishedAddress(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const origin = (value) => value.replace(/\/+$/, "").replace(/\/v1$/, "");
  return origin(a) === origin(b);
}

/**
 * True when the address the manifest publishes is not the address this run
 * bound.
 *
 * That state is exactly `net::ERR_CONNECTION_REFUSED`: the host caches the
 * published address per provider row and only re-reads the manifest on
 * startup, on enable/disable, or on an uninstall. Detecting it
 * lets the panel name the fix - restarting PI-Desktop - instead of leaving the
 * user with a silent connection failure.
 *
 * A gateway whose start failed counts as drift too, and for the same reason: it
 * has no shim at all, so the address the host cached is refused. Skipping it -
 * which is what the `bound === undefined` case did - reported a healthy panel
 * over a session whose every request failed.
 *
 * Trae and Qoder are read the same way as WorkBuddy. They reserve a preferred
 * port on the same terms, so they drift the same way; leaving them out reported
 * every provider row as healthy while all of them refused connections.
 */
function addressDrift() {
  for (const region of activeRegions()) {
    const published = declaredBaseUrl(region);
    const hostPublished = hostDeclaredBaseUrl(region);
    const bound = shimInfo(region).baseUrl;
    if (bound === undefined) {
      // Reported only once a row for it exists somewhere: a fresh install whose
      // very first start failed has nothing cached to drift from yet.
      if (gatewayStartFailures.has(region)
        && (published !== undefined || hostPublished !== undefined)) return true;
      continue;
    }
    // The host routes from its own copy, not this plugin's. A row rewritten
    // after an account appeared can match the bound port here while the host
    // still serves the address it read at enable time.
    if (published !== undefined && published !== bound) return true;
    if (hostPublished !== undefined && hostPublished !== bound) return true;
  }
  for (const [source, gateways, idByRegion] of [
    ["trae", traeGateways, TRAE_PROVIDER_ID_BY_REGION],
    ["qoder", qoderGateways, QODER_PROVIDER_ID_BY_REGION],
  ]) {
    // A region whose start failed has no entry to compare, so it gets the same
    // treatment WorkBuddy already gets above: drift, but only once a row for it
    // was ever published.
    for (const region of SOURCE_SPECS[source].activeRegions()) {
      if (!sourceStartFailures.has(sourceKey(source, region))) continue;
      // The plugin drops the row of a gateway that is down; the host keeps its
      // cached copy. A failed first start still has nothing to drift from.
      if (declaredSourceBaseUrl(region, idByRegion) !== undefined
        || hostDeclaredSourceBaseUrl(region, idByRegion) !== undefined) return true;
    }
    for (const entry of Array.from(gateways.values())) {
      const published = declaredSourceBaseUrl(entry.region, idByRegion);
      const hostPublished = hostDeclaredSourceBaseUrl(entry.region, idByRegion);
      if (published !== undefined && !samePublishedAddress(published, entry.baseUrl)) return true;
      if (hostPublished !== undefined && !samePublishedAddress(hostPublished, entry.baseUrl)) return true;
    }
  }
  return false;
}


/**
 * Discovery detail shared by Trae and Qoder.
 *
 * Counts and served-model figures only: the report is copyable out of the panel,
 * so no token material or filesystem path reaches it.
 */
async function sourceDoctorDetail(spec) {
  const regions = spec.activeRegions();
  if (regions.length === 0) return { ok: true, detail: "disabled in plugin settings" };
  try {
    const found = await discoverSourceCredentials(spec.source, regions);
    const failures = found.failures.length > 0 ? `; ${found.failures.length} ${spec.unreadable}` : "";
    if (found.credentials.length === 0) {
      const apps = spec.source === "trae"
        ? regions.map((region) => region === "cn" ? "Trae CN or TRAE SOLO CN" : "Trae (international desktop)").join(" or ")
        : spec.label;
      return { ok: false, detail: `enabled; no ${spec.label} sign-in found (sign in to ${apps}, then run the check again)${failures}` };
    }
    // Found, usable and published are counted apart: an account the panel has
    // parked or an expired sign-in is still discovered, but it cannot serve a
    // request, so a source whose every sign-in is in that state is not healthy.
    const now = Date.now();
    const byRegion = {};
    const usableByRegion = {};
    const parkedByRegion = {};
    for (const credential of found.credentials) {
      const region = spec.regionOf(credential);
      byRegion[region] = (byRegion[region] || 0) + 1;
      const id = spec.idOf(credential);
      if (sourceAccountProbeable(spec.source, region, id, credential, now)) {
        usableByRegion[region] = (usableByRegion[region] || 0) + 1;
        continue;
      }
      if (!parkedByRegion[region]) parkedByRegion[region] = new Set();
      const state = sourceAccountState(spec.source, region, id);
      if (state) parkedByRegion[region].add(state);
      if (sourceCredentialExpired(credential, now)) parkedByRegion[region].add("expired");
    }
    const parts = regions
      .map((region) => `${region}: found ${byRegion[region] || 0}, usable ${usableByRegion[region] || 0}`)
      .join(", ");
    // What the provider actually publishes, after the user's tick filter: the
    // doctor has to say serving or not, never a stale "not served yet".
    const servedRegions = spec.activeRegions();
    const served = servedRegions
      .map((region) => `${region}: ${spec.declarationModels(region).length} models`)
      .join(", ");
    const stillReading = [];
    const problems = [];
    for (const region of servedRegions) {
      const entry = spec.gateways.get(region);
      if (!byRegion[region]) {
        problems.push(`${region}: no sign-in for this region`);
      } else if (!usableByRegion[region]) {
        const reasons = [...(parkedByRegion[region] || [])].join(", ") || "unavailable";
        problems.push(`${region}: no usable sign-in (${reasons})`);
      } else if (entry === undefined || entry.warmSettled !== true) {
        stillReading.push(region);
      } else if (entry.lastError) {
        problems.push(`${region}: ${entry.lastError}`);
      } else if (spec.declarationModels(region).length === 0) {
        problems.push(`${region}: no models selected`);
      }
    }
    return {
      ok: problems.length === 0,
      detail: `enabled; accounts: ${found.credentials.length} (${parts})${failures}; models served: ${served}`
        + (stillReading.length > 0 ? `; still reading models for ${stillReading.join(", ")}` : "")
        + (problems.length > 0 ? `; ${problems.join("; ")}` : ""),
    };
  } catch (error) {
    // Same rule as the declaration write: an fs error quotes the absolute
    // app-data path it hit, and the report is copyable out of the panel.
    if (errorCodeOf(error) === "SOURCE_SIGNINS_CORRUPT") return { ok: false, detail: safeMessage(error) };
    return { ok: false, detail: `enabled; discovery failed (${errorCodeOf(error)})` };
  }
}

/** Trae discovery for the doctor. */
function traeDoctorDetail() {
  return sourceDoctorDetail({
    source: "trae",
    label: "Trae",
    unreadable: "unreadable files",
    regionOf: traeRegionOfCredential,
    idOf: traeAccountId,
    activeRegions: activeTraeRegions,
    declarationModels: traeDeclarationModels,
    gateways: traeGateways,
  });
}

/** Qoder discovery for the doctor. */
function qoderDoctorDetail() {
  return sourceDoctorDetail({
    source: "qoder",
    label: "Qoder",
    unreadable: "unreadable app dir(s)",
    regionOf: (credential) => credential.region,
    idOf: qoderAccountId,
    activeRegions: activeQoderRegions,
    declarationModels: qoderDeclarationModels,
    gateways: qoderGateways,
  });
}

/** A readable report of everything that has to hold for a chat to reach upstream. */
async function doctorReport() {
  // The check reads both strips' sign-in lists and probes every pool account,
  // so it is capped as a whole like the other wide passes. Findings that did
  // not arrive in time are simply absent from the report rather than making the
  // check itself run past the host's budget.
  const deadline = Date.now() + PANEL_STEP_BUDGET_MS;
  const left = () => Math.max(0, deadline - Date.now());
  await settleWithin(refreshExternalModels(), left());
  // The fallback reads the caches only, but it is still bounded by what is left
  // of the budget: an unbounded second read after a timeout ran the check to
  // twice its budget, and the host cuts a command that overruns it. Whatever
  // did not arrive is simply absent from the report.
  const status = await settleWithin(statusDocument({ allowNetwork: true, budgetMs: left() }), left())
    ?? await settleWithin(statusDocument({ allowNetwork: false, budgetMs: left() }), left())
    ?? { enabled: settings.enabled !== false, sources: {}, accounts: [], models: [] };
  const findings = [];
  const push = (id, ok, detail) => findings.push({ id, ok, detail });

  push("plugin-enabled", status.enabled, status.enabled ? "enabled" : "disabled in plugin settings");
  push("source-workbuddy", true, status.sources.workbuddy === true ? "enabled" : "disabled in plugin settings");
  // Reading a source's sign-ins is the slow part of the check, and each read
  // carries its own bound; the deadline above is what keeps the check whole.
  // The detail functions answer `{ok, detail}`: a source whose sign-ins could
  // not be read is a failed check, not a passed one with a longer sentence.
  const traeDetail = await settleWithin(traeDoctorDetail(), left());
  push("source-trae", traeDetail?.ok ?? false, traeDetail?.detail ?? "Reading sign-ins…");
  const qoderDetail = await settleWithin(qoderDoctorDetail(), left());
  push("source-qoder", qoderDetail?.ok ?? false, qoderDetail?.detail ?? "Reading sign-ins…");
  const doubao = status.doubaoWork;
  if (!sourceEnabled("doubao")) {
    push("source-doubao", true, "disabled in plugin settings");
  } else if (!doubao?.endpoint) {
    push("source-doubao", false, DOUBAO_WORK_START_HINT);
  } else if (!doubao.activeAccountId) {
    push("source-doubao", false, doubao.error ? "Check Doubao Work account storage" : "Select a Doubao Work account");
  } else if (doubao.loading) {
    push("source-doubao", false, "Loading Doubao Work models");
  } else if (doubao.error) {
    push("source-doubao", false, "Check the Doubao Work account or refresh models");
  } else {
    const count = doubao.models;
    push("source-doubao", count > 0, count ? "Enabled models: " + count : "Refresh and select Doubao Work models");
  }
  const workbuddyEnabled = sourceEnabled("workbuddy");
  const regions = activeRegions();
  const now = Date.now();
  const accountCount = regions.reduce((count, region) => count + core.pool.list(region).length, 0);
  const healthy = regions.reduce((count, region) => count + core.pool.available(now, undefined, region).length, 0);
  push(
    "accounts",
    !workbuddyEnabled || accountCount > 0,
    !workbuddyEnabled
      ? "WorkBuddy source is switched off; nothing is scanned or served"
      : accountCount === 0
        ? "no WorkBuddy sign-in found; sign in to the desktop app, then detect accounts again"
        : "Accounts found: " + accountCount,
  );
  push("rotation", !workbuddyEnabled || healthy > 0, workbuddyEnabled ? "Ready accounts: " + healthy + "/" + accountCount : "disabled; no accounts to rotate");

  // The gateways can all be listening and the manifest can name them while the
  // host's own copy predates the declaration, which is what a missing model
  // group looks like from the outside.
  const unpublished = status.unpublishedDeclarations;
  if (unpublished === null || unpublished === undefined) {
    push("host-provider-declarations", false,
      "PI-Desktop's ready-model list could not be read");
  } else {
    push(
      "host-provider-declarations",
      unpublished.length === 0,
      unpublished.length === 0
        ? "every declared group is visible in PI-Desktop's model list"
        : unpublished.length + " groups are missing from PI-Desktop's model list ("
          + unpublished.join(", ") + ") - re-enable this plugin or restart PI-Desktop to sync the declaration",
    );
  }

  for (const region of activeRegions()) {
    const runtime = runtimes.get(region);
    const label = PROVIDER_NAME_BY_REGION[region];
    const info = shimInfo(region);
    const regionModels = status.models.filter((model) => model.region === region);
    const declared = declaredProvider(region) !== undefined;
    push(label + ": endpoint", info.running, info.running
      ? "listening on " + info.baseUrl
      : gatewayStartFailures.get(region) ?? "not listening");
    push(label + ": models", regionModels.length > 0, "Models: " + regionModels.length);
    push(
      label + ": declared",
      declared,
      declared
        ? "published in this plugin's manifest"
        : runtime?.lastError || runtime?.lastWarning || "this gateway is not published yet",
    );
  }

  // A provider row is written from the manifest the host read at enable time.
  // The host keeps using that address until it next re-reads the manifest -
  // startup, enable/disable, or an uninstall - which is exactly
  // what makes requests fail with ERR_CONNECTION_REFUSED when the address the
  // manifest names is not the one this run bound. Comparing the two turns that
  // silent failure into a named finding with the one action that clears it.
  for (const region of activeRegions()) {
    const runtime = runtimes.get(region);
    const published = declaredBaseUrl(region);
    const hostPublished = hostDeclaredBaseUrl(region);
    const bound = runtime?.baseUrl;
    if (bound === undefined) continue;
    if (published === undefined) {
      if (warmingGatewayIds().has(PROVIDER_ID_BY_REGION[region])) {
        push(PROVIDER_NAME_BY_REGION[region] + ": published address", true, "still reading its model roster");
        continue;
      }
      if (runtime.lastError) {
        push(PROVIDER_NAME_BY_REGION[region] + ": published address", false, runtime.lastError);
        continue;
      }
      if (declarationModels(region).length === 0) {
        push(PROVIDER_NAME_BY_REGION[region] + ": published address", true,
          "no callable models selected; nothing to publish");
        continue;
      }
      push(PROVIDER_NAME_BY_REGION[region] + ": published address", false,
        "this gateway is running but its provider row is not in this plugin's manifest - restart PI-Desktop");
      continue;
    }
    const hostMatches = hostPublished === undefined || hostPublished === bound;
    if (published === bound && hostMatches) {
      push(
        PROVIDER_NAME_BY_REGION[region] + ": published address",
        true,
        "matches the endpoint this gateway bound (" + bound + ")",
      );
      continue;
    }
    const detail = "published address differs from the listening endpoint (" + bound + ") - restart PI-Desktop";
    push(PROVIDER_NAME_BY_REGION[region] + ": published address", false, detail);
  }

  // Trae and Qoder reserve a preferred port on the same terms, so they can drift
  // the same way. Reporting only WorkBuddy left every Trae and Qoder provider
  // row broken while the report said everything passed.
  for (const [source, gateways, idByRegion, nameByRegion] of [
    ["trae", traeGateways, TRAE_PROVIDER_ID_BY_REGION, TRAE_PROVIDER_NAME_BY_REGION],
    ["qoder", qoderGateways, QODER_PROVIDER_ID_BY_REGION, QODER_PROVIDER_NAME_BY_REGION],
  ]) {
    // A gateway that never bound has no entry, and iterating the entries alone
    // reported nothing for it: the report said PASS while every request to the
    // published address was refused.
    for (const region of SOURCE_SPECS[source].activeRegions()) {
      const reason = sourceStartFailures.get(sourceKey(source, region));
      if (reason === undefined) continue;
      push(nameByRegion[region] + ": endpoint", false, reason);
    }
    for (const entry of Array.from(gateways.values())) {
      const published = declaredSourceBaseUrl(entry.region, idByRegion);
      const hostPublished = hostDeclaredSourceBaseUrl(entry.region, idByRegion);
      const bound = entry.baseUrl;
      const label = nameByRegion[entry.region];
      if (bound === undefined) continue;
      if (published === undefined) {
        if (entry.warmSettled !== true) {
          push(label + ": published address", true, "still reading its model roster");
          continue;
        }
        if (entry.lastError) {
          push(label + ": published address", false, entry.lastError);
          continue;
        }
        if (idByRegion === TRAE_PROVIDER_ID_BY_REGION
          ? traeDeclarationModels(entry.region).length === 0
          : qoderDeclarationModels(entry.region).length === 0) {
          push(label + ": published address", true, "no callable models selected; nothing to publish");
          continue;
        }
        push(label + ": published address", false,
          "this gateway is running but its provider row is not in this plugin's manifest - restart PI-Desktop");
        continue;
      }
      const hostMatches = hostPublished === undefined || samePublishedAddress(hostPublished, bound);
      if (samePublishedAddress(published, bound) && hostMatches) {
        push(label + ": published address", true, "matches the endpoint this gateway bound (" + bound + ")");
        continue;
      }
      const detail = "published address differs from the listening endpoint (" + bound + ") - restart PI-Desktop";
      push(label + ": published address", false, detail);
    }
  }

  // A 5.6+ sealed sign-in reads from the outside as "no WorkBuddy credential":
  // the keys that open it could not be fetched, which is a different fault from
  // not being signed in at all. Reported on its own row so the two can be told
  // apart, and only while the source is on - a switched-off source never fetched
  // a key, and a stale failure would read as a fresh one. A passing row is
  // written as well, so the report says the check ran rather than leaving its
  // absence ambiguous. The id matches the DeepSeek Harness build, so a report
  // copied out of either panel reads the same.
  if (sourceEnabled("workbuddy")) {
    const atRest = safeMessage(atRestKeyFailure());
    push("at-rest-key", atRest === "", atRest === "" ? "no at-rest key failure" : atRest);
  }

  push(
    "declaration-written",
    runtimeState.write.ok === true,
    // No path in the text: the report is copyable from the panel, and where
    // this plugin is installed is not something a report needs to carry.
    runtimeState.write.ok !== true
      ? safeMessage(runtimeState.write.error)
      : runtimeState.write.changed
        ? "the model list was just updated; the host discovers it from this gateway's /v1/models"
        : String(runtimeState.write.skipped || "up to date"),
  );

  const ok = findings.every((finding) => finding.ok);
  const report = [
    "WTQ Pool doctor",
    new Date().toISOString(),
    "overall: " + (ok ? "PASS" : "FAIL"),
    "",
    ...findings.map((finding) => (finding.ok ? "PASS  " : "FAIL  ") + finding.id + " - " + finding.detail),
    "",
  ].join("\n");
  if (dataPath !== "") {
    try {
      fs.writeFileSync(path.join(dataPath, "doctor.txt"), report, { encoding: "utf8", mode: 0o600 });
    } catch {
      // A report that cannot be written to disk is still a report: the panel
      // shows and copies it either way.
    }
  }
  return { ok, findings, report, status };
}

/**
 * Run the connection check, answering with a report even when it fails.
 *
 * A check that threw used to take the whole channel down with it: the panel
 * showed a generic error and there was no report to read, which says "the
 * check is broken" rather than "the check found something it could not read".
 * The failure is now a finding like any other.
 */
async function doctor() {
  try {
    return await doctorReport();
  } catch (error) {
    const detail = safeMessage(error);
    log("warn", "connection check failed: " + detail);
    const findings = [{ id: "status", ok: false, detail }];
    const report = [
      "WTQ Pool doctor",
      new Date().toISOString(),
      "overall: FAIL",
      "",
      ...findings.map((finding) => (finding.ok ? "PASS  " : "FAIL  ") + finding.id + " - " + finding.detail),
      "",
    ].join("\n");
    return { ok: false, findings, report, status: undefined };
  }
}

// -------------------------------------------------------------------- panel

/**
 * Logins the panel has started and not finished, keyed by realm.
 *
 * One per realm on purpose: a second start for the same realm replaces the
 * first, and the replaced state is dead — a browser is sitting on a URL nobody
 * polls. Memory only, and cleared in `onUnload`: a reload then drops them and the
 * panel starts over rather than answering a poll for a state this process never
 * issued. Leaving them in place across a reload let a poll complete a sign-in
 * from a login the previous activation had started.
 */
const deviceLogins = new Map();

function panelError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * The model ids one save's page could display, or undefined for an older panel.
 *
 * Only used to tell "the page did not show this id" from "the user removed it",
 * so junk entries are skipped rather than failing the save.
 */
function parseKnownModelIds(value) {
  if (!Array.isArray(value)) return undefined;
  const ids = new Set();
  for (const entry of value) {
    if (typeof entry === "string" && entry !== "" && entry.length <= MAX_MODEL_ID_LENGTH) ids.add(entry);
  }
  return ids;
}

/**
 * The enable ticks one save actually changed, or undefined for an older panel
 * that sends the whole tick list instead. An empty map is meaningful: the page
 * touched nothing, so every visible row keeps what the settings already hold.
 */
function parseEnabledModelEdits(value) {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const edits = Object.create(null);
  for (const [id, enabled] of Object.entries(value)) {
    if (id === "" || id.length > MAX_MODEL_ID_LENGTH || typeof enabled !== "boolean") return undefined;
    edits[id] = enabled;
  }
  return edits;
}

// An older panel may omit the only model still enabled in the live catalog.
function currentModelRoster(key) {
  const [source, region] = key.split(":");
  if (!region) {
    const catalog = runtimes.get(key)?.catalog;
    return selectionJudgeable(catalog) ? catalog.current() : undefined;
  }
  const spec = SOURCE_SPECS[source];
  const gateway = spec.gateways.get(region)?.gateway;
  return gateway && [...sourceModelRoster(source, gateway.models()).values()];
}

/** Check the final stored lists, including edits and rows omitted by this window. */
function checkedSelection(merged, liveIds) {
  const enabled = merged.enabledModelIds;
  if (enabled?.length > MAX_STORED_MODEL_IDS || Object.keys(merged.overrides ?? {}).length > MAX_STORED_MODEL_IDS) {
    throw panelError(`每个网关的启用列表和自定义设置各最多保存 ${MAX_STORED_MODEL_IDS} 个模型。`, "INVALID");
  }
  if (enabled?.length === 0 || (liveIds?.size && enabled && !enabled.some((id) => liveIds.has(id)))) {
    throw panelError("模型设置已变化，请刷新后至少启用一个模型。", "STALE_SELECTION");
  }
  return merged;
}

/**
 * Preserve settings outside the visible roster and the fields edited on it.
 *
 * A page only reports the fields it changed (`overrideEdits`) and the ticks it
 * changed (`enabledEdits`), so another window's save of the same roster is not
 * undone by this page's older snapshot. Rows the page never displayed are
 * carried over either way.
 */
function mergeSelectionForPartialRoster(selection, prior, known, overrideEdits, enabledEdits, staleEnablesAll = true, liveRoster) {
  const liveIds = liveRoster?.length ? new Set(liveRoster.map(model => model.id)) : undefined;
  if (known === undefined) return checkedSelection(selection, liveIds);
  const roster = enabledEdits !== undefined && liveIds ? liveIds : known;
  const priorEnabled = prior.enabledModelIds;
  const overrides = Object.create(null);
  for (const [id, entry] of Object.entries(prior.overrides || {})) {
    if (known.has(id) && overrideEdits === undefined) continue;
    // A partial menu can hide saved levels or temporarily cap a token budget.
    const kept = { ...entry };
    const edited = overrideEdits?.[id];
    if (Array.isArray(edited)) {
      for (const field of edited) delete kept[field];
    }
    if (Object.keys(kept).length) overrides[id] = kept;
  }
  for (const [id, entry] of Object.entries(selection.overrides || {})) {
    overrides[id] = { ...overrides[id], ...entry };
  }
  // A field-only save must not turn the all-enabled fallback into saved ticks.
  const keepEnabled = staleEnablesAll && enabledEdits !== undefined && Object.keys(enabledEdits).length === 0;
  const merged = { ...(keepEnabled ? prior : selection) };
  if (Object.keys(overrides).length > 0) merged.overrides = overrides;
  else delete merged.overrides;
  if (keepEnabled) return checkedSelection(merged);

  if (Array.isArray(selection.enabledModelIds) || enabledEdits !== undefined) {
    const enabled = new Set();
    if (enabledEdits !== undefined) {
      const current = effectiveEnabledIds(priorEnabled, roster, staleEnablesAll);
      for (const id of roster) {
        const edit = known.has(id) ? enabledEdits[id] : undefined;
        if (edit ?? current?.has(id) ?? true) enabled.add(id);
      }
    } else {
      for (const id of selection.enabledModelIds) enabled.add(id);
    }
    for (const id of priorEnabled ?? []) if (!roster.has(id)) enabled.add(id);
    // An edit with every visible model still checked keeps following the full catalog.
    if (priorEnabled === undefined && roster.size > 0 && [...roster].every((id) => enabled.has(id))) {
      delete merged.enabledModelIds;
    } else {
      merged.enabledModelIds = [...enabled];
    }
  }
  return checkedSelection(merged, liveIds);
}

/**
 * Validate an untrusted selection payload.
 *
 * Returns undefined for anything malformed so nothing partial is written. An
 * empty array is meaningful (`enabledModelIds: []` disables every model, which
 * the panel refuses to save) so it is preserved rather than treated as absent.
 */
function parseSelection(body) {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const out = {};
  const enabled = body.enabledModelIds;
  if (enabled !== undefined) {
    if (!Array.isArray(enabled)) return undefined;
    for (const id of enabled) {
      if (typeof id !== "string" || id === "" || id.length > MAX_MODEL_ID_LENGTH) return undefined;
    }
    out.enabledModelIds = [...new Set(enabled)];
  }
  const overrides = body.overrides;
  if (overrides !== undefined) {
    if (typeof overrides !== "object" || overrides === null || Array.isArray(overrides)) return undefined;
    // Null prototype: `map["__proto__"] = …` on a plain object assigns the
    // prototype instead of the entry, so that id reported a successful save and
    // stored nothing.
    const map = Object.create(null);
    for (const [id, raw] of Object.entries(overrides)) {
      if (id === "" || id.length > MAX_MODEL_ID_LENGTH) return undefined;
      const parsed = parseOverride(raw);
      if (parsed === undefined) return undefined;
      // A field left at its catalog value is stored as absent, so the settings
      // file records only what the user actually changed.
      if (Object.keys(parsed).length > 0) map[id] = parsed;
    }
    out.overrides = map;
  }
  return out;
}

/**
 * Validate one model's override.
 *
 * Every field is optional, and a value that is present must be usable: the host
 * rejects a zero window, and a thinking level outside the host's ladder would be
 * dropped there anyway. Rejecting here means the panel reports a failure instead
 * of a save that quietly did nothing.
 */
function parseOverride(raw) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const out = {};
  if (raw.alias !== undefined) {
    if (typeof raw.alias !== "string") return undefined;
    const alias = raw.alias.trim();
    if (alias.length > 120) return undefined;
    out.alias = alias;
  }
  for (const key of ["contextWindow", "maxOutputTokens"]) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > MAX_TOKEN_BUDGET) return undefined;
    out[key] = value;
  }
  if (raw.supportsImages !== undefined) {
    if (typeof raw.supportsImages !== "boolean") return undefined;
    out.supportsImages = raw.supportsImages;
  }
  if (raw.thinkingLevels !== undefined) {
    if (!Array.isArray(raw.thinkingLevels)) return undefined;
    const levels = [];
    for (const level of raw.thinkingLevels) {
      if (typeof level !== "string" || !HOST_THINKING_LEVELS.includes(level)) return undefined;
      if (!levels.includes(level)) levels.push(level);
    }
    if (levels.length > 0) out.thinkingLevels = levels;
  }
  if (raw.defaultThinkingLevel !== undefined) {
    if (typeof raw.defaultThinkingLevel !== "string") return undefined;
    if (!HOST_THINKING_LEVELS.includes(raw.defaultThinkingLevel)) return undefined;
    out.defaultThinkingLevel = raw.defaultThinkingLevel;
  }
  return out;
}

async function onPanelInvoke(channel, payload) {
  try {
    return await handlePanelInvoke(channel, payload);
  } catch (error) {
    throw panelError(safeMessage(error), error?.code);
  }
}

async function selectDoubaoWorkAccount(accountId, modelId) {
  if (!sourceEnabled("doubao")) throw panelError("Doubao Work source is disabled", "STOPPED");
  const request = ++doubaoSelectionRequest;
  const gateway = doubaoWorkGateway ?? await startDoubaoWorkGateway(loadGeneration);
  if (!gateway) throw panelError("Doubao Work gateway is unavailable", "STOPPED");
  const automatic = accountId === "";
  const target = automatic
    ? selectedDoubaoWorkAccount() ?? doubaoWorkAccountState?.accounts[0]
    : doubaoWorkAccountState?.accounts.find(row => row.id === accountId);
  if (!target) throw panelError("Doubao Work account was not found", "NOT_FOUND");

  const keepModel = !automatic && !!modelId;
  let catalog = doubaoWorkCatalogFor(gateway.models(), target);
  if (keepModel && !catalog.some(model => model.id === modelId)) {
    // The host ends a composer call after two seconds. A late catalog may be cached, but the click expires.
    const loading = gateway.restoreModels(target.session, AbortSignal.timeout(REFRESH_PASS_BUDGET_MS));
    catalog = await settleWithin(loading, COMPOSER_REFRESH_BUDGET_MS);
    if (!catalog) throw panelError("正在加载该账号的模型，请稍后再次点击切换。", "TIMEOUT");
  }
  if (automatic && modelId) {
    // Only accounts before the first enabled copy can displace this model.
    const deadline = Date.now() + COMPOSER_REFRESH_BUDGET_MS;
    for (const { session } of doubaoWorkAccountState.accounts) {
      if (session === target.session) break;
      // Catalog callbacks replace the rows, but keep the session identities.
      const current = () => doubaoWorkAccountState.accounts.find(row => row.session === session);
      let row = current();
      if (!row) continue;
      if (!row.modelCatalog?.length || doubaoCatalogRequests.has(session)) {
        if (gatewaySelectionFor(DOUBAO_WORK_SOURCE + ":" + row.id).enabledModelIds?.length === 0) continue;
        const left = deadline - Date.now();
        if (left <= 0 || !await settleWithin(readDoubaoAccountCatalog(gateway, row).then(() => true), left)) {
          throw panelError("正在加载豆包模型目录，请稍后再次点击切换。", "TIMEOUT");
        }
        if (request !== doubaoSelectionRequest || gateway !== doubaoWorkGateway) break;
        row = current();
        if (!row) continue;
        if (!row.modelCatalog?.length) throw panelError("豆包模型目录加载失败，请刷新后重试。", "STALE_SELECTION");
      }
      if (enabledDoubaoAccountModels(row.modelCatalog, row).some(model => model.id === modelId)) break;
    }
  }
  if (request !== doubaoSelectionRequest) throw panelError("已选择其他账号。", "STOPPED");
  const next = copyDoubaoAccountState();
  const account = next?.accounts.find(row => row.session === target.session);
  if (!account || gateway !== doubaoWorkGateway) throw panelError("豆包工作账号已变化，请重新选择。", "STOPPED");
  if (keepModel) {
    if (!catalog.some(model => model.id === modelId)) throw panelError("该豆包账号的模型目录中没有当前模型。", "NOT_FOUND");
    account.modelCatalog = catalog;
    const selection = gatewaySelectionFor(DOUBAO_WORK_SOURCE + ":" + account.id);
    const ids = selection.enabledModelIds;
    if (ids && !ids.includes(modelId)) selection.enabledModelIds = [...ids, modelId];
    const { roster } = doubaoWorkAccountModels(catalog, account);
    if (!enabledSourceModels({ roster, selection }).some(model => model.id === modelId)) {
      throw panelError("该账号无法启用当前模型，请在模型页调整选择。", "INVALID");
    }
    account.selection = selection;
    account.selectionRevision = doubaoSelectionRevision(account) + 1;
  }
  if (automatic && modelId) {
    const previous = doubaoWorkAccountState;
    try {
      next.automatic = true;
      doubaoWorkAccountState = next;
      if (!doubaoWorkModelLimits(gateway.models()).has(modelId)) {
        throw panelError(`当前豆包模型超出自动模式的 ${MAX_MODELS} 项发布上限，请先在模型页调整选择。`, "INVALID");
      }
    } finally {
      doubaoWorkAccountState = previous;
    }
  }
  const changed = next.activeAccountId !== account.id;
  next.activeAccountId = account.id;
  if (automatic) next.automatic = true;
  else delete next.automatic;
  try { saveDoubaoAccounts(doubaoWorkAccountDirectory, next); }
  catch (error) { throw panelError(safeMessage(error), "SAVE_FAILED"); }
  doubaoWorkAccountState = next;
  if (changed) gateway.setSession(account.session, keepModel ? catalog : undefined);
  const declaration = syncDeclaration();
  if (automatic || (gateway.models().length === 0 && !gateway.modelsLoading())) void restoreDoubaoModels(gateway, loadGeneration);
  return declaration;
}

async function handlePanelInvoke(channel, payload) {
  switch (channel) {
    case "xd.doubaoWorkStatus": {
      if (!sourceEnabled("doubao")) return { enabled: false, error: "", models: 0 };
      let gateway;
      try { gateway = await startDoubaoWorkGateway(loadGeneration); }
      catch (error) { return { ...doubaoWorkPanelState(), error: safeMessage(error) }; }
      if (!gateway) return { ...doubaoWorkPanelState(), error: "Doubao Work gateway is unavailable." };
      return doubaoWorkPanelState();
    }

    case "xd.doubaoWorkLoginStart": {
      if (!sourceEnabled("doubao")) throw panelError("Doubao Work is switched off in plugin settings", "STOPPED");
      await startDoubaoWorkGateway(loadGeneration);
      if (!doubaoWorkLogin) throw panelError("Doubao Work login is unavailable", "STOPPED");
      return { login: await doubaoWorkLogin.start() };
    }

    case "xd.doubaoWorkLoginCancel": {
      return { login: await doubaoWorkLogin?.cancel() || { state: "idle", message: "" } };
    }

    case "xd.doubaoWorkRefreshModels": {
      if (!sourceEnabled("doubao")) throw panelError("Doubao Work is switched off in plugin settings", "STOPPED");
      let gateway;
      try { gateway = await startDoubaoWorkGateway(loadGeneration); }
      catch (error) { throw panelError(safeMessage(error), "UPSTREAM"); }
      if (!gateway) throw panelError("Doubao Work gateway is unavailable", "STOPPED");
      if (doubaoModelsLoading()) return { doubaoWork: doubaoWorkPanelState() };
      try {
        await loadDoubaoModels(gateway, loadGeneration, true);
        if (gateway !== doubaoWorkGateway) return { doubaoWork: doubaoWorkPanelState() };
        const declaration = publishDoubaoWorkModels();
        return { doubaoWork: { ...doubaoWorkPanelState(), declaration } };
      } catch (error) {
        throw panelError(doubaoCatalogMessage(error), "UPSTREAM");
      }
    }

    case "xd.doubaoWorkRefreshQuota": {
      if (!sourceEnabled("doubao")) throw panelError("Doubao Work is switched off in plugin settings", "STOPPED");
      const accountId = payload?.accountId;
      const account = doubaoWorkAccountState?.accounts.find((row) => row.id === accountId);
      if (!account) throw panelError("Doubao Work account was not found", "NOT_FOUND");
      const gateway = await startDoubaoWorkGateway(loadGeneration);
      if (!gateway) throw panelError("Doubao Work gateway is unavailable", "STOPPED");
      const day = zonedDay();
      let reading;
      try { reading = await readDoubaoQuota(gateway, account, sourceAccess.signal, true); }
      catch (error) { throw panelError(safeMessage(error), "UPSTREAM"); }
      const updated = reading ? saveDoubaoAccountUpdate(account, (saved) => {
        saved.quota = reading.quota;
        if (day === zonedDay()) updateDailyCheckin(saved, reading.daily, day);
      }) : doubaoWorkAccountState?.accounts.some(row => row.id === accountId && row.session === account.session);
      if (!updated) throw panelError("Doubao Work account changed during refresh", "ACCOUNT_CHANGED");
      const refreshed = doubaoWorkPanelRow(accountId);
      return { doubaoWork: { accounts: refreshed ? [refreshed] : [] } };
    }

    case "xd.doubaoWorkCheckin": {
      if (!sourceEnabled("doubao")) throw panelError("Doubao Work is switched off in plugin settings", "STOPPED");
      const accountId = payload?.accountId;
      const account = doubaoWorkAccountState?.accounts.find((row) => row.id === accountId);
      if (!account) throw panelError("Doubao Work account was not found", "NOT_FOUND");
      if (doubaoWorkCheckins.has(accountId)) throw panelError("签到正在执行，请稍候。", "BUSY");
      void performDoubaoWorkCheckin(account, payload.reviewOnly).catch((error) => {
        log("warn", "[doubao] check-in failed: " + safeMessage(error));
      });
      return { doubaoWork: doubaoWorkPanelState() };
    }

    case "xd.doubaoWorkSelectAccount": {
      const declaration = await selectDoubaoWorkAccount(payload?.accountId);
      return { doubaoWork: { ...doubaoWorkPanelState(), declaration } };
    }

    case "xd.doubaoWorkDeleteAccount": {
      const accountId = payload?.accountId;
      if (typeof accountId !== "string" || !doubaoWorkAccountState) throw panelError("accountId is required", "INVALID");
      const session = doubaoWorkAccountState.accounts.find((row) => row.id === accountId)?.session;
      if (!session) throw panelError("Doubao Work account was not found", "NOT_FOUND");
      const gateway = doubaoWorkGateway;
      if (!gateway && (sourceGatewayStarts.has(DOUBAO_WORK_KEY) || sourceGatewayStops.has(DOUBAO_WORK_KEY))) {
        throw panelError("豆包工作账号正在更新，请稍后重试。", "BUSY");
      }
      let nextAccount;
      const saveAccounts = () => {
        const state = doubaoWorkAccountState;
        if (gateway !== doubaoWorkGateway || !state?.accounts.some(row => row.id === accountId && row.session === session)) {
          throw panelError("Doubao Work account changed during deletion", "ACCOUNT_CHANGED");
        }
        const accounts = state.accounts.filter(row => row.id !== accountId);
        const next = { ...state, accounts };
        if (state.activeAccountId === accountId) {
          next.activeAccountId = state.automatic ? accounts[0]?.id ?? null : null;
        }
        saveDoubaoAccounts(doubaoWorkAccountDirectory, next);
        doubaoWorkAccountState = next;
        if (state.activeAccountId === accountId) {
          nextAccount = selectedDoubaoWorkAccount();
          gateway?.setSession(nextAccount?.session);
        }
      };
      try {
        if (gateway) await gateway.forgetConversationAccount(session.userId, saveAccounts);
        else {
          const conversations = new DoubaoConversationStore(doubaoWorkAccountDirectory, { warn: (message) => log("warn", message) });
          await trackSourceWork(DOUBAO_WORK_KEY, conversations.forgetAccount(session.userId, saveAccounts));
        }
      } catch (error) {
        if (error.code === "ACCOUNT_CHANGED") throw error;
        throw panelError(safeMessage(error), "SAVE_FAILED");
      }
      if (gateway && gateway === doubaoWorkGateway && nextAccount) void restoreDoubaoModels(gateway, loadGeneration);
      const deletionDeclaration = syncDeclaration();
      return { doubaoWork: { ...doubaoWorkPanelState(), declaration: deletionDeclaration } };
    }

    /**
     * Opening the panel.
     *
     * The old implementation ran the whole detection pass inline - a model
     * roster fetch per gateway plus two billing calls per account - before it
     * could answer, so the panel stayed blank for seconds every time it opened.
     * Now the cached document is returned immediately and the detection runs
     * behind it; `refreshing` tells the panel to ask again shortly. `wait: true`
     * (the Refresh button) still resolves on a fully refreshed document.
     */
    case "xd.state": {
      if (payload?.wait === true) {
        const refreshed = await refreshAll("panel", true);
        // A pass retired by a reload answers with `stale`: the click would
        // otherwise clear the busy state and the banner while showing the
        // document from before the reload.
        if (refreshed.stale === true) {
          return { ...await statusDocument({ allowNetwork: false }), refreshing: false, stale: true };
        }
        // A probe invalidated by a concurrent claim can leave a row pending even
        // though this pass finished; the click must keep polling until a fresh
        // read lands instead of stopping on that pending answer.
        const stillNeeded = refreshNeeded();
        if (stillNeeded) scheduleRefresh("panel");
        return { ...refreshed, refreshing: stillNeeded };
      }
      const document = await statusDocument({ allowNetwork: false });
      const refreshing = refreshNeeded();
      if (refreshing) scheduleRefresh("panel");
      return { ...document, refreshing };
    }

    /**
     * Re-read the WorkBuddy rosters for the panel, and nothing else.
     *
     * The panel asks for this as it opens and when its model page is shown. A
     * roster read that timed out while the host was starting leaves the static
     * fallback in force, and the model page then listed the fallback's own
     * models and told the user every model they had chosen was retired - on
     * every start, for as long as the live read kept failing. This forces one
     * read per gateway (the same read `xd.rescan` does for its rosters) without
     * the account scan and gateway reconciliation that make a full rescan too
     * heavy to run on every panel open.
     */
    case "xd.fetchModels": {
      await settleWithin(Promise.all([...Array.from(runtimes.values()).map(async (runtime) => {
        try {
          await refreshRuntime(runtime, "fetch-models", true);
        } catch (error) {
          runtime.lastError = safeMessage(error);
        }
      }), ...[...traeGateways.values(), ...qoderGateways.values()]
        .map((entry) => warmSourceDirectory(entry, undefined, true))]), LOAD_ROSTER_BUDGET_MS);
      syncDeclaration();
      // Carries the real refresh state: the panel adopts this document and stops
      // its polling unless the flag is set, so answering without one ended the
      // background refresh for the rest of the session. The panel then sat on a
      // cache taken before the roster read and stopped following cooldowns,
      // credits and check-in figures until the user pressed refresh by hand.
      return { ...await statusDocument({ allowNetwork: false }), refreshing: refreshNeeded() };
    }

    /**
     * "Detect accounts again": a deliberate, user-invoked re-read, so every
     * gateway's roster is refetched even inside its refresh window.
     */
    case "xd.rescan": {
      // A re-read that outlives this activation must not write its rows back.
      const generation = loadGeneration;
      const stale = async () => ({ ...await statusDocument({ allowNetwork: false }), refreshing: false, stale: true });
      if (!stillLoaded(generation)) return stale();
      // One deadline for the whole re-read, because it is the widest pass the
      // panel can ask for: a scan, both strips' sign-ins, every roster and the
      // document. Each part keeps its own bound; this one keeps their sum
      // inside the host's 30 s and still answers from what has arrived.
      const deadline = Date.now() + RESCAN_BUDGET_MS;
      const left = () => Math.max(0, deadline - Date.now());
      // The scan and the gateway starts sit inside the same deadline: a scan
      // may refresh tokens over the network, and a gateway's `ready` is
      // unbounded, so without this a slow disk or vendor could spend the whole
      // pass before the first roster read even starts. A step that outruns the
      // deadline keeps running behind the answer and lands on the next read.
      // A deliberate re-read must not be answered from the discovery cache: a
      // sign-in made while the panel was open is exactly what it is looking for.
      // Cleared before the scan rather than after, so the scan that runs next is
      // the one that reads the vendor directories afresh.
      resetDiscoveryCaches();
      // A rescan can pick up an account nobody had seen, or retire one whose
      // sign-in file is gone, so any held read describes the pool as it was.
      dropGrowthRead();
      if (activeRegions().length > 0) await settleWithin(core.pool.rescan(), left());
      if (!stillLoaded(generation)) return stale();
      await settleWithin(startRuntimes(), left());
      if (!stillLoaded(generation)) return stale();
      // Trae/Qoder sign-ins live in their own app files, so a deliberate scan
      // re-reads them to pick up logins made while the panel was open.
      await settleWithin(refreshSourceAccounts(generation), left());
      if (!stillLoaded(generation)) return stale();
      // A sign-in picked up by the re-read has to reach its gateway and its
      // model row now, not on the next timed refresh: a first login made while
      // the panel was open otherwise left the strip populated while its
      // provider was never started or published.
      await settleWithin(reconcileTraeGateways(), left());
      if (!stillLoaded(generation)) return stale();
      await settleWithin(reconcileQoderGateways(), left());
      if (!stillLoaded(generation)) return stale();
      await settleWithin(reconcileDoubaoWorkGateway(), left());
      if (!stillLoaded(generation)) return stale();
      await settleWithin(Promise.all([...Array.from(traeGateways.values()), ...Array.from(qoderGateways.values())]
        .map((entry) => warmSourceDirectory(entry, undefined, true))), left());
      if (!stillLoaded(generation)) return stale();
      // Concurrent, as in the refresh pass: end to end, two rosters read can
      // spend a whole panel call on their own.
      await settleWithin(Promise.all(Array.from(runtimes.values()).map((runtime) => refreshRuntime(runtime, "rescan", true))), left());
      if (!stillLoaded(generation)) return stale();
      syncDeclaration();
      const document = await statusDocument({ allowNetwork: true, budgetMs: left() });
      if (!stillLoaded(generation)) return stale();
      const refreshing = refreshNeeded();
      if (refreshing) scheduleRefresh("panel");
      return { ...document, refreshing };
    }

    case "xd.resetCooldowns":
      core.pool.resetCooldowns();
      // A pool cooldown and a source hold are the same refusal from the user's
      // side: one account cooling and one whole upstream cooling. Clearing only
      // the first left the button reporting success while requests kept failing.
      sourceFailureHold.clear();
      return await statusDocument({ allowNetwork: false });

    case "xd.checkin": {
      const generation = loadGeneration;
      const accountId = typeof payload?.accountId === "string" ? payload.accountId : "";
      if (accountId === "") throw panelError("accountId is required", "INVALID");
      const account = core.pool.list().find((item) => item.id === accountId);
      if (account === undefined) throw panelError("unknown account", "NOT_FOUND");
      if (!workbuddyAccountEnabled(account)) throw panelError("this account or source region is disabled", "INACTIVE");
      if (regionOf(account.credential.domain) !== "cn") throw panelError("check-in is CN-only", "INVALID");
      // One pass at a time, the same flag the scheduled pass and the pool's own
      // button use: a click landing beside a running pass claimed an account the
      // pass was about to reach, and the two rounds' results overwrote each
      // other's record of what today collected. A growth run walks the same
      // accounts, so it counts as a pass too.
      if (checkinPassRunning || growthPassRunning) throw panelError("a check-in or growth pass is already running; wait for it to finish", "BUSY");
      // Taking the flag, not only reading it. Reading it alone guarded a claim that
      // arrives after a pass has started and left the other order open: a scheduled
      // tick or "run now" landing between this claim's status read and its write
      // walked the same account at the same time. Nothing is paid twice, because
      // every claim re-reads today's state first, but the second round then reports
      // a failure for an account that was already collected.
      const token = ++checkinPassToken;
      checkinPassRunning = true;
      // The two reads inside carry their own 30 s bound each, which is a whole
      // panel budget apiece; the step is capped as a whole instead and says so
      // when it runs out rather than leaving the button spinning.
       const work = async () => {
         // Wrapped like the batch pass: a refused sign-in gets its one forced
         // refresh here too, because the claim below is the mutation that would
         // otherwise be lost for the day.
         const before = await core.pool.readAfterRefresh(account.id, (credential) =>
           core.client.fetchCheckinStatus(credential));
        if (generation !== loadGeneration) throw panelError("the plugin stopped during check-in", "STOPPED");
        if (!workbuddyAccountEnabled(account)) throw panelError("this account or source region is disabled", "INACTIVE");
        if (before.todayCheckedIn) {
          probeCache.delete(accountId);
          return {
            state: await statusDocument({ allowNetwork: true, budgetMs: DOCUMENT_BUDGET_MS }),
            result: { credit: 0, streakDays: before.streakDays, isStreakDay: before.isStreakDay },
          };
        }
        if (!before.active) throw panelError("check-in is not available for this account", "INACTIVE");
        const claim = await core.client.claimDailyCheckin(account.credential);
        if (generation !== loadGeneration) throw panelError("the plugin stopped during check-in", "STOPPED");
        // The claim changed this account's balance, so its cached probe is stale.
        probeCache.delete(accountId);
        return { state: await statusDocument({ allowNetwork: true, budgetMs: DOCUMENT_BUDGET_MS }), result: claim };
      };
      // The guard is released when the claim itself settles, not when the panel
      // stops waiting for it: a timed-out step kept talking to the upstream, and
      // releasing the flag at the timeout let a second click claim the same
      // account beside it. The same ownership rule the passes use applies.
      const answered = await settleWithin(work().finally(() => {
        if (token === checkinPassToken) checkinPassRunning = false;
      }), PANEL_STEP_BUDGET_MS);
      if (answered === undefined) throw panelError("the check-in did not finish in time; try again", "TIMEOUT");
      return answered;
    }

    /**
     * Save the model selection for one gateway.
     *
     * The write result is checked rather than assumed: reporting success while
     * nothing was stored is exactly how "saving does nothing" presents itself.
     * The selection is applied to the catalog and republished before answering,
     * so the panel reflects what will be in force from now on.
     */
    case "xd.saveModels": {
      // Gateway keys: "cn"/"global" are the WorkBuddy pool's two, the rest are
      // one per Trae/Qoder region. The WorkBuddy keys keep their old spelling
      // so a settings file written by an earlier version still resolves.
      let requested = typeof payload?.gateway === "string" ? payload.gateway
        : typeof payload?.region === "string" ? payload.region : "";
      if (requested === "doubao-work") {
        const accountId = typeof payload?.accountId === "string" ? payload.accountId : selectedDoubaoWorkAccount()?.id;
        requested = "doubao-work:" + accountId;
      }
      const doubao = requested.startsWith("doubao-work:");
      const activeDoubaoAccount = doubao && selectedDoubaoWorkAccount();
      if (doubao && (!activeDoubaoAccount || requested !== "doubao-work:" + activeDoubaoAccount.id)) {
        throw panelError("豆包账号已变化，请重新打开模型列表后保存。", "ACCOUNT_CHANGED");
      }
      if (!doubao && !/^(cn|global|trae:cn|trae:ai|qoder:cn|qoder:global)$/.test(requested)) {
        throw panelError("unknown gateway", "INVALID");
      }
      const selection = parseSelection(payload?.selection);
      if (selection === undefined) throw panelError("invalid selection payload", "INVALID");
      const known = parseKnownModelIds(payload?.knownModelIds);
      const enabledEdits = parseEnabledModelEdits(payload?.enabledEdits);
      if (payload?.enabledEdits !== undefined && enabledEdits === undefined) throw panelError("enabledEdits is invalid", "INVALID");
      const expectedSelectionRevision = parseSelectionRevision(payload?.expectedRevision);
      if (expectedSelectionRevision === -1) throw panelError("expectedRevision is invalid", "INVALID");
      if (doubao) {
        const catalog = doubaoWorkCatalogFor(doubaoWorkGateway?.models() || [], activeDoubaoAccount);
        const expectedRevision = parseSelectionRevision(payload?.modelRevision);
        if (expectedRevision === -1) throw panelError("modelRevision is invalid", "INVALID");
        const currentRevision = doubaoSelectionRevision(activeDoubaoAccount);
        if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
          throw panelError("豆包模型设置已在另一窗口变化，请刷新后重试。", "STALE_SELECTION");
        }
        const roster = catalog.map((model) => ({ id: String(model.id || "").trim() })).filter(model => model.id);
        if (!roster.length) throw panelError("豆包模型目录为空，请刷新后重试。", "STALE_SELECTION");
        const next = mergeSelectionForPartialRoster(
          selection, gatewaySelectionFor(requested), known, payload.overrideEdits, enabledEdits, false, roster,
        );
        saveDoubaoAccountUpdate(activeDoubaoAccount, (account) => {
          account.selection = next;
          account.selectionRevision = currentRevision + 1;
        });
        const declaration = syncDeclaration();
        return { ...await statusDocument({ allowNetwork: false }), declaration };
      }
      const stored = await mutateSettings("modelSelection", (current) => {
        const all = { ...(current && typeof current === "object" && !Array.isArray(current) ? current : {}) };
        const revisions = selectionRevisions(all);
        if (expectedSelectionRevision !== undefined && expectedSelectionRevision !== (revisions[requested] ?? 0)) {
          throw panelError("模型设置已在另一窗口变化，请刷新后重试。", "STALE_SELECTION");
        }
        all[requested] = mergeSelectionForPartialRoster(
          selection, normalizeSelection(all[requested]), known, payload.overrideEdits, enabledEdits, true, currentModelRoster(requested),
        );
        revisions[requested] = (revisions[requested] ?? 0) + 1;
        all[SELECTION_REVISIONS_KEY] = revisions;
        return all;
      });
      if (stored !== true) {
        throw panelError("the selection could not be written to the plugin settings file", "SAVE_FAILED");
      }
      if (requested === "cn" || requested === "global") applyEffectiveSelection(requested);
      const declaration = syncDeclaration();
      return { ...await statusDocument({ allowNetwork: false }), declaration };
    }

    case "xd.preferAccount": {
      const region = payload?.region;
      const accountId = payload?.accountId;
      if (!REGIONS.includes(region) || typeof accountId !== "string") {
        throw panelError("region and accountId are required", "INVALID");
      }
      if (accountId !== "" && !core.pool.list(region).some((account) => account.id === accountId)) {
        throw panelError("account does not belong to this region", "NOT_FOUND");
      }
      const stored = await savePreferredAccount(region, accountId);
      if (stored !== true) throw panelError("the account choice could not be saved", "SAVE_FAILED");
      core.pool.prefer(accountId || undefined, region);
      return await statusDocument({ allowNetwork: false });
    }

    /**
     * One channel for the two per-account decisions: "not right now" (switched
     * off, still listed, one click from coming back) and "not mine any more"
     * (removed, and a rescan will not bring it back).
     */
    case "xd.setAccountState": {
      const region = payload?.region;
      const accountId = payload?.accountId;
      const state = payload?.state;
      const states = ["enabled", "disabled", "removed", "restored", "deleted"];
      if (!REGIONS.includes(region) || typeof accountId !== "string" || accountId === "" || !states.includes(state)) {
        throw panelError("region, accountId and a known state are required", "INVALID");
      }
      const account = core.pool.list(region).find((item) => item.id === accountId);
      // A restore or a delete can name a row whose stored state still carries
      // the 1.2.3 key: the account list and the settings file disagree on the
      // spelling of the same account, and both spellings are this account's.
      const ids = core.pool.storedIds(accountId);
      const stored = removedAccounts().find((entry) => ids.includes(entry.id));
      if (state !== "restored" && account === undefined && stored === undefined) {
        throw panelError("account does not belong to this gateway", "NOT_FOUND");
      }

      // Deleting is not a settings change: it removes the sign-in file the
      // plugin itself wrote, so there is nothing left to restore and nothing to
      // record. It has to leave the pool here rather than on the next scan, or
      // the document answered below still lists an account that is gone.
      if (state === "deleted") {
        const generation = loadGeneration;
        const pool = core.pool;
        if (!pool.ownsSignIn(accountId)) {
          throw panelError("only an account added from this panel can be deleted", "NOT_OWN");
        }
        const deleted = await pool.removeOwnSignIn(accountId);
        if (!stillLoaded(generation)) throw panelError("the plugin stopped during account deletion", "STOPPED");
        if (deleted !== true) {
          throw panelError("the sign-in file could not be removed", "DELETE_FAILED");
        }
        probeCache.delete(accountId);
        await settleWithin(pool.rescan(), POOL_SCAN_BUDGET_MS);
        if (!stillLoaded(generation)) throw panelError("the plugin stopped during account deletion", "STOPPED");
        // Queue all cleanup in this activation; a later load retires the remaining writes.
        const [forgotten, reserveCleared, preferenceCleared] = await Promise.all([
          mutateSettings("disabledAccountIds", (current) => {
            const known = Array.isArray(current) ? current.filter((id) => typeof id === "string") : [];
            return known.filter((id) => !ids.includes(id));
          }),
          mutateSettings("creditReserves", (current) => {
            const next = { ...(current && typeof current === "object" && !Array.isArray(current) ? current : {}) };
            for (const id of ids) delete next[id];
            return next;
          }),
          mutateSettings("preferredAccountIds", (current) => {
            if (!ids.includes(current?.[region])) return;
            const next = { ...current };
            delete next[region];
            return next;
          }),
        ]);
        if (!stillLoaded(generation)) throw panelError("the plugin stopped during account deletion", "STOPPED");
        if (forgotten !== true) log("warn", "could not clear the disabled state for " + accountId);
        if (reserveCleared !== true) log("warn", "could not clear the credit reserve for " + accountId);
        if (preferenceCleared !== true) log("warn", "could not clear the preferred account for " + region);
        pool.applyConfig({ disabledAccountIds: disabledAccountIds(), creditReserves: creditReserves() });
        pool.prefer(preferredAccountId(region), region);
        dropGrowthRead();
        return await statusDocument({ allowNetwork: false });
      }

      const written = await mutateSettingsPatch(() => {
        const disabled = disabledAccountIds().filter((id) => !ids.includes(id));
        const removed = removedAccounts().filter((entry) => !ids.includes(entry.id));
        if (state === "disabled") disabled.push(accountId);
        if (state === "removed") removed.push({ id: accountId, label: account?.label ?? stored.label, region });
        const patch = { disabledAccountIds: disabled, removedAccounts: removed };
        if ((state === "disabled" || state === "removed") && ids.includes(preferredAccountId(region))) {
          patch.preferredAccountIds = { ...settings.preferredAccountIds };
          delete patch.preferredAccountIds[region];
        }
        return patch;
      });
      if (written !== true) throw panelError("the account setting could not be saved", "SAVE_FAILED");
      core.pool.applyConfig({ disabledAccountIds: disabledAccountIds() });
      core.pool.applyRemoved(removedAccounts().map((entry) => entry.id));
      core.pool.prefer(preferredAccountId(region), region);
      // The read describes the accounts that were collectable when it ran. An
      // account switched off or removed since then is not part of the next read,
      // so the rows in hand no longer describe this pool.
      dropGrowthRead();
      return await statusDocument({ allowNetwork: false });
    }

    /** The credits to keep back on one account: 0 clears the floor. */
    case "xd.setCreditReserve": {
      const region = payload?.region;
      const accountId = payload?.accountId;
      const reserve = Number(payload?.reserve);
      if (!REGIONS.includes(region) || typeof accountId !== "string" || accountId === "") {
        throw panelError("region and accountId are required", "INVALID");
      }
      if (!Number.isFinite(reserve) || reserve < 0 || reserve > MAX_CREDIT_RESERVE) {
        throw panelError("reserve must be a number of credits between 0 and " + MAX_CREDIT_RESERVE, "INVALID");
      }
      if (!core.pool.list(region).some((account) => account.id === accountId)) {
        throw panelError("account does not belong to this gateway", "NOT_FOUND");
      }
      const written = await mutateSettings("creditReserves", (current) => {
        const next = { ...(current && typeof current === "object" && !Array.isArray(current) ? current : {}) };
        // The 1.2.3 key still names this account; clearing only the current one
        // let the old floor come back the next time settings were applied.
        for (const id of core.pool.storedIds(accountId)) delete next[id];
        if (reserve !== 0) next[accountId] = Math.floor(reserve);
        return next;
      });
      if (written !== true) throw panelError("the reserve could not be saved", "SAVE_FAILED");
      core.pool.applyConfig({ creditReserves: creditReserves() });
      // The account may have just become unusable or usable again: say so on the
      // next document instead of leaving a stale "next up".
      return await statusDocument({ allowNetwork: false });
    }

    /** One click for every account's daily reward.
     *  With `source`, only that source's pool runs — each source has its own
     *  check-in pool in the panel, so one button must not sweep the others. */
    case "xd.checkinAll": {
      const source = typeof payload?.source === "string" ? payload.source : "";
      // A name no worker answers would otherwise run a pass that collected
      // nothing and then record it as the last run: the panel would show an
      // all-zero log row for a button nobody pressed.
      if (!["", "workbuddy", "trae", "doubao"].includes(source)) {
        throw panelError("source must be workbuddy, trae or doubao", "INVALID");
      }
      // One pass, one implementation: this channel only narrows it to one source
      // and reshapes the answer. A second copy of the fan-out here had already
      // drifted - it skipped the pause before the growth burst and never recorded
      // itself in `autoCheckinLast`, so the panel's "last run" stayed on the
      // previous pass while the upstream saw two request clusters back to back.
      const finished = runCheckinPass({ manual: true, only: source });
      const counts = await settleWithin(finished, CHECKIN_BUDGET_MS);
      if (counts === undefined) {
        return { state: await statusDocument({ allowNetwork: true, budgetMs: DOCUMENT_BUDGET_MS }), running: true };
      }
      if (counts.running === true || counts.stale === true) {
        return { state: await statusDocument({ allowNetwork: true, budgetMs: DOCUMENT_BUDGET_MS }), running: true };
      }
      if (counts.error !== undefined) throw panelError(counts.error, "UPSTREAM");
      return { state: await statusDocument({ allowNetwork: true, budgetMs: DOCUMENT_BUDGET_MS }), ...counts };
    }

    /**
     * Claim one Trae account's daily reward.
     *
     * The stable account id prevents a stale row from claiming a replacement
     * that happens to have the same name.
     */
    case "xd.sourceCheckin": {
      const generation = loadGeneration;
      if (serviceStopped) throw panelError("the plugin stopped during check-in", "STOPPED");
      const source = typeof payload?.source === "string" ? payload.source : "";
      const accountId = payload?.accountId;
      const region = typeof payload?.region === "string" ? payload.region : "";
      if (source !== "trae") throw panelError("source must be trae", "INVALID");
      if (typeof accountId !== "string" || accountId === "" || region === "") throw panelError("accountId and region are required", "INVALID");
      if (!regionEnabled(source, region)) throw panelError("this source region is disabled", "INACTIVE");
      // One pass at a time: a single claim landing beside a running pass collects
      // an account that pass is about to reach, and both write today's record.
      // The growth run is a pass over the same accounts.
      if (checkinPassRunning || growthPassRunning) throw panelError("a check-in or growth pass is already running; wait for it to finish", "BUSY");
      // Taken, not only read, for the reason the pool's single claim states.
      const token = ++checkinPassToken;
      checkinPassRunning = true;
      const perAccountDevice = traePerAccountCheckinDevice();
      // Capped as a whole, like the pool's own check-in: the claim re-reads the
      // status first and each read carries a 30 s bound of its own. The guard is
      // released when the claim itself settles, not when the panel stops waiting:
      // releasing it at the timeout let a second click claim beside a step that
      // was still talking to the upstream.
      const work = (async () => {
        const outcome = await traeClaimOne(accountId, region, perAccountDevice);
        if (generation !== loadGeneration) throw panelError("the plugin stopped during check-in", "STOPPED");
        markTraeCheckinRow(accountId, region, outcome, perAccountDevice);
        return { state: await statusDocument({ allowNetwork: true, budgetMs: DOCUMENT_BUDGET_MS }), result: outcome };
      })();
      const answered = await settleWithin(work.finally(() => {
        if (token === checkinPassToken) checkinPassRunning = false;
      }), PANEL_STEP_BUDGET_MS);
      if (answered === undefined) throw panelError("the check-in did not finish in time; try again", "TIMEOUT");
      return answered;
    }

    case "xd.setSourceAccountState": {
      const source = payload?.source;
      const region = payload?.region;
      const accountId = payload?.accountId;
      const state = payload?.state;
      const regions = source === "trae" ? TRAE_REGIONS : source === "qoder" ? QODER_REGIONS : [];
      if (!regions.includes(region) || typeof accountId !== "string" || accountId === ""
        || !["enabled", "disabled", "removed", "restored"].includes(state)) {
        throw panelError("source, region, accountId and a known state are required", "INVALID");
      }
      const key = accountStateKey(source, region, accountId);
      const written = await mutateSettingsPatch(() => {
        const states = { ...sourceAccountStates() };
        const current = states[key]?.state;
        const rows = source === "trae" ? traeAccountRows : qoderAccountRows;
        const account = rows.find((row) => row.id === accountId && row.region === region);
        const listed = account !== undefined && current !== "removed";
        const allowed = state === "restored" ? current === "removed"
          : listed && (state !== "enabled" || current === "disabled");
        if (!allowed) throw panelError("source account was not found", "NOT_FOUND");

        const patch = { sourceAccountStates: states };
        if (state === "enabled" || state === "restored") {
          delete states[key];
          return patch;
        }
        states[key] = {
          source, region, id: accountId, state,
          ...(state === "removed" ? { label: account.label ?? accountId } : {}),
        };
        const preferenceKey = sourceRegionKey(source, region);
        const preference = settings.preferredSourceAccounts?.[preferenceKey];
        if (preference?.id === accountId || (typeof preference === "string" && preference === account.label)) {
          patch.preferredSourceAccounts = { ...settings.preferredSourceAccounts };
          delete patch.preferredSourceAccounts[preferenceKey];
        }
        return patch;
      });
      if (written !== true) throw panelError("the account setting could not be saved", "SAVE_FAILED");
      return await statusDocument({ allowNetwork: false });
    }


    /**
     * Pick which of a source's accounts serves its region.
     *
     * The label is the same one the panel's row was built from, and the
     * gateways re-read their credentials on every request, so this takes effect
     * from the next request on without restarting anything.
     */
    case "xd.preferSourceAccount": {
      const source = typeof payload?.source === "string" ? payload.source : "";
      const region = typeof payload?.region === "string" ? payload.region : "";
      const accountId = payload?.accountId;
      if (source !== "trae" && source !== "qoder") throw panelError("source must be trae or qoder", "INVALID");
      if (!(source === "trae" ? TRAE_REGIONS : QODER_REGIONS).includes(region)) {
        throw panelError("unknown region for this source", "INVALID");
      }
      if (typeof accountId !== "string" || !sourceAccountMayBePreferred(source, region, accountId)) {
        throw panelError("that account is not available for this source", "INVALID");
      }
      const stored = await savePreferredSourceAccount(source, region, accountId);
      if (stored !== true) throw panelError("the account choice could not be saved", "SAVE_FAILED");
      return await statusDocument({ allowNetwork: false });
    }
    case "xd.distribution": {
      const requested = payload?.distribution;
      const next = WORKBUDDY_DISTRIBUTIONS.includes(requested) ? requested : "priority";
      const stored = await saveSettings({ distribution: next });
      if (stored !== true) {
        throw panelError("the usage mode could not be written to the plugin settings file", "SAVE_FAILED");
      }
      core.pool.applyConfig({ distribution: next });
      return await statusDocument({ allowNetwork: false });
    }

    /**
     * The usage mode of one source. WorkBuddy's own mode is handled
     * above by the pool; a source gateway has no pool, it reads an ordered
     * credential list per request, so the mode is only a setting here.
     */
    case "xd.sourceDistribution": {
      const source = typeof payload?.source === "string" ? payload.source : "";
      if (!["trae", "qoder", DOUBAO_WORK_SOURCE].includes(source)) throw panelError("source must be trae, qoder or doubao-work", "INVALID");
      const mode = SOURCE_DISTRIBUTIONS.includes(payload?.distribution) ? payload.distribution : "priority";
      requireSettingsForEdit();
      const stored = await mutateSettings("sourceDistributions", (current) => {
        const next = { ...(current && typeof current === "object" && !Array.isArray(current) ? current : {}) };
        next[source] = mode;
        return next;
      });
      if (stored !== true) {
        throw panelError("the usage mode could not be written to the plugin settings file", "SAVE_FAILED");
      }
      return await statusDocument({ allowNetwork: false });
    }

    /** Apply only the field edited in this panel, using the latest saved settings. */
    case "xd.setAutoCheckin": {
      const keys = Object.keys(payload ?? {});
      const [key] = keys;
      const valid = key === "hours" ? Array.isArray(payload.hours)
        : (key === "enabled" || key === "perAccountDevice") && typeof payload[key] === "boolean";
      if (keys.length !== 1 || !valid) {
        throw panelError("edit one automatic check-in setting at a time", "INVALID");
      }
      requireSettingsForEdit();
      let modeChanged = false;
      const stored = await mutateSettings("autoCheckin", (current) => {
        modeChanged = key === "perAccountDevice" && (current?.perAccountDevice === true) !== payload.perAccountDevice;
        if (modeChanged && checkinPassRunning) {
          throw panelError("the check-in mode cannot change during a check-in pass", "BUSY");
        }
        return { ...current, [key]: key === "hours" ? normaliseCheckinHours(payload.hours) : payload[key] };
      });
      if (stored !== true) {
        throw panelError("the automatic check-in setting could not be written to the plugin settings file", "SAVE_FAILED");
      }
      applyAutoCheckin();
      if (modeChanged) {
        for (const row of traeAccountRows) {
          if (row.region === "cn") delete row.checkin;
        }
        await refreshSourceAccounts(loadGeneration);
      }
      return await statusDocument({ allowNetwork: false });
    }

    /**
     * Refresh every eligible account's token, by hand.
     *
     * There is no schedule behind this: the panel's button is the only thing
     * that runs it, which is what the user asked for. The pass itself is the
     * same one the check-in card's other controls use — `ensureFresh` decides
     * per account whether an upstream call is needed — so a token that still
     * has hours on it costs nothing and an international token that lives a
     * year is never touched.
     *
     * Bounded like every other network pass here: Trae alone spaces its
     * accounts, and a pass that outruns the budget records itself in the
     * document instead of leaving the button spinning.
     */
    case "xd.keepAlive": {
      await settleWithin(runKeepAlivePass(), REFRESH_PASS_BUDGET_MS);
      return await statusDocument({ allowNetwork: false });
    }

    /**
     * Run the daily pass now, by hand.
     *
     * The scheduled pass is silent by nature: it fires at an hour nobody is
     * watching, so a user who set 11:00 had nothing to look at and no way to
     * check the setting had taken. This runs exactly what the scheduler runs and
     * records it in the same place, so the panel's "last run" line answers for
     * both — and a user can see the result of a manual run immediately.
     *
     * Bounded like every other network pass here: Trae alone spaces its accounts
     * five seconds apart, so ten of them is a minute, and the host cuts a panel
     * call off well before that. So the pass starts now, the call answers with
     * whatever the budget allows, and a pass still running lands in the same
     * `autoCheckinLast` when it finishes — the panel picks it up on its next
     * refresh instead of the result being lost to a truncated call.
     */
    case "xd.runCheckinNow": {
      const pass = runCheckinPass({ manual: true });
      await settleWithin(pass, REFRESH_PASS_BUDGET_MS);
      return await statusDocument({ allowNetwork: false });
    }

    case "xd.setComposerPoints": {
      const stored = await saveSettings({ showComposerPoints: payload?.enabled === true });
      if (stored !== true) {
        throw panelError("the composer credits setting could not be written to the plugin settings file", "SAVE_FAILED");
      }
      return await statusDocument({ allowNetwork: false });
    }

    /**
     * Park or unpark one edition of one source (国内版 / 国际版).
     *
     * Same shape as the source switch above: a parked region keeps no gateway,
     * no scan and no provider row, and unparking waits for a real refresh so
     * the panel comes back with that region's accounts and models.
     */
    case "xd.setRegionEnabled": {
      const source = typeof payload?.source === "string" ? payload.source : "";
      const region = typeof payload?.region === "string" ? payload.region : "";
      const known = source === "trae" ? TRAE_REGIONS : source === "qoder" ? QODER_REGIONS : source === "workbuddy" ? REGIONS : undefined;
      if (known === undefined || !known.includes(region)) throw panelError("unknown source region", "INVALID");
      const key = sourceRegionKey(source, region);
      requireSettingsForEdit();
      const stored = await mutateSettings("disabledRegions", (current) => {
        const known = Array.isArray(current) ? current.filter((entry) => typeof entry === "string") : [];
        const parked = known.filter((entry) => entry !== key);
        if (payload?.enabled !== true) parked.push(key);
        return parked;
      });
      if (stored !== true) {
        throw panelError("the region switch could not be written to the plugin settings file", "SAVE_FAILED");
      }
      await applySettingsEverywhere(false);
      if (payload?.enabled === true) await refreshAll("region-on", true);
      else syncDeclaration();
      // The growth rows are per account and a parked region's accounts are not
      // part of the next read, so the cached answer no longer describes the pool.
      if (source === "workbuddy") dropGrowthRead();
      return await statusDocument({ allowNetwork: false });
    }

    /**
     * Switch one source on or off from the panel.
     *
     * Same settings key the host's own settings dialog writes, so the switch
     * state is shared: whichever surface changes it, the next document says the
     * same thing. Turning a source on waits for a real refresh so the panel
     * comes back with its gateways and accounts, not an empty strip.
     */
    case "xd.setSource": {
      const key = sourceSettingKey(payload?.source);
      if (key === undefined) throw panelError("unknown source", "UNSUPPORTED");
      const stored = await saveSettings({ [key]: payload?.enabled === true });
      if (stored !== true) {
        throw panelError("the source switch could not be written to the plugin settings file", "SAVE_FAILED");
      }
      // Settings drive everything downstream: reconcile the gateways, re-apply
      // the timers and republish, exactly as a host-driven change would.
      await applySettingsEverywhere(false);
      if (payload?.enabled === true) await refreshAll("source-on", true);
      else syncDeclaration();
      // Same reason as the region switch: the growth card lists WorkBuddy
      // accounts, and this switch decides whether there are any.
      if (payload?.source === "workbuddy") dropGrowthRead();
      return await statusDocument({ allowNetwork: false });
    }

    /**
     * Start a panel login and answer the URL to open.
     *
     * The URL is handed back rather than opened from here: the panel owns the
     * click, and it opens it through `shell.openExternal` the same way it opens
     * every other external address.
     */
    case "xd.startQoderLogin": {
      const region = payload?.region;
      if (!QODER_REGIONS.includes(region) || !regionEnabled("qoder", region)) throw panelError("Qoder region is inactive", "INACTIVE");
      sourceSignInStore();
      const session = startQoderLogin(region);
      qoderLogins.set(region, { session, at: Date.now() });
      return { authUrl: session.authUrl };
    }

    case "xd.pollQoderLogin": {
      const region = payload?.region;
      const pending = qoderLogins.get(region);
      const generation = loadGeneration;
      if (!pending || Date.now() - pending.at > 5 * 60_000) {
        qoderLogins.delete(region);
        throw panelError("the Qoder login link has expired; start again", "LOGIN_EXPIRED");
      }
      if (!regionEnabled("qoder", region)) throw panelError("Qoder region is inactive", "INACTIVE");
      pending.operation ??= (async () => {
        pending.credential ??= await pollQoderLogin(pending.session, undefined, sourceAccess.signal);
        if (!stillLoaded(generation) || qoderLogins.get(region) !== pending || !regionEnabled("qoder", region)) {
          throw panelError("this Qoder login is no longer active", "NO_LOGIN");
        }
        if (!pending.credential) return { status: "pending" };
        await sourceSignInStore().save("qoder", [pending.credential]);
        if (qoderLogins.get(region) === pending) qoderLogins.delete(region);
        if (!stillLoaded(generation)) throw panelError("the plugin stopped while adding the account", "STOPPED");
        await refreshAll("panel-login", false, true);
        return { status: "ok", nickname: pending.credential.name, state: await statusDocument({ allowNetwork: false }) };
      })().finally(() => { pending.operation = null; });
      return await pending.operation;
    }

    case "xd.saveSourceAccounts": {
      const source = payload?.source;
      const region = payload?.region;
      const regions = source === "trae" ? TRAE_REGIONS : source === "qoder" ? QODER_REGIONS : [];
      if (!regions.includes(region) || !regionEnabled(source, region)) throw panelError("account source region is inactive", "INACTIVE");
      const generation = loadGeneration;
      let credentials;
      let discovered = false;
      if (typeof payload?.text === "string") {
        if (Buffer.byteLength(payload.text, "utf8") > 32 * 1024) throw panelError("account JSON is larger than 32 KiB", "INVALID");
        credentials = parseSourceSignIns(source, payload.text, region);
        if (credentials.some(item => sourceSignInRegion(item) !== region)) throw panelError("imported accounts belong to another region", "INVALID");
      } else {
        if (source === "trae") resetTraeCredentialCache();
        else resetQoderCredentialCache();
        const found = source === "trae" ? await discoverTraeCredentials(undefined, [region]) : await discoverQoderCredentials(undefined, [region]);
        credentials = found.credentials;
        discovered = true;
      }
      if (!credentials.length) throw panelError("no local account found; sign in to the desktop app first", "NO_ACCOUNT");
      if (!stillLoaded(generation) || !regionEnabled(source, region)) throw panelError("account source is no longer active", "INACTIVE");
      const saved = discovered
        ? await sourceSignInStore().saveDiscovered(source, credentials)
        : await sourceSignInStore().save(source, credentials);
      if (saved.count === 0) throw panelError("no local account has a user ID; sign in to the desktop app again", "NO_ACCOUNT");
      if (!stillLoaded(generation)) throw panelError("the plugin stopped while saving accounts", "STOPPED");
      await refreshAll("panel-import", false, true);
      return { ...saved, state: await statusDocument({ allowNetwork: false }) };
    }

    case "xd.deleteSourceAccount": {
      const source = payload?.source;
      const rows = source === "trae" ? traeAccountRows : source === "qoder" ? qoderAccountRows : [];
      const row = rows.find(item => item.id === payload?.accountId && item.managed === true);
      if (!row) throw panelError("saved account was not found", "NO_ACCOUNT");
      const generation = loadGeneration;
      await sourceSignInStore().remove(source, row.id);
      if (!stillLoaded(generation)) throw panelError("the plugin stopped while deleting the account", "STOPPED");
      await refreshAll("panel-delete", false, true);
      if (!stillLoaded(generation)) throw panelError("the plugin stopped while deleting the account", "STOPPED");
      const remaining = source === "trae" ? traeAccountRows : qoderAccountRows;
      if (!remaining.some(item => item.id === row.id && item.region === row.region)) {
        const accountStateKeyForRow = accountStateKey(source, row.region, row.id);
        const stateCleared = await mutateSettings("sourceAccountStates", (current) => {
          if (current === null || typeof current !== "object" || Array.isArray(current)
            || current[accountStateKeyForRow] === undefined) return undefined;
          const next = { ...current };
          delete next[accountStateKeyForRow];
          return next;
        });
        if (stateCleared !== true) log("warn", "could not clear saved account state for " + accountLogTag(row.label));
        const key = sourceRegionKey(source, row.region);
        const saved = await mutateSettings("preferredSourceAccounts", current => {
          if (current?.[key]?.id !== row.id && current?.[key] !== row.label) return undefined;
          const next = { ...current };
          delete next[key];
          return next;
        });
        if (saved !== true) throw panelError("the deleted account choice could not be cleared", "SAVE_FAILED");
      }
      return { state: await statusDocument({ allowNetwork: false }) };
    }

    case "xd.startLogin": {
      const realm = payload?.realm === "global" ? "global" : "cn";
      const pending = { state: "", at: Date.now() };
      deviceLogins.set(realm, pending);
      try {
        const start = await startDeviceLogin(realm);
        if (deviceLogins.get(realm) === pending) {
          deviceLogins.set(realm, { state: start.state, at: Date.now() });
          return { realm, authUrl: start.authUrl };
        }
      } catch (error) {
        if (deviceLogins.get(realm) === pending) {
          deviceLogins.delete(realm);
          log("warn", "could not start a WorkBuddy sign-in: " + safeMessage(error));
        }
      }
      return { realm, authUrl: "" };
    }

    /**
     * Poll the login the panel started on this realm.
     *
     * A finished login is written as one of the plugin's own `.info` files and
     * the pool is rescanned, so the account appears in the panel and the
     * provider row without a reload. The second sign-in for an account already
     * present lands in a directory the pool already reads, so the directory set
     * does not change and `applyConfig` would not notice it: the scan is
     * explicit for that reason.
     */
    case "xd.pollLogin": {
      const generation = loadGeneration;
      const realm = payload?.realm === "global" ? "global" : "cn";
      const pending = deviceLogins.get(realm);
      if (!pending?.state) throw panelError("no login is waiting on this realm", "NO_LOGIN");
      if (Date.now() - pending.at > DEVICE_LOGIN_TTL_MS) {
        deviceLogins.delete(realm);
        throw panelError("the login link has expired; start again", "LOGIN_EXPIRED");
      }
      const answer = await pollDeviceLogin(realm, pending.state);
      if (deviceLogins.get(realm) !== pending) {
        throw panelError("this login is no longer waiting; start again", "NO_LOGIN");
      }
      if (answer.status !== "ok") return { status: "pending" };
      deviceLogins.delete(realm);
      const directory = ownSignInDir(dataPath);
      if (directory === "") {
        throw panelError("no plugin data directory to write the sign-in into", "NO_DATA_DIR");
      }
      await writeOwnSignIn(directory, answer.signIn);
      if (!stillLoaded(generation)) throw panelError("the plugin stopped while adding the account", "STOPPED");
      // A new account is not in a read taken before it landed.
      dropGrowthRead();
      await settleWithin(core.pool.rescan(), POOL_SCAN_BUDGET_MS);
      if (!stillLoaded(generation)) throw panelError("the plugin stopped while adding the account", "STOPPED");
      await refreshAll("panel-login", false, true);
      // The fresh document rides the answer. The panel adopts whatever a
      // channel hands back, and a login that answered with a name and nothing
      // else left the list painting the pool as it was before the account
      // landed: the user read "added" and saw no new row, which reads as a
      // failed add. The read is local, so it costs no request.
      return {
        status: "ok",
        nickname: answer.signIn.nickname,
        region: answer.signIn.region,
        state: await statusDocument({ allowNetwork: false }),
      };
    }

    /**
     * What the growth centre holds, claiming nothing.
     *
     * Read-only because two of the four steps are not idempotent: a make-up
     * card and a lottery draw are spent by running them. Showing the state
     * first is what lets the panel say "2 cards, yesterday missed" before the
     * user decides, rather than spending one and reporting it afterwards.
     */
    case "xd.growthDetails":
    case "xd.growthAction": {
      const account = core.pool.list().find((item) => item.id === payload?.id);
      if (!account || core.pool.isDisabled(account.id) || !regionEnabled("workbuddy", regionOf(account.credential.domain))) {
        throw panelError("this account is not available", "NO_ACCOUNT");
      }
      if (channel === "xd.growthDetails") {
        return { details: await core.pool.readAfterRefresh(account.id, (credential) =>
          core.client.growthAccountDetails(credential)) };
      }
      if (serviceStopped || growthPassRunning || checkinPassRunning) {
        throw panelError("a check-in pass is already running or stopped", "BUSY");
      }
      growthPassRunning = true;
      const token = ++growthPassToken;
      const generation = loadGeneration;
      try {
        const result = await core.pool.readAfterRefresh(account.id, (credential) => core.client.growthAccountAction(
          credential,
          payload.action,
          payload.value,
          () => {
            if (!stillLoaded(generation) || !workbuddyAccountEnabled(account)) {
              throw panelError("this account is no longer active", "INACTIVE");
            }
          },
        ));
        return { result };
      } finally {
        if (token === growthPassToken) {
          growthPassRunning = false;
          if (stillLoaded(generation)) {
            dropGrowthRead();
            probeCache.delete(account.id);
            scheduleRefresh("growth-action");
          }
        }
      }
    }

    case "xd.growthState": {
      const epoch = growthReadEpoch;
      const sequence = ++growthReadSequence;
      const answered = await settleWithin(readGrowthState(), PANEL_STEP_BUDGET_MS);
      if (answered === undefined) throw panelError("the growth state did not finish in time; try again", "TIMEOUT");
      // Rows from a previous pool can arrive after the user changed it.
      if (epoch !== growthReadEpoch) return { growth: growthRead, readEpoch: growthReadEpoch };
      const growth = { ...answered, readAt: Date.now() };
      if (sequence === growthReadSequence) growthRead = growth;
      return { growth, readEpoch: epoch };
    }

    // Growth and travel share accounts with the scheduled check-in, so the
    // two passes cannot run together.
    case "xd.growthRun": {
      if (serviceStopped) {
        return { state: await statusDocument({ allowNetwork: false }), running: true };
      }
      if (growthPassRunning || checkinPassRunning) {
        return { state: await statusDocument({ allowNetwork: false }), running: true };
      }
      growthPassRunning = true;
      // The run that owns the flag. A reload hands the flag to whatever the new
      // activation starts, and a stale run clearing it here would un-guard that
      // newer run; a stale run with nothing newer behind it still clears it, so a
      // run that outlived its activation cannot lock the card for good.
      const token = ++growthPassToken;
      // A run started after the service stopped gets a fresh signal: the stop
      // retired the run that was in flight then, not the ones still to come.
      // Without this re-arm every account here breaks out of its loop on the
      // inherited signal at once and the empty result is recorded as a finished
      // run - "0 tier(s), +0" for a pass that never asked.
      checkinAbort.abort();
      checkinAbort = new AbortController();
      checkinScope.enterWith(checkinAbort.signal);
      const generation = loadGeneration;
      const finished = (async () => {
        try {
          const growth = await claimAllGrowth();
          if (!stillLoaded(generation)) return growth;
          const travel = await travelAllAccounts();
          const counts = { ...growth, credit: growth.credit + travel.credit, travel };
          // Recorded here, not by the caller: a pass that outran the panel's
          // budget is still running, and its result has to appear in the next
          // document instead of being dropped with the timed-out wait.
          if (stillLoaded(generation)) {
            growthLast = { at: new Date().toISOString(), ...counts };
            scheduleRefresh("growth");
          }
          return counts;
        } finally {
          if (token === growthPassToken) growthPassRunning = false;
        }
      })();
      const counts = await settleWithin(finished, GROWTH_BUDGET_MS);
      if (counts === undefined) {
        return { state: await statusDocument({ allowNetwork: false }), running: true };
      }
      return { state: await statusDocument({ allowNetwork: false }), growth: counts };
    }

    case "xd.doctor":
      return await doctor();

    /**
     * Copy the doctor report.
     *
     * The panel page cannot do this itself: the host runs it in a window whose
     * session denies every permission except audio-only media, so
     * navigator.clipboard.writeText is refused before it reaches the platform
     * and the button could only ever report a failure. This side holds
     * `pi.clipboard`, which the `clipboard.write` permission unlocks.
     */
    case "xd.copyReport": {
      const text = payload?.text;
      if (typeof text !== "string" || text.length === 0) {
        throw panelError("copyReport needs the report text", "INVALID_TEXT");
      }
      await pi.clipboard.writeText(text);
      return { ok: true };
    }

    default:
      throw panelError("unsupported panel channel: " + String(channel), "UNSUPPORTED");
  }
}

// ---------------------------------------------------------------- lifecycle

function isolatedCheckinWorker(work, fallback, name) {
  return work.catch((error) => {
    const reason = safeMessage(error);
    log("warn", name + " check-in failed: " + reason);
    return { ...fallback, failed: 1, reason };
  });
}

/** A check-in pacing pause that ends as soon as the plugin is going away. */
function checkinPause(ms, explicitSignal) {
  const signal = explicitSignal ?? currentCheckinSignal();
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (typeof timer.unref === "function") timer.unref();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function runCheckinPass(options) {
  if (checkinPassRunning) return { running: true };
  if (serviceStopped) return { stale: true };
  if (growthPassRunning) return { running: true };

  const manual = options?.manual === true;
  const only = typeof options?.only === "string" ? options.only : "";
  const enabled = {
    workbuddy: activeRegions().includes("cn"),
    trae: activeTraeRegions().includes("cn"),
    doubao: doubaoCheckinAvailable(),
  };
  const want = (name) => enabled[name] && (only === "" || only === name);
  const withGrowth = only === "" && want("workbuddy");
  const generation = loadGeneration;
  checkinPassRunning = true;
  // After a reload only the owner of the running flag may release it.
  const token = ++checkinPassToken;
  checkinAbort.abort();
  checkinAbort = new AbortController();
  checkinScope.enterWith(checkinAbort.signal);

  const now = new Date();
  let slot = options?.slot;
  if (typeof slot !== "string" || slot === "") {
    slot = dueCheckinSlot(now, checkinHours(), autoCheckinSlots);
    if (!slot) {
      const { day, hour } = zonedDayHour(now);
      slot = checkinSlotId(day, hour);
    }
  }
  const started = { slot, claimed: 0, pending: true, workbuddy: want("workbuddy"), at: now.toISOString(), ...manual ? { manual: true } : {} };
  autoCheckinLast = started;
  // Reserve a full pass in memory now. Persist it on completion, including failures.
  const spendsSlot = only === "" && Object.values(enabled).some(Boolean);
  if (spendsSlot) autoCheckinSlots.add(slot);
  const reason = manual ? "manual-checkin" : "auto-checkin";
  scheduleRefresh(reason);
  const run = (source, claim) => {
    const counts = { claimed: 0, skipped: 0, failed: 0 };
    return want(source) ? isolatedCheckinWorker(claim(), counts, source) : counts;
  };
  try {
    const [pool, trae, doubao] = await Promise.all([
      run("workbuddy", claimAllCheckins),
      run("trae", traeCheckinAll),
      run("doubao", doubaoCheckinAll),
    ]);
    // Travel and growth share the domestic accounts and must run in sequence.
    if (!stillLoaded(generation)) return started;
    const travel = withGrowth
      ? await isolatedCheckinWorker(travelAllAccounts(), { departed: 0, claimed: 0, credit: 0 }, "travel")
      : undefined;
    if (!stillLoaded(generation)) return started;
    Object.assign(started, {
      claimed: pool.claimed,
      skipped: pool.skipped,
      failed: pool.failed,
      ...pool.reason === undefined ? {} : { reason: pool.reason },
      travel,
      ...(want("trae") ? { trae } : {}),
      ...(want("doubao") ? { doubao } : {}),
    });
    if (withGrowth) await checkinPause(GROWTH_AFTER_CHECKIN_MS);
    if (!stillLoaded(generation)) return started;
    if (withGrowth) {
      started.growth = await claimAllGrowth({ domesticOnly: !manual });
      started.growth.credit += travel.credit;
    }
    log("info", (manual ? "manual" : "automatic") + " check-in accounts collected: " + pool.claimed + " for " + slot);
  } catch (error) {
    started.error = safeMessage(error);
    log("warn", (manual ? "manual" : "automatic") + " check-in failed for " + slot + ": " + started.error);
  } finally {
    if (token === checkinPassToken) checkinPassRunning = false;
    delete started.pending;
  }
  if (stillLoaded(generation)) {
    if (spendsSlot) saveCheckinSlots();
    scheduleRefresh(reason);
  }
  return started;
}

/**
 * How long a check-in pass may run before it answers what it has and leaves the
 * rest to the background. Inside the host's command budget, with room for the
 * document that answers with it.
 */
const CHECKIN_BUDGET_MS = 15000;
/**
 * The other wide panel passes: a deliberate re-scan, one check-in step, and the
 * connection check. Each is capped as a whole rather than by adding up the
 * bounds of the calls inside it, and each answers from what has arrived.
 */
const RESCAN_BUDGET_MS = 20000;
const PANEL_STEP_BUDGET_MS = 20000;
/**
 * What a pass may spend on the document it answers with. The figures are read
 * from the caches the pass has just filled, so this buys the numbers, not the
 * reads: `allowNetwork: true` still probes inside this share.
 */
const DOCUMENT_BUDGET_MS = 4000;

// Answer before the host panel timeout; the existing poll follows the remaining work.
const GROWTH_BUDGET_MS = CHECKIN_BUDGET_MS;

/** Repair yesterday's streak, redeem unlocked tiers and use domestic draws. */
async function redeemAccountStreak(account) {
  const detail = emptyGrowthDetail();
  const result = { claimed: 0, credit: 0, energy: 0, detail };
  const signal = currentCheckinSignal();
  if (signal.aborted || !workbuddyAccountEnabled(account)) return result;
  // Repair first: a missed yesterday breaks the run, and the run is what unlocks
  // the tiers this function is about to redeem. A card is only spent when one is
  // actually held, so a pool with none never pays for the two reads.
  try {
    const cards = await core.pool.readAfterRefresh(account.id, (credential) => core.client.makeupCards(credential));
    if (signal.aborted || !workbuddyAccountEnabled(account)) return result;
    if (cards > 0 && await core.client.missedYesterday(account.credential)) {
      if (signal.aborted || !workbuddyAccountEnabled(account)) return result;
      const yesterday = zonedDay(-1);
      await core.client.useMakeupCard(account.credential, yesterday);
      detail.makeup += 1;
      log("info", "streak " + accountLogTag(account.label) + ": make-up card spent on " + yesterday);
    }
  } catch (error) {
    detail.failed += 1;
    log("warn", "streak " + accountLogTag(account.label) + ": make-up: " + safeMessage(error));
  }
  if (signal.aborted || !workbuddyAccountEnabled(account)) return result;
  let status;
  try {
    status = await core.client.growthStreakFull(account.credential);
  } catch (error) {
    detail.failed += 1;
    log("warn", "streak " + accountLogTag(account.label) + ": status failed: " + safeMessage(error));
    return result;
  }
  // A tier that fails is logged and left there. The upstream scheduler does not
  // count that as a failed account: locked and already-claimed tiers are normal,
  // and one redeem error must not paint the whole check-in as a failure.
  for (const tier of status.tiers) {
    if (tier.status !== "unlocked") continue;
    if (signal.aborted || !workbuddyAccountEnabled(account)) return result;
    try {
      const receipt = await core.client.redeemStreakTier(account.credential, tier.tier);
      result.claimed += 1;
      result.credit += receipt.credit;
      result.energy += receipt.energy;
      detail.streak += 1;
      log("info", "streak " + accountLogTag(account.label) + ": redeemed " + tier.tier + " (+" + receipt.credit + "c +" + receipt.energy + "e)");
    } catch (error) {
      detail.failed += 1;
      log("warn", "streak " + accountLogTag(account.label) + ": redeem " + tier.tier + " failed: " + safeMessage(error));
    }
  }
  // The international growth centre has no lottery module.
  if (regionOf(account.credential.domain) !== "cn") return result;
  if (signal.aborted || !workbuddyAccountEnabled(account)) return result;
  try {
    const chances = await core.client.lotteryChances(account.credential);
    for (let draw = 0; draw < chances; draw += 1) {
      if (signal.aborted || !workbuddyAccountEnabled(account)) return result;
      const prize = await core.client.drawLottery(account.credential);
      const credit = Number(prize.credit_granted ?? prize.reward_credit ?? prize.credit);
      if (Number.isFinite(credit)) result.credit += credit;
      detail.lottery += 1;
      log("info", "streak " + accountLogTag(account.label) + ": draw " + (draw + 1) + "/" + chances);
    }
  } catch (error) {
    detail.failed += 1;
    log("warn", "streak " + accountLogTag(account.label) + ": lottery: " + safeMessage(error));
  }
  return result;
}

/** Scheduled passes cover domestic accounts. Manual runs include both regions. */
async function claimAllGrowth({ domesticOnly = false } = {}) {
  const generation = loadGeneration;
  const counts = { streak: 0, credit: 0, failed: 0, detail: { accounts: 0, ...emptyGrowthDetail() } };
  // Counted, not flagged: the accounts this pass skips (disabled, the other
  // region) must not decide whether the second account waits. A `first` flag
  // turned the skip into a burst the moment the first account was off.
  let seen = 0;
  for (const account of core.pool.list()) {
    // The plugin is going away: the accounts left in the list are not worth an
    // upstream call each, because nothing will read the result.
    if (currentCheckinSignal().aborted) break;
    if (domesticOnly && regionOf(account.credential.domain) !== "cn") continue;
    if (!workbuddyAccountEnabled(account)) continue;
    // A sign-in the upstream refused answers every step below with the same
    // 401, and the hold that says so is only released by a new sign-in.
    if (signInRefused(account)) continue;
    if (seen > 0) await checkinPause(GROWTH_ACCOUNT_DELAY_MS);
    if (generation !== loadGeneration) break;
    if (!workbuddyAccountEnabled(account)) continue;
    seen += 1;
    counts.detail.accounts += 1;
    let collected = false;
    try {
      const streak = await redeemAccountStreak(account);
      if (generation !== loadGeneration) break;
      counts.streak += streak.claimed;
      counts.credit += streak.credit;
      if (streak.claimed > 0 || streak.credit > 0 || streak.detail.lottery > 0) collected = true;
      for (const [step, count] of Object.entries(streak.detail)) counts.detail[step] += count;
    } catch (error) {
      counts.failed += 1;
      counts.detail.failed += 1;
      log("warn", "streak failed for " + accountLogTag(account.label) + ": " + safeMessage(error));
    }
    // A claim changed this account's balance, so its cached probe is stale.
    if (collected) probeCache.delete(account.id);
  }
  return counts;
}

function emptyGrowthDetail() {
  return { makeup: 0, streak: 0, lottery: 0, failed: 0 };
}

/**
 * What the growth centre holds right now, without claiming anything.
 *
 * Read-only, so the panel can show the state before the user decides to spend
 * a make-up card or a draw: those two are the only steps of the pass that are
 * not idempotent, and a blind "run" would spend them without saying so.
 *
 * One row per account rather than one merged total. The streak, the tier it is
 * walking towards and the cards it holds are facts about one account, and a
 * total across them names no account: with two sign-ins the old merged line
 * showed whichever account was read last. The panel expands a row for the
 * tier detail behind it.
 *
 * One account's two reads run together and the accounts run together too,
 * like the credit probe: this is on demand, one button, and a serial pass over
 * several sign-ins would make the panel feel broken.
 */
async function readGrowthState() {
  const rows = [];
  let failed = 0;
  const wanted = core.pool.list().filter((account) =>
    !core.pool.isDisabled(account.id) && regionEnabled("workbuddy", regionOf(account.credential.domain))
    && !signInRefused(account));
  const reads = await Promise.all(wanted.map(async (account) => {
    try {
      let lotteryError;
      const lottery = regionOf(account.credential.domain) === "cn"
        ? core.pool.readAfterRefresh(account.id, (credential) => core.client.lotteryChances(credential)).catch((error) => { lotteryError = safeMessage(error); })
        : undefined;
      const [streak, chances] = await Promise.all([
        core.pool.readAfterRefresh(account.id, (credential) => core.client.growthStreakFull(credential)),
        lottery,
      ]);
      return { account, streak, chances, lotteryError };
    } catch (error) {
      log("warn", "growth state failed for " + accountLogTag(account.label) + ": " + safeMessage(error));
      return { account, error };
    }
  }));
  for (const read of reads) {
    const region = regionOf(read.account.credential.domain);
    if (read.error !== undefined) {
      failed += 1;
      rows.push({ id: read.account.id, label: read.account.label, region, failed: true });
      continue;
    }
    const streak = read.streak;
    if (read.lotteryError !== undefined) failed += 1;
    rows.push({
      id: read.account.id,
      label: read.account.label,
      region,
      days: streak.days,
      nextTier: streak.nextTier,
      nextTierRemaining: streak.nextTierRemaining,
      tiers: streak.tiers.filter((tier) => tier.status === "unlocked").length,
      tierList: streak.tiers,
      makeupCards: streak.makeupCards,
      lottery: read.chances,
      ...(read.lotteryError === undefined ? {} : { lotteryError: read.lotteryError }),
    });
  }
  return { accounts: rows.length, failed, rows };
}

/**
 * Whether an upstream refusal means "the day was already collected".
 *
 * Matched on the whole sentence, not on the bare word: a token or account
 * refusal often merely contains "already", and counting that as a benign skip
 * hides a real breakage from the last-run line and from the check-in summary
 * the user reads.
 */
function isAlreadyCheckin(error) {
  const message = safeMessage(error).toLowerCase();
  return message.includes("已签到") || message.includes("已经签到")
    || message.includes("already checked in") || message.includes("already signed in")
    || message.includes("already claimed") || message.includes("already received");
}

/**
 * Collect every account's daily reward.
 *
 * `claimed` is a reward collected on this pass. Already checked in is `skipped`,
 * including the upstream error that means the day was already collected.
 * `failed` is only a real error. Disabled accounts, switched-off regions and
 * inactive check-ins are left out.
 */
async function claimAllCheckins() {
  const generation = loadGeneration;
  const counts = { claimed: 0, skipped: 0, failed: 0 };
  // Counted, not flagged, for the reason `claimAllGrowth` documents: a skipped
  // first account must not turn the second one into a burst.
  let seen = 0;
  for (const account of core.pool.list()) {
    if (currentCheckinSignal().aborted) break;
    if (regionOf(account.credential.domain) !== "cn") continue;
    if (!workbuddyAccountEnabled(account)) continue;
    // The check-in is the pass that meets a refused sign-in first: the read
    // below is wrapped, so the account is held here and the growth and travel
    // passes that follow skip it without spending a call.
    if (signInRefused(account)) continue;
    if (seen > 0) await checkinPause(CHECKIN_ACCOUNT_DELAY_MS);
    if (generation !== loadGeneration) break;
    if (!workbuddyAccountEnabled(account)) continue;
    seen += 1;
    try {
      const before = await core.pool.readAfterRefresh(account.id, (credential) =>
        core.client.fetchCheckinStatus(credential));
      if (generation !== loadGeneration) break;
      if (!workbuddyAccountEnabled(account)) continue;
      if (!before.active) {
        counts.skipped += 1;
        continue;
      }
      if (before.todayCheckedIn) {
        probeCache.delete(account.id);
        counts.skipped += 1;
        continue;
      }
      await core.client.claimDailyCheckin(account.credential);
      if (generation !== loadGeneration) break;
      probeCache.delete(account.id);
      counts.claimed += 1;
    } catch (error) {
      if (isAlreadyCheckin(error)) {
        if (generation !== loadGeneration) break;
        probeCache.delete(account.id);
        counts.skipped += 1;
        continue;
      }
      counts.failed += 1;
      log("warn", "check-in failed for " + accountLogTag(account.label) + ": " + safeMessage(error));
    }
  }
  return counts;
}

/**
 * One account, one trip: at most one mutating call, no polling, no waiting.
 *
 * Returns what happened so the caller can count it; every failure path logs
 * and returns instead of throwing, so one bad account never stops the rest.
 */
async function travelOne(account) {
  const generation = loadGeneration;
  if (!workbuddyAccountEnabled(account)) return { outcome: "skipped" };
  let buddy = null;
  try {
    buddy = await core.client.fetchBuddyInfo(account.credential);
  } catch (error) {
    log("warn", "travel " + accountLogTag(account.label) + ": buddy-info: " + safeMessage(error));
    return { outcome: "failed" };
  }
  if (generation !== loadGeneration || !workbuddyAccountEnabled(account) || buddy === null) return { outcome: "skipped" };
  let status = null;
  try {
    status = await core.client.fetchTravelStatus(account.credential);
  } catch (error) {
    log("warn", "travel " + accountLogTag(account.label) + ": status: " + safeMessage(error));
    return { outcome: "failed" };
  }
  if (generation !== loadGeneration || !workbuddyAccountEnabled(account)) return { outcome: "skipped" };
  if (status.state === "arrived") {
    try {
      const reward = await core.client.claimTravelReward(account.credential);
      log("info", "travel " + accountLogTag(account.label) + ": claim ok record=" + status.recordId + " reward=" + reward);
      return { outcome: "claimed", credit: reward };
    } catch (error) {
      log("warn", "travel " + accountLogTag(account.label) + ": claim record=" + status.recordId + ": " + safeMessage(error));
      return { outcome: "failed" };
    }
  }
  if (status.state === "idle") {
    if (status.dailyLimitReached) {
      log("info", "travel " + accountLogTag(account.label) + ": skip (daily limit reached)");
      return { outcome: "skipped" };
    }
    try {
      await core.client.departTravel(account.credential, 4);
      log("info", "travel " + accountLogTag(account.label) + ": depart ok location=4");
      return { outcome: "departed" };
    } catch (error) {
      log("warn", "travel " + accountLogTag(account.label) + ": depart: " + safeMessage(error));
      return { outcome: "failed" };
    }
  }
  if (status.state === "traveling") {
    log("info", "travel " + accountLogTag(account.label) + ": skip (traveling record=" + status.recordId + ")");
    return { outcome: "skipped" };
  }
  log("info", "travel " + accountLogTag(account.label) + ": skip (unknown state " + JSON.stringify(status.state) + ")");
  return { outcome: "skipped" };
}

/**
 * Walk every eligible account once. Disabled / removed accounts stay out
 * (removal is already filtered by `list()`); international accounts have no
 * CN task system upstream, so they are skipped without a single call.
 */
async function travelAllAccounts() {
  const generation = loadGeneration;
  const counts = { departed: 0, claimed: 0, failed: 0, credit: 0 };
  // Counted, not flagged: a skipped first account must not decide whether the
  // second one waits.
  let seen = 0;
  for (const account of core.pool.list()) {
    if (currentCheckinSignal().aborted) break;
    if (!workbuddyAccountEnabled(account)) continue;
    if (regionOf(account.credential.domain) !== "cn") continue;
    // Every step of the travel chain reads and mutates on the same credential:
    // a refused sign-in fails the first one and would fail the rest.
    if (signInRefused(account)) continue;
    if (seen > 0) await checkinPause(TRAVEL_ACCOUNT_DELAY_MS);
    if (generation !== loadGeneration) break;
    if (!workbuddyAccountEnabled(account)) continue;
    seen += 1;
    try {
      const { outcome, credit } = await travelOne(account);
      if (generation !== loadGeneration) break;
      if (outcome === "skipped") continue;
      counts[outcome] += 1;
      if (outcome === "claimed") counts.credit += credit;
      if (outcome !== "failed") probeCache.delete(account.id);
    } catch (error) {
      // Counted like the other outcomes: logged but left out of the counts, a
      // failed travel round makes the summary say the pass found nothing to do
      // on an account it failed on.
      counts.failed += 1;
      log("warn", "travel failed for " + accountLogTag(account.label) + ": " + safeMessage(error));
    }
  }
  return counts;
}

/**
 * Claim today's Trae credits for every signed-in CN Trae account. Each account
 * is read first: one already checked in costs a single status call and no
 * mutation. International accounts have no check-in and are never contacted.
 * An expired token is skipped (the desktop app refreshes it while it runs).
 * Accounts are spaced 5 s ± 2 s apart, the pace the endpoint is proven with.
 */
async function traeCheckinAll() {
  const counts = { claimed: 0, skipped: 0, failed: 0 };
  const signal = currentCheckinSignal();
  if (!activeTraeRegions().includes("cn")) return counts;
  const desktopCandidates = traeStorageCandidates().filter((entry) => entry.source === "desktop");
  let found;
  try {
    found = await discoverSourceCredentials("trae", ["cn"]);
  } catch (error) {
    // Keep a discovery failure in this source's result so other workers can finish.
    const reason = safeMessage(error);
    log("warn", "[trae:cn] check-in could not read its sign-ins: " + reason);
    return { ...counts, failed: 1, reason };
  }
  const cnCredentials = sourceAccountsInPool("trae", "cn",
    found.credentials.filter((entry) => traeRegionOfCredential(entry) === "cn" && traeCheckinEligible(entry)), traeAccountId);
  const perAccountDevice = traePerAccountCheckinDevice();
  // One check-in per device per day, keyed on the x-device-id of the install
  // the sign-in came from. CN and SOLO are separate installs and can carry
  // different ids, so a spent device only covers the edition that reported it.
  const spentEditions = new Set();
  let index = 0;
  for (; index < cnCredentials.length; index += 1) {
    if (signal.aborted) break;
    const credential = cnCredentials[index];
    if (!perAccountDevice && spentEditions.has(credential.edition)) {
      markTraeCheckinRow(traeAccountId(credential), "cn", { outcome: "skipped", deviceCheckedIn: true }, perAccountDevice);
      counts.skipped += 1;
      continue;
    }
    if (index > 0) await checkinPause(Math.max(1000, TRAE_ACCOUNT_DELAY_MS + Math.round((Math.random() * 2 - 1) * TRAE_ACCOUNT_JITTER_MS)));
    if (signal.aborted) break;
    const result = await traeClaimFor(credential, desktopCandidates, perAccountDevice);
    if (signal.aborted) break;
    counts[result.outcome] += 1;
    if (result.outcome === "failed" && counts.reason === undefined && result.reason) counts.reason = safeMessage(result.reason);
    markTraeCheckinRow(traeAccountId(credential), "cn", result, perAccountDevice);
    // Once an account on this edition holds the device's daily claim, each
    // remaining account on the same edition can only be refused 9095. They are
    // skipped rather than failed: nothing went wrong, the day is simply spent.
    if (!perAccountDevice && result.deviceCheckedIn === true) spentEditions.add(credential.edition);
  }
  return counts;
}

/**
 * Collect the daily reward of every Doubao Work account.
 *
 * The single-account path owns the whole state machine (already done, pending
 * review, retry and the saved result), so this only runs it per account and
 * counts what the saved record says afterwards. One account at a time: each
 * walks a browser page for 10-20 s, and two at once would share one profile.
 */
async function doubaoCheckinAll() {
  const generation = loadGeneration;
  const counts = { claimed: 0, skipped: 0, failed: 0 };
  for (const listed of doubaoWorkAccountState?.accounts || []) {
    if (currentCheckinSignal().aborted) break;
    if (generation !== loadGeneration) break;
    // The source can be switched off, or a row checked in from its own card,
    // while the previous account runs; either replaces the whole state object.
    if (!doubaoCheckinAvailable()) break;
    const account = doubaoWorkAccountState.accounts.find((row) => row.id === listed.id);
    if (!account) continue;
    // A single-account click owns this row's running task; leave it alone.
    if (doubaoWorkCheckins.has(account.id)) {
      counts.skipped += 1;
      continue;
    }
    // Read the day per account: a pass that starts before midnight can reach
    // this account after it, and the saved row carries the day it ran for.
    const day = zonedDay();
    const before = account.checkin?.day === day ? account.checkin : undefined;
    const doneBefore = before?.todayCheckedIn === true;
    try {
      await performDoubaoWorkCheckin(account, false);
    } catch (error) {
      counts.failed += 1;
      if (counts.reason === undefined) counts.reason = safeMessage(error);
      log("warn", "check-in failed for " + accountLogTag(account.label) + ": " + safeMessage(error));
      continue;
    }
    if (generation !== loadGeneration) break;
    // `saveDoubaoAccountUpdate` replaces the state row, so the outcome is read
    // back from the fresh row rather than from the object handed in.
    const current = doubaoWorkAccountState?.accounts.find((row) => row.id === account.id);
    const saved = current?.checkin?.day === day ? current.checkin : undefined;
    if (saved?.status === "error") {
      counts.failed += 1;
      const reason = saved.message || "Doubao Work check-in failed";
      if (counts.reason === undefined) counts.reason = reason;
      log("warn", "check-in failed for " + accountLogTag(account.label) + ": " + reason);
      continue;
    }
    // Only a fresh claim counts as collected: "already" means the day was
    // collected before this pass, and "unavailable"/"pending" collected nothing.
    if (saved?.status === "success" && !doneBefore) counts.claimed += 1;
    else counts.skipped += 1;
  }
  return counts;
}

/**
 * One Trae account's daily credits: `{outcome, reason?}`.
 *
 * The status read comes first, so an account that already checked in costs one
 * GET and no mutation. An expired token never reaches the network (the desktop
 * app refreshes it while it runs); international accounts have no check-in and
 * are filtered out by the caller.
 */
async function traeClaimFor(credential, desktopCandidates, perAccountDevice) {
  const generation = loadGeneration;
  const accountId = traeAccountId(credential);
  const active = () => generation === loadGeneration && regionEnabled("trae", "cn")
    && sourceAccountEnabled("trae", "cn", accountId);
  if (!active()) return { outcome: "skipped" };
  const label = traeRowLabel(credential);
  if (sourceCredentialExpired(credential, Date.now())) {
    const reason = "token expired (open Trae to refresh it)";
    log("warn", "[trae:cn] check-in skipped for " + accountLogTag(label) + ": " + reason);
    return { outcome: "skipped", reason };
  }
  let identityRead;
  const identity = () => identityRead ??= resolveTraeIdentity(desktopCandidates, credential.edition);
  const client = new TraeSoloUpstreamClient({
    credential: async () => credential,
    identity: async () => {
      const resolved = await identity();
      if (!active()) throw new Error("Trae check-in cancelled");
      return resolved;
    },
  });
  try {
    const deviceId = perAccountDevice
      ? traeCheckinDeviceIdOf(await identity(), accountId) : undefined;
    const status = await client.fetchCheckinStatus(undefined, deviceId);
    if (!active()) return { outcome: "skipped" };
    // An account whose check-in program is off has nothing to claim. The panel
    // reads the same flag to disable its button, and the WorkBuddy batch gates
    // on `active` too; without this the batch would send a pointless mutation
    // and count a refusal against an account that is simply not enrolled.
    if (status.code === 0 && status.enable === false) return { outcome: "skipped" };
    // The account's own reward for today already exists: nothing to do. The
    // panel is told so it can stop offering the click after a claim made in the
    // desktop app, not only after one it sent itself.
    if (status.code === 0 && status.checkedIn) return { outcome: "skipped", todayCheckedIn: true };
    // One check-in per device per day: when this machine already claimed for
    // another account, a claim for this one can only be refused (9095), so it
    // is not sent at all and the card says whose day is spent.
    if (status.code === 0 && status.didCheckedIn) return { outcome: "skipped", deviceCheckedIn: true };
    const claim = status.code === 0 ? await client.claimCheckin(undefined, deviceId) : status;
    if (generation !== loadGeneration) return { outcome: "skipped" };
    if (claim.code === 0) return { outcome: "claimed" };
    // 9095 here is the same device rule, raced: another window (or the Trae app
    // itself) claimed between the read and the write. A benign refusal about
    // the device, not a broken account.
    if (claim.code === TRAE_CHECKIN_DEVICE_CLAIMED) {
      log("info", "[trae:cn] check-in already used by this device for " + accountLogTag(label) + ": " + safeMessage(claim.message ?? ""));
      return { outcome: "skipped", deviceCheckedIn: true };
    }
    let reason = traeCheckinReason(claim);
    if (claim.code === 9074 && (await identity()).deviceIdIsFallback) reason += " - open the Trae desktop app and sign in again to refresh the device ID";
    log("warn", "[trae:cn] check-in refused for " + accountLogTag(label) + ": " + reason);
    return { outcome: "failed", reason };
  } catch (error) {
    if (!active()) return { outcome: "skipped" };
    const reason = safeMessage(error);
    log("warn", "[trae:cn] check-in failed for " + accountLogTag(label) + ": " + reason);
    return { outcome: "failed", reason };
  }
}

/** Record a single claim in the cached source row the panel reads back. */
function markTraeCheckinRow(id, region, outcome, perAccountDevice = traePerAccountCheckinDevice()) {
  const checkedToday = outcome?.outcome === "claimed" || outcome?.todayCheckedIn === true;
  if (!checkedToday && outcome?.deviceCheckedIn !== true) return;
  const row = traeAccountRows.find((entry) => entry.id === id && entry.region === region);
  if (row === undefined) return;
  const sharedDeviceUsed = !perAccountDevice
    && (outcome?.outcome === "claimed" || outcome?.deviceCheckedIn === true);
  const affected = sharedDeviceUsed && row.edition
    ? traeAccountRows.filter((entry) => entry === row || (entry.checkin && entry.region === region && entry.edition === row.edition))
    : [row];
  for (const entry of affected) {
    sourceRowReads.delete(entry);
    delete entry.checkinError;
    entry.checkin = {
      ...entry.checkin ?? { active: true, todayCheckedIn: false },
      day: zonedDay(),
      ...entry === row && checkedToday ? { active: true, todayCheckedIn: true } : {},
      ...outcome.deviceCheckedIn === true || sharedDeviceUsed ? { deviceCheckedIn: true } : {},
    };
  }
}

/** The one Trae account a panel row names, or a refusal that says why. */
async function traeClaimOne(id, region, perAccountDevice) {
  if (region !== "cn") throw panelError("Trae check-in is CN-only", "INVALID");
  const generation = loadGeneration;
  const found = await discoverSourceCredentials("trae", [region]);
  if (!stillLoaded(generation)) throw panelError("the plugin stopped during check-in", "STOPPED");
  const credential = found.credentials.find((entry) => traeAccountId(entry) === id && traeCheckinEligible(entry));
  if (credential === undefined) throw panelError("unknown Trae account", "NOT_FOUND");
  if (!sourceAccountEnabled("trae", region, id)) throw panelError("this account is disabled", "INACTIVE");
  const desktopCandidates = traeStorageCandidates().filter((entry) => entry.source === "desktop");
  const result = await traeClaimFor(credential, desktopCandidates, perAccountDevice);
  if (result.outcome === "failed") throw panelError(result.reason ?? "Trae refused the check-in", "UPSTREAM");
  return result;
}

/**
 * One look at the schedule: collect the daily reward when a slot is due.
 *
 * The slot is recorded BEFORE the claim, so a failed pass is not retried all
 * day — the upstream is down or the account is rate-limited, and hammering it
 * would only add noise. Tomorrow's slot is a fresh chance either way.
 */
async function autoCheckinTick(now) {
  if (!autoCheckinEnabled()) return undefined;
  const when = now === undefined ? new Date() : now;
  if (!activeRegions().includes("cn") && !activeTraeRegions().includes("cn") && !doubaoCheckinAvailable()) return undefined;
  const slot = dueCheckinSlot(when, checkinHours(), autoCheckinSlots);
  if (slot === undefined) return undefined;
  // A pass the user started by hand is already running. The slot stays unclaimed
  // rather than being marked done, so the next tick collects it — the alternative
  // is two passes at once, and the log describing whichever finished last.
  if (checkinPassRunning) {
    log("info", "scheduled check-in deferred: a pass is already running");
    return autoCheckinLast;
  }
  // The same pass "run now" runs, which is what collects
  // the streak bonus. It records the slot and the log, and
  // it owns the re-entry guard, so this tick must not keep a second copy of either.
  return await runCheckinPass({ slot });
}

function startAutoCheckin() {
  if (autoCheckinTimer !== null) return;
  // Double insurance beside onLoad's own checks: a timer armed here after the
  // teardown stopped the previous one would outlive the activation and keep
  // firing passes nothing is serving any more.
  if (serviceStopped) return;
  autoCheckinTimer = setInterval(() => {
    autoCheckinTick().catch((error) => log("warn", "scheduled check-in failed: " + safeMessage(error)));
  }, CHECKIN_POLL_MS);
  // Background duty, so it must never hold the process open.
  if (typeof autoCheckinTimer.unref === "function") autoCheckinTimer.unref();
}

function stopAutoCheckin() {
  if (autoCheckinTimer === null) return;
  clearInterval(autoCheckinTimer);
  autoCheckinTimer = null;
}

/** Follow the switch: one timer exists exactly while automatic check-in is on. */
function applyAutoCheckin() {
  if (settings.enabled !== false && autoCheckinEnabled()) startAutoCheckin();
  else stopAutoCheckin();
}

/**
 * Refresh every eligible account's token, by hand.
 *
 * `ensureFresh` decides per account whether an upstream call is needed, so an
 * account whose token still has hours on it costs nothing and an international
 * token that lives a year is never touched. What the pass buys is the account
 * nobody has used since its token expired: without it that account is refreshed
 * by the first request that arrives, which pays the round trip on the user's
 * own turn and, when the refresh token is dead too, fails that turn instead of
 * this one.
 *
 * Disabled and switched-off-region accounts stay out, matching every other
 * pass: a parked account is parked on purpose.
 */
async function keepAliveTokens() {
  const generation = loadGeneration;
  const counts = { refreshed: 0, fresh: 0, failed: 0, noToken: 0 };
  for (const account of core.pool.list()) {
    // The service is going away: nothing will read the tokens this refreshes.
    if (!stillLoaded(generation)) break;
    if (!workbuddyAccountEnabled(account)) continue;
    // A sign-in the upstream refused cannot be refreshed: the hold says so, and
    // spending the sweep's one call per account on it would report a failure for
    // a condition the panel already explains.
    if (signInRefused(account)) continue;
    const outcome = await core.pool.ensureFresh(account);
    // The panel has no separate bucket for a refusal: it is a failed refresh
    // just like a timeout, and the sign-in hold explains the difference.
    const bucket = outcome === "refused" ? "failed" : outcome;
    counts[bucket] = (counts[bucket] ?? 0) + 1;
  }
  return counts;
}

/** Run one keep-alive pass and record it for the panel. */
async function runKeepAlivePass() {
  if (serviceStopped) return null;
  const generation = loadGeneration;
  const counts = await keepAliveTokens();
  // A reload while the pass runs must leave it writing nothing: the flag and the
  // pool it would describe belong to the load that just took over.
  if (stillLoaded(generation)) {
    keepAliveLast = { at: new Date().toISOString(), ...counts };
    scheduleRefresh("keep-alive");
  }
  return counts;
}

/**
 * Re-read the sign-ins on a timer while the service runs.
 *
 * The pool scans at load, when the panel opens and when it runs dry. None of
 * those happens between two account switches in the desktop client, and the
 * global client keeps one live file: the sign-in that was overwritten in that
 * gap was never read, so it could not be archived either. A read this often is
 * what turns "the account I had before" into one the pool still holds.
 *
 * Chained rather than an interval, so a slow walk is followed by one pause
 * instead of a queue of walks on top of each other.
 */
function startAccountWatch() {
  if (accountWatchTimer !== null || serviceStopped || activeRegions().length === 0) return;
  const read = () => {
    accountWatchTimer = null;
    if (serviceStopped) return;
    if (activeRegions().length > 0) {
      core.pool.scan().catch((error) => log("warn", "account re-read failed: " + safeMessage(error)));
    }
    startAccountWatch();
  };
  accountWatchTimer = setTimeout(read, ACCOUNT_WATCH_MS);
  // Background duty, so it must never hold the process open.
  if (typeof accountWatchTimer.unref === "function") accountWatchTimer.unref();
}

function stopAccountWatch() {
  if (accountWatchTimer === null) return;
  clearTimeout(accountWatchTimer);
  accountWatchTimer = null;
}

/**
 * Bring the declaration up to date BEFORE the host can act on it.
 *
 * The host validates a plugin's manifest and only then spawns its process, so
 * anything written during onLoad is visible on the NEXT load. Publishing at the
 * earliest point the plugin runs means a restart is always enough, and the
 * panel says so when the declaration could not be written.
 *
 * Note this is the only place the roster is fetched during load; opening the
 * panel does not trigger detection of its own.
 */
async function publishDeclarationEarly() {
  const generation = loadGeneration;
  await adoptHostSettings();
  if (!stillLoaded(generation)) return;
  // The external provider names decide which of this plugin's labels need a
  // pool tag. Read them before the declaration below is built; a host that
  // cannot answer leaves the empty set and the previous behaviour.
  await settleWithin(refreshExternalModels(), 1500);
  if (!stillLoaded(generation)) return;
  // Published while disabled too: a manifest still carrying provider rows would
  // have the host offer a gateway this run never starts, until something else
  // rewrote it. `syncDeclaration` clears the rows when every source is off,
  // which is what `enabled: false` means here.
  if (settings.enabled === false) {
    // A reload can leave the previous activation's Trae/Qoder gateways bound:
    // they are deliberately not closed by `onLoad`, and this branch returns
    // before the reconcilers. Closing them here keeps a disabled plugin from
    // serving through a loopback endpoint the panel says is off.
    const deadline = Date.now() + LOAD_BOOTSTRAP_BUDGET_MS;
    const left = () => Math.max(0, deadline - Date.now());
    await settleWithin(reconcileTraeGateways(), left());
    if (!stillLoaded(generation)) return;
    await settleWithin(reconcileQoderGateways(), left());
    if (!stillLoaded(generation)) return;
    await stopDoubaoWorkGateway();
    if (!stillLoaded(generation)) return;
    const cleared = syncDeclaration();
    if (cleared.ok !== true) log("warn", "declaration not cleared: " + String(cleared.error));
    if (settings === unreadSettings) scheduleRefresh("first-settings");
    return;
  }
  await startGateways(generation, "load");
  if (!stillLoaded(generation)) return;
  const written = syncDeclaration();
  if (written.ok !== true) log("warn", "declaration not written: " + String(written.error));
  // The count, not the path: the panel footer is the place that says where the
  // plugin lives, and a log line that read "undefined" looked like a broken path.
  else if (written.changed === true) log("info", "declaration updated at load time; providers: " + written.providerCount);
}

// Opening gateways shares a deadline. The roster has its own budget so a
// slow directory still leaves time to publish the models already available.
async function startGateways(generation, reason) {
  const loading = reason === "load";
  applySettingsToCore();
  if (!loading) startAccountWatch();

  const deadline = Date.now() + (loading ? LOAD_BOOTSTRAP_BUDGET_MS : SERVICE_BOOTSTRAP_BUDGET_MS);
  const settle = (work) => settleWithin(work, Math.max(0, deadline - Date.now()));
  await settle(reconcileTraeGateways());
  if (!stillLoaded(generation)) return;
  await settle(reconcileQoderGateways());
  if (!stillLoaded(generation)) return;
  await settle(reconcileDoubaoWorkGateway());
  if (!stillLoaded(generation)) return;
  if (activeRegions().length > 0) await settle(core.pool.scan());
  if (!stillLoaded(generation)) return;
  await settle(startRuntimes());
  if (!stillLoaded(generation)) return;

  await settleWithin(Promise.all(Array.from(runtimes.values(), async (runtime) => {
    try {
      await refreshRuntime(runtime, reason, loading || !catalogFresh(runtime));
    } catch (error) {
      if (!stillLoaded(generation) || runtime.stopped) return;
      runtime.lastError = safeMessage(error);
      log("warn", runtime.region + " failed to start" + (loading ? " during load" : "") + ": " + runtime.lastError);
    }
  })), loading ? LOAD_ROSTER_BUDGET_MS : SERVICE_ROSTER_BUDGET_MS);
}

async function onServiceStart() {
  // A stop can land while any await below is open. Everything this hook starts
  // belongs to the activation that asked for it, so every step past an await
  // checks that the activation is still the current one.
  const generation = loadGeneration;
  serviceStopped = false;
  // No re-arm here on purpose: a pass that was running when the service stopped
  // has been retired, and re-arming here let it finish its account loops and
  // perform the claims nobody would read. The entries re-arm for themselves,
  // which is what keeps a hand-started pass after a stop working.
  if (warmAbort.signal.aborted) warmAbort = new AbortController();
  // The host cannot cancel a setSettings call already in flight. Let it land
  // before this activation reads, or storage can move behind its cached copy.
  await writeChain;
  if (!stillLoaded(generation)) return;
  await adoptHostSettings();
  if (!stillLoaded(generation)) return;
  if (settings.enabled === false) {
    // Published anyway: a manifest left carrying provider rows would keep the
    // host offering a gateway this run will never start. The previous
    // activation's Trae/Qoder gateways are closed for the same reason.
    reconcileRuntimes();
    stopAccountWatch();
    stopAutoCheckin();
    const deadline = Date.now() + SERVICE_BOOTSTRAP_BUDGET_MS;
    const left = () => Math.max(0, deadline - Date.now());
    await settleWithin(reconcileTraeGateways(), left());
    if (!stillLoaded(generation)) return;
    await settleWithin(reconcileQoderGateways(), left());
    if (!stillLoaded(generation)) return;
    await stopDoubaoWorkGateway();
    if (!stillLoaded(generation)) return;
    syncDeclaration();
    if (settings === unreadSettings) {
      scheduleRefresh("first-settings");
      return;
    }
    log("info", "plugin disabled in settings; the provider host stays down");
    return;
  }
  await startGateways(generation, "service");
  if (!stillLoaded(generation)) return;
  syncDeclaration();
  // Warm the auxiliary per-account caches now, so the first panel open can
  // answer from cache instead of waiting on billing detection.
  scheduleRefresh("service-start");
}

async function onServiceStop() {
  serviceStopped = true;
  resetDiscoveryCaches();
  core.pool?.clear();
  probeCache.clear();
  dropGrowthRead();
  deviceLogins.clear();
  qoderLogins.clear();
  // Retires every pass this activation still has in flight: each one checks the
  // generation after its next await and gives up instead of re-opening what
  // this teardown is closing.
  loadGeneration += 1;
  // A check-in pass is never awaited by this hook, so it has to be told to stop:
  // its per-account loops and pacing pauses both read this flag.
  checkinAbort.abort();
  if (refreshTimer !== null) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  refreshPending = false;
  // The slot is released here as well as by the pass that holds it: a pass
  // suspended in a network await keeps it for up to the remainder of its budget,
  // and the freshly loaded plugin's first background pass was dropped for that
  // whole window while the panel polled for something that was never coming.
  refreshInflight = null;
  stopAutoCheckin();
  stopAccountWatch();
  abortWarmups();
  // A retry that outlived this stop would fire into the activation that follows
  // it and trigger a full refresh pass nobody asked for.
  clearModelRetries();
  const closing = Array.from(runtimes.values()).map(trackRuntimeStop);
  runtimes.clear();
  // A bind still in flight belongs to this activation; its owner releases it
  // through the post-await check in `startRuntimes` or the refresh pass.
  retireStartingGateways();
  for (const gateways of [traeGateways, qoderGateways]) {
    for (const entry of gateways.values()) closing.push(retireSourceRuntime(entry));
    gateways.clear();
  }
  closing.push(stopDoubaoWorkGateway());
  // The failures belong to the activation that produced them: a source reloaded
  // into a working state must not keep reading as failed, and a region whose
  // close above was deliberate is not a drift.
  gatewayStartFailures.clear();
  sourceStartFailures.clear();
  await Promise.all(closing);
}

/**
 * Register the command that opens the panel.
 *
 * The command is optional plumbing for older hosts: a host without the command
 * API still opens the panel through its own UI, so a failure here is logged and
 * otherwise ignored.
 */
async function registerPanelCommand() {
  if (!pi.commands || typeof pi.commands.register !== "function") return;
  try {
    await pi.commands.register({
      id: OPEN_PANEL_COMMAND,
      title: "WTQ Pool: Open panel",
      category: "WTQ Pool",
      keywords: ["wtq", "workbuddy", "trae", "qoder", "doubao", "豆包", "账号池", "积分", "签到", "面板"],
      run: async () => {
        if (!pi.ui || typeof pi.ui.openPanel !== "function") throw new Error("this host has no plugin panel");
        await pi.ui.openPanel({ title: "WTQ Pool" });
      },
    });
  } catch (error) {
    log("warn", "panel command registration failed: " + safeMessage(error));
  }
}

async function onLoad() {
  // Cleared here, not only in `onServiceStart`: `publishDeclarationEarly` below
  // starts the gateways, and every creator refuses to run while this is set.
  serviceStopped = false;
  const generation = ++loadGeneration;
  settings = unreadSettings;
  resetDiscoveryCaches();
  // The host's model list and the manifest copy are per-activation views: a
  // reload can follow a change to either, and a set kept from the previous
  // activation answered with labels the host no longer loaded.
  externalModels = { texts: new Set(), ids: new Set(), providerIds: new Set(), at: 0, known: false, available: true };
  externalModelsInFlight = null;
  manifestCache = undefined;
  // Per-load state, cleared here as well as on unload: a reload can replace
  // this activation without its unload finishing, and a new activation must
  // not inherit holds keyed to sign-ins it never read.
  resetSourceActivationState();
  probeCache.clear();
  deviceLogins.clear();
  qoderLogins.clear();
  core.pool?.clear();
  // A reload can arrive without the previous unload. Abort the pass it still
  // has and stop its timers. The Trae and Qoder gateways are left alone:
  // `onUnload` closes them, and clearing the maps here dropped those
  // directories with them, which took the provider rows back out of the manifest
  // until the next warm-up. The WorkBuddy runtimes are retired further below,
  // once this load has a core they can be rebuilt against.
  checkinAbort.abort();
  cancelDoubaoWorkCheckins();
  abortWarmups();
  stopAutoCheckin();
  stopAccountWatch();
  clearModelRetries();
  if (refreshTimer !== null) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  refreshPending = false;
  refreshInflight = null;
  checkinAbort = new AbortController();
  // A reload is this plugin's restart, so the check-in bookkeeping starts clean:
  // a pass lost to a crash or reload must be re-attempted on the next tick, and
  // every claim re-reads today's state first, so re-running a slot collects only
  // what was never collected. The slots a pass that RAN TO ITS END collected are
  // the exception - they are re-read from disk below, so a restart after the
  // morning hour no longer runs the whole pass again. A stale pass from the
  // previous activation is still running in the background; the generation
  // guards keep its finally from touching these reset values.
  checkinPassRunning = false;
  autoCheckinSlots.clear();
  autoCheckinLast = null;
  keepAliveLast = null;
  // The growth card's own bookkeeping starts clean with the rest: a run lost to
  // the reload is still in flight, and its `finally` clears the flag it took.
  growthPassRunning = false;
  growthLast = null;
  dropGrowthRead();
  // Built before the first await, so a panel invoke that lands while this load
  // is between its awaits never meets a half-loaded engine: the host dispatches
  // to this process as soon as it is up, and `statusDocument` reaching a pool
  // that is still undefined answered the panel with a TypeError. The
  // settings-dependent fields are provisional until then; `adoptHostSettings`
  // re-applies them before anything serves.
  // The client is built first because the pool refreshes tokens through it.
  core.client = new WorkBuddyUpstreamClient();
  core.pool = new WorkBuddyAccountPool({
    regions: [],
    client: core.client,
    cooldownMs: cooldownMs(),
    distribution: distributionSetting(),
    // Asked lazily: the host hands out the data path below, after this pool
    // exists, and the archive is only needed once a scan runs.
    dataPath: () => dataPath,
    logger: {
      info: (...args) => log("info", gatewayLogLine("", args)),
      warn: (...args) => log("warn", gatewayLogLine("", args)),
      error: (...args) => log("error", gatewayLogLine("", args)),
    },
  });
  // A previous load's warm-ups were aborted on the way out; this one gets a
  // controller of its own so its warm-ups can be stopped the same way.
  warmAbort = new AbortController();
  // A reload can arrive without the previous unload, and that activation's
  // WorkBuddy shims are still listening. Each closed over the pool and client
  // that were just replaced, so without this every later settings application,
  // preference, disable, credit reserve and scan went to objects nothing served
  // while `statusDocument` read the new ones. Retiring them here makes the
  // declaration pass below rebuild them against this core. The Trae and Qoder
  // maps are deliberately left alone: their gateway options are closures over
  // module-level functions, and clearing them dropped directories the next
  // warm-up had not yet read back.
  for (const runtime of Array.from(runtimes.values())) trackRuntimeStop(runtime);
  runtimes.clear();
  // A bind that outlived the previous activation must not make this one skip
  // its own start; its owner closes it after seeing the new generation.
  retireStartingGateways();
  // A write issued by the previous activation may already be inside the host.
  // Waiting here makes the read below the last word rather than a stale copy.
  await writeChain;
  if (!stillLoaded(generation)) return;
  await adoptHostSettings();
  // The teardown can run while this load is still between its awaits. An
  // activation disabled a moment after it started would otherwise register its
  // service and its check-in timer into a load that is already
  // gone, and nothing would ever stop them. Every step past this point is
  // re-checked the same way.
  if (!stillLoaded(generation)) return;
  try {
    packageRoot = __dirname;
  } catch {
    packageRoot = "";
  }
  // Fixed before any gateway can answer a request: this is the copy the host
  // loaded, and every Max decision is made against it rather than against what
  // this process writes afterwards.
  captureHostWindows();
  let nextDataPath;
  try {
    nextDataPath = await pi.plugin.getDataPath();
  } catch (error) {
    nextDataPath = "";
    log("warn", "no plugin data path: " + safeMessage(error));
  }
  if (!stillLoaded(generation)) return;
  dataPath = nextDataPath;
  sourceSignIns = null;
  // Read before the check-in timer can start: the timer's first tick would
  // otherwise re-run a day an earlier run already collected.
  loadCheckinSlots();
  if (!stillLoaded(generation)) return;
  // Reload right away when a previous id's file was taken over: the settings
  // were read above, before the copy existed, and a load that publishes the
  // declaration first would publish it with the defaults.
  const adoptedPreviousData = await adoptPreviousDataDir();
  if (!stillLoaded(generation)) return;
  if (adoptedPreviousData) await adoptHostSettings();
  if (!stillLoaded(generation)) return;
  if (settings.distribution === "sticky") await saveSettings({ distribution: "priority" });
  if (!stillLoaded(generation)) return;
  pi.services.register({ id: SERVICE_ID, start: onServiceStart, stop: onServiceStop });
  // The command is a convenience; the provider declaration must not wait on a
  // host command service that is slow to answer.
  await settleWithin(registerPanelCommand(), 1000);
  if (!stillLoaded(generation)) return;
  // The host pushes a settings document whenever the user edits this plugin in
  // its own settings UI. Without this listener those edits only took effect
  // after a full plugin reload.
  subscribeToHostSettings();
  await publishDeclarationEarly();
}

async function onUnload() {
  // First thing, so any pass already suspended in a network await gives up at
  // its next check instead of re-opening what this teardown is about to close.
  loadGeneration += 1;
  stopAutoCheckin();
  stopAccountWatch();
  abortWarmups();
  try {
    syncDeclaration();
  } catch (error) {
    log("warn", "could not publish the declaration during unload: " + safeMessage(error));
  }
  const stopped = onServiceStop();
  resetSourceActivationState();
  unsubscribeFromHostSettings();
  // Everything above is synchronous on purpose: a reload can begin before this
  // teardown returns, and state detached after an await would belong to the new
  // activation by then. The host removes this plugin's commands itself once the
  // unload hook returns, so no RPC is awaited here.
  await stopped;
}

function composerPointsEnabled() {
  return settings.showComposerPoints === true;
}

/** The model rows behind the chip's two possible spellings: alias or wire id. */
function composerModels() {
  const rows = [];
  // The chip carries a label the host read from the manifest, so the host's own
  // copied declaration is where that text is resolved - not the file this
  // process rewrites after startup. The host re-reads the manifest only on its
  // next load, so its copy is one generation behind whenever a label changed;
  // resolving against the file then matches nothing the chip can print.
  //
  // Rows the host has not seen yet are added from the file: a provider installed
  // while the app runs is not selectable until the next load, but a selected
  // model from the previous generation still has to resolve.
  const host = hostManifestProviders();
  const live = manifestProviders();
  // The credits poll waits for a context window from the live catalog or the host.
  const liveWindows = new Map();
  for (const provider of live) {
    const providerId = String(provider?.id || "");
    if (providerId === "") continue;
    for (const model of Array.isArray(provider.models) ? provider.models : []) {
      const modelId = String(model?.id || "").trim();
      const contextWindow = positiveInteger(model?.contextWindow, 0);
      if (modelId !== "" && contextWindow > 0) liveWindows.set(providerId + "\u0000" + modelId, contextWindow);
    }
  }
  const hostIds = new Set(host.map((provider) => provider.id));
  const declared = [...host, ...live.filter((provider) => !hostIds.has(provider.id))];
  let doubaoWindows;
  for (const provider of declared) {
    const route = routeOfProviderId(provider.id);
    if (route === undefined) continue;
    for (const model of provider.models || []) {
      const id = String(model.id || "").trim();
      if (id === "") continue;
      const doubaoWindow = route.source === "doubao-work"
        ? (doubaoWindows ??= doubaoWorkModelContextWindows()).get(id) : undefined;
      const contextWindow = doubaoWindow
        ?? liveWindows.get(provider.id + "\u0000" + id)
        ?? positiveInteger(model.contextWindow, 0);
      rows.push({
        source: route.source,
        region: route.region,
        id,
        label: typeof model.name === "string" ? model.name.trim() : "",
        ...contextWindow > 0 ? { contextWindow } : {},
      });
    }
  }
  return rows;
}

/**
 * The declaration the host actually loaded.
 *
 * `getManifest` is the host's copy, read before this process started. It is what
 * the model picker and the composer chip are built from, so it is the only
 * answer that can resolve their text after a label changed.
 */
function hostManifestProviders() {
  try {
    if (typeof pi === "undefined" || !pi.plugin || typeof pi.plugin.getManifest !== "function") return [];
    const providers = pi.plugin.getManifest()?.contributes?.providers;
    return Array.isArray(providers) ? providers : [];
  } catch {
    return [];
  }
}

/**
 * The gateway a published provider id belongs to.
 *
 * The three id tables are the only place the mapping exists, and the composer
 * needs it in the reverse direction: from the label the host shows back to the
 * account pool whose balance belongs beside it.
 */
function routeOfProviderId(providerId) {
  const id = String(providerId || "");
  const find = (ids, source, regions) => {
    const region = regions.find((entry) => ids[entry] === id);
    return region === undefined ? undefined : { source, region };
  };
  return find(PROVIDER_ID_BY_REGION, "workbuddy", REGIONS)
    ?? find(TRAE_PROVIDER_ID_BY_REGION, "trae", TRAE_REGIONS)
    ?? find(QODER_PROVIDER_ID_BY_REGION, "qoder", QODER_REGIONS)
    ?? (id === DOUBAO_WORK_PROVIDER_ID ? { source: "doubao-work", region: "work" } : undefined);
}

/** The text the host prints on the chip for one published model. */
function composerChipText(model) {
  return composerChipTextOf(model.label === "" ? model.id : model.label);
}

/** The chip text as the host prints it, normalised for comparison. */
function composerChipTextOf(chip) {
  return typeof chip === "string" ? chip.trim().toLowerCase() : "";
}

/**
 * Every chip text this plugin's declaration can put on the model chip.
 *
 * The answer distinguishes "ours, but this gateway has not published a roster
 * yet" from "not ours at all": the first is a wait and keeps the readout's fast
 * cadence, the second is a stop. The declaration is the whole list, including
 * the rows kept for a warming gateway, so no second source is read here.
 *
 * A name that carries a region tag counts both with it and without it: until the
 * host re-imports the label, the chip can still print the older spelling, and
 * that spelling is this plugin's too - it just cannot say which pool it means.
 */
function composerChipTexts() {
  const texts = new Set();
  const models = composerModels();
  const counts = new Map();
  for (const row of models) {
    const label = composerChipText(row);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  for (const row of models) {
    const label = composerChipText(row);
    if (counts.get(label) !== 1) continue;
    texts.add(label);
    texts.add(row.id.toLowerCase());
    // Only this row's own tag is removable. Stripping any trailing parenthesis
    // turned a natural name such as `Claude 3.5 (latest)` into a second text
    // and let an external model with that name read as this plugin's.
    const untagged = stripModelTag(row.label, modelTag(row.source, row.region));
    if (untagged !== "" && untagged !== row.label) texts.add(untagged.toLowerCase());
  }
  return texts;
}

/**
 * The row one selected model belongs to.
 *
 * The chip text is compared case-insensitively because the host matches model
 * ids that way elsewhere, so a picker can hand back a differently-cased
 * spelling of the name it was given. A text that matches nothing - including one
 * a host had not re-imported yet, whose spelling no longer exists - answers
 * nothing rather than the nearest row.
 *
 * The model id is the second spelling: the host prints `alias || id`, so a chip
 * shows the id until it has imported the alias, and an id this declaration
 * publishes for one pool only is just as good an answer. An id two pools share
 * answers nothing, for the same reason a shared label does.
 */
function matchComposerModel(chip) {
  const wanted = composerChipTextOf(chip);
  if (wanted === "") return undefined;
  if (!externalModelsReady()) return undefined;
  // The host's chip text alone cannot say which provider the picker selected. A
  // text another provider also prints is therefore not evidence for this
  // plugin's route, even when it happens to match one of its labels or ids;
  // answering it would show an account balance against someone else's model.
  if (externalModels.texts.has(wanted) || externalModels.ids.has(wanted)) return undefined;
  const models = composerModels();
  const matches = models.filter((model) =>
    composerChipText(model) === wanted || model.id.toLowerCase() === wanted);
  // The desktop can keep an older task alias until its next provider sync.
  if (!matches.length && wanted.startsWith("工作任务·")) {
    const old = models.filter(model => model.source === DOUBAO_WORK_SOURCE && !model.id.endsWith(":chat")
      && "工作任务·" + composerChipText(model) === wanted);
    return old.length === 1 ? old[0] : undefined;
  }
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * How many credit packs one composer answer may carry per account.
 *
 * The answer crosses the host's renderer relay, which refuses an oversized
 * payload: `PLUGIN_CALL_TOO_LARGE` counts as a plugin failure, and five in a
 * row open a breaker that disables every control in the popup. An account's pack
 * list is whatever the upstream pages back, so it is capped here rather than
 * trusted.
 */
const MAX_COMPOSER_PACKAGES = 8;

/**
 * One account's packs reduced to the fields the chip actually prints.
 *
 * The chip names the pack, prints what is left of it, and one word about when it
 * runs out. `size` and `refreshAtMs` are relayed for nothing, and they are the
 * two fields an upstream is free to repeat on every row.
 */
function composerPackages(packages) {
  return packages.slice(0, MAX_COMPOSER_PACKAGES).map((pack) => ({
    ...pack.packageName === undefined ? {} : { packageName: pack.packageName },
    ...pack.nameKey === undefined ? {} : { nameKey: pack.nameKey },
    ...typeof pack.remain === "number" ? { remain: pack.remain } : {},
    ...pack.expiresAtMs === undefined ? {} : { expiresAtMs: pack.expiresAtMs },
    ...pack.neverExpires === true ? { neverExpires: true } : {},
    ...pack.monthly === true ? { monthly: true } : {},
  }));
}

function workbuddyComposerAccounts(region, modelId) {
  const now = Date.now();
  const list = core.pool.list(region);
  const preferred = core.pool.resolvedPreferredId(region);
  const available = core.pool.available(now, modelId, region);
  const next = core.pool.preview(available, region);
  return list.map((account) => {
    const cached = probeCache.get(account.id)?.value?.credits;
    return {
      id: account.id,
      label: account.label,
      active: next !== undefined && next.id === account.id,
      preferred: preferred === account.id,
      ...typeof cached?.total === "number" ? { total: cached.total } : {},
    };
  });
}

function sourceComposerAccounts(source, region) {
  const rows = (source === "trae" ? traeAccountRows : qoderAccountRows)
    .filter((row) => row.region === region && sourceAccountEnabled(source, region, row.id));
  // Keep expired rows in the queue so an expired selection still anchors the cycle.
  const now = Date.now();
  const credentials = rows.map((row) => ({ ...row, expiresAtMs: row.expiresAt }));
  // "peek" names the account the next chat would use, including the current
  // round-robin position, without advancing it: a panel read must not decide
  // where the next request goes.
  const active = orderSourceCredentials(source, region, credentials, (row) => row.id, "peek")
    .find((row) => !sourceCredentialExpired(row, now));
  return rows.map((row) => {
    const credits = sourceUsageAt(source, row.usage, now)?.credits;
    return {
      id: row.id,
      label: row.label,
      active: active !== undefined && active.id === row.id,
        preferred: preferredSourceAccount(source, region) === row.id,
      ...typeof credits?.total === "number" ? { total: credits.total } : {},
      ...source === "qoder" && Array.isArray(credits?.packages) && credits.packages.length > 0
        ? { packages: composerPackages(credits.packages) } : {},
      ...row.usage?.plan?.name ? { plan: row.usage.plan.name } : {},
    };
  });
}

/**
 * Cache-first credits; missing balances are refreshed in the background.
 *
 * The answer itself is cache-only, so a poll is cheap. One exception: a stale
 * WorkBuddy probe schedules the background refresh that fills the cache, so
 * the first poll after a load may be what starts the read the later polls
 * answer from.
 *
 * `ours` separates the two reasons there is nothing to show: the selected model
 * is not this plugin's (nothing will ever arrive, so there is nothing to wait
 * for) from it being ours while a gateway has not declared its roster yet -
 * the balance is still coming. The readout cannot tell them apart from `show`
 * alone, so it is told here rather than left to infer it.
 *
 * `enabled` is what lets the readout tell a switched-off feature from another
 * plugin's model: `show: false` alone is indistinguishable from a balance that
 * is still coming.
 */
function doubaoComposerAccounts(modelId) {
  const state = doubaoWorkAccountState;
  if (!state) return [];
  const nextSession = state.automatic ? doubaoWorkChatAccounts(modelId, undefined, false)?.[0]?.session : selectedDoubaoWorkAccount(state)?.session;
  const labels = doubaoWorkAccountLabels(state.accounts);
  return state.accounts.map((account, index) => ({
    id: account.id, label: labels[index], active: account.session === nextSession,
    preferred: state.automatic !== true && account.session === nextSession,
    // Picking this account applies its own publication cap even when the pool is automatic.
    needsModel: !enabledSourceModels(doubaoWorkAccountModels(undefined, account)).some(model => model.id === modelId),
    total: account.quota?.total,
  }));
}

function composerPoints(args, { scheduleProbes = true } = {}) {
  // Keep the collision set current without making a poll wait for it: the
  // answer below reads the cache, and the next poll sees the refreshed list.
  if (Date.now() - externalModels.at >= EXTERNAL_MODELS_TTL_MS) {
    void refreshExternalModels().catch(() => {});
  }
  const hit = matchComposerModel(args?.chip);
  const ready = externalModelsReady();
  const ours = hit !== undefined || !ready && composerChipTexts().has(composerChipTextOf(args?.chip));
  const window = hit?.contextWindow;
  const capacity = typeof window === "number" && Number.isFinite(window) && window > 0
    ? { contextWindow: window } : {};
  if (!composerPointsEnabled()) return { show: false, ours, enabled: false, ...capacity };
  if (hit === undefined) {
    // An unread external list is a wait, not a stop: answering `ours:false`
    // made the readout drop to its five-minute poll before the list arrived.
    return { show: false, ours, enabled: true, ...capacity };
  }

  if (scheduleProbes && hit.source === "workbuddy" && probesStale()) scheduleRefresh("composer");
  const accounts = hit.source === "workbuddy"
    ? workbuddyComposerAccounts(hit.region, hit.id)
    : hit.source === DOUBAO_WORK_SOURCE ? doubaoComposerAccounts(hit.id) : sourceComposerAccounts(hit.source, hit.region);
  const active = accounts.find((account) => account.active === true);
  const automatic = hit.source === DOUBAO_WORK_SOURCE
    ? doubaoWorkAccountState?.automatic === true
    : !accounts.some((account) => account.preferred === true);
  return {
    show: true,
    ours: true,
    enabled: true,
    source: hit.source,
    region: hit.region,
    automatic,
    ...capacity,
    label: active?.label || "",
    total: typeof active?.total === "number" ? active.total : null,
    accounts,
  };
}

async function composerPrefer(args) {
  const source = args?.source;
  const region = args?.region;
  const hit = matchComposerModel(args?.chip);
  if (hit === undefined || hit.source !== source || hit.region !== region) return { show: false };
  if (source === DOUBAO_WORK_SOURCE) {
    if (typeof args.accountId !== "string") return { show: false };
    await selectDoubaoWorkAccount(args.accountId, hit.id);
    return { ...composerPoints(args), saved: true };
  }
  if (source === "workbuddy") {
    const accountId = typeof args?.accountId === "string" ? args.accountId : "";
    if (!REGIONS.includes(region)) return { show: false };
    // A sign-in that is gone is a refusal, exactly as the Trae/Qoder branch below
    // treats it: answering with the current snapshot (`show: true`) made the chip
    // close as though the switch had landed.
    if (accountId !== "" && !core.pool.list(region).some((account) => account.id === accountId)) {
      return { show: false };
    }
    const written = await savePreferredAccount(region, accountId);
    if (written !== true) throw panelError("the account choice could not be saved", "SAVE_FAILED");
    core.pool.prefer(accountId || undefined, region);
    // Listed is not the same as usable. A cooling, switched-off or reserve-held
    // account is still on the card and still clickable, but the pool skips it, so
    // storing the preference changes nothing this session. The choice is still
    // worth storing - it applies the moment the account recovers - and reporting
    // that back is what stops the popup from closing on a click that did not
    // switch anything.
    // Judged against the same question the popup marked the rows with - the
    // roster of this model - so a model-level cooldown reads the same in both
    // places. `undefined` here would call an account servable that the popup
    // has just left unmarked.
    const servable = accountId === ""
      || core.pool.available(Date.now(), hit.id, region).some((account) => account.id === accountId);
    // `saved` separates "the choice is stored and already in force" from
    // "nothing was stored": every refusal returned above, so everything past
    // `saveSettings` succeeded. It is reported separately because the snapshot
    // can be missing for reasons that have nothing to do with the click - the
    // credits chip can be switched off in the panel between the popup's read
    // and this call, leaving an answer with no rows - which a reader would
    // otherwise take for a refusal even though the save landed.
    const answer = composerPoints(args);
    return { ...answer, saved: true, ...(servable ? {} : { unavailable: true }) };
  }
  if (source !== "trae" && source !== "qoder") return { show: false };
  if (!(source === "trae" ? TRAE_REGIONS : QODER_REGIONS).includes(region)) return { show: false };
  const accountId = args?.accountId;
  if (typeof accountId !== "string" || !sourceAccountMayBePreferred(source, region, accountId)) return { show: false };
  const written = await savePreferredSourceAccount(source, region, accountId);
  if (written !== true) throw panelError("the account choice could not be saved", "SAVE_FAILED");
  // Same contract as the WorkBuddy branch: past the save the choice is in
  // force, so it is reported as stored. Compare it with the account the
  // gateway would actually pick: a held sign-in still leads when it is the
  // only live one, so being held alone is not unavailable.
  const activeId = sourceComposerAccounts(source, region)
    .find((row) => row.active === true)?.id ?? "";
  const servable = accountId === "" || activeId === accountId;
  return { ...composerPoints(args), saved: true, ...(servable ? {} : { unavailable: true }) };
}

/**
 * How long the composer popup's refresh may wait before it answers.
 *
 * The host relays `plugin.call` under a 2 s timeout
 * (`RENDERER_CALL_TIMEOUT_MS`) and refuses the call once that runs out, so this
 * pass has to answer inside it rather than spend the panel's share. Nothing is
 * cancelled: a probe that outlives the budget still writes its row or its
 * probe-cache entry, and the popup's own poll picks the figures up, which is what
 * keeps the click from turning into a timeout and eventually into a relay
 * cooldown that disables every control in the popup. The DeepSeek Harness build
 * waits 15 s because that host's invoke deadline is 20 s; the two values differ
 * because the hosts do.
 */
const COMPOSER_REFRESH_BUDGET_MS = 1500;

/**
 * Re-read the credits behind the composer popup.
 *
 * The popup lists one route's accounts, so the refresh covers exactly those: a
 * WorkBuddy region drops its probe cache and reads it back, a Trae or Qoder
 * region re-probes each of its rows, keeping the figures it already has when a
 * read fails. The polled readout stays cache-only; this is the one call the
 * click is allowed to wait on, and it waits only as long as the relay allows.
 */
async function composerRefresh(args) {
  const hit = matchComposerModel(args?.chip);
  if (hit !== undefined) {
    await settleWithin(composerRefreshWork(hit), COMPOSER_REFRESH_BUDGET_MS);
  }
  return composerPoints(args, { scheduleProbes: false });
}

function probeComposerRegion(region) {
  const accounts = core.pool.list(region).filter(account => !core.pool.isDisabled(account));
  return Promise.all(accounts.map(account =>
    accountProbe(account, true, false, { force: true })));
}

async function composerRefreshWork(hit) {
  if (hit.source === DOUBAO_WORK_SOURCE) {
    const results = await Promise.allSettled(doubaoComposerAccounts(hit.id).map(({ id }) =>
      handlePanelInvoke("xd.doubaoWorkRefreshQuota", { accountId: id })));
    if (results.length && results.every(result => result.status === "rejected")) {
      throw panelError(safeMessage(results[0].reason), "UPSTREAM");
    }
    return;
  }
  if (hit.source === "workbuddy") {
    const results = (await probeComposerRegion(hit.region))
      .filter(probe => probe?.credits !== undefined || probe?.creditsError !== undefined);
    if (results.length && results.every(result => result.creditsError !== undefined)) {
      throw panelError(results[0].creditsError, "UPSTREAM");
    }
    return;
  }
  const rows = hit.source === "trae" ? traeAccountRows : qoderAccountRows;
  const generation = loadGeneration;
  if (!stillLoaded(generation) || !rows.some((row) => row.region === hit.region)) return;
  const found = await discoverSourceCredentials(hit.source, [hit.region]);
  const byId = new Map();
  for (const credential of found.credentials) {
    const id = sourceSignInId(credential);
    if (!byId.has(id)) byId.set(id, credential);
  }
  await Promise.all(rows.filter((row) => row.region === hit.region).map(async (row) => {
    const current = () => {
      const latest = hit.source === "trae" ? traeAccountRows : qoderAccountRows;
      return stillLoaded(generation) && (latest === rows || latest.includes(row));
    };
    if (!current()) return;
    const credential = byId.get(row.id);
    if (credential === undefined) return;
    if (!sourceAccountProbeable(hit.source, row.region, row.id, credential, Date.now())) return;
    await refreshSourceRow(hit.source, credential, row, current);
  }));
}

async function onRendererCall(method, args) {
  if (method === "xd.composerPoints") return composerPoints(args || {});
  if (method === "xd.composerPrefer") return composerPrefer(args || {});
  if (method === "xd.composerRefresh") return composerRefresh(args || {});
  const error = new Error("unknown renderer method");
  error.code = "PLUGIN_CALL_UNKNOWN";
  throw error;
}

module.exports = { onLoad, onUnload, onPanelInvoke, onRendererCall };
