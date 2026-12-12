import { expect, test } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  createCloudflareChallengeUrlMatcher,
  createDomainPatternTools,
  addDomainToAllowlist,
  getDomainPatternParts,
  getHostnameFromUrl,
  isAdblockCompatibilityHostname,
  isAdblockFeatureActiveForHostname,
  isCloudflareChallengeHostname,
  isCloudflareChallengeUrl,
  isDataDomeChallengeHostname,
  isDomainAllowlisted,
  isFeatureActiveForHostname,
  matchesDomainPattern,
  normalizeDomainPattern,
  normalizeHostname,
  parseDomainPatterns,
  removeDomainFromAllowlist,
} = require("../../lib/domainFilter.js");

test("normalizes hostnames and accepts only supported domain pattern shapes", () => {
  expect(normalizeHostname(" Example.COM. ")).toBe("example.com");
  expect(normalizeHostname(null)).toBe("");
  expect(
    [
      "example.com",
      "*.example.com",
      "webmail.*",
      "*example.com",
      "*localhost*",
      "10.*",
    ].map(normalizeDomainPattern),
  ).toEqual([
    "example.com",
    "*.example.com",
    "webmail.*",
    "*example.com",
    "*localhost*",
    "10.*",
  ]);
  expect(
    [
      "",
      "bad host",
      "https://example.com",
      "**.example.com",
      "*",
      "example..com",
      null,
    ].map(normalizeDomainPattern),
  ).toEqual([null, null, null, null, null, null, null]);
});

test("extracts normalized hostnames from URLs and rejects invalid URLs", () => {
  expect(getHostnameFromUrl("https://WWW.Example.COM./path")).toBe("www.example.com");
  expect(getHostnameFromUrl("not a URL")).toBeNull();
  expect(getHostnameFromUrl(null)).toBeNull();
});

test("parses and caches comma-separated patterns", () => {
  const source = " Example.com, *.Test.COM ,, bad host ";
  const first = parseDomainPatterns(source);
  const second = parseDomainPatterns(source);

  expect(first).toEqual(["example.com", "*.test.com"]);
  expect(second).toBe(first);
  expect(parseDomainPatterns(null)).toEqual([]);
});

test("classifies and matches every supported pattern type", () => {
  expect(getDomainPatternParts("webmail.*")).toEqual({
    pattern: "webmail.*",
    type: "prefix",
    value: "webmail",
  });
  expect(getDomainPatternParts("*.example.com").type).toBe("suffix");
  expect(getDomainPatternParts("*example.com").type).toBe("suffix");
  expect(getDomainPatternParts("*local*").type).toBe("wildcard");
  expect(getDomainPatternParts("example.com").type).toBe("plain");
  expect(getDomainPatternParts("bad host")).toBeNull();

  expect([
    matchesDomainPattern("example.com", "example.com"),
    matchesDomainPattern("www.example.com", "example.com"),
    matchesDomainPattern("sub.example.com", "*.example.com"),
    matchesDomainPattern("example.com", "*example.com"),
    matchesDomainPattern("webmail.company.test", "webmail.*"),
    matchesDomainPattern("foo-local-bar", "*local*"),
    matchesDomainPattern("foo-local-bar", "*local*"),
    matchesDomainPattern("other.test", "*.example.com"),
    matchesDomainPattern("", "example.com"),
    matchesDomainPattern("example.com", "bad host"),
  ]).toEqual([true, true, true, true, true, true, true, false, false, false]);
});

test("isolated pattern tool instances maintain their own caches", () => {
  const firstTools = createDomainPatternTools();
  const secondTools = createDomainPatternTools();
  const first = firstTools.parsePatterns("example.com");
  const cached = firstTools.parsePatterns("example.com");
  const separate = secondTools.parsePatterns("example.com");

  expect(cached).toBe(first);
  expect(separate).not.toBe(first);
  for (let index = 0; index < 260; index++) {
    firstTools.parsePatterns(`site-${index}.test`);
  }
  expect(firstTools.matches("www.example.com", "example.com")).toBe(true);
});

test("feature activation applies global and per-feature allowlists", () => {
  const config = {
    enabled: true,
    globalWhitelist: "*.trusted.test",
    canvas: { enabled: true, whitelist: "*.canvas.test" },
    webgl: { enabled: false, whitelist: "" },
  };

  expect(isFeatureActiveForHostname(config, "canvas", "site.test")).toBe(true);
  expect(
    isFeatureActiveForHostname(config, "canvas", "app.trusted.test"),
  ).toBe(false);
  expect(
    isFeatureActiveForHostname(config, "canvas", "app.canvas.test"),
  ).toBe(false);
  expect(isFeatureActiveForHostname(config, "webgl", "site.test")).toBe(false);
  expect(isFeatureActiveForHostname(config, "missing", "site.test")).toBe(false);
  expect(isFeatureActiveForHostname(config, "canvas", "")).toBe(false);
  expect(isFeatureActiveForHostname(null, "canvas", "site.test")).toBe(false);
  expect(
    isFeatureActiveForHostname({ ...config, enabled: false }, "canvas", "site.test"),
  ).toBe(false);

  expect(isDomainAllowlisted(" WWW.TRUSTED.TEST ", "*.trusted.test")).toBe(true);
  expect(isDomainAllowlisted("", "*.trusted.test")).toBe(false);
  expect(isDomainAllowlisted("site.test", null)).toBe(false);
});

