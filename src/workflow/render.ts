import puppeteer, { type BrowserContext, type HTTPRequest, type Page } from "@cloudflare/puppeteer";
import {
  type AuditEvidence,
  type BannerInfo,
  type DataLayerEvent,
  EVIDENCE_VERSION,
  type LayoutShift,
  type Probe,
  type RecordedRequest,
  type RunEvidence,
  type SiteConfig
} from "../shared/evidence";
import { redactBody, redactUrl } from "../shared/redact";
import { isFirstParty, vendorFor, vendorKindFor } from "../shared/vendors";

const MAX_REQUESTS_PER_RUN = 400;
const NAV_TIMEOUT_MS = 30_000;
const SETTLE_MS = 2_000;
const BANNER_TIMEOUT_MS = 6_000;
const PROBE_TIMEOUT_MS = 15_000;

/** Accept buttons of common CMPs plus the fixture's data-consent="accept". */
const ACCEPT_SELECTORS = [
  '[data-consent="accept"]',
  "#onetrust-accept-btn-handler",
  "#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll",
  "#didomi-notice-agree-button",
  ".cky-btn-accept",
  ".cmplz-accept",
  "#cookie-accept",
  "#accept-all",
  'button[aria-label*="Accept all" i]'
];

/**
 * Runs in every page before its own scripts: records gtag/dataLayer pushes
 * and layout shifts into window.__th.
 */
const INSTRUMENT = `(() => {
  const th = (window.__th = { dataLayer: [], shifts: [] });
  const clone = (v) => { try { return JSON.parse(JSON.stringify(v)); } catch { return String(v); } };
  const record = (item) => {
    try {
      if (item && typeof item === "object" && typeof item.length === "number" && !Array.isArray(item)) {
        const args = Array.prototype.slice.call(item);
        th.dataLayer.push({ t: Math.round(performance.now()), source: "dataLayer", command: String(args[0]), args: clone(args.slice(1, 3)) });
      } else if (item && typeof item === "object") {
        th.dataLayer.push({ t: Math.round(performance.now()), source: "dataLayer", command: "push", args: [clone(item)] });
      }
    } catch {}
  };
  const wrap = (arr) => {
    if (!Array.isArray(arr) || arr.__thWrapped) return arr;
    arr.forEach(record);
    const push = arr.push;
    arr.push = function (...items) { items.forEach(record); return push.apply(this, items); };
    Object.defineProperty(arr, "__thWrapped", { value: true });
    return arr;
  };
  let dl;
  Object.defineProperty(window, "dataLayer", { configurable: true, get: () => dl, set: (v) => { dl = wrap(v); } });
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (e.hadRecentInput) continue;
        th.shifts.push({
          t: Math.round(e.startTime),
          value: e.value,
          sources: (e.sources || []).map((s) => (s.node && s.node.id ? "#" + s.node.id : s.node ? s.node.nodeName : "?"))
        });
      }
    }).observe({ type: "layout-shift", buffered: true });
  } catch {}
})();`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const message = (err: unknown) => String(err instanceof Error ? err.message : err).slice(0, 300);

/** Records every request of a page; `reset()` starts a new run on the same page. */
function attachRecorder(page: Page, siteHost: string) {
  let requests: RecordedRequest[] = [];
  let byRequest = new Map<HTTPRequest, RecordedRequest>();
  let errors: string[] = [];
  let truncated = false;
  let navStart = Date.now();

  page.on("request", (req) => {
    let url: URL;
    try {
      url = new URL(req.url());
    } catch {
      void req.continue();
      return;
    }
    if (url.protocol === "data:" || url.protocol === "blob:") {
      void req.continue();
      return;
    }
    const vendor = vendorFor(url);
    const firstParty = isFirstParty(url, siteHost);
    // Only third-party vendor hosts are stubbed; first-party (site, gateway
    // path, Zaraz path) and other third parties pass through untouched.
    const stub = !!vendor && !firstParty;

    if (requests.length < MAX_REQUESTS_PER_RUN) {
      const init = req.initiator();
      const initiator = init?.url ?? init?.stack?.callFrames.find((f) => f.url)?.url;
      const rec: RecordedRequest = {
        t: Date.now() - navStart,
        url: redactUrl(url.toString()),
        method: req.method(),
        resourceType: req.resourceType(),
        firstParty,
        stubbed: stub,
        ...(vendor ? { vendor, vendorKind: vendorKindFor(req.resourceType()) } : {}),
        ...(initiator ? { initiator: redactUrl(initiator, 300) } : {}),
        ...(req.postData() ? { postData: redactBody(req.postData()) } : {})
      };
      requests.push(rec);
      byRequest.set(req, rec);
    } else {
      truncated = true;
    }

    if (stub) void req.respond({ status: 204, body: "" });
    else void req.continue();
  });
  page.on("requestfinished", (req) => {
    const rec = byRequest.get(req);
    if (rec) rec.status = req.response()?.status();
  });
  page.on("requestfailed", (req) => {
    const rec = byRequest.get(req);
    if (rec) rec.status = 0;
  });
  page.on("pageerror", (err) => {
    if (errors.length < 20) errors.push(`page error: ${message(err)}`);
  });

  return {
    reset() {
      requests = [];
      byRequest = new Map();
      errors = [];
      truncated = false;
      navStart = Date.now();
    },
    get navStart() {
      return navStart;
    },
    take() {
      return { requests, errors, truncated };
    }
  };
}

