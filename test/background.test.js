import { readFileSync } from "node:fs";
import vm from "node:vm";
import { expect, test, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { DEFAULT_CONFIG } = require("../lib/config.js");
const {
  CURL_PROFILE_CACHE_KEY,
  CURL_PROFILE_UPDATE_SOURCE,
  getCurlProfileForConfig,
} = require("../lib/curlProfiles.js");
const BACKGROUND_SCRIPTS = JSON.parse(
  readFileSync(new URL("../manifest.json", import.meta.url), "utf8"),
).background.scripts;

function createEvent() {
  const listeners = [];
  return {
    listeners,
    addListener(listener) {
      listeners.push(listener);
    },
    removeListener(listener) {
      const index = listeners.indexOf(listener);
      if (index >= 0) {
        listeners.splice(index, 1);
      }
    },
  };
}

async function installBackground(config = DEFAULT_CONFIG, behavior = {}) {
  const storageData = {
    "stealth-guard-config": structuredClone(config),
    "stealth-guard-proxy-credentials": structuredClone(
      behavior.credentials || {},
    ),
    ...(behavior.filterCache
      ? { "stealth-guard-filter-cache": structuredClone(behavior.filterCache) }
      : {}),
    ...(behavior.filterFreshness
      ? { "stealth-guard-filter-freshness": structuredClone(behavior.filterFreshness) }
      : {}),
  };
  const state = {
    storageData,
    windowBounds: { width: 1440, height: 900 },
    proxySettings: [],
    webRTCPolicy: "default",
    broadcasts: [],
    reloads: [],
    createdTabs: [],
    notifications: [],
    removedCookies: [],
    restoredCookies: [],
    executedScripts: [],
    cookieQueries: [],
    contextMenus: [],
    alarms: [],
    badgeTexts: [],
    badgeColors: [],
    browserActionTitles: [],
    browserActionIcons: [],
    fetches: [],
    proxyFailuresRemaining: behavior.proxyFailures || 0,
    proxyValue: { mode: "system" },
    proxyControlLevel:
      behavior.proxyControlLevel || "controlled_by_this_extension",
  };
  const events = {
    onInstalled: createEvent(),
    onMessage: createEvent(),
    onUpdated: createEvent(),
    onRemoved: createEvent(),
    onBeforeRequest: createEvent(),
    onBeforeSendHeaders: createEvent(),
    onAuthRequired: createEvent(),
    onCompleted: createEvent(),
    onErrorOccurred: createEvent(),
    onProxyError: createEvent(),
    onProxySettingsChanged: createEvent(),
    onContextMenuClicked: createEvent(),
    onAlarm: createEvent(),
  };
  const tab = {
    id: 7,
    url: behavior.tabUrl || "https://www.example.com/account",
    active: true,
  };
  const cookie = {
    name: "session",
    value: "abc",
    domain: ".example.com",
    path: "/",
    secure: true,
    httpOnly: true,
    hostOnly: false,
    session: false,
    expirationDate: 2000000000,
    sameSite: "lax",
    storeId: "0",
    partitionKey: { topLevelSite: "https://example.com" },
  };

  const chrome = {
    runtime: {
      lastError: null,
      onInstalled: events.onInstalled,
      onMessage: events.onMessage,
      getURL(path) {
        return `chrome-extension://test/${path}`;
      },
    },
    storage: {
      local: {
        get(keys, callback) {
          const requested = Array.isArray(keys) ? keys : [keys];
          const result = {};
          for (const key of requested) {
            if (key in storageData) {
              result[key] = structuredClone(storageData[key]);
            }
          }
          callback(result);
        },
        set(items, callback) {
          Object.assign(storageData, structuredClone(items));
          callback();
        },
        remove(keys, callback) {
          for (const key of Array.isArray(keys) ? keys : [keys]) {
            delete storageData[key];
          }
          callback();
        },
        clear(callback) {
          for (const key of Object.keys(storageData)) {
            delete storageData[key];
          }
          callback();
        },
      },
    },
    alarms: {
      onAlarm: events.onAlarm,
      create(name, details) {
        state.alarms.push({ name, details: structuredClone(details) });
      },
      clear(name, callback) {
        state.alarms = state.alarms.filter((entry) => entry.name !== name);
        if (callback) callback(true);
      },
    },
    webRequest: {
      onBeforeRequest: events.onBeforeRequest,
      onBeforeSendHeaders: events.onBeforeSendHeaders,
      onAuthRequired: events.onAuthRequired,
      onCompleted: events.onCompleted,
      onErrorOccurred: events.onErrorOccurred,
    },
    privacy: {
      network: {
        webRTCIPHandlingPolicy: {
          set(details, callback) {
            state.webRTCPolicy = details.value;
            callback();
          },
          get(details, callback) {
            callback({
              value: state.webRTCPolicy,
              levelOfControl: "controllable_by_this_extension",
            });
          },
        },
      },
    },
    proxy: {
      settings: {
        set(details, callback) {
          state.proxySettings.push(structuredClone(details));
          if (state.proxyFailuresRemaining > 0) {
            state.proxyFailuresRemaining--;
            chrome.runtime.lastError = { message: "Proxy apply failed" };
            callback();
            chrome.runtime.lastError = null;
            return;
          }
          state.proxyValue = structuredClone(details.value);
          callback();
        },
        get(details, callback) {
          callback({
            value: structuredClone(state.proxyValue),
            levelOfControl: state.proxyControlLevel,
          });
        },
        onChange: events.onProxySettingsChanged,
      },
      onProxyError: events.onProxyError,
    },
    tabs: {
      onUpdated: events.onUpdated,
      onRemoved: events.onRemoved,
      query(details, callback) {
        callback([tab]);
      },
      sendMessage(tabId, message, callback) {
        state.broadcasts.push({ tabId, message: structuredClone(message) });
        callback();
      },
      get(tabId, callback) {
        callback(tabId === tab.id ? { ...tab } : null);
      },
      executeScript(tabId, details, callback) {
        state.executedScripts.push(details.code);
        if (details.code.includes("return { localStorage:")) {
          callback([
            {
              localStorage: { token: "local" },
              sessionStorage: { draft: "session" },
            },
          ]);
        } else {
          if (
            behavior.navigateAfterClear &&
            details.code.includes("localStorage.clear")
          ) {
            tab.url = behavior.navigateAfterClear;
          }
          callback([true]);
        }
      },
      reload(tabId, options, callback) {
        if (typeof options === "function") {
          callback = options;
          options = {};
        }
        state.reloads.push({ tabId, options });
        if (callback) callback();
      },
      create(details) {
        state.createdTabs.push(details);
      },
    },
    windows: {
      get(windowId, callback) {
        callback(windowId === 12 ? { id: 12, ...state.windowBounds } : null);
      },
      update(windowId, updateInfo, callback) {
        if (windowId !== 12) {
          chrome.runtime.lastError = { message: "Window not found" };
          callback();
          chrome.runtime.lastError = null;
          return;
        }
        Object.assign(state.windowBounds, updateInfo);
        callback({ id: windowId, ...state.windowBounds });
      },
    },
    cookies: {
      getAllCookieStores(callback) {
        callback([{ id: "0", tabIds: [tab.id] }]);
      },
      getAll(details, callback) {
        state.cookieQueries.push(details);
        callback([cookie]);
      },
      remove(details, callback) {
        state.removedCookies.push(details);
        callback(details);
      },
      set(details, callback) {
        state.restoredCookies.push(details);
        callback(details);
      },
    },
    notifications: {
      create(details, callback) {
        state.notifications.push(details);
        if (callback) callback(`notification-${state.notifications.length}`);
      },
    },
    browserAction: {
      setBadgeText(details) {
        state.badgeTexts.push(structuredClone(details));
      },
      setBadgeBackgroundColor(details) {
        state.badgeColors.push(structuredClone(details));
      },
      setTitle(details) {
        state.browserActionTitles.push(structuredClone(details));
      },
      setIcon(details) {
        state.browserActionIcons.push(structuredClone(details));
      },
    },
    contextMenus: {
      onClicked: events.onContextMenuClicked,
      removeAll(callback) {
        callback();
      },
      create(details, callback) {
        state.contextMenus.push(details);
        if (callback) callback();
      },
    },
  };

  const context = vm.createContext({
    chrome,
    console: {
      log: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
    navigator: { platform: "Win32", userAgent: "Chrome/137" },
    document: {
      createElement(tagName) {
        if (tagName === "img") {
          return {
            onload: null,
            onerror: null,
            set src(value) {
              this.currentSrc = value;
              Promise.resolve().then(() => this.onload());
            },
          };
        }
        if (tagName === "canvas") {
          const canvas = {
            width: 0,
            height: 0,
            getContext() {
              return {
                fillStyle: "",
                drawImage() {},
                beginPath() {},
                arc() {},
                fill() {},
                getImageData() {
                  return {
                    width: canvas.width,
                    height: canvas.height,
                    indicatorColor: this.fillStyle,
                  };
                },
              };
            },
          };
          return canvas;
        }
        throw new Error(`Unexpected test element: ${tagName}`);
      },
    },
    fetch: vi.fn().mockImplementation(async (url) => {
      state.fetches.push(String(url));
      if (behavior.fetch) {
        const response = await behavior.fetch(String(url));
        if (response) return response;
      }
      if (behavior.exitIp && String(url).includes("api.ipify.org")) {
        return {
          ok: true,
          json: async () => ({ ip: behavior.exitIp }),
        };
      }
      if (behavior.filterText && String(url).includes("filters.test")) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => String(behavior.filterText.length) },
          text: async () => behavior.filterText,
        };
      }
      if (String(url) === CURL_PROFILE_UPDATE_SOURCE && behavior.curlProfileIndex) {
        return {
          ok: true,
          status: 200,
          json: async () => behavior.curlProfileIndex,
        };
      }
      const curlProfileSource = behavior.curlProfileSources?.[String(url)];
      if (curlProfileSource) {
        return {
          ok: true,
          status: 200,
          text: async () => curlProfileSource,
        };
      }
      return { ok: false };
    }),
    URL,
    AbortController,
    structuredClone,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    JSON,
    Promise,
    Map,
    Set,
  });

  const source = BACKGROUND_SCRIPTS.map((file) =>
    readFileSync(new URL(`../${file}`, import.meta.url), "utf8"),
  ).join("\n");
  vm.runInContext(source, context, { filename: "background-bundle.js" });
  await new Promise((resolve) => setTimeout(resolve, 0));

  async function sendMessage(request, sender = {}) {
    const listener = events.onMessage.listeners[0];
    return new Promise((resolve, reject) => {
      let resolved = false;
      const keepChannelOpen = listener(request, sender, (response) => {
        resolved = true;
        resolve(response);
      });
      if (keepChannelOpen !== true && !resolved) {
        resolve(undefined);
      }
      setTimeout(() => {
        if (!resolved && keepChannelOpen === true) {
          reject(new Error(`Timed out waiting for ${request.type}`));
        }
      }, 1000);
    });
  }

  return { chrome, context, events, sendMessage, state, tab };
}

