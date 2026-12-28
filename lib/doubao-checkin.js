var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var doubao_checkin_exports = {};
__export(doubao_checkin_exports, {
  CAMPAIGN_GROUP: () => CAMPAIGN_GROUP,
  CAMPAIGN_PATH: () => CAMPAIGN_PATH,
  buttonExpression: () => buttonExpression,
  claimDoubaoWorkCheckin: () => claimDoubaoWorkCheckin,
  parseDailyCheckin: () => parseDailyCheckin,
  readDoubaoWorkCheckin: () => readDoubaoWorkCheckin
});
module.exports = __toCommonJS(doubao_checkin_exports);
var import_node_buffer = require("node:buffer");
var import_node_crypto = require("node:crypto");
var import_promises = require("node:timers/promises");
var import_doubao_login = require("./doubao-login");
const PAGE_URL = import_doubao_login.DOUBAO_ORIGIN + "/pc/agent-explore?enter_method=fixed_entry";
const CAMPAIGN_GROUP = "pc_incentive_task_mvp_v3";
const CAMPAIGN_PATH = "/alice/ug/campaign/v3/detail/";
const CLAIM_PATH = "/alice/ug/campaign/landing/checkin";
const PAGE_TIMEOUT_MS = 9e4;
const PAGE_READY_TIMEOUT_MS = 2e4;
const DOUBAO_DESKTOP_MARKER = "SamanthaDoubao/2.38.18";
const CLIENT_HINTS_PAGE = "chrome://version/";
const STATUS_PATH = "/biz/get_campaign/v3/status/";
const POLL_MS = 100;
const PAGE_REQUEST_GRACE_MS = 1e3;
const REQUEST_TIMEOUT_MS = 1e4;
const BUTTON_READY_TIMEOUT_MS = 3e4;
const MAX_JSON_BYTES = 2e6;
const CHECKIN_UNAVAILABLE = "\u8C46\u5305\u5B98\u65B9\u9875\u9762\u672A\u63D0\u4F9B\u53EF\u7528\u7684\u7B7E\u5230\u5165\u53E3\uFF0C\u8BF7\u5728\u5B98\u65B9\u9875\u9762\u5B8C\u6210\u7B7E\u5230\u540E\u518D\u8BD5\u3002";
const UNAVAILABLE = "\u8C46\u5305\u6682\u672A\u5411\u6B64\u8D26\u53F7\u5F00\u653E\u6BCF\u65E5\u7B7E\u5230\u3002";
const PAGE_CHANGED = "\u8C46\u5305\u6D3B\u52A8\u9875\u53D1\u751F\u8DF3\u8F6C\uFF0C\u5DF2\u505C\u6B62\u7B7E\u5230\u3002";
const PAGE_READY = "({ready:document.readyState!=='loading',ok:location.origin===" + JSON.stringify(import_doubao_login.DOUBAO_ORIGIN) + "&&location.pathname==='/pc/agent-explore',wrong:location.href!=='about:blank'&&(location.origin!==" + JSON.stringify(import_doubao_login.DOUBAO_ORIGIN) + "||location.pathname!=='/pc/agent-explore')})";
function parseBody(body) {
  if (typeof body !== "string" || body.length > MAX_JSON_BYTES) return void 0;
  try {
    return object(JSON.parse(body));
  } catch {
    return void 0;
  }
}
function requestPath(request) {
  if (request?.method !== "POST" || typeof request.url !== "string") return;
  try {
    const url = new URL(request.url);
    if (url.origin === import_doubao_login.DOUBAO_ORIGIN) return url.pathname;
  } catch {
    return void 0;
  }
}
function activityProgram(url) {
  return `(async () => {
    if (location.origin !== ${JSON.stringify(import_doubao_login.DOUBAO_ORIGIN)} || location.pathname !== '/pc/agent-explore') return { wrongOrigin: true }
    const response = await fetch(${JSON.stringify(url.href)}, {
      method: 'POST', credentials: 'include', redirect: 'error', signal: AbortSignal.timeout(${REQUEST_TIMEOUT_MS}),
      headers: { 'content-type': 'application/json', 'agw-js-conv': 'str' },
      body: JSON.stringify({ campaign_group_code: ${JSON.stringify(CAMPAIGN_GROUP)} })
    })
    const text = await response.text()
    return { httpStatus: response.status, body: text.length <= ${MAX_JSON_BYTES} ? text : '' }
  })()`;
}
function buttonExpression(locate) {
  return `(() => {
    if (location.origin !== ${JSON.stringify(import_doubao_login.DOUBAO_ORIGIN)} || location.pathname !== '/pc/agent-explore') return { wrongOrigin: true }
    const available = [...document.querySelectorAll('button,[role=button]')].filter(button =>
      !button.disabled && button.getAttribute('aria-disabled') !== 'true' && button.getClientRects().length &&
      getComputedStyle(button).visibility !== 'hidden' && getComputedStyle(button).display !== 'none')
    const daily = available.filter(button => button.closest('[data-reward-code="daily_signin"][data-reward-source="task_panel"]'))
    const buttons = daily.length ? daily : available.filter(button => ['\u7B7E\u5230', '\u7ACB\u5373\u7B7E\u5230'].includes(button.textContent?.replace(/\\s/g, '') ?? ''))
    if (buttons.length !== 1 || !${locate}) return { count: buttons.length }
    const button = buttons[0]
    button.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    const rect = button.getBoundingClientRect()
    const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight || !button.contains(document.elementFromPoint(x, y))) return { blocked: true }
    return { count: 1, x, y }
  })()`;
}
class RewardFailed extends Error {
  code = "CHECKIN_REWARD_FAILED";
  constructor() {
    super("\u8C46\u5305\u7B7E\u5230\u5956\u52B1\u53D1\u653E\u5931\u8D25\uFF0C\u8BF7\u5728\u5B98\u65B9\u9875\u9762\u67E5\u770B\u3002");
  }
}
function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : void 0;
}
function checkinAmount(value) {
  if (typeof value === "string" && /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(value.trim())) value = Number(value.replaceAll(",", ""));
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : void 0;
}
function parseDailyCheckin(payload) {
  const data = object(object(payload)?.data);
  if (data?.hit_v3 === false) return void 0;
  if (!data || !Array.isArray(data.tasks) || data.tasks.some((task2) => !object(task2))) throw new Error("\u7B7E\u5230\u6D3B\u52A8\u54CD\u5E94\u7F3A\u5C11\u6709\u6548\u4EFB\u52A1\u5217\u8868\u3002");
  if ((data.campaign_group_code ?? data.campaign_code) !== CAMPAIGN_GROUP) throw new Error("\u7B7E\u5230\u6D3B\u52A8\u54CD\u5E94\u672A\u786E\u8BA4\u5F53\u524D\u6D3B\u52A8\u3002");
  const task = data.tasks.map(object).find((row) => row?.campaign_code === "daily_signin" || row?.task_kind === "daily_signin");
  if (!task) return void 0;
  const daily = object(task.daily_checkin);
  if ((task.campaign_group_code ?? CAMPAIGN_GROUP) !== CAMPAIGN_GROUP || typeof daily?.checked_in_today !== "boolean") throw new Error("\u7B7E\u5230\u4EFB\u52A1\u72B6\u6001\u5C1A\u672A\u786E\u8BA4\u3002");
  const rewardInfo = object(daily.reward);
  let reward;
  let rewardFailed = Number(daily.reward_status) === 4 || Number(rewardInfo?.reward_status) === 4;
  for (const entry of Array.isArray(task.reward_summaries) ? task.reward_summaries : []) {
    const summary = object(entry);
    const amount = checkinAmount(summary?.reward_amount);
    if (amount !== void 0) reward = (reward ?? 0) + amount;
    if (Number(summary?.reward_status) === 4) rewardFailed = true;
  }
  reward = checkinAmount(reward ?? rewardInfo?.reward_amount);
  return { checkedInToday: daily.checked_in_today, ...reward !== void 0 ? { reward } : {}, rewardFailed };
}
function assertBusiness(payload, httpStatus, phase) {
  const code = checkinAmount(payload.code ?? payload.error_code);
  const accountCode = phase === "identity" ? checkinAmount(object(payload.data)?.error_code) : void 0;
  if (code === 710022004 || accountCode === 710022004) throw new Error("\u8C46\u5305\u8981\u6C42\u4EBA\u673A\u9A8C\u8BC1\uFF0C\u8BF7\u5728\u5B98\u65B9\u9875\u9762\u5B8C\u6210\u9A8C\u8BC1\u540E\u518D\u8BD5\u3002");
  if (httpStatus === 401 || httpStatus === 403 || code === 710012001 || accountCode && accountCode !== 200) throw new Error("\u8C46\u5305\u767B\u5F55\u5DF2\u5931\u6548\uFF0C\u8BF7\u91CD\u65B0\u767B\u5F55\u3002");
  if (httpStatus === 429) throw new Error("\u8C46\u5305\u6682\u65F6\u9650\u5236\u4E86\u8BF7\u6C42\uFF0C\u8BF7\u7A0D\u540E\u518D\u8BD5\u3002");
  if (httpStatus !== 200 || code !== 0 && code !== 200) {
    const label = { identity: "\u6838\u9A8C\u7B7E\u5230\u8D26\u53F7", activity: "\u8BFB\u53D6\u7B7E\u5230\u6D3B\u52A8", claim: "\u63D0\u4EA4\u7B7E\u5230", verification: "\u786E\u8BA4\u7B7E\u5230\u7ED3\u679C" }[phase];
    const reason = code === void 0 ? "\u7F3A\u5C11\u6709\u6548\u4E1A\u52A1\u72B6\u6001\u7801" : `\u4E0A\u6E38\u9519\u8BEF\u7801 ${code}`;
    throw new Error(`${label}\u5931\u8D25\uFF08HTTP ${httpStatus}\uFF0C${reason}\uFF09\u3002\u8BF7\u5728\u8C46\u5305\u5B98\u65B9\u9875\u9762\u6838\u5BF9\u7B7E\u5230\u72B6\u6001\u3002`);
  }
}
async function evaluatePage(page, expression, signal) {
  signal.throwIfAborted();
  const result = await page.call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true }, 12e3);
  signal.throwIfAborted();
  if (result.exceptionDetails) throw new Error("\u8C46\u5305\u5B98\u65B9\u6D3B\u52A8\u9875\u65E0\u6CD5\u8BFB\u53D6\u3002");
  return object(object(result.result)?.value) ?? {};
}
async function waitForPage(page, signal) {
  const deadline = Date.now() + PAGE_READY_TIMEOUT_MS;
  for (; ; ) {
    signal.throwIfAborted();
    let wrongPage = false;
    try {
      const state = await evaluatePage(page, PAGE_READY, signal);
      if (state.ready === true && state.ok === true) return true;
      wrongPage = state.ready === true && state.wrong === true;
    } catch (error) {
      if (Date.now() >= deadline || signal.aborted || !(error instanceof Error) || !["\u8C46\u5305\u5B98\u65B9\u6D3B\u52A8\u9875\u65E0\u6CD5\u8BFB\u53D6\u3002", "\u8C46\u5305\u5B98\u65B9\u6D4F\u89C8\u5668\u8BF7\u6C42\u5931\u8D25\u3002"].includes(error.message)) throw error;
    }
    if (Date.now() >= deadline) {
      if (wrongPage) return false;
      throw new Error("\u8C46\u5305\u6D3B\u52A8\u9875\u6253\u5F00\u8D85\u65F6\u3002");
    }
    await (0, import_promises.setTimeout)(POLL_MS, void 0, { signal });
  }
}
function sessionUrl(path, session) {
  const url = new URL(path, import_doubao_login.DOUBAO_ORIGIN);
  for (const [key, value] of Object.entries(session.query)) url.searchParams.set(key, value);
  url.searchParams.set("web_tab_id", (0, import_node_crypto.randomUUID)());
  return url;
}
async function run(session, expectedUserId, directory, claim, parentSignal, onClaimSubmitted, onClaimAborted) {
  const timeout = AbortSignal.timeout(PAGE_TIMEOUT_MS);
  const signal = parentSignal ? AbortSignal.any([parentSignal, timeout]) : timeout;
  signal.throwIfAborted();
  const page = await (0, import_doubao_login.launchDoubaoWorkPage)(directory, session, signal);
  let armed = false, finished = false, sequence = 0;
  let claimNetworkId, failure;
  const requests = /* @__PURE__ */ new Map();
  const call = (method, params) => page.call(method, params);
  const check = () => {
    signal.throwIfAborted();
    if (failure) throw failure;
  };
  const unconfirmed = () => new Error(claimNetworkId ? "\u5C1A\u672A\u786E\u8BA4\u7B7E\u5230\u53CA\u5956\u52B1\u7ED3\u679C\u3002\u8BF7\u5728\u8C46\u5305\u5B98\u65B9\u9875\u9762\u68C0\u67E5\uFF0C\u52FF\u91CD\u590D\u63D0\u4EA4\u3002" : "\u65E0\u6CD5\u786E\u8BA4\u8C46\u5305\u7B7E\u5230\u6D3B\u52A8\u72B6\u6001\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\u3002");
  const launchTask = (task) => {
    void task.catch(() => {
      failure = unconfirmed();
    });
  };
  let confirmedResult;
  try {
    page.onEvent = (frame) => {
      if (finished || signal.aborted) return;
      sequence++;
      const params = frame.params ?? {};
      const requestId = typeof params.requestId === "string" ? params.requestId : "";
      if (!requestId) return;
      const request = object(params.request);
      if (frame.method === "Fetch.requestPaused") {
        const block = async () => {
          await call("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
        };
        if (!armed || requestPath(request) !== CLAIM_PATH || typeof params.networkId !== "string" || !params.networkId) {
          if (armed) failure = new Error("\u65E0\u6CD5\u6838\u5BF9\u8C46\u5305\u5B98\u65B9\u7B7E\u5230\u8BF7\u6C42\uFF0C\u5DF2\u505C\u6B62\u9886\u53D6\u3002");
          launchTask(block());
          return;
        }
        armed = false;
        const networkId = params.networkId;
        launchTask((async () => {
          const drop = async () => {
            try {
              onClaimAborted?.();
            } catch {
            }
            try {
              await call("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
            } catch {
            }
          };
          const entry2 = requests.get(networkId);
          let body = request?.postData ?? entry2?.postData;
          if (body == null) body = await call("Network.getRequestPostData", { requestId: networkId }).then((result) => result.postData, () => void 0);
          if (parseBody(body)?.scene !== CAMPAIGN_GROUP) {
            failure = new Error("\u65E0\u6CD5\u6838\u5BF9\u8C46\u5305\u5B98\u65B9\u7B7E\u5230\u8BF7\u6C42\uFF0C\u5DF2\u505C\u6B62\u9886\u53D6\u3002");
            return block();
          }
          try {
            check();
          } catch {
            await drop();
            return;
          }
          try {
            await onClaimSubmitted?.();
          } catch {
            failure = new Error("\u65E0\u6CD5\u4FDD\u5B58\u7B7E\u5230\u63D0\u4EA4\u72B6\u6001\uFF0C\u5DF2\u505C\u6B62\u672C\u6B21\u9886\u53D6\uFF0C\u8BF7\u68C0\u67E5\u672C\u673A\u914D\u7F6E\u540E\u91CD\u8BD5\u3002");
            await drop();
            return;
          }
          if (finished || signal.aborted || failure) {
            await drop();
            return;
          }
          claimNetworkId = networkId;
          if (!entry2) requests.set(networkId, { kind: "claim", order: sequence });
          await call("Fetch.continueRequest", { requestId });
        })());
        return;
      }
      if (frame.method === "Network.requestWillBeSent") {
        const path = requestPath(request);
        if (path?.endsWith(STATUS_PATH)) requests.set(requestId, { kind: "status", order: sequence });
        if (path === CAMPAIGN_PATH) {
          const group = parseBody(request?.postData)?.campaign_group_code;
          if (group == null || group === CAMPAIGN_GROUP) requests.set(requestId, { kind: "activity", order: sequence });
        }
        if (path === CLAIM_PATH && !requests.has(requestId)) {
          requests.set(requestId, { kind: "claim", order: sequence, postData: typeof request?.postData === "string" ? request.postData : void 0 });
        }
        return;
      }
      const entry = requests.get(requestId);
      if (!entry || entry.kind === "claim" && requestId !== claimNetworkId) return;
      if (frame.method === "Network.responseReceived") {
        entry.httpStatus = checkinAmount(object(params.response)?.status);
        entry.responseOrder = sequence;
      }
      if (frame.method === "Network.loadingFailed") entry.failed = true;
      if (frame.method !== "Network.loadingFinished") return;
      void call("Network.getResponseBody", { requestId }).then((response) => {
        const body = response.base64Encoded && typeof response.body === "string" ? import_node_buffer.Buffer.from(response.body, "base64").toString("utf8") : response.body;
        entry.payload = parseBody(body);
        if (!entry.payload) entry.failed = true;
        if (entry.kind === "activity") {
          const data2 = object(entry.payload?.data);
          const group = data2?.campaign_group_code ?? data2?.campaign_code;
          if (group && group !== CAMPAIGN_GROUP) requests.delete(requestId);
        }
      }).catch(() => {
        entry.failed = true;
      });
    };
    await page.call("Page.enable");
    await page.call("Runtime.enable");
    await page.call("Network.enable", { maxTotalBufferSize: 1e7, maxResourceBufferSize: MAX_JSON_BYTES, enableDurableMessages: true });
    await page.call("Fetch.enable", { patterns: [{ urlPattern: import_doubao_login.DOUBAO_ORIGIN + CLAIM_PATH + "*", requestStage: "Request" }] });
    if ((await call("Page.navigate", { url: CLIENT_HINTS_PAGE })).errorText) {
      throw new Error("\u65E0\u6CD5\u8BFB\u53D6\u72EC\u7ACB\u6D4F\u89C8\u5668\u7684\u5BA2\u6237\u7AEF\u63D0\u793A\u4FE1\u606F\uFF0C\u8BF7\u66F4\u65B0\u6D4F\u89C8\u5668\u540E\u518D\u8BD5\u3002");
    }
    const browserIdentity = await evaluatePage(page, `(async () => {
      const data = navigator.userAgentData
      if (!data) return {}
      return {
        userAgent: navigator.userAgent,
        metadata: { brands: data.brands, mobile: data.mobile, platform: data.platform,
          ...await data.getHighEntropyValues(['architecture', 'bitness', 'model', 'platformVersion', 'fullVersionList', 'wow64']) }
      }
    })()`, signal);
    const browserMetadata = object(browserIdentity.metadata);
    const metadata = browserMetadata ? {
      ...browserMetadata,
      brands: Array.isArray(browserMetadata.brands) ? browserMetadata.brands.filter((brand) => object(brand)?.brand !== "HeadlessChrome") : [],
      ...Array.isArray(browserMetadata.fullVersionList) ? {
        fullVersionList: browserMetadata.fullVersionList.filter((brand) => object(brand)?.brand !== "HeadlessChrome")
      } : {}
    } : void 0;
    if (typeof browserIdentity.userAgent !== "string" || !metadata || !Array.isArray(metadata.brands) || !metadata.brands.length) {
      throw new Error("\u65E0\u6CD5\u8BFB\u53D6\u72EC\u7ACB\u6D4F\u89C8\u5668\u7684\u5BA2\u6237\u7AEF\u63D0\u793A\u4FE1\u606F\uFF0C\u8BF7\u66F4\u65B0\u6D4F\u89C8\u5668\u540E\u518D\u8BD5\u3002");
    }
    const savedMarker = session.userAgent.match(/\bSamantha(?:Doubao|Cici|Dola)(?:Work)?\/[^\s]+/)?.[0];
    const userAgent = `${browserIdentity.userAgent.replace(/\s*Samantha(?:Doubao|Cici|Dola)(?:Work)?\/[^\s]+/g, "").replace(/\bHeadlessChrome\//g, "Chrome/")} ${savedMarker ?? DOUBAO_DESKTOP_MARKER}`;
    await call("Emulation.setUserAgentOverride", { userAgent, acceptLanguage: "zh-CN,zh;q=0.9", userAgentMetadata: metadata });
    requests.clear();
    if ((await call("Page.navigate", { url: PAGE_URL })).errorText || !await waitForPage(page, signal)) throw new Error(PAGE_CHANGED);
    const evaluate = (expression) => evaluatePage(page, expression, signal);
    const identity = async () => {
      check();
      const value = await evaluate(`location.origin === ${JSON.stringify(import_doubao_login.DOUBAO_ORIGIN)} && location.pathname === '/pc/agent-explore' ? ${(0, import_doubao_login.accountInfoPageProgram)(sessionUrl(import_doubao_login.IDENTITY_PATH, session))} : {wrongOrigin: true}`);
      if (value.wrongOrigin === true) return false;
      assertBusiness({ ...value, code: value.code ?? value.error_code ?? 0 }, checkinAmount(value.status) ?? 0, "identity");
      const actual = (0, import_doubao_login.doubaoAccountId)(value);
      if (!actual) throw new Error("\u65E0\u6CD5\u786E\u8BA4\u8C46\u5305\u8D26\u53F7\u8EAB\u4EFD\uFF0C\u8BF7\u91CD\u65B0\u767B\u5F55\u3002");
      if (actual !== expectedUserId) throw new Error("\u8C46\u5305\u6D3B\u52A8\u9875\u8D26\u53F7\u4E0E\u6240\u9009\u8D26\u53F7\u4E0D\u4E00\u81F4\uFF0C\u5DF2\u505C\u6B62\u7B7E\u5230\u3002");
      return true;
    };
    if (!await identity()) throw new Error(PAGE_CHANGED);
    const campaignUrl = sessionUrl(CAMPAIGN_PATH, session);
    const readActivity = async (after = 0) => {
      const phase = claimNetworkId ? "verification" : "activity";
      const parse = (payload, httpStatus) => {
        assertBusiness(payload, httpStatus ?? 0, phase);
        let task;
        try {
          task = parseDailyCheckin(payload);
        } catch {
          throw unconfirmed();
        }
        if (task?.rewardFailed) throw new RewardFailed();
        return task;
      };
      const started = Date.now();
      for (; ; ) {
        check();
        const current = [...requests.values()].filter((entry) => entry.order > after);
        const status2 = current.findLast((entry) => entry.kind === "status");
        if (status2?.payload) {
          const code = status2.payload.code ?? status2.payload.error_code ?? 0;
          assertBusiness({ code }, status2.httpStatus ?? 0, phase);
          if (object(status2.payload.data)?.hit_v3 === false) return void 0;
        }
        const detail = current.findLast((entry) => entry.kind === "activity");
        if (detail?.payload) {
          const task = parse(detail.payload, detail.httpStatus);
          if (phase === "activity" || task?.checkedInToday) return task;
          break;
        }
        const pending = detail ?? status2;
        if (pending?.failed && pending.httpStatus && pending.httpStatus !== 200) assertBusiness({}, pending.httpStatus, phase);
        const inFlight = pending && !pending.payload && !pending.failed;
        if (Date.now() - started >= (inFlight ? REQUEST_TIMEOUT_MS : PAGE_REQUEST_GRACE_MS)) break;
        await (0, import_promises.setTimeout)(POLL_MS, void 0, { signal });
      }
      const result = await evaluate(activityProgram(campaignUrl));
      if (result.wrongOrigin) throw new Error(PAGE_CHANGED);
      return parse(parseBody(result.body) ?? {}, checkinAmount(result.httpStatus));
    };
    let initial = await readActivity();
    let recovered = false;
    let buttonDeadline = Date.now() + BUTTON_READY_TIMEOUT_MS;
    for (; ; ) {
      check();
      if (!initial) return { status: "unavailable", message: UNAVAILABLE };
      const points = initial.reward !== void 0 ? { reward: initial.reward } : {};
      if (initial.checkedInToday) {
        confirmedResult = { status: "already", ...points };
        return confirmedResult;
      }
      if (!claim) return { status: "pending", ...points };
      const candidate = await evaluate(buttonExpression(false));
      if (candidate.wrongOrigin) {
        if (recovered) throw new Error(PAGE_CHANGED);
        recovered = true;
        const previousOrder = sequence;
        const navigation = await call("Page.navigate", { url: PAGE_URL });
        if (navigation.errorText || !await waitForPage(page, signal) || !await identity()) throw new Error(PAGE_CHANGED);
        initial = await readActivity(previousOrder);
        buttonDeadline = Date.now() + BUTTON_READY_TIMEOUT_MS;
        continue;
      }
      if (candidate.count === 1) break;
      if (candidate.count !== 0) throw new Error("\u65E0\u6CD5\u552F\u4E00\u786E\u8BA4\u8C46\u5305\u5B98\u65B9\u7B7E\u5230\u6309\u94AE\u3002" + CHECKIN_UNAVAILABLE);
      if (Date.now() >= buttonDeadline) throw new Error(CHECKIN_UNAVAILABLE);
      await (0, import_promises.setTimeout)(POLL_MS, void 0, { signal });
    }
    if (!await identity()) throw new Error(PAGE_CHANGED);
    const { count, x, y } = await evaluate(buttonExpression(true));
    if (count !== 1 || typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error("\u65E0\u6CD5\u786E\u8BA4\u5B98\u65B9\u7B7E\u5230\u6309\u94AE\u7684\u4F4D\u7F6E\u3002" + CHECKIN_UNAVAILABLE);
    }
    check();
    armed = true;
    await call("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    check();
    await call("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
    check();
    await call("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
    const deadline = Date.now() + REQUEST_TIMEOUT_MS;
    let claimEntry;
    for (; ; ) {
      check();
      claimEntry = claimNetworkId ? requests.get(claimNetworkId) : void 0;
      if (claimEntry?.payload) break;
      if (claimEntry?.failed) {
        if (claimEntry.httpStatus && claimEntry.httpStatus !== 200) assertBusiness({}, claimEntry.httpStatus, "claim");
        throw unconfirmed();
      }
      if (Date.now() >= deadline) {
        if (claimNetworkId) throw unconfirmed();
        throw new Error("\u70B9\u51FB\u540E\u5B98\u7F51\u672A\u53D1\u8D77\u7B7E\u5230\u3002" + CHECKIN_UNAVAILABLE);
      }
      await (0, import_promises.setTimeout)(POLL_MS, void 0, { signal });
    }
    assertBusiness(claimEntry.payload, claimEntry.httpStatus ?? 0, "claim");
    const data = object(claimEntry.payload.data);
    const status = checkinAmount(data?.reward_status);
    if (status === 4) throw new RewardFailed();
    if (status !== 3 || data?.checked_in !== true) throw unconfirmed();
    const confirmed = await readActivity(claimEntry.responseOrder ?? sequence);
    if (!confirmed?.checkedInToday || !await identity()) throw unconfirmed();
    const reward = checkinAmount(data.reward_amount) ?? confirmed.reward ?? initial.reward;
    confirmedResult = { status: data.idempotent === true ? "already" : "success", ...reward !== void 0 ? { reward } : {} };
    return confirmedResult;
  } catch (error) {
    if (timeout.aborted) {
      if (claimNetworkId) throw unconfirmed();
      throw new Error("\u7B49\u5F85\u8C46\u5305\u7B7E\u5230\u9875\u9762\u8D85\u65F6\uFF0C\u8BF7\u68C0\u67E5\u7F51\u7EDC\u540E\u518D\u8BD5\u3002");
    }
    if (error instanceof Error) throw error;
    throw unconfirmed();
  } finally {
    finished = true;
    page.onEvent = void 0;
    try {
      await page.close();
    } catch {
      if (confirmedResult) {
        confirmedResult.message = "\u7B7E\u5230\u5DF2\u786E\u8BA4\uFF0C\u4F46\u4E34\u65F6\u6D4F\u89C8\u5668\u6570\u636E\u672A\u80FD\u6E05\u7406\u3002\u8BF7\u5728\u5173\u95ED PI-Desktop \u540E\u5220\u9664\u63D2\u4EF6\u6570\u636E\u76EE\u5F55 doubao-work \u4E0B\u7684 login-browser-* \u6587\u4EF6\u5939\u3002";
      } else if (claimNetworkId) throw new Error("\u7B7E\u5230\u53CA\u5956\u52B1\u7ED3\u679C\u5C1A\u672A\u786E\u8BA4\uFF0C\u4E34\u65F6\u6D4F\u89C8\u5668\u6570\u636E\u4E5F\u672A\u80FD\u6E05\u7406\u3002\u8BF7\u5148\u5728\u8C46\u5305\u5B98\u65B9\u9875\u9762\u68C0\u67E5\uFF0C\u52FF\u91CD\u590D\u63D0\u4EA4\u3002");
      else throw new Error("\u7B7E\u5230\u4E34\u65F6\u6D4F\u89C8\u5668\u6570\u636E\u672A\u80FD\u6E05\u7406\u3002");
    }
  }
}
function readDoubaoWorkCheckin(session, expectedUserId, directory, signal) {
  return run(session, expectedUserId, directory, false, signal);
}
function claimDoubaoWorkCheckin(session, expectedUserId, directory, onClaimSubmitted, signal, onClaimAborted) {
  return run(session, expectedUserId, directory, true, signal, onClaimSubmitted, onClaimAborted);
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  CAMPAIGN_GROUP,
  CAMPAIGN_PATH,
  buttonExpression,
  claimDoubaoWorkCheckin,
  parseDailyCheckin,
  readDoubaoWorkCheckin
});
