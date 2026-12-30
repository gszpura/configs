/*
 * Background event page.
 *
 * DNR rules block or redirect instantly. This page keeps those rules in sync
 * with the schedule: at every boundary, on startup, when settings or site
 * permissions change, and on a one-minute watchdog if an alarm is delayed.
 *
 * A fresh install starts with the YouTube default from lib/defaults.js. An
 * existing saved configuration is left untouched on updates and restarts.
 */

import { CONFIG_KEY, hasSitePermission, loadConfig, saveConfig } from "./lib/config.js";
import { defaultConfig } from "./lib/defaults.js";
import { isAllowed, nextTransition } from "./lib/schedule.js";
import {
  SHORTS_PATH,
  blockedTabUrl,
  buildRules,
  hostMatchesDomain,
  isShortsPath,
} from "./lib/rules.js";

const WATCHDOG_ALARM = "site-scheduler-watchdog";
const BOUNDARY_ALARM = "site-scheduler-boundary";

// Serialise background writes and reconciles. Each reconcile re-reads storage,
// so a queued run always applies the latest settings, and a failed run never
// blocks later runs.
let taskQueue = Promise.resolve();

function enqueue(task) {
  const run = taskQueue.then(task);
  taskQueue = run.catch((error) => {
    console.error("Scheduled Site Blocker: background task failed", error);
  });
  return run;
}

function enqueueReconcile(reason) {
  return enqueue(() => reconcile(reason));
}

async function seedDefaultConfigIfNeeded() {
  const stored = await browser.storage.local.get(CONFIG_KEY);
  if (stored[CONFIG_KEY] !== undefined) {
    return false;
  }
  await saveConfig(defaultConfig());
  return true;
}

async function reconcile(reason) {
  const now = new Date();
  const config = await loadConfig();

  const ruleSites = [];
  const activeSites = [];
  for (const site of config.sites) {
    const permitted = await hasSitePermission(site.domain);
    const siteBlocked = !isAllowed(site, now) && permitted;
    const blockShorts = site.blockShorts === true && permitted;

    ruleSites.push({
      domain: site.domain,
      blockSite: siteBlocked,
      blockShorts,
    });
    activeSites.push({ site, permitted, siteBlocked, blockShorts });
  }

  const existing = await browser.declarativeNetRequest.getDynamicRules();
  const update = {
    removeRuleIds: existing.map((rule) => rule.id),
  };
  const rules = buildRules(ruleSites);
  if (rules.length > 0) {
    update.addRules = rules;
  }
  await browser.declarativeNetRequest.updateDynamicRules(update);

  await redirectOpenTabs(activeSites);
  await scheduleAlarms(config, now);

  const blockedWhole = activeSites.filter((entry) => entry.siteBlocked).length;
  const shortsRules = activeSites.filter((entry) => entry.blockShorts).length;
  console.info(
    `Scheduled Site Blocker: reconciled (${reason}); ${blockedWhole} site(s) blocked, ` +
      `${shortsRules} Shorts path rule(s), ${config.sites.length} configured`,
  );
}

function blockedTabTarget(pageBaseUrl, entry, url) {
  if (entry.blockShorts && isShortsPath(url.pathname)) {
    return blockedTabUrl(pageBaseUrl, entry.site.domain, null, SHORTS_PATH);
  }
  if (entry.siteBlocked) {
    return blockedTabUrl(pageBaseUrl, entry.site.domain, url.href);
  }
  return null;
}

async function redirectOpenTabs(activeSites) {
  const candidates = activeSites.filter(
    (entry) => entry.permitted && (entry.siteBlocked || entry.blockShorts),
  );
  if (candidates.length === 0) {
    return;
  }

  const pageBaseUrl = browser.runtime.getURL("");
  // Without the "tabs" permission, tab.url is visible only for hosts the
  // extension has been granted access to, which is exactly what is needed.
  const tabs = await browser.tabs.query({});

  for (const tab of tabs) {
    if (typeof tab.id !== "number" || typeof tab.url !== "string") {
      continue;
    }

    let url;
    try {
      url = new URL(tab.url);
    } catch {
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      continue;
    }

    const entry = candidates.find((candidate) => hostMatchesDomain(url.hostname, candidate.site.domain));
    if (!entry) {
      continue;
    }

    const target = blockedTabTarget(pageBaseUrl, entry, url);
    if (!target) {
      continue;
    }

    try {
      await browser.tabs.update(tab.id, { url: target });
    } catch (error) {
      // The tab may have closed or navigated while this loop was running.
      console.warn("Scheduled Site Blocker: could not redirect an open tab", error);
    }
  }
}

/*
 * A direct navigation to /shorts is stopped by the DNR rule before any request
 * happens. YouTube is a single-page app, though, so clicking a Short from an
 * allowed page can change the URL with history.pushState without issuing a new
 * main-frame request. tabs.onUpdated reports those URL changes; once a tab is
 * visibly on a configured Shorts path, move it to the always-blocked page.
 */
