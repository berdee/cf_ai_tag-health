import type { Flags } from "./flags";

const CSS = `
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,sans-serif;color:#1c1917;background:#fafaf9}
header{display:flex;justify-content:space-between;align-items:center;padding:16px 24px;border-bottom:1px solid #e7e5e4;background:#fff}
header a{color:inherit;text-decoration:none;margin-left:16px}main{max-width:880px;margin:0 auto;padding:24px}
.hero{background:#fde68a;border-radius:12px;padding:40px 24px;margin-bottom:24px}.hero h1{margin:0 0 8px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:16px}
.card{background:#fff;border:1px solid #e7e5e4;border-radius:12px;padding:16px}.card .img{height:120px;background:#e7e5e4;border-radius:8px;margin-bottom:8px}
button,.btn{background:#ea580c;color:#fff;border:0;border-radius:8px;padding:8px 14px;font-size:14px;cursor:pointer;text-decoration:none;display:inline-block}
.banner{background:#1c1917;color:#fff;padding:20px 24px;display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;min-height:120px}
.banner p{margin:0}.banner-actions{display:flex;gap:8px}.banner #consent-deny{background:#57534e}
.banner-fixed{position:fixed;left:0;right:0;bottom:0;z-index:2147483000}body:has(#consent-banner.banner-fixed){padding-bottom:240px}.banner-inflow{position:relative;min-height:240px}
footer{color:#78716c;font-size:12px;padding:24px;text-align:center}
`;

function layout(title: string, flags: Flags, body: string): string {
  const flagsJson = JSON.stringify(flags).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Broken Shop</title>
<meta name="robots" content="noindex">
<meta name="x-tag-gateway" content='{"path":"/gtag-gw","set_up_tag":false}'>
<meta name="x-zaraz-path" content="/zr/i.js">
<style>${CSS}</style>
<script>window.__SHOP_FLAGS=${flagsJson};</script>
<script src="/zr/i.js"></script>
<script async src="/gtag-gw/gtag/js?id=G-FIXTURE01"></script>
<script src="/assets/shop-tags.js"></script>
</head>
<body>
<header><strong>Broken Shop</strong><nav><a href="/">Home</a><a href="/product">Product</a><a href="/checkout">Checkout</a></nav></header>
<main>${body}</main>
<footer>Test fixture for Tag Health Agent. Deliberately broken tagging; not a real store.</footer>
</body>
</html>`;
}

export function homePage(flags: Flags): string {
  const cards = ["Fixture Tee", "Consent Cap", "Gateway Hoodie", "Pixel Socks"]
    .map(
      (name) =>
        `<div class="card"><div class="img"></div><strong>${name}</strong><p>$19.99</p><a class="btn" href="/product">View</a></div>`
    )
    .join("");
  return layout(
    "Home",
    flags,
    `<section class="hero"><h1>Winter sale</h1><p>Everything 20% off. Free shipping over $50.</p></section><div class="grid">${cards}</div>`
  );
}

export function productPage(flags: Flags): string {
  return layout(
    "Fixture Tee",
    flags,
    `<div class="card"><div class="img" style="height:240px"></div><h1>Fixture Tee</h1><p>$19.99</p><a class="btn" href="/checkout?test=purchase">Buy now</a></div>`
  );
}

export function checkoutPage(flags: Flags): string {
  return layout(
    "Checkout",
    flags,
    `<div class="card"><h1>Order confirmed</h1><p>Transaction T-FIXTURE-1 · Fixture Tee × 1 · $19.99</p></div>`
  );
}