test("background initializes policies and applies config changes atomically", async () => {
  const { events, sendMessage, state, tab } = await installBackground();
  const initial = await sendMessage({ type: "get-config" });

  expect(initial.config.enabled).toBe(true);
  expect(state.webRTCPolicy).toBe("disable_non_proxied_udp");
  expect(state.proxySettings.at(-1).value.mode).toBe("system");
  expect(events.onBeforeSendHeaders.listeners).toHaveLength(1);

  const headers = [{ name: "Accept", value: "*/*" }];
  const modified = events.onBeforeSendHeaders.listeners[0]({
    url: tab.url,
    requestHeaders: headers,
  });
  expect(headers).toEqual([{ name: "Accept", value: "*/*" }]);
  expect(
    modified.requestHeaders.find((header) => header.name === "User-Agent")
      .value,
  ).toBe(getCurlProfileForConfig(initial.config, null).userAgent);

  const existingHeaders = [{ name: "user-agent", value: "native" }];
  const replaced = events.onBeforeSendHeaders.listeners[0]({
    url: tab.url,
    requestHeaders: existingHeaders,
  });
  expect(replaced.requestHeaders).toHaveLength(2);
  expect(
    replaced.requestHeaders.find(
      (header) => header.name.toLowerCase() === "user-agent",
    ).value,
  ).toBe(
    getCurlProfileForConfig(initial.config, null).userAgent,
  );
  expect(
    replaced.requestHeaders.find(
      (header) => header.name.toLowerCase() === "accept-language",
    ).value,
  ).toBe("en-US,en;q=0.9");
  const challengeHeaders = [{ name: "Accept", value: "*/*" }];
  expect(
    events.onBeforeSendHeaders.listeners[0]({
      url: "https://challenges.cloudflare.com/turnstile",
      requestHeaders: challengeHeaders,
    }).requestHeaders,
  ).toBe(challengeHeaders);
  expect(
    events.onBeforeSendHeaders.listeners[0]({
      url: "https://site.test/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1",
      tabId: tab.id,
      requestHeaders: challengeHeaders,
    }).requestHeaders,
  ).toBe(challengeHeaders);
  expect(
    events.onBeforeSendHeaders.listeners[0]({
      url: "https://site.test/ordinary-subresource.js",
      tabId: tab.id,
      requestHeaders: challengeHeaders,
    }).requestHeaders,
  ).toBe(challengeHeaders);
  expect(
    events.onBeforeSendHeaders.listeners[0]({
      url: "https://unrelated.test/ordinary-subresource.js",
      tabId: tab.id,
      requestHeaders: challengeHeaders,
    }).requestHeaders,
  ).not.toBe(challengeHeaders);
  expect(
    events.onBeforeSendHeaders.listeners[0]({
      url: "https://site.test/protected?__cf_chl_rt_tk=challenge-token",
      requestHeaders: challengeHeaders,
    }).requestHeaders,
  ).toBe(challengeHeaders);
  expect(
    events.onBeforeSendHeaders.listeners[0]({
      url: "https://geo.captcha-delivery.com/captcha/",
      requestHeaders: challengeHeaders,
    }).requestHeaders,
  ).toBe(challengeHeaders);

  const broadcastsBeforeNoop = state.broadcasts.length;
  expect(
    await sendMessage({ type: "update-config", config: initial.config }),
  ).toEqual({ success: true });
  expect(state.broadcasts).toHaveLength(broadcastsBeforeNoop);
  expect(
    await sendMessage({ type: "update-config", config: [] }),
  ).toMatchObject({ success: false, error: "Invalid configuration payload" });

  const nextConfig = structuredClone(initial.config);
  nextConfig.enabled = false;
  const updated = await sendMessage({
    type: "update-config",
    config: nextConfig,
  });

  expect(updated).toEqual({ success: true });
  expect(events.onBeforeSendHeaders.listeners).toHaveLength(0);
  expect(state.webRTCPolicy).toBe("default");
  expect(state.broadcasts.at(-1).message.type).toBe("config-updated");

  expect(await sendMessage({ type: "reset-config" })).toEqual({
    success: true,
  });
  expect((await sendMessage({ type: "get-config" })).config.enabled).toBe(true);
});

test("repairs invalid native window geometry without shrinking the browser window", async () => {
  const { sendMessage, state } = await installBackground();

  const repaired = await sendMessage(
    { type: "repair-window-geometry", width: 1800, height: 1100 },
    { tab: { id: 7, windowId: 12 } },
  );

  expect(repaired).toEqual({ success: true });
  expect(state.windowBounds).toEqual({ width: 1800, height: 1100 });
  expect(
    await sendMessage(
      { type: "repair-window-geometry", width: 1800, height: 1100 },
      { tab: { id: 7 } },
    ),
  ).toEqual({
    success: false,
    error: "Native window geometry is unavailable",
  });
});