type Recorder = ReturnType<typeof attachRecorder>;

async function settle(page: Page) {
  // Let late beacons (banner timers, post-consent tags) fire.
  await sleep(SETTLE_MS);
  try {
    await page.waitForNetworkIdle({ idleTime: 500, timeout: 5_000 });
  } catch {
    // long-polling pages never go idle; evidence so far is enough
  }
}

async function readInstrumentation(page: Page) {
  try {
    return JSON.parse(
      await page.evaluate(() => {
        const th = (window as unknown as { __th?: { dataLayer: unknown[]; shifts: unknown[] } }).__th;
        return JSON.stringify({
          dataLayer: th?.dataLayer ?? [],
          shifts: th?.shifts ?? [],
          zaraz: typeof (window as unknown as { zaraz?: unknown }).zaraz !== "undefined"
        });
      })
    ) as { dataLayer: DataLayerEvent[]; shifts: LayoutShift[]; zaraz: boolean };
  } catch {
    return { dataLayer: [], shifts: [], zaraz: false };
  }
}

/**
 * The banner container around the (unclicked) accept button: its selector
 * and height feed PF-1's fix proposal.
 */
async function readBanner(page: Page): Promise<BannerInfo | null> {
  try {
    return await page.evaluate((selectors: string) => {
      const button = document.querySelector(selectors);
      if (!button) return null;
      // Start above the button: its own id often contains "consent" too.
      const el =
        button.parentElement?.closest('[role="dialog"],[aria-modal="true"],[id*="consent" i],[class*="consent" i],[id*="cookie" i],[class*="cookie" i]') ??
        button.parentElement;
      if (!el) return null;
      const selector = el.id
        ? `#${CSS.escape(el.id)}`
        : el.classList.length
          ? `${el.tagName.toLowerCase()}.${[...el.classList].map((c) => CSS.escape(c)).join(".")}`
          : el.tagName.toLowerCase();
      return { selector, height: Math.round(el.getBoundingClientRect().height), position: getComputedStyle(el).position };
    }, ACCEPT_SELECTORS.join(","));
  } catch {
    return null;
  }
}

/** Navigates and records one run on an instrumented page. */
async function recordRun(
  page: Page,
  recorder: Recorder,
  url: string,
  label: RunEvidence["label"],
  clickConsent: boolean
): Promise<RunEvidence> {
  recorder.reset();
  const navErrors: string[] = [];
  try {
    await page.goto(url, { waitUntil: "networkidle0", timeout: NAV_TIMEOUT_MS });
  } catch (err) {
    navErrors.push(`navigation: ${message(err)}`);
  }

  let consentClickedAt: number | null = null;
  let consentSelector: string | null = null;
  if (clickConsent) {
    try {
      const handle = await page.waitForSelector(ACCEPT_SELECTORS.join(","), { timeout: BANNER_TIMEOUT_MS, visible: true });
      if (handle) {
        consentSelector = await handle.evaluate((el) =>
          el.id ? `#${el.id}` : el.getAttribute("data-consent") ? `[data-consent="${el.getAttribute("data-consent")}"]` : el.tagName.toLowerCase()
        );
        consentClickedAt = Date.now() - recorder.navStart;
        await handle.click();
      }
    } catch {
      navErrors.push("consent: no accept button found");
    }
  }
  await settle(page);

  const instrumented = await readInstrumentation(page);
  const banner = clickConsent ? null : await readBanner(page);
  const { requests, errors, truncated } = recorder.take();
  return {
    label,
    url,
    finalUrl: page.url(),
    consentClickedAt,
    consentSelector,
    banner,
    requests,
    dataLayer: instrumented.dataLayer.slice(0, 200),
    layoutShifts: instrumented.shifts.slice(0, 100),
    zarazDefined: instrumented.zaraz,
    errors: [...navErrors, ...errors],
    truncated
  };
}

async function newInstrumentedPage(context: BrowserContext, siteHost: string) {
  const page = await context.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  await page.evaluateOnNewDocument(INSTRUMENT);
  await page.setRequestInterception(true);
  return { page, recorder: attachRecorder(page, siteHost) };
}

