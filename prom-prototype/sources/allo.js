const {
  classifyProduct,
  classifyProductCondition
} = require("../product-matcher");

const BASE_URL = "https://allo.ua/";
const SEARCH_URL = "https://allo.ua/ru/catalogsearch/result/";
const HOST = "allo.ua";

const USER_AGENT =
  "Mozilla/5.0 (compatible; DeshevchePricePrototype/1.0)";

async function fetchHtml(url) {
  const response = await fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(15000),
    headers: {
      "user-agent": USER_AGENT,
      accept: "text/html,application/xhtml+xml",
      "accept-language": "uk-UA,uk;q=0.9,ru;q=0.8"
    }
  });

  if (!response.ok) {
    throw new Error(`ALLO HTTP ${response.status}: ${url}`);
  }

  return response.text();
}

function decodeHtml(value) {
  return String(value || "")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_, code) =>
      String.fromCodePoint(Number(code))
    )
    .replace(/&#x([0-9a-f]+);/gi, (_, code) =>
      String.fromCodePoint(parseInt(code, 16))
    )
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeProductUrl(value) {
  if (!value) return null;

  try {
    const url = new URL(decodeHtml(value), BASE_URL);

    if (
      url.protocol !== "https:" ||
      !(url.hostname === HOST || url.hostname.endsWith("." + HOST)) ||
      !/\.html$/i.test(url.pathname)
    ) return null;

    url.hash = "";
    url.search = "";
    url.pathname = url.pathname.replace(/\/+$/, "");

    return url.toString();
  } catch {
    return null;
  }
}

function extractProductLinks(html) {
  const links = new Map();

  for (const match of html.matchAll(/<a\b[^>]*>/gi)) {
    const hrefMatch = match[0].match(
      /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i
    );

    if (!hrefMatch) continue;

    const href = hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? "";
    const url = normalizeProductUrl(href);

    if (url) links.set(url, url);
  }

  return [...links.values()];
}

function isProductType(value) {
  const types = Array.isArray(value) ? value : [value];

  return types.some(type =>
    String(type || "").split("/").pop().toLowerCase() === "product"
  );
}

function collectProducts(value, products = []) {
  if (!value || typeof value !== "object") return products;

  if (Array.isArray(value)) {
    for (const item of value) collectProducts(item, products);
    return products;
  }

  if (isProductType(value["@type"])) products.push(value);

  for (const child of Object.values(value)) {
    if (child && typeof child === "object") {
      collectProducts(child, products);
    }
  }

  return products;
}

function extractJsonLdProducts(html) {
  const products = [];

  for (const match of html.matchAll(
    /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
  )) {
    try {
      collectProducts(JSON.parse(match[1].trim()), products);
    } catch {
      // Некорректный JSON-LD пропускаем.
    }
  }

  return products;
}

function extractOffers(value) {
  if (!value) return [];

  const offers = Array.isArray(value) ? value : [value];
  const result = [];

  for (const offer of offers) {
    if (!offer || typeof offer !== "object") continue;

    const types = Array.isArray(offer["@type"])
      ? offer["@type"]
      : [offer["@type"]];

    const names = types.map(item =>
      String(item || "").split("/").pop().toLowerCase()
    );

    if (names.includes("aggregateoffer")) {
      if (offer.offers) result.push(...extractOffers(offer.offers));
      continue;
    }

    if (
      names.includes("offer") ||
      (!offer["@type"] && offer.price != null && offer.availability)
    ) {
      result.push(offer);
    }
  }

  return result;
}

function collectProductVariants(product, output = []) {
  if (!product || typeof product !== "object") return output;

  if (product.hasVariant) {
    const variants = Array.isArray(product.hasVariant)
      ? product.hasVariant
      : [product.hasVariant];

    for (const variant of variants) {
      collectProductVariants(variant, output);
    }
    return output;
  }

  if (isProductType(product["@type"])) output.push(product);

  return output;
}


function parsePrice(value) {
  const price = Number(String(value ?? "").replace(",", "."));
  return Number.isFinite(price) && price > 0 ? price : null;
}

function isInStock(value) {
  return String(value || "").trim().replace(/\/+$/, "").toLowerCase().endsWith("/instock");
}

function getSellerName(seller) {
  if (!seller) return "АЛЛО";
  if (typeof seller === "string") return decodeHtml(seller);
  return decodeHtml(seller.name || seller.legalName || "АЛЛО");
}

function parseAlloProduct(html, productUrl, query) {
  const products = extractJsonLdProducts(html);
  const results = [];

  for (const product of products) {
    const title = decodeHtml(product.name || "");
    if (!title) continue;

    const match = classifyProduct({
      title,
      description: decodeHtml(product.description || ""),
      url: productUrl
    }, query);

    if (!match || match.status !== "match") continue;

    const offers = extractOffers(product.offers);

    for (const offer of offers) {
      const price = parsePrice(offer.price);
      const currency = String(offer.priceCurrency || "").toUpperCase();
      const availability = String(offer.availability || "");
      const url = normalizeProductUrl(offer.url) || productUrl;

      if (!price || currency !== "UAH" || !isInStock(availability)) continue;

      let condition = classifyProductCondition({
        title,
        description: decodeHtml(product.description || ""),
        itemCondition: offer.itemCondition || product.itemCondition || ""
      });

      if (
        /(?:\u0431\s*[\/\\]\s*\u0432|\u0431\.?\s*\u0443\.?)/i.test(title)
      ) {
        condition = "used";
      } else if (
        condition === "unknown" &&
        String(offer.itemCondition || product.itemCondition || "")
          .toLowerCase().includes("newcondition")
      ) {
        condition = "new";
      }

      results.push({
        title,
        description: decodeHtml(product.description || ""),
        price,
        currency,
        url,
        seller: getSellerName(offer.seller),
        availability,
        itemCondition: offer.itemCondition || product.itemCondition || "",
        listingTitle: title,
        condition,
        source: "ALLO"
      });
    }
  }

  return results;
}

async function searchAllo(query) {
  const searchUrl = new URL(SEARCH_URL);
  searchUrl.searchParams.set("q", query);

  const searchHtml = await fetchHtml(searchUrl.toString());
  const productUrls = extractProductLinks(searchHtml);
  const results = [];
  const seen = new Set();

  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < productUrls.length) {
      const productUrl = productUrls[nextIndex++];
      try {
        const html = await fetchHtml(productUrl);
        const parsed = parseAlloProduct(html, productUrl, query);

        for (const product of parsed) {
          const key = `${product.url}|${product.seller}|${product.price}`;
          if (seen.has(key)) continue;
          seen.add(key);
          results.push(product);
        }
      } catch (error) {
        // ?????? ????????? ???????? ?? ????????? ????? ?? ?????????.
      }
    }
  };

  await Promise.all(
    Array.from(
      { length: Math.min(5, productUrls.length) },
      () => worker()
    )
  );

  return results;
}

module.exports = {
  searchAllo,
  parseAlloProduct
};