test("User-Agent policy keeps existing client-hint headers consistent", async () => {
  const windowsConfig = structuredClone(DEFAULT_CONFIG);
  windowsConfig.useragent.preset = "windows";
  const { events, sendMessage, tab } = await installBackground(windowsConfig);
  const current = (await sendMessage({ type: "get-config" })).config;
  expect(current.useragent.preset).toBe("windows");

  const chromiumHeaders = [
    { name: "User-Agent", value: "native" },
    { name: "Sec-CH-UA", value: '"Chromium";v="999"' },
    { name: "Sec-CH-UA-Mobile", value: "?1" },
    { name: "Sec-CH-UA-Platform", value: '"Linux"' },
    { name: "Sec-CH-UA-Arch", value: '"arm"' },
    { name: "Sec-CH-UA-Full-Version", value: '"999.0.0.0"' },
    { name: "Sec-CH-UA-Unknown", value: '"native"' },
  ];
  const rewritten = events.onBeforeSendHeaders.listeners[0]({
    url: tab.url,
    requestHeaders: chromiumHeaders,
  }).requestHeaders;
  const values = Object.fromEntries(
    rewritten.map((header) => [header.name.toLowerCase(), header.value]),
  );
  expect(values["user-agent"]).toContain("Edg/101.0.1210.47");
  expect(values["sec-ch-ua"]).toContain('"Microsoft Edge";v="101"');
  expect(values["sec-ch-ua-mobile"]).toBe("?0");
  expect(values["sec-ch-ua-platform"]).toBe('"Windows"');
  expect(values["sec-ch-ua-arch"]).toBe('"x86"');
  expect(values["sec-ch-ua-full-version"]).toBe('"101.0.0.0"');
  expect(values["sec-ch-ua-unknown"]).toBeUndefined();

  const safariConfig = structuredClone(current);
  safariConfig.useragent.preset = "macos";
  safariConfig.useragent.curlProfile = "safari184";
  safariConfig.language.preset = "sv-SE";
  expect(
    await sendMessage({ type: "update-config", config: safariConfig }),
  ).toEqual({ success: true });
  const safariHeaders = events.onBeforeSendHeaders.listeners[0]({
    url: tab.url,
    requestHeaders: [
      { name: "User-Agent", value: "native" },
      { name: "Sec-CH-UA", value: '"Chromium";v="999"' },
      { name: "Sec-CH-UA-Platform", value: '"Linux"' },
      { name: "accept-language", value: "native" },
    ],
  }).requestHeaders;
  expect(safariHeaders).toEqual([
    {
      name: "User-Agent",
      value: expect.stringContaining("Version/18.4 Safari/605.1.15"),
    },
    { name: "accept-language", value: "sv-SE,sv;q=0.9,en;q=0.8" },
  ]);

  safariConfig.useragent.enabled = false;
  expect(
    await sendMessage({ type: "update-config", config: safariConfig }),
  ).toEqual({ success: true });
  const languageOnly = events.onBeforeSendHeaders.listeners[0]({
    url: tab.url,
    requestHeaders: [{ name: "User-Agent", value: "native" }],
  }).requestHeaders;
  expect(languageOnly).toEqual([
    { name: "User-Agent", value: "native" },
    { name: "Accept-Language", value: "sv-SE,sv;q=0.9,en;q=0.8" },
  ]);

  safariConfig.language.enabled = false;
  expect(
    await sendMessage({ type: "update-config", config: safariConfig }),
  ).toEqual({ success: true });
  expect(events.onBeforeSendHeaders.listeners).toHaveLength(0);
});

test("PayPal hosts retain identity protection and configured network filtering", async () => {
  const config = structuredClone(DEFAULT_CONFIG);
  config.tracker.customDomains = "geo.ddc.paypal.com, metrics.test";
  const { events, tab } = await installBackground(config);
  const block = events.onBeforeRequest.listeners[0];
  expect(block({
    tabId: tab.id, url: "https://geo.ddc.paypal.com/captcha/",
    initiator: "https://www.paypal.com/webapps/hermes",
  })).toEqual({ cancel: true });
  expect(block({
    tabId: tab.id, url: "https://metrics.test/pixel",
    documentUrl: "https://geo.ddc.paypal.com/captcha/",
  })).toEqual({ cancel: true });
  for (const host of ["www.paypal.com", "geo.ddc.paypal.com"]) {
    const original = [{ name: "User-Agent", value: "native" }];
    const result = events.onBeforeSendHeaders.listeners[0]({
      url: `https://${host}/`, requestHeaders: original,
    });
    expect(result.requestHeaders).not.toBe(original);
    expect(result.requestHeaders.find((header) => header.name === "User-Agent").value).not.toBe("native");
    expect(original).toEqual([{ name: "User-Agent", value: "native" }]);
  }
});

test("background blocks configured third-party trackers and reports identity diagnostics", async () => {
  const config = structuredClone(DEFAULT_CONFIG);
  config.tracker.enabled = true;
  config.tracker.customDomains = "metrics.test";
  const { events, sendMessage, state, tab } = await installBackground(config);

  expect(events.onBeforeRequest.listeners).toHaveLength(1);
  const blockRequest = events.onBeforeRequest.listeners[0];
  expect(
    blockRequest({
      tabId: tab.id,
      url: "https://www.google-analytics.com/collect",
      initiator: tab.url,
    }),
  ).toEqual({ cancel: true });
  expect(
    blockRequest({
      tabId: tab.id,
      url: "https://metrics.test/pixel",
      documentUrl: tab.url,
    }),
  ).toEqual({ cancel: true });
  expect(
    blockRequest({
      tabId: tab.id,
      url: "https://metrics.test/pixel",
      originUrl: tab.url,
    }),
  ).toEqual({ cancel: true });
  expect(
    blockRequest({
      tabId: tab.id,
      url: "https://example.com/app.js",
      initiator: tab.url,
    }),
  ).toEqual({});
  expect(
    blockRequest({
      tabId: -1,
      url: "https://www.google-analytics.com/collect",
      initiator: "chrome-extension://test/background.html",
    }),
  ).toEqual({});
  expect(blockRequest({ tabId: tab.id, url: "not a url" })).toEqual({});

  const activity = await sendMessage({
    type: "get-triggered-features",
    tabId: tab.id,
  });
  expect(activity.features).toEqual(["tracker"]);
  expect(activity.tracker).toEqual({
    count: 3,
    domains: ["www.google-analytics.com", "metrics.test"],
    entries: [
      { domain: "www.google-analytics.com", count: 1 },
      { domain: "metrics.test", count: 2 },
    ],
  });
  // Badge updates are coalesced; wait for the debounced indicator flush.
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(state.badgeTexts.at(-1)).toEqual({ tabId: tab.id, text: "3" });
  expect(state.badgeColors.at(-1)).toEqual({
    tabId: tab.id,
    color: "#B3261E",
  });
  expect(state.browserActionIcons.at(-1).imageData["16"].indicatorColor).toBe(
    "#5F6368",
  );
  expect(state.browserActionTitles.at(-1).title).toContain(
    "3 ad/tracker requests blocked — Proxy inactive",
  );

  const diagnostics = await sendMessage({
    type: "get-identity-diagnostics",
    hostname: "example.com",
    tabId: tab.id,
  });
  expect(diagnostics.diagnostics).toMatchObject({
    hostname: "example.com",
    protectionEnabled: true,
    globallyAllowlisted: false,
    userAgent: { enabled: true },
    language: { enabled: true, locale: "en-US", source: "preset" },
    timezone: { enabled: true, source: "preset" },
    geolocation: { enabled: true, synchronized: false, coordinates: null },
    webrtc: { effectivePolicy: "disable_non_proxied_udp" },
    proxy: { enabled: false, state: "idle", location: null },
    tracker: {
      enabled: true,
      customRules: 1,
      blockedCount: 3,
      blockedDomains: ["www.google-analytics.com", "metrics.test"],
    },
    triggeredFeatures: ["tracker"],
  });
  expect(
    await sendMessage(
      { type: "get-identity-diagnostics", hostname: "example.com" },
      { tab },
    ),
  ).toMatchObject({ success: false });
  expect(
    await sendMessage(
      { type: "get-identity-diagnostics", hostname: "example.com" },
      {
        tab: { id: 9, url: "chrome-extension://test/options/options.html" },
        url: "chrome-extension://test/options/options.html",
      },
    ),
  ).toMatchObject({ success: true });

  events.onUpdated.listeners[0](tab.id, { status: "loading" });
  expect(
    (await sendMessage({ type: "get-triggered-features", tabId: tab.id }))
      .tracker.count,
  ).toBe(0);
  expect(state.badgeTexts.at(-1)).toEqual({ tabId: tab.id, text: "0" });

  const current = (await sendMessage({ type: "get-config" })).config;
  current.tracker.useBuiltIn = false;
  current.tracker.customDomains = "";
  expect(
    await sendMessage({ type: "update-config", config: current }),
  ).toEqual({ success: true });
  expect(events.onBeforeRequest.listeners).toHaveLength(0);
});