test("native User-Agent compatibility applies only to the intended domains and feature", () => {
  const config = {
    enabled: true,
    useragent: { enabled: true, whitelist: "custom.test" },
    language: { enabled: true, whitelist: "" },
  };
  expect(isFeatureActiveForHostname(config, "useragent", "github.com")).toBe(false);
  expect(isFeatureActiveForHostname(config, "useragent", "www.linkedin.com")).toBe(false);
  expect(isFeatureActiveForHostname(config, "useragent", "notgithub.com")).toBe(true);
  expect(isFeatureActiveForHostname(config, "useragent", "custom.test")).toBe(false);
  expect(isFeatureActiveForHostname(config, "language", "github.com")).toBe(true);
});

test("site compatibility markers keep adblock active", () => {
  const config = {
    enabled: true,
    globalWhitelist: "",
    tracker: { enabled: true, whitelist: "" },
  };

  expect(isAdblockCompatibilityHostname("tradingview.com")).toBe(true);
  expect(isAdblockCompatibilityHostname("www.tradingview.com")).toBe(true);
  expect(isAdblockCompatibilityHostname("charts.tradingview.com")).toBe(true);
  expect(isAdblockCompatibilityHostname("techcrunch.com")).toBe(true);
  expect(isAdblockCompatibilityHostname("www.techcrunch.com")).toBe(true);
  expect(isAdblockCompatibilityHostname("not-tradingview.com")).toBe(false);
  expect(isAdblockCompatibilityHostname("not-techcrunch.com")).toBe(false);
  expect(isAdblockFeatureActiveForHostname(config, "www.tradingview.com")).toBe(true);
  expect(isAdblockFeatureActiveForHostname(config, "www.example.com")).toBe(
    true,
  );
});

test("allowlist helpers add covered domains once and remove every covering rule", () => {
  const added = addDomainToAllowlist("Example.com", "test.com");

  expect(added).toBe("test.com, *.example.com");
  expect(addDomainToAllowlist("www.example.com", added)).toBe(added);
  expect(addDomainToAllowlist("*bad*", added)).toBe(added);
  expect(addDomainToAllowlist("", added)).toBe(added);
  expect(addDomainToAllowlist("solo.test", "")).toBe("*.solo.test");
  expect(
    removeDomainFromAllowlist(
      "app.example.com",
      "*.example.com, other.test",
    ),
  ).toBe("other.test");
  expect(removeDomainFromAllowlist("", added)).toBe(added);
  expect(removeDomainFromAllowlist("example.com", null)).toBeNull();
});

test("Cloudflare challenge detection accepts only the owned challenge domain", () => {
  expect(isCloudflareChallengeHostname("challenges.cloudflare.com")).toBe(true);
  expect(isCloudflareChallengeHostname("nested.challenges.cloudflare.com.")).toBe(
    true,
  );
  expect(isCloudflareChallengeHostname("cloudflare.com")).toBe(false);
  expect(isCloudflareChallengeHostname(null)).toBe(false);
});

test("Cloudflare challenge URL detection covers first-party challenge flows", () => {
  const matchesChallenge = createCloudflareChallengeUrlMatcher();
  expect(
    matchesChallenge(
      new URL("https://site.test/cdn-cgi/challenge-platform/script.js"),
    ),
  ).toBe(true);
  expect(
    isCloudflareChallengeUrl(
      "https://challenges.cloudflare.com/turnstile/v0/api.js",
    ),
  ).toBe(true);
  expect(
    isCloudflareChallengeUrl(
      "https://nested.challenges.cloudflare.com/turnstile/v0/api.js",
    ),
  ).toBe(true);
  expect(
    isCloudflareChallengeUrl(
      "https://site.test/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1",
    ),
  ).toBe(true);
  expect(
    isCloudflareChallengeUrl(
      "https://site.test/CDN-CGI//CHALLENGE-PLATFORM/?ray=test",
    ),
  ).toBe(true);
  expect(
    isCloudflareChallengeUrl(
      "https://site.test/protected?__cf_chl_rt_tk=challenge-token",
    ),
  ).toBe(true);
  expect(
    isCloudflareChallengeUrl(
      "https://site.test/protected?__cf_chl_tk=challenge-token",
    ),
  ).toBe(true);
  expect(
    isCloudflareChallengeUrl(
      "https://site.test/protected?__cf_chl_lookalike=challenge-token",
    ),
  ).toBe(false);
  expect(
    isCloudflareChallengeUrl(
      "https://site.test/cdn-cgi/challenge-platform-fake/script.js",
    ),
  ).toBe(false);
  expect(
    isCloudflareChallengeUrl(
      "https://site.test/page?next=%2Fcdn-cgi%2Fchallenge-platform%2F",
    ),
  ).toBe(false);
  expect(isCloudflareChallengeUrl("file:///ordinary-page")).toBe(false);
  expect(isCloudflareChallengeUrl("not a URL")).toBe(false);
});

test("DataDome challenge detection accepts only the delivery domain", () => {
  expect(isDataDomeChallengeHostname("captcha-delivery.com")).toBe(true);
  expect(isDataDomeChallengeHostname("geo.captcha-delivery.com.")).toBe(true);
  expect(isDataDomeChallengeHostname("datadome.co")).toBe(false);
  expect(isDataDomeChallengeHostname(null)).toBe(false);
});
