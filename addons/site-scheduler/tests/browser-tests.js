/*
 * Runs inside Firefox, driven by tests/run_tests.py. This keeps the test
 * suite Node-free and exercises the exact modules the extension loads.
 */

import {
  DAY_NAMES,
  describeSchedule,
  formatDays,
  formatWhen,
  formatWindowTime,
  getStatus,
  isAllowed,
  nextTransition,
} from "../extension/lib/schedule.js";
import {
  emptyConfig,
  domainsOverlap,
  hostPermissionOrigins,
  labelFromDomain,
  normaliseDomain,
  normalizeConfig,
  validateConfig,
  validateSite,
  validateWindow,
} from "../extension/lib/config.js";
import {
  SHORTS_PATH,
  SHORTS_PATH_REGEX,
  blockedPagePath,
  blockedTabUrl,
  buildRules,
  hostMatchesDomain,
  isShortsPath,
} from "../extension/lib/rules.js";
import { DEFAULT_YOUTUBE_ID, defaultConfig } from "../extension/lib/defaults.js";

const tests = [];
let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  tests.push([name, fn]);
}

function fail(message) {
  throw new Error(message);
}

function assert(condition, message = "Expected a truthy value") {
  if (!condition) {
    fail(message);
  }
}

function equal(actual, expected, message = "") {
  if (!Object.is(actual, expected)) {
    fail(`${message ? `${message}: ` : ""}expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function deepEqual(actual, expected, message = "") {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) {
    fail(`${message ? `${message}: ` : ""}expected ${b}, got ${a}`);
  }
}

function localDate(year, month, day, hour = 0, minute = 0, second = 0) {
  return new Date(year, month - 1, day, hour, minute, second, 0);
}

// 2026-01-05 is a Monday, 2026-01-11 is a Sunday.
const monday = (hour, minute = 0, second = 0) => localDate(2026, 1, 5, hour, minute, second);
const tuesday = (hour, minute = 0) => localDate(2026, 1, 6, hour, minute);
const saturday = (hour, minute = 0) => localDate(2026, 1, 10, hour, minute);
const sunday = (hour, minute = 0) => localDate(2026, 1, 11, hour, minute);
const nextMonday = (hour, minute = 0) => localDate(2026, 1, 12, hour, minute);

const evenings = {
  allowed: [{ days: [1, 2, 3, 4, 5, 6], start: 16 * 60, end: 18 * 60 }],
};

test("empty schedule is always blocked and never transitions", () => {
  equal(isAllowed({ allowed: [] }, monday(12)), false);
  const status = getStatus({ allowed: [] }, monday(12));
  equal(status.allowed, false);
  equal(status.nextChangeAt, null);
  equal(status.nextChangeToAllowed, null);
  equal(dayNamesPresent(), true);
});

test("Mon-Sat 16:00-18:00 allows exactly that interval", () => {
  equal(isAllowed(evenings, monday(15, 59)), false);
  equal(isAllowed(evenings, monday(16, 0)), true);
  equal(isAllowed(evenings, monday(17, 59)), true);
  equal(isAllowed(evenings, monday(18, 0)), false);
  equal(isAllowed(evenings, saturday(17)), true);
  equal(isAllowed(evenings, sunday(17)), false);
});

test("next transition opens at 16:00 and closes at 18:00", () => {
  equal(nextTransition(evenings, monday(15, 59)).getTime(), monday(16, 0).getTime());
  equal(nextTransition(evenings, monday(17, 59)).getTime(), monday(18, 0).getTime());
  equal(nextTransition(evenings, monday(18, 0)).getTime(), tuesday(16, 0).getTime());
  equal(nextTransition(evenings, saturday(18, 0)).getTime(), nextMonday(16, 0).getTime());
});

test("next transition is precise even when now includes seconds", () => {
  const transition = nextTransition(evenings, monday(15, 59, 30));
  equal(transition.getTime(), monday(16, 0).getTime());
  const status = getStatus(evenings, monday(15, 59, 30));
  equal(status.allowed, false);
  equal(status.nextChangeToAllowed, true);
});

test("multiple windows on one day", () => {
  const split = { allowed: [
    { days: [1], start: 9 * 60, end: 12 * 60 },
    { days: [1], start: 14 * 60, end: 16 * 60 },
  ] };
  equal(isAllowed(split, monday(9)), true);
  equal(isAllowed(split, monday(11, 59)), true);
  equal(isAllowed(split, monday(12)), false);
  equal(isAllowed(split, monday(13)), false);
  equal(isAllowed(split, monday(14)), true);
  equal(nextTransition(split, monday(12)).getTime(), monday(14).getTime());
});

test("overnight window is anchored to its starting day", () => {
  const night = { allowed: [{ days: [1], start: 22 * 60, end: 30 * 60 }] };
  equal(isAllowed(night, monday(21, 59)), false);
  equal(isAllowed(night, monday(22, 0)), true);
  equal(isAllowed(night, monday(23, 59)), true);
  equal(isAllowed(night, tuesday(0, 0)), true);
  equal(isAllowed(night, tuesday(5, 59)), true);
  equal(isAllowed(night, tuesday(6, 0)), false);
  equal(isAllowed(night, tuesday(23, 0)), false);
  equal(nextTransition(night, tuesday(5, 59)).getTime(), tuesday(6, 0).getTime());
  equal(nextTransition(night, tuesday(6, 0)).getTime(), nextMonday(22, 0).getTime());
});

test("overnight window works across Sunday/Monday boundary", () => {
  const night = { allowed: [{ days: [0], start: 22 * 60, end: 30 * 60 }] };
  equal(isAllowed(night, nextMonday(2, 0)), true);
  equal(isAllowed(night, nextMonday(6, 0)), false);
});

test("all-day window covers midnight to midnight only", () => {
  const allDay = { allowed: [{ days: [1], start: 0, end: 1440 }] };
  equal(isAllowed(allDay, monday(0, 0)), true);
  equal(isAllowed(allDay, monday(23, 59)), true);
  equal(isAllowed(allDay, tuesday(0, 0)), false);
  equal(nextTransition(allDay, monday(23, 59)).getTime(), tuesday(0, 0).getTime());
});

test("window ending at midnight does not leak into next day", () => {
  const late = { allowed: [{ days: [1], start: 20 * 60, end: 1440 }] };
  equal(isAllowed(late, monday(23, 59)), true);
  equal(isAllowed(late, tuesday(0, 0)), false);
});

test("always-allowed schedule has no next transition", () => {
  const always = { allowed: [{ days: [0, 1, 2, 3, 4, 5, 6], start: 0, end: 1440 }] };
  equal(isAllowed(always, sunday(3, 33)), true);
  equal(nextTransition(always, sunday(3, 33)), null);
  const status = getStatus(always, sunday(3, 33));
  equal(status.allowed, true);
  equal(status.nextChangeAt, null);
});

test("a 24-hour window starting at another hour is handled", () => {
  // Generated by the editor when From and Until are both 09:00.
  const fullDayFromNine = { allowed: [{ days: [1], start: 9 * 60, end: 33 * 60 }] };
  equal(isAllowed(fullDayFromNine, monday(8, 59)), false);
  equal(isAllowed(fullDayFromNine, monday(9, 0)), true);
  equal(isAllowed(fullDayFromNine, tuesday(8, 59)), true);
  equal(isAllowed(fullDayFromNine, tuesday(9, 0)), false);
});

test("default install config seeds YouTube with Shorts always blocked", () => {
  const config = defaultConfig();
  equal(validateConfig(config), null);
  equal(config.sites.length, 1);
  const site = config.sites[0];
  equal(site.id, DEFAULT_YOUTUBE_ID);
  equal(site.label, "YouTube");
  equal(site.domain, "youtube.com");
  equal(site.blockShorts, true);
  deepEqual(site.allowed, [{ days: [1, 2, 3, 4, 5, 6], start: 960, end: 1080 }]);
  equal(describeSchedule(site), "Mon–Sat, 16:00–18:00");
  equal(isAllowed(site, monday(15, 59)), false);
  equal(isAllowed(site, monday(16, 0)), true);
  equal(isAllowed(site, sunday(17, 0)), false);

  // Each call returns fresh objects so callers cannot mutate a shared default.
  config.sites[0].allowed[0].days.push(0);
  equal(defaultConfig().sites[0].allowed[0].days.length, 6);
});

test("day formatting", () => {
  equal(formatDays([1, 2, 3, 4, 5, 6]), "Mon–Sat");
  equal(formatDays([0, 6]), "Sat–Sun");
  equal(formatDays([1, 3, 5]), "Mon, Wed, Fri");
  equal(formatDays([0, 1, 2, 3, 4, 5, 6]), "Every day");
  equal(formatDays([]), "No days");
  equal(formatDays([2, 1]), "Mon–Tue", "order and duplicates are ignored");
});

test("window time formatting", () => {
  equal(formatWindowTime({ start: 960, end: 1080 }), "16:00–18:00");
  equal(formatWindowTime({ start: 1320, end: 1800 }), "22:00–06:00 next day");
  equal(formatWindowTime({ start: 0, end: 1440 }), "all day");
  equal(formatWindowTime({ start: 1200, end: 1440 }), "20:00–00:00 next day");
});

test("schedule descriptions", () => {
  equal(describeSchedule(evenings), "Mon–Sat, 16:00–18:00");
  equal(describeSchedule({ allowed: [] }), "No allowed times — always blocked");
  equal(
    describeSchedule({ allowed: [{ days: [1], start: 1320, end: 1800 }] }),
    "Mon, 22:00–06:00 next day",
  );
  equal(
    describeSchedule({ allowed: [{ days: [1, 2], start: 0, end: 1440 }] }),
    "Mon–Tue, all day",
  );
});

test("relative next-opening text", () => {
  equal(formatWhen(monday(16), monday(15)), "today at 16:00");
  equal(formatWhen(tuesday(16), monday(15)), "tomorrow at 16:00");
});

test("domain normalisation", () => {
  equal(normaliseDomain("https://www.YouTube.com/watch?v=abc").domain, "youtube.com");
  equal(normaliseDomain("youtube.com/watch?v=abc").domain, "youtube.com");
  equal(normaliseDomain("  music.youtube.com  ").domain, "music.youtube.com");
  equal(normaliseDomain("http://EXAMPLE.com./path").domain, "example.com");
  equal(normaliseDomain("https://bücher.example/").domain, "xn--bcher-kva.example");
  equal(normaliseDomain("").ok, false);
  equal(normaliseDomain("localhost").ok, false);
  equal(normaliseDomain("127.0.0.1").ok, false);
  equal(normaliseDomain("https://[::1]/").ok, false);
  equal(normaliseDomain("ftp://example.com").ok, false);
  equal(normaliseDomain("not a domain").ok, false);
  equal(normaliseDomain("example").ok, false);
  equal(normaliseDomain("https://example..com").ok, false);
  equal(normaliseDomain("-bad.example").ok, false);
});

test("default labels and permission origins", () => {
  equal(labelFromDomain("youtube.com"), "Youtube");
  deepEqual(hostPermissionOrigins("youtube.com"), ["*://*.youtube.com/*"]);
  equal(domainsOverlap("youtube.com", "music.youtube.com"), true);
  equal(domainsOverlap("youtube.com", "notyoutube.com"), false);
});

test("window validation", () => {
  equal(validateWindow({ days: [1], start: 960, end: 1080 }), null);
  equal(validateWindow({ days: [1], start: 1320, end: 1800 }), null);
  equal(validateWindow({ days: [1], start: 0, end: 1440 }), null);
  assert(validateWindow({ days: [], start: 960, end: 1080 }));
  assert(validateWindow({ days: [7], start: 960, end: 1080 }));
  assert(validateWindow({ days: [1], start: 960, end: 960 }));
  assert(validateWindow({ days: [1], start: 960, end: 2401 }));
  assert(validateWindow({ days: [1], start: 1440, end: 1500 }));
  assert(validateWindow({ days: [1], start: 9.5, end: 1000 }));
});

test("site and config validation", () => {
  const site = { id: "a", label: "YouTube", domain: "youtube.com", allowed: evenings.allowed };
  equal(validateSite(site), null);
  equal(validateConfig({ version: 1, sites: [site] }), null);
  assert(validateSite({ ...site, domain: "www.youtube.com" }));
  assert(validateSite({ ...site, label: "   " }));
  assert(validateSite({ ...site, domain: "example.com", blockShorts: "yes" }));
  equal(validateSite({ ...site, blockShorts: true }), null);
  assert(validateConfig({ version: 2, sites: [site] }));
  assert(validateConfig({ version: 1, sites: [site, site] }));
});

test("config normalisation repairs benign details and drops bad entries", () => {
  const raw = {
    version: 1,
    sites: [
      {
        id: "a",
        label: " YouTube ",
        domain: "www.youtube.com",
        blockShorts: true,
        allowed: [
          { days: [6, 1, 2, 3, 4, 5, 1], start: 960, end: 1080 },
          { days: [1, 2, 3, 4, 5, 6], start: 960, end: 1080 },
          { days: [1], start: 100, end: 100 },
        ],
      },
      { id: "a", label: "Duplicate id", domain: "example.com", allowed: [] },
      { id: "b", label: "YouTube copy", domain: "youtube.com", allowed: [] },
      { id: "c", label: "Broken domain", domain: "localhost", allowed: [] },
      { id: "d", label: "Example", domain: "https://www.example.org/path", allowed: [] },
    ],
  };

  const config = normalizeConfig(raw);
  equal(config.sites.length, 2);
  equal(config.sites[0].label, "YouTube");
  equal(config.sites[0].domain, "youtube.com");
  equal(config.sites[0].blockShorts, true);
  deepEqual(config.sites[0].allowed, [{ days: [1, 2, 3, 4, 5, 6], start: 960, end: 1080 }]);
  equal(config.sites[1].domain, "example.org");
  equal(config.sites[1].blockShorts, false, "older configs without the flag default to false");
  equal(validateConfig(config), null);

  deepEqual(normalizeConfig({ version: 99, sites: raw.sites }), emptyConfig());
  deepEqual(normalizeConfig(null), emptyConfig());
  deepEqual(normalizeConfig({ version: 1, sites: "nope" }), emptyConfig());
});

test("legacy configs without blockShorts enable it for YouTube only", () => {
  const config = normalizeConfig({
    version: 1,
    sites: [
      { id: "yt", label: "YouTube", domain: "youtube.com", allowed: [] },
      { id: "music", label: "YouTube Music", domain: "music.youtube.com", allowed: [] },
      { id: "ex", label: "Example", domain: "example.com", allowed: [] },
    ],
  });
  equal(config.sites.length, 3);
  equal(config.sites[0].blockShorts, true);
  equal(config.sites[1].blockShorts, true);
  equal(config.sites[2].blockShorts, false);

  const explicitOff = normalizeConfig({
    version: 1,
    sites: [
      {
        id: "off",
        label: "YouTube",
        domain: "youtube.com",
        blockShorts: false,
        allowed: [],
      },
    ],
  });
  equal(explicitOff.sites[0].blockShorts, false, "an explicit false must be preserved");
});

test("DNR rule construction: whole-site rules", () => {
  const rules = buildRules([
    { domain: "youtube.com", blockSite: true, blockShorts: false },
    { domain: "example.org", blockSite: true, blockShorts: false },
    { domain: "allowed.test", blockSite: false, blockShorts: false },
  ]);
  equal(rules.length, 2);
  equal(rules[0].id, 1);
  equal(rules[1].id, 2);
  equal(rules[0].priority, 1);
  deepEqual(rules[0].condition, { requestDomains: ["youtube.com"], resourceTypes: ["main_frame"] });
  equal(rules[0].action.type, "redirect");
  equal(rules[0].action.redirect.extensionPath, "/pages/blocked.html?site=youtube.com");
  equal(blockedPagePath("xn--bcher-kva.example"), "/pages/blocked.html?site=xn--bcher-kva.example");
  deepEqual(buildRules([]), []);
});

test("DNR rule construction: Shorts stays blocked while the site is allowed", () => {
  const rules = buildRules([{ domain: "youtube.com", blockSite: false, blockShorts: true }]);
  equal(rules.length, 1);
  equal(rules[0].id, 1);
  equal(rules[0].priority, 2);
  equal(rules[0].action.type, "redirect");
  equal(rules[0].action.redirect.extensionPath, "/pages/blocked.html?site=youtube.com&path=%2Fshorts");
  deepEqual(rules[0].condition, {
    requestDomains: ["youtube.com"],
    regexFilter: SHORTS_PATH_REGEX,
    resourceTypes: ["main_frame"],
  });
});

test("DNR rule construction: Shorts outranks whole-site rule when both apply", () => {
  const rules = buildRules([{ domain: "youtube.com", blockSite: true, blockShorts: true }]);
  equal(rules.length, 2);
  equal(new Set(rules.map((rule) => rule.id)).size, 2);
  const siteRule = rules.find((rule) => rule.priority === 1);
  const shortsRule = rules.find((rule) => rule.priority === 2);
  equal(siteRule.action.redirect.extensionPath, "/pages/blocked.html?site=youtube.com");
  equal(shortsRule.action.redirect.extensionPath, "/pages/blocked.html?site=youtube.com&path=%2Fshorts");
  equal(shortsRule.condition.regexFilter, SHORTS_PATH_REGEX);
});

test("Shorts path detection covers main, channel and feed paths but not lookalikes", () => {
  equal(SHORTS_PATH, "/shorts");
  equal(isShortsPath("/shorts"), true);
  equal(isShortsPath("/shorts/"), true);
  equal(isShortsPath("/shorts/abc123"), true);
  equal(isShortsPath("/shorts/abc/def"), true);
  equal(isShortsPath("/@handle/shorts"), true);
  equal(isShortsPath("/@handle/shorts/abc123"), true);
  equal(isShortsPath("/channel/UC123456/shorts"), true);
  equal(isShortsPath("/c/ChannelName/shorts"), true);
  equal(isShortsPath("/user/SomeUser/shorts"), true);
  equal(isShortsPath("/feed/shorts"), true);
  equal(isShortsPath("/shortsomething"), false);
  equal(isShortsPath("/watch"), false);
  equal(isShortsPath("/@handle/shortsvideos"), false);
  equal(isShortsPath("/@handle/videos"), false);
  equal(isShortsPath("/"), false);
  equal(isShortsPath(""), false);
});

test("host matching does not catch lookalike domains", () => {
  equal(hostMatchesDomain("youtube.com", "youtube.com"), true);
  equal(hostMatchesDomain("WWW.YouTube.com.", "youtube.com"), true);
  equal(hostMatchesDomain("music.youtube.com", "youtube.com"), true);
  equal(hostMatchesDomain("notyoutube.com", "youtube.com"), false);
  equal(hostMatchesDomain("youtube.com.evil.test", "youtube.com"), false);
});

test("block-page URL preserves the original URL for already-open tabs", () => {
  const url = blockedTabUrl(
    "moz-extension://test-uuid/",
    "youtube.com",
    "https://www.youtube.com/watch?v=abc&t=10",
  );
  const parsed = new URL(url);
  equal(parsed.pathname, "/pages/blocked.html");
  equal(parsed.searchParams.get("site"), "youtube.com");
  equal(parsed.searchParams.get("return"), "https://www.youtube.com/watch?v=abc&t=10");
  equal(parsed.searchParams.get("path"), null);
});

test("block-page URLs can mark an always-blocked Shorts path", () => {
  equal(
    blockedPagePath("youtube.com", SHORTS_PATH),
    "/pages/blocked.html?site=youtube.com&path=%2Fshorts",
  );
  const url = blockedTabUrl(
    "moz-extension://test-uuid",
    "youtube.com",
    "https://www.youtube.com/shorts/abc",
    SHORTS_PATH,
  );
  const parsed = new URL(url);
  equal(parsed.searchParams.get("site"), "youtube.com");
  equal(parsed.searchParams.get("path"), "/shorts");
  equal(parsed.searchParams.get("return"), null, "Shorts never offers a resume link");
});

function dayNamesPresent() {
  return DAY_NAMES.length === 7 && DAY_NAMES[0] === "Sun" && DAY_NAMES[6] === "Sat";
}

const result = document.querySelector("#result");

(async () => {
  for (const [name, fn] of tests) {
    try {
      await fn();
      passed += 1;
    } catch (error) {
      failed += 1;
      failures.push({ name, error: error instanceof Error ? error.message : String(error) });
    }
  }

  result.textContent = JSON.stringify(
    {
      passed,
      failed,
      total: tests.length,
      failures,
    },
    null,
    2,
  );
  result.dataset.done = "true";
  result.dataset.failed = String(failed);
})().catch((error) => {
  result.textContent = `Test runner crashed: ${error instanceof Error ? error.stack : String(error)}`;
  result.dataset.done = "true";
  result.dataset.failed = "1";
});