test("background reuses the filter index when only tracker policy changes", async () => {
  const config = structuredClone(DEFAULT_CONFIG);
  config.tracker.autoUpdate = false;
  config.tracker.useBuiltIn = false;
  config.tracker.filterLists = [
    { id: "benchmark", url: "https://filters.test/list.txt", enabled: true },
  ];
  const { context, events, sendMessage, tab } = await installBackground(config, {
    filterCache: {
      version: 2,
      lists: {
        benchmark: {
          url: "https://filters.test/list.txt",
          text: "||cached-tracker.test^",
        },
      },
    },
    filterText: "||updated-tracker.test^",
  });
  const engine = () => vm.runInContext("adblockEngine", context);
  const initialEngine = engine();
  const listener = events.onBeforeRequest.listeners[0];
  const request = (hostname) => ({
    tabId: tab.id,
    type: "script",
    url: `https://${hostname}/script.js`,
    initiator: tab.url,
  });
  expect(listener(request("cached-tracker.test"))).toEqual({ cancel: true });

  await sendMessage({ type: "add-to-whitelist", domain: "example.com" });
  expect(engine()).toBe(initialEngine);
  expect(events.onBeforeRequest.listeners).toEqual([listener]);
  expect(listener(request("cached-tracker.test"))).toEqual({});
  await sendMessage({ type: "remove-from-whitelist", domain: "example.com" });
  expect(listener(request("cached-tracker.test"))).toEqual({ cancel: true });

  const savedConfig = (await sendMessage({ type: "get-config" })).config;
  savedConfig.tracker.enabled = false;
  await sendMessage({ type: "update-config", config: savedConfig });
  expect(events.onBeforeRequest.listeners).toHaveLength(0);
  savedConfig.tracker.enabled = true;
  await sendMessage({ type: "update-config", config: savedConfig });
  expect(engine()).toBe(initialEngine);

  savedConfig.tracker.customFilters = "||local-tracker.test^";
  await sendMessage({ type: "update-config", config: savedConfig });
  const afterLocalEdit = engine();
  expect(afterLocalEdit).not.toBe(initialEngine);
  expect(events.onBeforeRequest.listeners[0](request("local-tracker.test"))).toEqual({ cancel: true });

  await sendMessage({ type: "update-adblock-filters" });
  expect(engine()).not.toBe(afterLocalEdit);
  const updatedListener = events.onBeforeRequest.listeners[0];
  expect(updatedListener(request("cached-tracker.test"))).toEqual({});
  expect(updatedListener(request("updated-tracker.test"))).toEqual({ cancel: true });
  expect(updatedListener(request("local-tracker.test"))).toEqual({ cancel: true });
});

test("background records identical refreshes and only rebuilds for changed lists", async () => {
  const config = structuredClone(DEFAULT_CONFIG);
  config.tracker.autoUpdate = false;
  config.tracker.useBuiltIn = false;
  const url = "https://filters.test/list.txt";
  config.tracker.filterLists = [{ id: "refresh-test", url, enabled: true }];
  const updatedAt = Date.now() - 24 * 60 * 60 * 1000;
  let text = "||cached-tracker.test^\n##.cached-ad";
  const { context, events, sendMessage, state, tab } = await installBackground(config, {
    filterCache: {
      version: 2,
      lists: { "refresh-test": { url, text, updatedAt } },
    },
    fetch: async (target) => target === url ? new Response(text) : null,
  });
  const engine = () => vm.runInContext("adblockEngine", context);
  const initialEngine = engine();
  const listener = events.onBeforeRequest.listeners[0];
  const cosmeticUpdates = () => state.broadcasts.filter(
    ({ message }) => message.type === "adblock-rules-updated",
  ).length;
  const initialUpdates = cosmeticUpdates();

  expect(await sendMessage({ type: "update-adblock-filters" })).toMatchObject({
    success: true,
    updated: 1,
  });
  const filterCache = state.storageData["stealth-guard-filter-cache"];
  const filterFreshness = state.storageData["stealth-guard-filter-freshness"];
  const checkedAt = filterFreshness["refresh-test"].checkedAt;
  expect(filterCache.lists["refresh-test"].updatedAt).toBe(updatedAt);
  expect(checkedAt).toBeGreaterThan(updatedAt);
  const restarted = await installBackground(config, { filterCache, filterFreshness });
  expect((await restarted.sendMessage({ type: "get-adblock-status" })).status.lists[0])
    .toMatchObject({ updatedAt: checkedAt });
  expect(engine()).toBe(initialEngine);
  expect(events.onBeforeRequest.listeners).toEqual([listener]);
  expect(cosmeticUpdates()).toBe(initialUpdates);

  text = "||new-tracker.test^\n##.new-ad";
  expect(await sendMessage({ type: "update-adblock-filters" })).toMatchObject({
    success: true,
    updated: 1,
  });
  expect(engine()).not.toBe(initialEngine);
  expect(cosmeticUpdates()).toBe(initialUpdates + 1);
  expect(state.storageData["stealth-guard-filter-freshness"]).toEqual({});
  expect(listener({
    tabId: tab.id,
    type: "script",
    url: "https://new-tracker.test/script.js",
    initiator: tab.url,
  })).toEqual({ cancel: true });
});

test("background coalesces badge updates and cancels pending flushes on navigation", async () => {
  const config = structuredClone(DEFAULT_CONFIG);
  config.tracker.enabled = true;
  config.tracker.customDomains = "metrics.test";
  const { events, state, tab } = await installBackground(config);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const blockRequest = events.onBeforeRequest.listeners[0];

  const badgeWritesBefore = state.badgeTexts.length;
  for (let index = 0; index < 3; index += 1) {
    expect(
      blockRequest({
        tabId: tab.id,
        url: `https://metrics.test/pixel-${index}`,
        initiator: tab.url,
      }),
    ).toEqual({ cancel: true });
  }
  // A burst of blocked requests collapses into one debounced badge write.
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(state.badgeTexts.length).toBe(badgeWritesBefore + 1);
  expect(state.badgeTexts.at(-1)).toEqual({ tabId: tab.id, text: "3" });

  // Navigating away cancels the pending flush so a stale page hostname cannot
  // overwrite the fresh indicator state.
  expect(
    blockRequest({
      tabId: tab.id,
      url: "https://metrics.test/pixel-3",
      initiator: tab.url,
    }),
  ).toEqual({ cancel: true });
  events.onUpdated.listeners[0](tab.id, {
    status: "loading",
    url: "https://other.test/",
  });
  const writesAfterNavigation = state.badgeTexts.length;
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(state.badgeTexts.length).toBe(writesAfterNavigation);
  expect(state.badgeTexts.at(-1)).toEqual({ tabId: tab.id, text: "0" });
});

test("Kjell keeps consent controls while unrelated cosmetic rules still apply", async () => {
  const config = structuredClone(DEFAULT_CONFIG);
  config.tracker.customFilters = "###cookie-message\n##.generic-ad";
  const { sendMessage, tab } = await installBackground(config);
  async function selectors(hostname) {
    const response = await sendMessage(
      { type: "get-cosmetic-rules", hostname, tokens: ["cookie-message", "generic-ad"] },
      { tab: { ...tab, url: `https://${hostname}/` } },
    );
    return response.selectors;
  }
  const kjell = await selectors("www.kjell.com");
  expect(kjell).toContain(".generic-ad");
  expect(kjell).not.toContain("#cookie-message");
  expect(await selectors("example.com")).toContain("#cookie-message");
});

