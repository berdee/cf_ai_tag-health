/**
 * The shop's first-party tag script, served at /assets/shop-tags.js.
 *
 * It simulates gtag / Meta / TikTok / X tags by sending beacons straight to
 * the real vendor endpoints (the auditor stubs those hosts with 204, so audits
 * never reach the vendors). Each deliberate bug is gated by a flag in
 * window.__SHOP_FLAGS; with every flag off the page is correct.
 */
export const SHOP_TAGS_JS = String.raw`(function () {
  var F = window.__SHOP_FLAGS || {};
  var TID = "G-FIXTURE01";
  var CID = "1234567890.1700000000";
  var META_ID = "000000FIXTURE";
  var EMAIL = "jane.doe@example.com";
  var EMAIL_SHA256 = "86e0b9e56c17cc4d12387e1949b85053fbe73bc3ce5a1188713a9d300cc6133d";
  var PHONE = "15555550123";
  var PHONE_SHA256 = "6d420c869d4eb97fe7de4576c9d04bb34d1a5788e0b3a657f61d7be020d8ead0";

  window.dataLayer = window.dataLayer || [];
  function gtag() { window.dataLayer.push(arguments); }
  window.gtag = gtag;

  function qs(o) {
    return Object.keys(o).map(function (k) {
      return encodeURIComponent(k) + "=" + encodeURIComponent(o[k]);
    }).join("&");
  }
  function beacon(url) { new Image().src = url; }

  var consentGranted = false;
  // Hit sequence number, as real gtag sends (_s); also keeps identical hits
  // from being deduplicated by the browser's image cache.
  var hitSeq = 0;
  function ga(en, extra) {
    var p = { v: 2, tid: TID, cid: CID, _s: ++hitSeq, en: en, dl: location.href, dt: document.title };
    if (!F.missing_gcd) p.gcd = consentGranted ? "13t3t3t3t5l1" : "13p3p3p3p5l1";
    p.gcs = consentGranted ? "G111" : "G100";
    for (var k in extra || {}) p[k] = extra[k];
    beacon("https://www.google-analytics.com/g/collect?" + qs(p));
  }
  function metaPageView() {
    beacon("https://www.facebook.com/tr?" + qs({ id: META_ID, ev: "PageView", noscript: 1 }));
  }

  // --- Consent default vs Google config order (CN-2) ---
  var consentDefault = {
    ad_storage: "denied", analytics_storage: "denied",
    ad_user_data: "denied", ad_personalization: "denied"
  };
  if (F.consent_default_late) {
    gtag("js", new Date());
    gtag("config", TID);
    gtag("consent", "default", consentDefault);
  } else {
    gtag("consent", "default", consentDefault);
    gtag("js", new Date());
    gtag("config", TID);
  }

  // --- Pre-consent leak (CN-1) ---
  if (F.consent_leak) metaPageView();

  // --- GTM injected although "Set up tag" is off (GW-3) ---
  if (F.gtm_injected) {
    var s = document.createElement("script");
    s.async = true;
    s.src = "https://www.googletagmanager.com/gtm.js?id=GTM-FIXTURE";
    document.head.appendChild(s);
  }

  function fireConsentedTags() {
    consentGranted = true;
    gtag("consent", "update", {
      ad_storage: "granted", analytics_storage: "granted",
      ad_user_data: "granted", ad_personalization: "granted"
    });

    ga("page_view");
    if (F.duplicate_pageview) ga("page_view"); // CN-4

    // One PageView carrying advanced matching, as the Meta pixel sends it.
    beacon("https://www.facebook.com/tr?" + qs({
      id: META_ID, ev: "PageView",
      "ud[em]": F.unhashed_meta_email ? EMAIL : EMAIL_SHA256, // PL-2
      "ud[ph]": F.unhashed_meta_email ? PHONE : PHONE_SHA256
    }));

    beacon("https://analytics.tiktok.com/api/v2/pixel?" + qs({ sdkid: "FIXTURETT", event: "Pageview" }));

    var xParams = qs({ txn_id: "fx1", p_id: "Twitter", events: '[["pageview",{}]]' });
    beacon(F.legacy_x_pixel
      ? "https://t.co/i/adsct?" + xParams // PL-1 legacy format
      : "https://t.co/1/i/adsct?" + xParams);

    if (location.pathname === "/checkout" && /(^|&|\?)test=purchase/.test(location.search)) {
      var item = "idSKU-1~nmFixture Tee~pr19.99~qt1";
      var itemParams = F.flattened_items
        ? { "ep.item_id": "SKU-1", "ep.item_name": "Fixture Tee" } // PL-3: no pr1
        : { pr1: item };
      ga("add_to_cart", Object.assign({ cu: "USD", "epn.value": 19.99 }, itemParams));
      ga("purchase", Object.assign({
        cu: "USD", "epn.value": 19.99, "ep.transaction_id": "T-FIXTURE-1"
      }, itemParams));
    }
  }

  function grant() {
    document.cookie = "shop_consent=granted; path=/; max-age=31536000; SameSite=Lax";
    var b = document.getElementById("consent-banner");
    if (b) b.remove();
    if (window.zaraz && window.zaraz.consent) window.zaraz.consent.setAll(true);
    fireConsentedTags();
  }
  function deny() {
    document.cookie = "shop_consent=denied; path=/; max-age=31536000; SameSite=Lax";
    var b = document.getElementById("consent-banner");
    if (b) b.remove();
  }

  if (/(^|; )shop_consent=granted/.test(document.cookie)) {
    fireConsentedTags();
    return;
  }
  if (/(^|; )shop_consent=denied/.test(document.cookie)) return;

  // --- Consent banner (PF-1): injected late; in broken mode it pushes content down ---
  setTimeout(function () {
    var banner = document.createElement("div");
    banner.id = "consent-banner";
    banner.setAttribute("role", "dialog");
    banner.setAttribute("aria-label", "Cookie consent");
    banner.className = F.banner_cls ? "banner banner-inflow" : "banner banner-fixed";
    banner.innerHTML =
      '<p>We use cookies for analytics and ads. Is that OK?</p>' +
      '<div class="banner-actions">' +
      '<button type="button" id="consent-deny" data-consent="deny">Reject</button>' +
      '<button type="button" id="consent-accept" data-consent="accept">Accept all</button>' +
      "</div>";
    if (F.banner_cls) document.body.insertBefore(banner, document.body.firstChild);
    else document.body.appendChild(banner);
    document.getElementById("consent-accept").addEventListener("click", grant);
    document.getElementById("consent-deny").addEventListener("click", deny);
  }, 600);
})();
`;

/** Minimal Zaraz-like runtime served at the custom init path when healthy. */
export const ZARAZ_JS = String.raw`(function () {
  var consent = {};
  window.zaraz = {
    track: function () {},
    set: function () {},
    consent: {
      get: function (k) { return consent[k]; },
      set: function (o) { for (var k in o) consent[k] = o[k]; },
      setAll: function (v) { consent.all = v; }
    }
  };
})();
`;

/** Stand-in for the Google tag served through the tag gateway path. */
export const GATEWAY_TAG_JS = "/* Google tag (fixture stand-in served via tag gateway) */\nwindow.__gatewayTagLoaded = true;\n";
