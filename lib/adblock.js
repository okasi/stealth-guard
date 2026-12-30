const ADBLOCK_CACHE_KEY = "stealth-guard-filter-cache";
const ADBLOCK_CACHE_VERSION = 2;
const MAX_FILTER_TEXT_LENGTH = 16 * 1024 * 1024;

const adblockFilterListApi = (() => {
  /* c8 ignore next 5 -- Browser globals are covered by background/bundle integration checks. */
  if (
    typeof DEFAULT_FILTER_LISTS !== "undefined" &&
    typeof normalizeFilterListEntries === "function"
  ) {
    return { DEFAULT_FILTER_LISTS, normalizeFilterListEntries };
  }
  /* c8 ignore next 3 */
  if (typeof module !== "undefined" && module.exports) {
    return require("./filterLists.js");
  }
  /* c8 ignore next */
  throw new Error("Stealth Guard filter-list API is unavailable");
})();

const NETWORK_TYPES = new Set([
  "document",
  "font",
  "image",
  "media",
  "object",
  "other",
  "ping",
  "script",
  "stylesheet",
  "subdocument",
  "websocket",
  "xmlhttprequest",
]);

const NETWORK_TYPE_ALIASES = Object.freeze({
  css: "stylesheet",
  doc: "document",
  frame: "subdocument",
  xhr: "xmlhttprequest",
});

const UNSUPPORTED_OPTIONS = new Set([
  "badfilter",
  "csp",
  "cookie",
  "header",
  "permissions",
  "popup",
  "redirect",
  "redirect-rule",
  "removeheader",
  "removeparam",
  "replace",
  "urlskip",
  "urltransform",
]);
const IGNORED_OPTIONS = new Set([
  "generichide",
  "genericblock",
  "elemhide",
  "ehide",
]);
const DOMAIN_MATCH_REGEX_CACHE = new Map();
const DOMAIN_MATCH_REGEX_CACHE_LIMIT = 256;
const SHORT_URL_TOKEN_LENGTH = 4;
const LONG_URL_TOKEN_LENGTH = 12;
const MAX_COSMETIC_SELECTORS = 5000;
const COSMETIC_HOST_CACHE_LIMIT = 24;
const MAX_CACHED_COSMETIC_RULES_PER_HOST = 1000;

// Hundreds of thousands of rules share a few thousand distinct option strings
// and mostly have no domains, so identical values share one object. Parsed rules
// are never mutated, apart from the lazily compiled `regex`.
const NO_DOMAINS = Object.freeze([]);
const DEFAULT_NETWORK_OPTIONS = parseNetworkOptions("");

function createEmptyCompiledRules() {
  return {
    version: ADBLOCK_CACHE_VERSION,
    network: { block: [], allow: [] },
    cosmetic: { hide: [], allow: [] },
    stats: { network: 0, cosmetic: 0, ignored: 0 },
  };
}

function normalizeFilterSubscriptions(value) {
  return adblockFilterListApi.normalizeFilterListEntries(value);
}

function normalizeRuleDomains(value) {
  const include = [];
  const exclude = [];
  for (const raw of value.split("|")) {
    const negated = raw.startsWith("~");
    const domain = raw.replace(/^~/, "").trim().toLowerCase();
    const normalizedDomain = domain.replace(/^\*\./, "");
    // AdGuard domain options also use a trailing wildcard (for example
    // `domain=daft.*`). Dropping that value silently turns a scoped rule into
    // a global rule, which can block application bundles such as `/index.js`.
    if (
      !normalizedDomain ||
      !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*(?:\.\*)?$/.test(normalizedDomain)
    ) {
      continue;
    }
    (negated ? exclude : include).push(normalizedDomain);
  }
  return { include, exclude };
}