test("background downloads filter subscriptions and serves cosmetic and user rules", async () => {
  const config = structuredClone(DEFAULT_CONFIG);
  config.tracker.filterLists = [
    {
      id: "test-list",
      name: "Test list",
      url: "https://filters.test/list.txt",
      enabled: true,
    },
  ];
  const { events, sendMessage, state, tab } = await installBackground(config, {
    filterText: "||ads.remote^$third-party\n##.generic-ad\nexample.com##.site-ad",
  });
  await new Promise((resolve) => setTimeout(resolve, 10));

  expect(state.storageData["stealth-guard-filter-cache"].lists["test-list"])
    .toBeTruthy();
  expect(state.alarms.some((alarm) => alarm.name === "stealth-guard-filter-update"))
    .toBe(true);
  const blockRequest = events.onBeforeRequest.listeners[0];
  expect(
    blockRequest({
      tabId: tab.id,
      type: "script",
      url: "https://ads.remote/banner.js",
      initiator: tab.url,
    }),
  ).toEqual({ cancel: true });

  expect(
    await sendMessage(
      {
        type: "get-cosmetic-rules",
        hostname: "example.com",
        tokens: ["generic-ad", "bad token"],
      },
      { tab },
    ),
  ).toMatchObject({
    success: true,
    enabled: true,
    selectors: expect.arrayContaining([".generic-ad", ".site-ad"]),
  });
  expect(
    await sendMessage(
      {
        type: "add-cosmetic-rule",
        hostname: "www.example.com",
        selector: ".picked-ad",
      },
      { tab },
    ),
  ).toEqual({ success: true, rule: "www.example.com##.picked-ad" });
  expect((await sendMessage({ type: "get-config" })).config.tracker.customFilters)
    .toContain("www.example.com##.picked-ad");

  const status = await sendMessage({ type: "get-adblock-status" });
  expect(status.status).toMatchObject({
    updating: false,
    networkRules: expect.any(Number),
    cosmeticRules: expect.any(Number),
  });
  expect(status.status.lists[0]).toMatchObject({
    id: "test-list",
    updatedAt: expect.any(Number),
  });
});

test("background allows ojrq redirect navigation while blocking embedded tracking", async () => {
  const config = structuredClone(DEFAULT_CONFIG);
  config.tracker.useBuiltIn = false;
  config.tracker.filterLists = [{
    id: "redirect-list",
    name: "Redirect list",
    url: "https://filters.test/list.txt",
    enabled: true,
  }];
  const { events, sendMessage, tab } = await installBackground(config, {
    filterText: "||ojrq.net^\n||ojrq.net.evil.test^\n||other-redirect.test^",
  });
  await sendMessage({ type: "update-adblock-filters" });
  const block = events.onBeforeRequest.listeners[0];
  for (const host of ["ojrq.net", "www.ojrq.net", "redirect.ojrq.net"]) {
    for (const query of ["return=", "return=https%3A%2F%2Fshop.test%2Fitem"]) {
      const details = {
        tabId: tab.id,
        url: `https://${host}/p/?${query}`,
        initiator: tab.url,
      };
      expect(block({ ...details, type: "main_frame" })).toEqual({});
      for (const type of ["script", "image", "xmlhttprequest", "ping", "sub_frame"]) {
        expect(block({ ...details, type })).toEqual({ cancel: true });
      }
    }
  }
  for (const host of ["ojrq.net.evil.test", "other-redirect.test"]) {
    expect(block({
      tabId: tab.id,
      url: `https://${host}/p/?return=`,
      type: "main_frame",
      initiator: tab.url,
    })).toEqual({ cancel: true });
  }
});

test("background keeps blocking active and hides TradingView's anti-adblock dialog", async () => {
  const config = structuredClone(DEFAULT_CONFIG);
  config.tracker.filterLists = [
    {
      id: "test-list",
      name: "Test list",
      url: "https://filters.test/list.txt",
      enabled: true,
    },
  ];
  const { events, sendMessage, tab } = await installBackground(config, {
    tabUrl: "https://www.tradingview.com/chart/OyGjguKO/?symbol=INDEX%3ABTCUSD",
    filterText: "||ads.remote^$third-party\n##.generic-ad",
  });
  await new Promise((resolve) => setTimeout(resolve, 10));

  const blockRequest = events.onBeforeRequest.listeners[0];
  expect(
    blockRequest({
      tabId: tab.id,
      type: "script",
      url: "https://ads.remote/banner.js",
      initiator: tab.url,
    }),
  ).toEqual({ cancel: true });
  expect(
    await sendMessage(
      {
        type: "get-cosmetic-rules",
        hostname: "www.tradingview.com",
        tokens: ["generic-ad"],
      },
      { tab },
    ),
  ).toMatchObject({
    success: true,
    enabled: true,
    selectors: expect.arrayContaining([
      '[data-dialog-name="gopro"]',
      ".generic-ad",
    ]),
  });
});

test("background keeps TechCrunch usable without opening its anti-adblock gate", async () => {
  const config = structuredClone(DEFAULT_CONFIG);
  config.tracker.filterLists = [
    {
      id: "test-list",
      name: "Test list",
      url: "https://filters.test/list.txt",
      enabled: true,
    },
  ];
  const { events, sendMessage, tab } = await installBackground(config, {
    tabUrl:
      "https://techcrunch.com/2022/07/29/how-the-problem-of-hiring-healthcare-staff-has-become-a-fertile-ground-for-startups/",
    filterText: "||servenobid.com^\n||sail-horizon.com^\n||ads.remote^",
  });
  await new Promise((resolve) => setTimeout(resolve, 10));

  const blockRequest = events.onBeforeRequest.listeners[0];
  expect(
    blockRequest({
      tabId: tab.id,
      type: "script",
      url:
        "https://public.servenobid.com/partner/163965/163966/wrapup_1.0.0.js?ver=66e1dba3ef08ae9649dc",
      initiator: tab.url,
    }),
  ).toEqual({});
  expect(
    blockRequest({
      tabId: tab.id,
      type: "script",
      url: "https://ak.sail-horizon.com/spm/spm.v1.min.js?ver=6.9.7",
      initiator: tab.url,
    }),
  ).toEqual({});
  expect(
    blockRequest({
      tabId: tab.id,
      type: "script",
      url: "https://public.servenobid.com/unrelated.js",
      initiator: tab.url,
    }),
  ).toEqual({ cancel: true });
  expect(
    blockRequest({
      tabId: tab.id,
      type: "script",
      url: "https://ads.remote/banner.js",
      initiator: tab.url,
    }),
  ).toEqual({ cancel: true });
  expect(
    await sendMessage(
      {
        type: "get-cosmetic-rules",
        hostname: "www.techcrunch.com",
        tokens: ["DCDOr"],
      },
      { tab },
    ),
  ).toMatchObject({
    success: true,
    enabled: true,
    selectors: expect.arrayContaining([".DCDOr"]),
  });
});

test("background refreshes modern curl-impersonate profiles every four hours", async () => {
  const config = structuredClone(DEFAULT_CONFIG);
  config.useragent.preset = "macos";
  config.useragent.curlProfile = "safari184";
  const wrapperUrl =
    "https://raw.githubusercontent.com/lexiforest/curl-impersonate/main/bin/curl_chrome150";
  const { sendMessage, state, events } = await installBackground(config, {
    curlProfileIndex: [
      { name: "curl_chrome150", type: "file" },
      { name: "curl_chrome136", type: "file" },
      { name: "curl_safari184", type: "file" },
    ],
    curlProfileSources: {
      "https://raw.githubusercontent.com/lexiforest/curl-impersonate/main/bin/curl_safari184":
        "curl -H 'user-agent: Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.16 (KHTML, like Gecko) Version/18.4 Safari/605.1.16'",
      [wrapperUrl]:
        '#!/usr/bin/env bash\n"$dir/curl-impersonate" --compressed --impersonate "chrome150" "$@"',
    },
  });

  const before = await sendMessage({ type: "get-curl-profile-status" });
  expect(before.catalog.profiles.some((profile) => profile.target === "chrome131")).toBe(true);
  expect(
    before.catalog.profiles.some((profile) =>
      ["chrome142", "chrome145", "chrome146"].includes(profile.target),
    ),
  ).toBe(false);

  const headerListener = events.onBeforeSendHeaders.listeners[0];
  const readUserAgent = () =>
    headerListener({
      url: "https://example.com/",
      requestHeaders: [{ name: "User-Agent", value: "native" }],
    }).requestHeaders.find((header) => header.name === "User-Agent").value;
  expect(readUserAgent()).toContain("Safari/605.1.15");
  const result = await sendMessage({ type: "update-curl-profiles" });
  expect(readUserAgent()).toContain("Safari/605.1.16");
  expect(result.success).toBe(true);
  expect(result.catalog.profiles.some((profile) => profile.target === "chrome150")).toBe(true);
  expect(state.storageData[CURL_PROFILE_CACHE_KEY]).toBeTruthy();
  expect(state.fetches).toContain(CURL_PROFILE_UPDATE_SOURCE);
  expect(
    state.alarms.some(
      (alarm) =>
        alarm.name === "stealth-guard-curl-profile-update" &&
        alarm.details.periodInMinutes === 4 * 60,
    ),
  ).toBe(true);
});