async function redirectSpaShortsTab(tabId, eventUrl) {
  let eventTarget;
  try {
    eventTarget = new URL(eventUrl);
  } catch {
    return;
  }
  if (eventTarget.protocol !== "http:" && eventTarget.protocol !== "https:") {
    return;
  }
  if (!isShortsPath(eventTarget.pathname)) {
    return;
  }

  const config = await loadConfig();
  const site = config.sites.find(
    (candidate) =>
      candidate.blockShorts === true && hostMatchesDomain(eventTarget.hostname, candidate.domain),
  );
  if (!site || !(await hasSitePermission(site.domain))) {
    return;
  }

  let tab;
  try {
    tab = await browser.tabs.get(tabId);
  } catch {
    return; // tab closed in the meantime
  }
  if (typeof tab.url !== "string") {
    return;
  }

  // Re-check the tab's current URL so a quick Back navigation cannot be
  // redirected based on an older URL-change event.
  let current;
  try {
    current = new URL(tab.url);
  } catch {
    return;
  }
  if (
    (current.protocol !== "http:" && current.protocol !== "https:") ||
    !hostMatchesDomain(current.hostname, site.domain) ||
    !isShortsPath(current.pathname)
  ) {
    return;
  }

  try {
    await browser.tabs.update(tabId, {
      url: blockedTabUrl(browser.runtime.getURL(""), site.domain, null, SHORTS_PATH),
    });
  } catch (error) {
    console.warn("Scheduled Site Blocker: could not redirect an in-page Shorts navigation", error);
  }
}

async function scheduleAlarms(config, now) {
  if (!(await browser.alarms.get(WATCHDOG_ALARM))) {
    browser.alarms.create(WATCHDOG_ALARM, {
      delayInMinutes: 1,
      periodInMinutes: 1,
    });
  }

  let earliest = null;
  for (const site of config.sites) {
    const transition = nextTransition(site, now);
    if (transition && (!earliest || transition.getTime() < earliest.getTime())) {
      earliest = transition;
    }
  }

  await browser.alarms.clear(BOUNDARY_ALARM);
  if (earliest) {
    // Guard against a boundary passing between calculation and registration.
    browser.alarms.create(BOUNDARY_ALARM, {
      when: Math.max(earliest.getTime(), Date.now() + 100),
    });
  }
}

function logFailure(reason) {
  return (error) => {
    console.error(`Scheduled Site Blocker: ${reason} failed`, error);
  };
}

browser.runtime.onInstalled.addListener((details) => {
  enqueue(async () => {
    if (details.reason === "install") {
      const seeded = await seedDefaultConfigIfNeeded();
      if (seeded) {
        console.info("Scheduled Site Blocker: installed default YouTube schedule");
      }
    }
    await reconcile("installed");
  }).catch(logFailure("install reconcile"));
});

browser.runtime.onStartup.addListener(() => {
  enqueueReconcile("browser startup").catch(logFailure("startup reconcile"));
});

browser.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && Object.prototype.hasOwnProperty.call(changes, "config")) {
    enqueueReconcile("settings changed").catch(logFailure("settings reconcile"));
  }
});

browser.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === WATCHDOG_ALARM || alarm.name === BOUNDARY_ALARM) {
    enqueueReconcile(alarm.name === WATCHDOG_ALARM ? "watchdog" : "schedule boundary").catch(
      logFailure("alarm reconcile"),
    );
  }
});

browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (typeof changeInfo.url !== "string") {
    return;
  }

  // Cheap filter first: only URL changes that are actually /shorts paths need
  // configuration and permission lookups.
  let changed;
  try {
    changed = new URL(changeInfo.url);
  } catch {
    return;
  }
  if (
    (changed.protocol !== "http:" && changed.protocol !== "https:") ||
    !isShortsPath(changed.pathname)
  ) {
    return;
  }

  enqueue(() => redirectSpaShortsTab(tabId, changeInfo.url)).catch(
    logFailure("single-page-app Shorts guard"),
  );
});

browser.permissions.onAdded.addListener(() => {
  enqueueReconcile("site access granted").catch(logFailure("permission reconcile"));
});

browser.permissions.onRemoved.addListener((permissions) => {
  // Reconcile after any removal; it is cheap and also covers removals made
  // from Firefox's add-on manager.
  if (permissions.origins && permissions.origins.length > 0) {
    enqueueReconcile("site access removed").catch(logFailure("permission reconcile"));
  }
});

browser.runtime.onMessage.addListener((message) => {
  if (!message || typeof message !== "object" || message.type !== "reconcile") {
    return undefined;
  }

  return enqueueReconcile("manager saved settings")
    .then(() => ({ ok: true }))
    .catch((error) => ({ ok: false, error: error instanceof Error ? error.message : String(error) }));
});
