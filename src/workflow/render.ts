import puppeteer, { type Browser, type HTTPRequest } from "@cloudflare/puppeteer";
import {
  type AuditEvidence,
  type DataLayerEvent,
  EVIDENCE_VERSION,
  type LayoutShift,
  type RecordedRequest,
  type RunEvidence
} from "../shared/evidence";
import { redactBody, redactUrl } from "../shared/redact";
import { isFirstParty, vendorFor, vendorKindFor } from "../shared/vendors";

const MAX_REQUESTS_PER_RUN = 400;
const NAV_TIMEOUT_MS = 30_000;
const SETTLE_MS = 2_000;
const BANNER_TIMEOUT_MS = 6_000;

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

async function runOnce(browser: Browser, target: string, siteHost: string, consent: boolean): Promise<RunEvidence> {
  const context = await browser.createBrowserContext();
  const errors: string[] = [];
  const requests: RecordedRequest[] = [];
  const byRequest = new Map<HTTPRequest, RecordedRequest>();
  let truncated = false;
  let navStart = Date.now();

  try {
    const page = await context.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.evaluateOnNewDocument(INSTRUMENT);
    await page.setRequestInterception(true);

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
        const rec: RecordedRequest = {
          t: Date.now() - navStart,
          url: redactUrl(url.toString()),
          method: req.method(),
          resourceType: req.resourceType(),
          firstParty,
          stubbed: stub,
          ...(vendor ? { vendor, vendorKind: vendorKindFor(req.resourceType()) } : {}),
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
      if (errors.length < 20) errors.push(`page error: ${String(err instanceof Error ? err.message : err).slice(0, 300)}`);
    });

    navStart = Date.now();
    try {
      await page.goto(target, { waitUntil: "networkidle0", timeout: NAV_TIMEOUT_MS });
    } catch (err) {
      errors.push(`navigation: ${String(err instanceof Error ? err.message : err).slice(0, 300)}`);
    }

    let consentClickedAt: number | null = null;
    let consentSelector: string | null = null;
    if (consent) {
      try {
        const handle = await page.waitForSelector(ACCEPT_SELECTORS.join(","), { timeout: BANNER_TIMEOUT_MS, visible: true });
        if (handle) {
          consentSelector = await handle.evaluate((el) =>
            el.id ? `#${el.id}` : el.getAttribute("data-consent") ? `[data-consent="${el.getAttribute("data-consent")}"]` : el.tagName.toLowerCase()
          );
          consentClickedAt = Date.now() - navStart;
          await handle.click();
        }
      } catch {
        errors.push("consent: no accept button found");
      }
    }
    // Let late beacons (banner timers, post-consent tags) fire.
    await sleep(SETTLE_MS);
    try {
      await page.waitForNetworkIdle({ idleTime: 500, timeout: 5_000 });
    } catch {
      // long-polling pages never go idle; evidence so far is enough
    }

    const instrumented = JSON.parse(
      await page.evaluate(() => {
        const th = (window as unknown as { __th?: { dataLayer: unknown[]; shifts: unknown[] } }).__th;
        return JSON.stringify({
          dataLayer: th?.dataLayer ?? [],
          shifts: th?.shifts ?? [],
          zaraz: typeof (window as unknown as { zaraz?: unknown }).zaraz !== "undefined"
        });
      })
    ) as { dataLayer: DataLayerEvent[]; shifts: LayoutShift[]; zaraz: boolean };

    return {
      label: consent ? "consented" : "no_consent",
      url: target,
      finalUrl: page.url(),
      consentClickedAt,
      consentSelector,
      requests,
      dataLayer: instrumented.dataLayer.slice(0, 200),
      layoutShifts: instrumented.shifts.slice(0, 100),
      zarazDefined: instrumented.zaraz,
      errors,
      truncated
    };
  } finally {
    await context.close().catch(() => {});
  }
}

/**
 * One browser session per audit, two isolated contexts: run A never touches
 * the banner (no consent), run B clicks "accept". The browser is always
 * closed so sessions never leak browser time.
 */
export async function collectEvidence(binding: BrowserRun, target: string): Promise<AuditEvidence> {
  const host = new URL(target).host;
  // @cloudflare/puppeteer 2.0.1 types predate the BrowserRun binding type.
  const browser = await puppeteer.launch(binding as unknown as Parameters<typeof puppeteer.launch>[0], {
    keep_alive: 120_000
  });
  try {
    const noConsent = await runOnce(browser, target, host, false);
    const consented = await runOnce(browser, target, host, true);
    return { version: EVIDENCE_VERSION, target, host, collectedAt: Date.now(), runs: { noConsent, consented } };
  } finally {
    await browser.close().catch(() => {});
  }
}