test("background refreshes 45-minute-old filters when YouTube starts loading", async () => {
  const config = structuredClone(DEFAULT_CONFIG);
  config.tracker.filterLists = [
    {
      id: "youtube-freshness",
      name: "YouTube freshness",
      url: "https://filters.test/youtube.txt",
      enabled: true,
    },
  ];
  const staleTimestamp = Date.now() - 60 * 60 * 1000;
  const { events, state, tab } = await installBackground(config, {
    filterText: "||fresh.remote^\n##.fresh-ad",
    filterCache: {
      version: 2,
      lists: {
        "youtube-freshness": {
          name: "YouTube freshness",
          url: "https://filters.test/youtube.txt",
          updatedAt: staleTimestamp,
          text: "||cached.remote^",
        },
      },
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(state.fetches).toEqual([]);
  expect(state.alarms.at(-1).details.periodInMinutes).toBe(8 * 60);
  events.onUpdated.listeners[0](
    tab.id,
    { status: "loading" },
    { ...tab, url: "https://www.youtube.com/watch?v=test" },
  );
  await new Promise((resolve) => setTimeout(resolve, 10));

  expect(state.fetches).toEqual(["https://filters.test/youtube.txt"]);
  expect(
    state.storageData["stealth-guard-filter-cache"].lists["youtube-freshness"]
      .updatedAt,
  ).toBeGreaterThan(staleTimestamp);
});

test("background tracks fingerprint access and manages global allowlists", async () => {
  const { events, sendMessage, state, tab } = await installBackground();
  const current = (await sendMessage({ type: "get-config" })).config;
  current.notifications.enabled = true;
  await sendMessage({ type: "update-config", config: current });

  await sendMessage(
    {
      type: "fingerprint-detected",
      feature: "canvas",
      hostname: "forged.test",
    },
    { tab },
  );
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(
    (await sendMessage({ type: "get-triggered-features", tabId: tab.id }))
      .features,
  ).toEqual(["canvas"]);
  expect(state.notifications.at(-1).message).toContain("example.com");
  const notificationCount = state.notifications.length;
  await sendMessage(
    { type: "fingerprint-detected", feature: "canvas" },
    { tab },
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(state.notifications).toHaveLength(notificationCount);
  expect(
    await sendMessage(
      {
        type: "fingerprint-detected",
        feature: "unknown",
        hostname: "example.com",
      },
      { tab },
    ),
  ).toMatchObject({ success: false });

  const added = await sendMessage({
    type: "add-to-whitelist",
    domain: "example.com",
  });
  expect(added.changed).toBe(true);
  expect(added.whitelist).toContain("*.example.com");
  const duplicate = await sendMessage({
    type: "add-to-whitelist",
    domain: "example.com",
  });
  expect(duplicate.changed).toBe(false);
  const removed = await sendMessage({
    type: "remove-from-whitelist",
    domain: "www.example.com",
  });
  expect(removed.changed).toBe(true);
  await expect(
    sendMessage({ type: "add-to-whitelist", domain: "bad host" }),
  ).resolves.toMatchObject({ success: false });

  expect(
    await sendMessage({ type: "fingerprint-detected", feature: "canvas" }),
  ).toMatchObject({ success: false, error: "Missing hostname" });
  events.onUpdated.listeners[0](tab.id, { url: "https://other.test/" });
  expect(
    (await sendMessage({ type: "get-triggered-features", tabId: tab.id }))
      .features,
  ).toEqual([]);
  await sendMessage(
    { type: "fingerprint-detected", feature: "user-agent" },
    { tab },
  );
  events.onRemoved.listeners[0](tab.id);
  expect(
    (await sendMessage({ type: "get-triggered-features", tabId: tab.id }))
      .features,
  ).toEqual([]);
});

test("background exercises proxy preparation and the full session lifecycle", async () => {
  const { sendMessage, state, tab } = await installBackground();
  const prepared = await sendMessage({
    type: "prepare-proxy-profile",
    profile: {
      name: " Main ",
      host: "proxy.test",
      port: "1080",
      scheme: "SOCKS5",
      remoteDNS: true,
    },
  });
  expect(prepared.profile).toEqual({
    name: "Main",
    host: "proxy.test",
    port: 1080,
    scheme: "socks5",
    location: {
      asn: "",
      city: "Unknown",
      region: "",
      country: "Unknown",
      countryCode: "",
      loc: "",
      org: "",
      timezone: "",
      source: "fallback",
    },
  });

  const saved = await sendMessage({
    type: "save-session",
    hostname: "example.com",
    tabId: tab.id,
    name: "Work",
  });
  expect(saved.success).toBe(true);
  expect(saved.session.cookies).toHaveLength(1);
  expect(saved.session.localStorage).toEqual({ token: "local" });
  expect(state.cookieQueries[0]).toMatchObject({
    domain: "example.com",
    storeId: "0",
  });

  const sessions = await sendMessage({
    type: "get-sessions",
    hostname: "example.com",
  });
  expect(sessions.sessions).toHaveLength(1);
  expect(sessions.activeSessionId).toBe(saved.session.id);

  const renamed = await sendMessage({
    type: "rename-session",
    sessionId: saved.session.id,
    name: "Personal",
  });
  expect(renamed.session.name).toBe("Personal");

  const switched = await sendMessage({
    type: "switch-session",
    sessionId: saved.session.id,
    tabId: tab.id,
  });
  expect(switched.success).toBe(true);
  expect(state.removedCookies).toHaveLength(1);
  expect(state.restoredCookies).toHaveLength(1);
  expect(state.restoredCookies[0].partitionKey).toEqual({
    topLevelSite: "https://example.com",
  });
  expect(state.reloads).toHaveLength(1);

  const cleared = await sendMessage({
    type: "clear-current-session",
    hostname: "example.com",
    tabId: tab.id,
  });
  expect(cleared.success).toBe(true);

  const deleted = await sendMessage({
    type: "delete-session",
    sessionId: saved.session.id,
  });
  expect(deleted.success).toBe(true);
  expect(
    (await sendMessage({ type: "get-sessions", hostname: "example.com" }))
      .sessions,
  ).toEqual([]);

  const wrongSite = await sendMessage({
    type: "save-session",
    hostname: "other.test",
    tabId: tab.id,
  });
  expect(wrongSite).toMatchObject({ success: false });
  expect(
    await sendMessage({
      type: "switch-session",
      sessionId: "missing",
      tabId: tab.id,
    }),
  ).toMatchObject({ success: false, error: "Session not found" });
  expect(
    await sendMessage({ type: "rename-session", sessionId: "missing" }),
  ).toMatchObject({ success: false, error: "Session not found" });
  expect(
    await sendMessage({ type: "delete-session" }),
  ).toMatchObject({ success: false, error: "Missing session id" });
  expect(
    await sendMessage({ type: "get-sessions", hostname: "bad host" }),
  ).toMatchObject({ success: false, error: "Missing hostname" });

  const bulkSaves = await Promise.all(
    Array.from({ length: 21 }, (_, index) =>
      sendMessage({
        type: "save-session",
        hostname: "example.com",
        tabId: tab.id,
        name: `Session ${index + 1}`,
      }),
    ),
  );
  const limited = await sendMessage({
    type: "get-sessions",
    hostname: "example.com",
  });
  expect(bulkSaves.every((result) => result.success)).toBe(true);
  expect(limited.sessions).toHaveLength(20);
  expect(limited.sessions[0].id).toBe(bulkSaves.at(-1).session.id);
  expect(limited.activeSessionId).toBe(bulkSaves.at(-1).session.id);
  expect(limited.sessions.some((session) => session.name === "Session 1")).toBe(
    false,
  );
});

test("session restore stops when the tab navigates between clear and restore", async () => {
  const { sendMessage, state, tab } = await installBackground(DEFAULT_CONFIG, {
    navigateAfterClear: "https://other.test/account",
  });
  const saved = await sendMessage({
    type: "save-session",
    hostname: "example.com",
    tabId: tab.id,
    name: "Work",
  });

  // The test mock changes the tab URL after clearTabStorage; the real browser
  // can do the same when a navigation races a popup action.
  const result = await sendMessage({
    type: "switch-session",
    sessionId: saved.session.id,
    tabId: tab.id,
  });

  expect(result).toMatchObject({
    success: false,
    error: "The target tab changed sites; reopen the popup and try again",
  });
  expect(state.removedCookies).toHaveLength(1);
  expect(state.restoredCookies).toHaveLength(0);
  expect(state.reloads).toHaveLength(0);
});

test("background protects proxy credentials and reports verified connection state", async () => {
  const config = structuredClone(DEFAULT_CONFIG);
  config.proxy = {
    enabled: true,
    activeProfile: "Main",
    profiles: [
      { name: "Main", host: "proxy.test", port: 8443, scheme: "https" },
    ],
    domainRoutes: [],
    bypassList: ["localhost"],
  };
  const { events, sendMessage, state, tab } = await installBackground(config, {
    credentials: {
      "proxy.test:8443": { username: "alice", password: "secret" },
    },
    exitIp: "203.0.113.8",
  });

  expect(events.onAuthRequired.listeners).toHaveLength(1);
  expect(events.onCompleted.listeners).toHaveLength(1);
  expect(events.onErrorOccurred.listeners).toHaveLength(1);
  expect(
    (await sendMessage({ type: "get-proxy-runtime-status" })).status,
  ).toMatchObject({
    state: "connected",
    profile: "Main",
    exitIp: "203.0.113.8",
  });
  expect(state.badgeColors.at(-1)).toEqual({
    tabId: tab.id,
    color: "#5F6368",
  });
  expect(state.browserActionIcons.at(-1).imageData["16"].indicatorColor).toBe(
    "#188038",
  );
  expect(state.browserActionIcons.at(-1).tabId).toBe(tab.id);
  expect(state.browserActionTitles.at(-1).title).toContain(
    "0 ad/tracker requests blocked — Proxy active (Main)",
  );
  const diagnostics = await sendMessage({ type: "get-proxy-diagnostics" });
  expect(diagnostics.diagnostics).toMatchObject({
    effectiveSettings: {
      mode: "fixed_servers",
      controlLevel: "controlled_by_this_extension",
    },
    configuration: {
      enabled: true,
      routingMode: "bypass-selected",
      activeProfile: "Main",
      profileCount: 1,
      credentialProfileCount: 1,
    },
  });
  expect(
    diagnostics.diagnostics.history.map((entry) => entry.state),
  ).toEqual(["connected", "connecting"]);
  expect(JSON.stringify(diagnostics)).not.toContain("secret");
  expect(
    await sendMessage({ type: "get-proxy-diagnostics" }, { tab }),
  ).toMatchObject({ success: false });

  const authenticate = events.onAuthRequired.listeners[0];
  expect(
    authenticate({
      isProxy: false,
      requestId: "origin",
      challenger: { host: "proxy.test", port: 8443 },
    }),
  ).toEqual({});
  expect(
    authenticate({
      isProxy: true,
      requestId: "unknown",
      challenger: { host: "other.test", port: 8443 },
    }),
  ).toEqual({ cancel: true });

  const challenge = {
    isProxy: true,
    requestId: "request-1",
    challenger: { host: "PROXY.TEST", port: 8443 },
  };
  expect(authenticate(challenge)).toEqual({
    authCredentials: { username: "alice", password: "secret" },
  });
  expect(authenticate(challenge).authCredentials.username).toBe("alice");
  expect(authenticate(challenge).authCredentials.password).toBe("secret");
  expect(authenticate(challenge)).toEqual({ cancel: true });
  events.onCompleted.listeners[0]({ requestId: "request-1" });
  expect(authenticate(challenge).authCredentials.username).toBe("alice");
  events.onErrorOccurred.listeners[0]({ requestId: "request-1" });

  const statuses = await sendMessage({
    type: "get-proxy-credential-status",
    profiles: config.proxy.profiles,
  });
  expect(statuses.credentials).toEqual([
    {
      endpoint: "proxy.test:8443",
      configured: true,
      username: "alice",
      persisted: true,
    },
  ]);
  expect(statuses.credentials[0].password).toBeUndefined();
  expect(
    await sendMessage(
      { type: "get-proxy-credential-status", profiles: config.proxy.profiles },
      { tab },
    ),
  ).toMatchObject({ success: false });

  expect(
    await sendMessage({
      type: "set-proxy-credentials",
      profile: config.proxy.profiles[0],
      credentials: {
        username: "session-user",
        password: "session-secret",
        persist: false,
      },
    }),
  ).toMatchObject({
    credential: { configured: true, persisted: false },
  });
  expect(state.storageData["stealth-guard-proxy-credentials"]).toEqual({});
  expect(authenticate({ ...challenge, requestId: "session" })).toEqual({
    authCredentials: {
      username: "session-user",
      password: "session-secret",
    },
  });

  expect(
    await sendMessage({
      type: "clear-proxy-credentials",
      profile: config.proxy.profiles[0],
    }),
  ).toMatchObject({ credential: { configured: false } });
  expect(
    authenticate({ ...challenge, requestId: "cleared" }),
  ).toEqual({ cancel: true });
  expect(await sendMessage({ type: "clear-proxy-history" })).toEqual({
    success: true,
  });
  expect(state.storageData["stealth-guard-proxy-history"]).toEqual([]);
  expect(
    (await sendMessage({ type: "get-proxy-diagnostics" })).diagnostics.history,
  ).toEqual([]);
});

test("background retries a stale proxy error on the scheduled alarm", async () => {
  const config = structuredClone(DEFAULT_CONFIG);
  config.proxy = {
    enabled: true,
    activeProfile: "Main",
    profiles: [
      { name: "Main", host: "proxy.test", port: 8443, scheme: "https" },
    ],
    domainRoutes: [],
    bypassList: [],
  };
  const { events, sendMessage, state } = await installBackground(config, {
    exitIp: "203.0.113.8",
  });

  expect(
    state.alarms.some(
      (alarm) =>
        alarm.name === "stealth-guard-proxy-retry" &&
        alarm.details.periodInMinutes === 5,
    ),
  ).toBe(true);

  events.onProxyError.listeners[0]({ fatal: true, error: "offline" });
  expect(
    (await sendMessage({ type: "get-proxy-runtime-status" })).status,
  ).toMatchObject({ state: "error", error: "offline" });

  events.onAlarm.listeners[0]({ name: "stealth-guard-proxy-retry" });
  await new Promise((resolve) => setTimeout(resolve, 10));

  expect(
    (await sendMessage({ type: "get-proxy-runtime-status" })).status,
  ).toMatchObject({ state: "connected", exitIp: "203.0.113.8" });
  expect(state.proxySettings).toHaveLength(2);
});

test("toolbar proxy indicator turns amber when the current site is bypassed", async () => {
  const config = structuredClone(DEFAULT_CONFIG);
  config.proxy = {
    enabled: true,
    activeProfile: "Main",
    profiles: [
      { name: "Main", host: "proxy.test", port: 8443, scheme: "https" },
    ],
    domainRoutes: [],
    bypassList: ["example.com"],
  };
  const { events, state, tab } = await installBackground(config, {
    exitIp: "203.0.113.8",
    tabUrl: "https://shop.example.com/",
  });

  expect(state.browserActionIcons.at(-1)).toMatchObject({ tabId: tab.id });
  expect(state.browserActionIcons.at(-1).imageData["16"].indicatorColor).toBe(
    "#B06000",
  );
  expect(state.browserActionTitles.at(-1).title).toContain(
    "Proxy bypassed for this site",
  );

  events.onUpdated.listeners[0](
    tab.id,
    { url: "https://proxied.test/" },
    { ...tab, url: "https://proxied.test/" },
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(state.browserActionIcons.at(-1).imageData["16"].indicatorColor).toBe(
    "#188038",
  );
  expect(state.browserActionTitles.at(-1).title).toContain(
    "Proxy active (Main)",
  );
});

test("background surfaces proxy ownership conflicts without fighting them", async () => {
  const config = structuredClone(DEFAULT_CONFIG);
  config.proxy = {
    enabled: true,
    activeProfile: "Main",
    profiles: [
      { name: "Main", host: "proxy.test", port: 8080, scheme: "http" },
    ],
    domainRoutes: [],
    bypassList: [],
  };
  const { events, sendMessage, state } = await installBackground(config, {
    proxyControlLevel: "controlled_by_other_extensions",
  });

  expect(state.proxySettings).toHaveLength(0);
  expect(
    (await sendMessage({ type: "get-proxy-runtime-status" })).status,
  ).toMatchObject({ state: "conflict" });

  events.onProxySettingsChanged.listeners[0]({
    levelOfControl: "not_controllable",
  });
  expect(
    (await sendMessage({ type: "get-proxy-runtime-status" })).status,
  ).toMatchObject({ state: "conflict", controlLevel: "not_controllable" });
});

test("background retries startup and rolls back failed config application", async () => {
  const recovered = await installBackground(DEFAULT_CONFIG, {
    proxyFailures: 1,
  });
  expect((await recovered.sendMessage({ type: "get-config" })).config).toBeTruthy();
  expect(recovered.state.proxySettings).toHaveLength(2);
  expect(recovered.state.contextMenus).toHaveLength(3);

  const { sendMessage, state } = await installBackground();
  const before = (await sendMessage({ type: "get-config" })).config;
  const invalid = structuredClone(before);
  invalid.proxy.enabled = true;
  invalid.proxy.activeProfile = "Missing";

  expect(
    await sendMessage({ type: "update-config", config: invalid }),
  ).toMatchObject({ success: false });
  expect(state.storageData["stealth-guard-config"]).toEqual(before);
  expect((await sendMessage({ type: "get-config" })).config).toEqual(before);
  expect(state.broadcasts.at(-1).message.config).toEqual(before);

  const valid = structuredClone(before);
  valid.notifications.enabled = true;
  expect(
    await sendMessage({ type: "update-config", config: valid }),
  ).toEqual({ success: true });
});

test("background handles install, context-menu, proxy, and unknown events", async () => {
  const { events, sendMessage, state, tab } = await installBackground();
  expect(state.contextMenus.map((menu) => menu.id)).toEqual([
    "add-to-global-whitelist",
    "remove-from-global-whitelist",
    "test-protection",
  ]);

  await events.onInstalled.listeners[0]({ reason: "install" });
  expect(state.createdTabs.at(-1).url).toBe("options/options.html");

  const clickContextMenu = events.onContextMenuClicked.listeners[0];
  await clickContextMenu({ menuItemId: "add-to-global-whitelist" }, tab);
  expect((await sendMessage({ type: "get-config" })).config.globalWhitelist).toBe(
    "*.example.com",
  );
  expect(state.reloads.at(-1).tabId).toBe(tab.id);
  await clickContextMenu({ menuItemId: "remove-from-global-whitelist" }, tab);
  expect((await sendMessage({ type: "get-config" })).config.globalWhitelist).toBe(
    "",
  );
  await clickContextMenu({ menuItemId: "test-protection" }, tab);
  expect(state.createdTabs.at(-1).url).toBe(
    "chrome-extension://test/options/options.html?tabId=7#selftest-section",
  );

  const notificationCount = state.notifications.length;
  events.onProxyError.listeners[0]({ fatal: true, error: "offline" });
  expect(state.notifications).toHaveLength(notificationCount);
  const config = (await sendMessage({ type: "get-config" })).config;
  config.notifications.enabled = true;
  await sendMessage({ type: "update-config", config });
  events.onProxyError.listeners[0]({ fatal: true, error: "offline" });
  expect(state.notifications.at(-1).title).toContain("Proxy Error");

  expect(await sendMessage({ type: "unknown" })).toBeUndefined();
});


test("a pending filter download cannot re-enable disabled protection", async () => {
  let release;
  const config = structuredClone(DEFAULT_CONFIG);
  config.tracker.filterLists = [{ id: "slow", name: "Slow", url: "https://filters.test/slow", enabled: true }];
  const pending = new Promise((resolve) => { release = resolve; });
  const { sendMessage, events } = await installBackground(config, {
    fetch: (url) => url.includes("filters.test") ? pending : null,
  });
  const update = sendMessage({ type: "update-adblock-filters" });
  config.tracker.enabled = false;
  expect(await sendMessage({ type: "update-config", config })).toEqual({ success: true });
  release({ ok: true, text: async () => "||late-ad.example^" });
  expect((await update).success).toBe(true);
  expect(events.onBeforeRequest.listeners).toHaveLength(0);
  expect((await sendMessage({ type: "get-adblock-status" })).status).toMatchObject({
    updating: false, nextUpdate: null,
  });
});

test("failed filter persistence leaves the active engine and cache unchanged", async () => {
  const config = structuredClone(DEFAULT_CONFIG);
  config.tracker.filterLists = [{ id: "slow", url: "https://filters.test/slow", enabled: true }];
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const { sendMessage, chrome, state } = await installBackground(config, {
    fetch: (url) => url.includes("filters.test") ? pending : null,
  });
  const write = chrome.storage.local.set;
  chrome.storage.local.set = (items, callback) => {
    if (!items["stealth-guard-filter-cache"]) return write(items, callback);
    chrome.runtime.lastError = { message: "Disk full" };
    callback();
    chrome.runtime.lastError = null;
  };
  const update = sendMessage({ type: "update-adblock-filters" });
  release({ ok: true, text: async () => "||late-ad.example^" });
  expect(await update).toMatchObject({ success: false, error: "Disk full" });
  const { status } = await sendMessage({ type: "get-adblock-status" });
  expect(status).toMatchObject({ updating: false, error: "Disk full" });
  expect(status.lists[0].networkRules).toBe(0);
  expect(state.storageData["stealth-guard-filter-cache"]).toBeUndefined();
});

test("unknown messages cannot dispatch inherited object methods", async () => {
  const { sendMessage } = await installBackground();
  for (const type of ["toString", "constructor", "__proto__"]) {
    expect(await sendMessage({ type })).toBeUndefined();
  }
});

test("automatic filter downloads stay disabled while manual updates still work", async () => {
  const config = structuredClone(DEFAULT_CONFIG);
  config.tracker.autoUpdate = false;
  config.tracker.filterLists = [{ id: "manual", url: "https://filters.test/manual", enabled: true }];
  const { state, sendMessage } = await installBackground(config, { filterText: "||ads.test^" });
  expect(state.fetches).toEqual([]);
  expect(await sendMessage({ type: "update-adblock-filters" })).toMatchObject({ success: true, updated: 1 });
  expect(state.fetches).toEqual(["https://filters.test/manual"]);
});

test("filter changes during a download are refreshed after the pending work", async () => {
  const config = structuredClone(DEFAULT_CONFIG);
  config.tracker.filterLists = [{ id: "old", url: "https://filters.test/old", enabled: true }];
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const { state, sendMessage } = await installBackground(config, {
    fetch: (url) => url.endsWith("/old") ? pending : null,
    filterText: "||new-ad.test^",
  });
  config.tracker.filterLists = [{ id: "new", url: "https://filters.test/new", enabled: true }];
  await sendMessage({ type: "update-config", config });
  const update = sendMessage({ type: "update-adblock-filters" });
  release({ ok: true, text: async () => "||old-ad.test^" });
  expect(await update).toMatchObject({ success: true });
  expect(Object.keys(state.storageData["stealth-guard-filter-cache"].lists)).toEqual(["new"]);
});

test("extension pages in tabs use the requested session target", async () => {
  const { sendMessage, state, tab } = await installBackground();
  const result = await sendMessage({ type: "save-session", tabId: tab.id }, {
    url: "chrome-extension://test/options/options.html",
    tab: { id: 99, url: "chrome-extension://test/options/options.html" },
  });
  expect(result.success).toBe(true);
  expect(state.executedScripts).toHaveLength(1);
});