function parseNetworkOptions(text) {
  const result = {
    types: [],
    excludedTypes: [],
    thirdParty: null,
    domains: [],
    excludedDomains: [],
    matchCase: false,
    important: false,
  };
  if (!text) return result;

  for (const rawOption of text.split(",")) {
    const option = rawOption.trim();
    if (!option) continue;
    const negated = option.startsWith("~");
    const unprefixed = option.replace(/^~/, "");
    const separator = unprefixed.indexOf("=");
    const name = (separator < 0 ? unprefixed : unprefixed.slice(0, separator))
      .toLowerCase();
    const value = separator < 0 ? "" : unprefixed.slice(separator + 1);
    const normalizedName = NETWORK_TYPE_ALIASES[name] || name;
    if (UNSUPPORTED_OPTIONS.has(normalizedName)) return null;
    if (NETWORK_TYPES.has(normalizedName)) {
      (negated ? result.excludedTypes : result.types).push(normalizedName);
    } else if (normalizedName === "third-party" || normalizedName === "3p") {
      result.thirdParty = !negated;
    } else if (normalizedName === "first-party" || normalizedName === "1p") {
      result.thirdParty = negated;
    } else if (normalizedName === "domain" || normalizedName === "from") {
      const domains = normalizeRuleDomains(value);
      if (!domains.include.length && !domains.exclude.length) return null;
      result.domains.push(...domains.include);
      result.excludedDomains.push(...domains.exclude);
    } else if (normalizedName === "match-case") {
      result.matchCase = !negated;
    } else if (normalizedName === "important") {
      result.important = !negated;
    } else if (!IGNORED_OPTIONS.has(normalizedName)) {
      return null;
    }
  }
  return result;
}

function splitNetworkRule(line) {
  if (line.startsWith("/") && line.lastIndexOf("/") > 0) {
    const closingSlash = line.lastIndexOf("/");
    return {
      pattern: line.slice(0, closingSlash + 1),
      options: line.slice(closingSlash + 1).replace(/^\$/, ""),
    };
  }
  const optionIndex = line.lastIndexOf("$");
  return optionIndex > 0
    ? { pattern: line.slice(0, optionIndex), options: line.slice(optionIndex + 1) }
    : { pattern: line, options: "" };
}

function isSafeRegexPattern(pattern) {
  return Boolean(
    pattern &&
      pattern.length <= 512 &&
      !/\\[1-9]/.test(pattern) &&
      !/\(\?<([=!])/.test(pattern) &&
      !/\([^)]*[*+][^)]*\)[*+{]/.test(pattern)
  );
}

function parseDomainRule(pattern, allow, options) {
  if (!/^\|\|[a-z0-9_.-]+[\^|]?$/i.test(pattern)) return null;
  const last = pattern.at(-1);
  let domain = pattern.slice(2, last === "^" || last === "|" ? -1 : undefined).toLowerCase();
  if (domain.startsWith(".") || domain.endsWith(".")) {
    domain = domain.replace(/^\.+|\.+$/g, "");
  }
  return { allow, kind: "domain", pattern: domain, options };
}

function parseNetworkRule(line, optionsCache = null) {
  const allow = line.startsWith("@@");
  const source = allow ? line.slice(2) : line;
  const { pattern, options: optionText } = splitNetworkRule(source);
  let options = optionText
    ? optionsCache?.get(optionText)
    : DEFAULT_NETWORK_OPTIONS;
  if (options === undefined) {
    options = parseNetworkOptions(optionText);
    optionsCache?.set(optionText, options);
  }
  if (!options || !pattern || /\s/.test(pattern)) return null;
  if (/^\/(?:[^/\\]|\\.)+\/[imuys]*$/.test(pattern)) {
    const finalSlash = pattern.lastIndexOf("/");
    const regexPattern = pattern.slice(1, finalSlash);
    if (!isSafeRegexPattern(regexPattern)) return null;
    return {
      allow,
      kind: "regex",
      pattern: regexPattern,
      flags: pattern.slice(finalSlash + 1).replace(/[^imu]/g, ""),
      options,
    };
  }

  const domain = parseDomainRule(pattern, allow, options);
  if (domain) return domain;

  if (
    pattern.length > 2048 ||
    (pattern.match(/\*/g) || []).length > 16 ||
    (pattern === "*" && !options.types.length && options.thirdParty === null)
  ) {
    return null;
  }
  return { allow, kind: "url", pattern, options };
}

