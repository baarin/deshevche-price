const {
  classifyProduct,
  classifyProductCondition
} = require("../product-matcher");

const BASE_URL = "https://citrus.ua/";
const SEARCH_URL = "https://citrus.ua/search/";
const HOST = new URL(BASE_URL).hostname;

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
    throw new Error(`CITRUS HTTP ${response.status}: ${url}`);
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

function absoluteCitrusUrl(href) {
  if (!href) return null;

  try {
    const url = new URL(decodeHtml(href), BASE_URL);

    if (
      url.protocol !== "https:" ||
      url.hostname !== HOST ||
      !/\.html$/i.test(url.pathname)
    ) {
      return null;
    }

    url.hash = "";
    url.search = "";

    return url.toString();
  } catch {
    return null;
  }
}

function normalizeProductUrl(value) {
  const url = absoluteCitrusUrl(value);

  if (!url) return null;

  const parsed = new URL(url);
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");

  return parsed.toString();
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

    if (url) {
      links.set(url, url);
    }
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
    for (const item of value) {
      collectProducts(item, products);
    }

    return products;
  }

  if (isProductType(value["@type"])) {
    products.push(value);
  }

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
      const data = JSON.parse(match[1].trim());
      collectProducts(data, products);
    } catch {
      // Пропускаем некорректный JSON-LD.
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

    const typeNames = types.map(item =>
      String(item || "").split("/").pop().toLowerCase()
    );

    if (typeNames.includes("aggregateoffer")) {
      if (offer.offers) {
        result.push(...extractOffers(offer.offers));
      }

      continue;
    }

    if (
      typeNames.includes("offer") ||
      (!offer["@type"] && offer.price != null && offer.availability)
    ) {
      result.push(offer);
    }
  }

  return result;
}

function parsePrice(value) {
  const normalized = String(value ?? "")
    .replace(/\s+/g, "")
    .replace(",", ".");

  const price = Number(normalized);

  return Number.isFinite(price) && price > 0 ? price : null;
}

function isInStock(value) {
  return /(?:^|\/)InStock\/?$/i.test(
    String(value || "").trim()
  );
}

function getSellerName(seller) {
  if (typeof seller === "string") {
    return seller.trim() || "Цитрус";
  }

  if (seller && typeof seller === "object") {
    return String(seller.name || "").trim() || "Цитрус";
  }

  return "Цитрус";
}

function parseCitrusProduct(html, pageUrl, query) {
  const products = extractJsonLdProducts(html);
  const results = [];

  for (const product of products) {
    const title = decodeHtml(product.name || "");

    if (!title) continue;

    const description = decodeHtml(product.description || "");
    const offers = extractOffers(product.offers);

    for (const offer of offers) {
      const availability = String(
        offer.availability || ""
      ).trim();

      if (!isInStock(availability)) continue;

      const currency = String(
        offer.priceCurrency || ""
      ).toUpperCase();

      if (currency !== "UAH") continue;

      const price = parsePrice(offer.price);

      if (!price) continue;

      const url = normalizeProductUrl(
        offer.url || product.url || pageUrl
      );

      if (!url) continue;

      const itemCondition =
        offer.itemCondition || product.itemCondition || "";

      const normalized = {
        title,
        description,
        price,
        currency,
        url,
        seller: getSellerName(offer.seller),
        availability,
        itemCondition,
        listingTitle: title
      };

      const match = classifyProduct(normalized, query);

      if (match.status !== "match") continue;

      let condition = classifyProductCondition(normalized);

    if (
      condition === "unknown" &&
      /(?:\u0431\s*[\/\\]\s*\u0432|\u0431\.?\s*\u0443\.?|\u0432\u0436\u0438\u0432\u0430\u043d\w*|\u0431\u044b\u0432\u0448\w*\s+\u0432\s+\u0443\u043f\u043e\u0442\u0440\u0435\u0431\u043b\u0435\u043d\w*)/i.test(
        title + " " + description
      )
    ) {
      condition = "used";
    }

      results.push({
        ...normalized,
        condition:
          condition === "unknown" &&
          /(?:^|\/)NewCondition\/?$/i.test(
            String(itemCondition)
          )
            ? "new"
            : condition,
        source: "CITRUS"
      });
    }
  }

  return results;
}

async function searchCitrus(query) {
  const searchUrl = new URL(SEARCH_URL);
  searchUrl.searchParams.set("query", query);

  const searchHtml = await fetchHtml(searchUrl.toString());
  const nextDataMatch = searchHtml.match(
    /<script\b[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i
  );

  if (!nextDataMatch) return [];

  let pageData;

  try {
    pageData = JSON.parse(nextDataMatch[1]);
  } catch {
    return [];
  }

  const products = pageData?.props?.pageProps?.products;

  if (!Array.isArray(products)) return [];

  const results = [];

  for (const product of products) {
    if (product?.status?.type !== "CAN_BUY") continue;

    const title = decodeHtml(product.name || "");
    if (!title) continue;

    const price = parsePrice(product.prices?.price);
    if (!price) continue;

    const url = normalizeProductUrl(product.url);
    if (!url) continue;

    const description = "";
    const currency = "UAH";
    const availability = product.status.type;
    const itemCondition = "";

    const normalized = {
      title,
      description,
      price,
      currency,
      url,
      seller: "Цитрус",
      availability,
      itemCondition,
      listingTitle: title
    };

    const match = classifyProduct(normalized, query);
    if (match.status !== "match") continue;

    const condition = classifyProductCondition(normalized);

    results.push({
      ...normalized,
      condition: condition === "unknown" ? "new" : condition,
      source: "CITRUS"
    });
  }

  const unique = new Map();

  for (const product of results) {
    const key = normalizeProductUrl(product.url);
    const previous = unique.get(key);

    if (!previous || product.price < previous.price) {
      unique.set(key, product);
    }
  }

  return [...unique.values()].sort(
    (a, b) => a.price - b.price
  );
}
module.exports = {
  searchCitrus,
  parseCitrusProduct
};