/** Plain GET in the browser (same egress as the renders), recording redirects. */
async function probe(page: Page, name: Probe["name"], url: string): Promise<Probe> {
  const started = Date.now();
  try {
    const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout: PROBE_TIMEOUT_MS });
    if (!res) return { name, url, status: null, contentType: null, firstBytes: null, redirects: [], timingMs: Date.now() - started, error: "no response" };
    const redirects = res
      .request()
      .redirectChain()
      .map((r) => ({ url: r.url(), status: r.response()?.status() ?? 0 }));
    let firstBytes: string | null = null;
    try {
      firstBytes = (await res.text()).slice(0, 200);
    } catch {
      // body unavailable (e.g. aborted); status is still evidence
    }
    return {
      name,
      url,
      status: res.status(),
      contentType: res.headers()["content-type"] ?? null,
      firstBytes,
      redirects,
      timingMs: Date.now() - started
    };
  } catch (err) {
    return { name, url, status: null, contentType: null, firstBytes: null, redirects: [], timingMs: Date.now() - started, error: message(err) };
  }
}

const TAG_ID = /^(G|GT|AW|DC)-[A-Z0-9]+$/i;

/** The gateway script URL the page loads, or `<gatewayPath>/?id=<tag id seen on the page>`. */
export function gatewayScriptUrl(run: RunEvidence, origin: string, gatewayPath: string): string | null {
  const prefix = gatewayPath.replace(/\/$/, "");
  for (const r of run.requests) {
    try {
      const u = new URL(r.url);
      if (u.origin === origin && u.pathname.startsWith(`${prefix}/`) && !u.pathname.startsWith(`${prefix}/healthy`) && r.resourceType === "script") {
        return u.toString();
      }
    } catch {
      // skip
    }
  }
  const fromDataLayer = run.dataLayer.find((e) => e.command === "config" && typeof e.args[0] === "string" && TAG_ID.test(e.args[0]));
  let tagId = fromDataLayer?.args[0] as string | undefined;
  if (!tagId) {
    for (const r of run.requests) {
      try {
        const tid = new URL(r.url).searchParams.get("tid");
        if (tid && TAG_ID.test(tid)) {
          tagId = tid;
          break;
        }
      } catch {
        // skip
      }
    }
  }
  return tagId ? `${origin}${prefix}/?id=${encodeURIComponent(tagId)}` : null;
}

/**
 * One browser session per audit, two isolated contexts: the first never
 * touches the banner (no consent) and then probes the gateway and Zaraz
 * paths; the second clicks "accept" and, when configured, opens the
 * ecommerce test page. The browser is always closed so sessions never leak
 * browser time.
 */
export async function collectEvidence(binding: BrowserRun, target: string, config: SiteConfig): Promise<AuditEvidence> {
  const targetUrl = new URL(target);
  const host = targetUrl.host;
  // @cloudflare/puppeteer 2.0.1 types predate the BrowserRun binding type.
  const browser = await puppeteer.launch(binding as unknown as Parameters<typeof puppeteer.launch>[0], {
    keep_alive: 120_000
  });
  try {
    const probes: Probe[] = [];
    const a = await browser.createBrowserContext();
    let noConsent: RunEvidence;
    try {
      const { page, recorder } = await newInstrumentedPage(a, host);
      noConsent = await recordRun(page, recorder, target, "no_consent", false);

      const probePage = await a.newPage();
      if (config.gatewayPath) {
        const scriptUrl = gatewayScriptUrl(noConsent, targetUrl.origin, config.gatewayPath);
        if (scriptUrl) probes.push(await probe(probePage, "gateway_script", scriptUrl));
        probes.push(await probe(probePage, "gateway_health", `${targetUrl.origin}${config.gatewayPath.replace(/\/$/, "")}/healthy`));
      }
      if (config.zaraz !== "off") {
        probes.push(await probe(probePage, "zaraz_script", new URL(config.zarazPath, targetUrl.origin).toString()));
      }
    } finally {
      await a.close().catch(() => {});
    }

    const b = await browser.createBrowserContext();
    let consented: RunEvidence;
    let ecommerce: RunEvidence | null = null;
    try {
      const { page, recorder } = await newInstrumentedPage(b, host);
      consented = await recordRun(page, recorder, target, "consented", true);
      if (config.ecommercePath) {
        // Same context: the consent cookie from the click carries over.
        ecommerce = await recordRun(page, recorder, new URL(config.ecommercePath, targetUrl.origin).toString(), "ecommerce", false);
      }
    } finally {
      await b.close().catch(() => {});
    }

    return {
      version: EVIDENCE_VERSION,
      target,
      host,
      collectedAt: Date.now(),
      config,
      probes,
      runs: { noConsent, consented, ecommerce }
    };
  } finally {
    await browser.close().catch(() => {});
  }
}