function parseCosmeticRule(line) {
  const allowMarker = line.indexOf("#@#");
  const hideMarker = line.indexOf("##");
  const markerIndex = allowMarker >= 0 ? allowMarker : hideMarker;
  const markerLength = allowMarker >= 0 ? 3 : 2;
  if (markerIndex < 0) return null;
  const selector = line.slice(markerIndex + markerLength).trim();
  if (
    !selector ||
    selector.length > 2048 ||
    /[{}]/.test(selector) ||
    /(?:#\%#|#\?#|\+js\(|:has-text\(|:remove\(|:style\()/i.test(selector)
  ) {
    return null;
  }
  const rawDomains = line.slice(0, markerIndex);
  const domains = [];
  const excludedDomains = [];
  for (const raw of rawDomains.split(",")) {
    const value = raw.trim().toLowerCase();
    if (!value) continue;
    const target = value.startsWith("~") ? excludedDomains : domains;
    const domain = value.replace(/^~/, "").replace(/^\*\./, "");
    if (/^[a-z0-9.*-]+$/.test(domain)) target.push(domain);
  }
  if (rawDomains.trim() && !domains.length && !excludedDomains.length) return null;
  return {
    allow: allowMarker >= 0,
    selector,
    domains: domains.length ? domains : NO_DOMAINS,
    excludedDomains: excludedDomains.length ? excludedDomains : NO_DOMAINS,
  };
}

function parseHostsRule(line) {
  const match = line.match(/^(?:0\.0\.0\.0|127\.0\.0\.1|::)\s+([^\s#]+)$/);
  return !match || match[1] === "localhost"
    ? null
    : {
        allow: false,
        kind: "domain",
        pattern: match[1].toLowerCase(),
        options: DEFAULT_NETWORK_OPTIONS,
      };
}

function parseFilterList(text) {
  if (typeof text !== "string") return createEmptyCompiledRules();
  const compiled = createEmptyCompiledRules();
  const optionsCache = new Map();
  const boundedText = text.slice(0, MAX_FILTER_TEXT_LENGTH);
  let start = 0;
  while (start < boundedText.length) {
    const newline = boundedText.indexOf("\n", start);
    const end = newline < 0 ? boundedText.length : newline;
    const line = boundedText.slice(start, end).trim();
    start = end + 1;
    if (!line || line.startsWith("!") || line.startsWith("[")) continue;
    const hasHash = line.includes("#");
    const cosmetic = hasHash && parseCosmeticRule(line);
    if (cosmetic) {
      compiled.cosmetic[cosmetic.allow ? "allow" : "hide"].push(cosmetic);
      compiled.stats.cosmetic += 1;
    } else if (hasHash && /##|#[@?$%]#/.test(line)) {
      compiled.stats.ignored += 1;
    } else {
      // Most cached rules are plain domain blocks, so try the domain parser
      // before splitting options or checking more general network patterns.
      const network =
        (line.startsWith("||") && parseDomainRule(line, false, DEFAULT_NETWORK_OPTIONS)) ||
        parseHostsRule(line) ||
        parseNetworkRule(line, optionsCache);
      if (network) {
        compiled.network[network.allow ? "allow" : "block"].push(network);
        compiled.stats.network += 1;
      } else {
        compiled.stats.ignored += 1;
      }
    }
  }
  return compiled;
}

function mergeCompiledRules(values) {
  const merged = createEmptyCompiledRules();
  for (const value of values || []) {
    if (!value || value.version !== ADBLOCK_CACHE_VERSION) continue;
    // Large filter subscriptions can contain hundreds of thousands of rules.
    // Passing those arrays through spread turns every rule into a function
    // argument and exceeds Chromium's call-stack limit during startup.
    for (const rule of value.network?.block || []) {
      merged.network.block.push(rule);
    }
    for (const rule of value.network?.allow || []) {
      merged.network.allow.push(rule);
    }
    for (const rule of value.cosmetic?.hide || []) {
      merged.cosmetic.hide.push(rule);
    }
    for (const rule of value.cosmetic?.allow || []) {
      merged.cosmetic.allow.push(rule);
    }
    merged.stats.network += Number(value.stats?.network) || 0;
    merged.stats.cosmetic += Number(value.stats?.cosmetic) || 0;
    merged.stats.ignored += Number(value.stats?.ignored) || 0;
  }
  return merged;
}

function hostnameSuffixes(hostname) {
  const parts = String(hostname || "")
    .toLowerCase()
    .split(".")
    .filter(Boolean);
  return parts.map((_, index) => parts.slice(index).join("."));
}

function domainMatches(hostname, domain) {
  const normalized = String(hostname || "").toLowerCase();
  if (domain && domain.includes("*")) {
    const cached = DOMAIN_MATCH_REGEX_CACHE.get(domain);
    if (cached) {
      return Boolean(normalized && cached.test(normalized));
    } else {
      const escaped = domain
        .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, "[^.]+");
      const regex = new RegExp(`(?:^|\\.)${escaped}$`, "i");
      if (DOMAIN_MATCH_REGEX_CACHE.size >= DOMAIN_MATCH_REGEX_CACHE_LIMIT) {
        DOMAIN_MATCH_REGEX_CACHE.delete(
          DOMAIN_MATCH_REGEX_CACHE.keys().next().value,
        );
      }
      DOMAIN_MATCH_REGEX_CACHE.set(domain, regex);
      return Boolean(normalized && regex.test(normalized));
    }
  }
  return Boolean(
    normalized &&
      domain &&
      (normalized === domain || normalized.endsWith(`.${domain}`)),
  );
}

function longestPatternToken(pattern) {
  const lowercase = String(pattern || "").toLowerCase();
  const tokens = lowercase.match(/[a-z0-9_%.-]{4,}/g);
  let longest = "";
  for (const token of tokens ?? []) {
    longest = token.length > longest.length ? token : longest;
  }
  return longest;
}

function compileUrlPattern(rule) {
  if (rule.kind === "regex") {
    try {
      const defaultFlags = rule.options.matchCase ? "" : "i";
      return new RegExp(rule.pattern, rule.flags || defaultFlags);
    } catch (error) {
      return null;
    }
  }
  let pattern = rule.pattern;
  const domainAnchored = pattern.startsWith("||");
  const startsAtBeginning = !domainAnchored && pattern.startsWith("|");
  const endsAtEnd = pattern.endsWith("|") && !pattern.endsWith("||");
  pattern = pattern
    .replace(domainAnchored ? /^\|\|/ : /^\|/, "")
    .replace(/\|$/, "");
  const escaped = pattern
    .replace(/[.+?${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\^/g, "(?:[^a-z0-9_.%-]|$)");
  try {
    const prefix = domainAnchored
      ? "^[a-z][a-z0-9+.-]*:\\/\\/(?:[^/?#]+\\.)?"
      : startsAtBeginning
        ? "^"
        : "";
    const suffix = endsAtEnd ? "$" : "";
    const flags = rule.options.matchCase ? "" : "i";
    return new RegExp(`${prefix}${escaped}${suffix}`, flags);
  } catch (error) {
    return null;
  }
}

function addIndexedRule(index, key, rule) {
  const bucket = index.get(key);
  if (bucket) {
    bucket.push(rule);
  } else {
    // A literal allocates one slot; pushing to an empty array reserves 17.
    index.set(key, [rule]);
  }
}

function addIndexedNetworkRule(index, key, rule) {
  const bucket = index.get(key);
  if (Array.isArray(bucket)) {
    bucket.push(rule);
  } else {
    // Most network keys have one rule. Allocate an array on collision.
    index.set(key, bucket ? [bucket, rule] : rule);
  }
}

function createRuleIndex() {
  return {
    domains: new Map(),
    tokenPrefixes: new Map(),
    longTokens: new Map(),
    fallback: [],
    fallbackByDomain: new Map(),
    fallbackByType: new Map(),
  };
}

function indexFallbackRule(index, rule) {
  const { domains, types } = rule.options;
  if (domains.length && domains.every((domain) => !domain.includes("*"))) {
    for (const domain of domains) addIndexedNetworkRule(index.fallbackByDomain, domain, rule);
  } else if (types.length) {
    for (const type of types) addIndexedNetworkRule(index.fallbackByType, type, rule);
  } else {
    index.fallback.push(rule);
  }
}

function urlPrefixKey(token) {
  let key = 0;
  for (let index = 0; index < SHORT_URL_TOKEN_LENGTH; index += 1) {
    key = (key << 8) | token.charCodeAt(index);
  }
  return key;
}

function indexNetworkRule(index, rule) {
  if (rule.kind === "domain") {
    addIndexedNetworkRule(index.domains, rule.pattern, rule);
    return;
  }
  // Use longer fragments to narrow common prefixes. Mark their short
  // prefixes so a request only needs to look up relevant long fragments.
  const token = rule.kind === "url" ? longestPatternToken(rule.pattern) : "";
  const prefix = token && urlPrefixKey(token);
  if (token.length >= LONG_URL_TOKEN_LENGTH) {
    if (!index.tokenPrefixes.has(prefix)) index.tokenPrefixes.set(prefix, null);
    addIndexedNetworkRule(index.longTokens, token.slice(0, LONG_URL_TOKEN_LENGTH), rule);
  } else if (token) {
    addIndexedNetworkRule(index.tokenPrefixes, prefix, rule);
  } else {
    indexFallbackRule(index, rule);
  }
}

function cosmeticToken(selector) {
  const matches = String(selector).match(/[#.]([a-z0-9_-]{2,})/gi);
  if (!matches || !matches.length) {
    return "";
  } else {
    return matches
      .map((value) => value.slice(1).toLowerCase())
      .sort((left, right) => right.length - left.length)[0];
  }
}

function createAdblockEngine(compiled) {
  const safe = compiled && compiled.version === ADBLOCK_CACHE_VERSION
    ? compiled
    : createEmptyCompiledRules();
  const cosmeticSpecific = new Map();
  const cosmeticWildcard = [];
  const cosmeticGeneric = new Map();
  const cosmeticFallback = [];
  const cosmeticAllow = new Map();
  const cosmeticAllowWildcard = [];
  for (const rule of safe.cosmetic.hide || []) {
    if (rule.domains.length) {
      for (const domain of rule.domains) {
        if (domain.includes("*")) {
          cosmeticWildcard.push(rule);
        } else {
          addIndexedRule(cosmeticSpecific, domain, rule);
        }
      }
    } else {
      const token = cosmeticToken(rule.selector);
      if (token) {
        addIndexedRule(cosmeticGeneric, token, rule);
      } else if (cosmeticFallback.length < 500) {
        cosmeticFallback.push(rule);
      }
    }
  }
  for (const rule of safe.cosmetic.allow || []) {
    const domains = rule.domains.length ? rule.domains : [""];
    for (const domain of domains) {
      if (domain.includes("*")) {
        cosmeticAllowWildcard.push(rule);
      } else {
        addIndexedRule(cosmeticAllow, domain, rule);
      }
    }
  }
  const block = createRuleIndex();
  const important = createRuleIndex();
  const allow = createRuleIndex();
  for (const rule of safe.network.block || []) {
    indexNetworkRule(rule.options.important ? important : block, rule);
  }
  for (const rule of safe.network.allow || []) indexNetworkRule(allow, rule);
  return {
    compiled: safe,
    block,
    important,
    allow,
    cosmeticSpecific,
    cosmeticWildcard,
    cosmeticGeneric,
    cosmeticFallback,
    cosmeticAllow,
    cosmeticAllowWildcard,
    cosmeticHostCache: new Map(),
  };
}

function requestType(details) {
  return {
    main_frame: "document",
    sub_frame: "subdocument",
  }[details?.type] || details?.type || "other";
}

function createRequestMatchContext(details, pageHostname, requestHostname) {
  const url = details.url;
  const normalizedPageHostname = String(pageHostname || "").toLowerCase();
  const normalizedRequestHostname = String(requestHostname || "").toLowerCase();
  return {
    url,
    pageHostname: normalizedPageHostname,
    type: requestType(details),
    thirdParty:
      !domainMatches(normalizedRequestHostname, normalizedPageHostname) &&
      !domainMatches(normalizedPageHostname, normalizedRequestHostname),
    hostnameSuffixes: hostnameSuffixes(normalizedRequestHostname),
    pageHostnameSuffixes: null,
    lowercaseUrl: null,
  };
}

function isUrlTokenChar(code) {
  return (
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 37 ||
    code === 46 ||
    code === 45
  );
}

// Most rules are never tested, so compile on first use. An invalid pattern is
// stored as null and never matches.
function ruleRegex(rule) {
  if (rule.regex === undefined) rule.regex = compileUrlPattern(rule);
  return rule.regex;
}

function ruleMatches(rule, context) {
  const options = rule.options;
  const rejected =
    (options.types.length && !options.types.includes(context.type)) ||
    options.excludedTypes.includes(context.type) ||
    (options.thirdParty !== null && options.thirdParty !== context.thirdParty) ||
    (options.domains.length &&
      !options.domains.some((domain) =>
        domainMatches(context.pageHostname, domain),
      )) ||
    options.excludedDomains.some((domain) =>
      domainMatches(context.pageHostname, domain),
    );
  return Boolean(
    !rejected && (rule.kind === "domain" || ruleRegex(rule)?.test(context.url)),
  );
}

function bucketMatches(rules, context) {
  return Array.isArray(rules)
    ? rules.some((rule) => ruleMatches(rule, context))
    : Boolean(rules && ruleMatches(rules, context));
}

function tokenIndexMatches(index, context) {
  const url = context.lowercaseUrl ??= String(context.url).toLowerCase();
  let runLength = 0;
  let prefix = 0;
  // Visit overlapping fragments directly so rules still match inside longer
  // URL tokens. The 32-bit shift keeps the last four ASCII characters and
  // avoids allocating a string for each short fragment.
  for (let position = 0; position < url.length; position += 1) {
    const code = url.charCodeAt(position);
    runLength = isUrlTokenChar(code) ? runLength + 1 : 0;
    prefix = (prefix << 8) | code;
    if (runLength < SHORT_URL_TOKEN_LENGTH) continue;
    const shortRules = index.tokenPrefixes.get(prefix);
    if (shortRules === undefined) continue;
    if (bucketMatches(shortRules, context)) return true;
    const start = position + 1 - SHORT_URL_TOKEN_LENGTH;
    const longRules = index.longTokens.get(url.slice(start, start + LONG_URL_TOKEN_LENGTH));
    if (bucketMatches(longRules, context)) return true;
  }
  return false;
}

function domainIndexMatches(domains, suffixes, context) {
  for (const suffix of suffixes) {
    if (bucketMatches(domains.get(suffix), context)) return true;
  }
  return false;
}

function fallbackMatches(index, context) {
  return (
    (index.fallbackByDomain.size > 0 &&
      domainIndexMatches(
        index.fallbackByDomain,
        context.pageHostnameSuffixes ??= hostnameSuffixes(context.pageHostname),
        context,
      )) ||
    bucketMatches(index.fallbackByType.get(context.type), context) ||
    bucketMatches(index.fallback, context)
  );
}

function indexMatches(index, context) {
  return (
    domainIndexMatches(index.domains, context.hostnameSuffixes, context) ||
    (index.tokenPrefixes.size > 0 && tokenIndexMatches(index, context)) ||
    fallbackMatches(index, context)
  );
}

function shouldBlockRequest(engine, details, pageHostname, requestHostname) {
  if (!engine || !details || !details.url || !pageHostname || !requestHostname) {
    return false;
  }
  const context = createRequestMatchContext(
    details,
    pageHostname,
    requestHostname,
  );
  return (
    indexMatches(engine.important, context) ||
    (indexMatches(engine.block, context) && !indexMatches(engine.allow, context))
  );
}

function cosmeticRuleApplies(rule, hostname) {
  return (
    !rule.excludedDomains.some((domain) => domainMatches(hostname, domain)) &&
    (!rule.domains.length ||
      rule.domains.some((domain) => domainMatches(hostname, domain)))
  );
}

function getCosmeticSelectors(engine, hostname, tokens = []) {
  return engine && hostname
    ? collectCosmeticSelectors(engine, String(hostname).toLowerCase(), tokens)
    : [];
}

function collectCosmeticSelectors(engine, hostname, tokens) {
  const { baseSelectors, exceptions } = engine.cosmeticHostCache.get(hostname) ??
    buildCosmeticHostScope(engine, hostname);
  const selectors = baseSelectors.slice();
  if (selectors.length === MAX_COSMETIC_SELECTORS) return selectors;

  const candidates = new Set();
  for (const token of tokens || []) {
    const rules = engine.cosmeticGeneric.get(String(token).toLowerCase()) || [];
    for (const rule of rules) candidates.add(rule);
  }
  for (const rule of candidates) {
    if (cosmeticRuleApplies(rule, hostname) && !exceptions.has(rule.selector)) {
      selectors.push(rule.selector);
      if (selectors.length === MAX_COSMETIC_SELECTORS) break;
    }
  }
  return selectors;
}

function buildCosmeticHostScope(engine, hostname) {
  const cache = engine.cosmeticHostCache;
  const suffixes = hostnameSuffixes(hostname);
  const exceptions = new Set();
  for (const rule of engine.cosmeticAllowWildcard) {
    cosmeticRuleApplies(rule, hostname) && exceptions.add(rule.selector);
  }
  for (const suffix of ["", ...suffixes]) {
    for (const rule of engine.cosmeticAllow.get(suffix) || []) {
      cosmeticRuleApplies(rule, hostname) && exceptions.add(rule.selector);
    }
  }

  const candidates = new Set(engine.cosmeticFallback);
  for (const rule of engine.cosmeticWildcard) candidates.add(rule);
  for (const suffix of suffixes) {
    for (const rule of engine.cosmeticSpecific.get(suffix) || []) {
      candidates.add(rule);
    }
  }
  const baseSelectors = [];
  for (const rule of candidates) {
    if (cosmeticRuleApplies(rule, hostname) && !exceptions.has(rule.selector)) {
      baseSelectors.push(rule.selector);
      if (baseSelectors.length === MAX_COSMETIC_SELECTORS) break;
    }
  }
  const scope = { baseSelectors, exceptions };
  // Host-scoped matches stay fixed until the filter engine is replaced.
  if (baseSelectors.length + exceptions.size <= MAX_CACHED_COSMETIC_RULES_PER_HOST) {
    if (cache.size >= COSMETIC_HOST_CACHE_LIMIT) cache.delete(cache.keys().next().value);
    cache.set(hostname, scope);
  }
  return scope;
}

/* c8 ignore next 3 */
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    ADBLOCK_CACHE_KEY,
    ADBLOCK_CACHE_VERSION,
    MAX_FILTER_TEXT_LENGTH,
    createEmptyCompiledRules,
    normalizeFilterSubscriptions,
    parseNetworkOptions,
    parseNetworkRule,
    isSafeRegexPattern,
    parseCosmeticRule,
    parseFilterList,
    mergeCompiledRules,
    createAdblockEngine,
    shouldBlockRequest,
    getCosmeticSelectors,
    domainMatches,
  };
}
