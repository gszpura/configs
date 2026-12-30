import { findSite, loadConfig, normaliseDomain } from "../lib/config.js";
import { describeSchedule, formatWhen, getStatus } from "../lib/schedule.js";
import { hostMatchesDomain, isShortsPath } from "../lib/rules.js";

const els = {
  title: document.querySelector("#blocked-title"),
  kicker: document.querySelector("#state-kicker"),
  message: document.querySelector("#state-message"),
  iconBlocked: document.querySelector("#icon-blocked"),
  iconAllowed: document.querySelector("#icon-allowed"),
  iconNeutral: document.querySelector("#icon-neutral"),
  scheduleCard: document.querySelector("#schedule-card"),
  scheduleLabel: document.querySelector("#schedule-label"),
  scheduleText: document.querySelector("#schedule-text"),
  nextText: document.querySelector("#next-text"),
  localTime: document.querySelector("#local-time"),
  primary: document.querySelector("#primary-action"),
};

const query = new URLSearchParams(window.location.search);
const requestedSite = normaliseDomain(query.get("site") || "");
const domain = requestedSite.ok ? requestedSite.domain : null;
const requestedReturn = query.get("return") || "";
const requestedPath = query.get("path") || "";

let refreshTimer = null;

function safeReturnUrl(value, siteDomain) {
  if (!value) {
    return null;
  }
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }
    if (!hostMatchesDomain(url.hostname, siteDomain)) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
}

function setState(state) {
  document.body.dataset.state = state;
  const blocked = state === "blocked";
  const allowed = state === "allowed";
  els.iconBlocked.hidden = !blocked;
  els.iconAllowed.hidden = !allowed;
  els.iconNeutral.hidden = blocked || allowed;
}

function localClock(date) {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function scheduleRefresh(at) {
  window.clearTimeout(refreshTimer);
  if (!at) {
    return;
  }
  const delay = Math.min(Math.max(at.getTime() - Date.now() + 600, 1000), 8 * 24 * 60 * 60 * 1000);
  refreshTimer = window.setTimeout(() => {
    render().catch(() => {});
  }, delay);
}

function showPrimary(text, href) {
  els.primary.textContent = text;
  els.primary.href = href;
  els.primary.hidden = false;
}

async function render() {
  const now = new Date();
  const config = await loadConfig();
  const site = domain ? findSite(config, domain) : null;
  window.clearTimeout(refreshTimer);

  els.localTime.textContent = `Local time: ${localClock(now)}`;

  if (!site) {
    setState("neutral");
    document.title = "Page not blocked";
    els.kicker.textContent = "Not on your block list";
    els.title.textContent = "This page isn’t blocked";
    els.message.textContent =
      "There is no active schedule for this address. It may have been removed from your schedules, so you can visit it normally.";
    els.scheduleCard.hidden = true;
    els.primary.hidden = true;

    if (domain) {
      const returnUrl = safeReturnUrl(requestedReturn, domain);
      showPrimary("Open the site", returnUrl || `https://${domain}/`);
    }
    return;
  }

  // /shorts pages are blocked independently of the site's allowed windows.
  // Only honour this if the site still has the setting enabled, so removing
  // it in the manager makes stale block-page tabs recover on their own.
  if (site.blockShorts && isShortsPath(requestedPath)) {
    setState("blocked");
    document.title = `${site.label} Shorts are blocked`;
    els.kicker.textContent = "Always blocked";
    els.title.textContent = `${site.label} Shorts are blocked`;
    els.message.textContent = `${site.label} Shorts are always blocked, even while the rest of ${site.label} is available.`;
    els.primary.hidden = true;

    els.scheduleCard.hidden = false;
    els.scheduleLabel.textContent = "Site availability";
    els.scheduleText.textContent = describeSchedule(site);
    els.nextText.textContent = "Shorts are never available.";
    return;
  }

  const status = getStatus(site, now);
  const hasSchedule = site.allowed.length > 0;

  if (status.allowed) {
    setState("allowed");
    document.title = `${site.label} is available now`;
    els.kicker.textContent = "Inside an allowed window";
    els.title.textContent = `${site.label} is available now`;
    els.message.textContent = `You can continue to ${site.label}. It will be blocked again outside its allowed times.`;

    els.scheduleCard.hidden = false;
    els.scheduleLabel.textContent = "Available";
    els.scheduleText.textContent = describeSchedule(site);
    els.nextText.textContent = status.nextChangeAt
      ? `Closes ${formatWhen(status.nextChangeAt, now)}.`
      : "Available at all times.";

    const returnUrl = safeReturnUrl(requestedReturn, site.domain);
    showPrimary(`Continue to ${site.label}`, returnUrl || `https://${site.domain}/`);
  } else {
    setState("blocked");
    document.title = `${site.label} is blocked`;
    els.kicker.textContent = "Blocked by schedule";
    els.title.textContent = `${site.label} is blocked`;
    els.message.textContent = `${site.label} isn’t available right now. Come back during one of its allowed windows.`;
    els.primary.hidden = true;

    els.scheduleCard.hidden = false;
    els.scheduleLabel.textContent = hasSchedule ? "Available only" : "Schedule";
    els.scheduleText.textContent = hasSchedule
      ? describeSchedule(site)
      : "No allowed times — blocked at all times";
    els.nextText.textContent = status.nextChangeAt
      ? `Next opening ${formatWhen(status.nextChangeAt, now)}.`
      : hasSchedule
        ? ""
        : "There are no allowed windows configured for this site.";
  }

  scheduleRefresh(status.nextChangeAt);
}

browser.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && Object.prototype.hasOwnProperty.call(changes, "config")) {
    render().catch(() => {});
  }
});

render().catch((error) => {
  setState("neutral");
  els.title.textContent = "This page is blocked";
  els.message.textContent = "The schedule could not be read. Open the manager to check your settings.";
  els.scheduleCard.hidden = true;
  els.primary.hidden = true;
  console.error("Scheduled Site Blocker: could not render block page", error);
});
