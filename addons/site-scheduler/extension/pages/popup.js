import { hasSitePermission, loadConfig } from "../lib/config.js";
import { describeSchedule, formatWhen, getStatus } from "../lib/schedule.js";

const els = {
  clock: document.querySelector("#popup-clock"),
  summary: document.querySelector("#popup-summary"),
  empty: document.querySelector("#popup-empty"),
  list: document.querySelector("#popup-list"),
  manage: document.querySelector("#manage"),
};

function create(tag, className, text) {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

function localClock(date) {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function createSiteRow(site, now, permitted) {
  const status = getStatus(site, now);
  const row = create(
    "article",
    `site-row ${!permitted ? "is-warning" : status.allowed ? "is-allowed" : "is-blocked"}`,
  );

  const top = create("div", "site-row-top");
  const identity = create("div");
  identity.append(
    create("h2", "", site.label),
    create("p", "site-row-domain", site.domain),
  );

  const badgeText = status.allowed
    ? status.nextChangeAt
      ? "Allowed now"
      : "Allowed always"
    : status.nextChangeAt
      ? "Blocked now"
      : "Always blocked";
  const badge = create("span", `badge ${status.allowed ? "badge-allowed" : "badge-blocked"}`, badgeText);
  top.append(identity, badge);

  row.append(top, create("p", "site-row-schedule", describeSchedule(site)));
  if (permitted && site.blockShorts) {
    row.append(create("p", "site-row-shorts", "Shorts are always blocked."));
  }

  let statusText;
  let statusClass = "site-row-status";
  if (!permitted) {
    statusText = "Firefox site access is missing — open the manager to restore it.";
    statusClass += " is-warning";
  } else if (status.allowed) {
    statusText = status.nextChangeAt
      ? `Closes ${formatWhen(status.nextChangeAt, now)}.`
      : "Available at all times.";
  } else {
    statusText = status.nextChangeAt
      ? `Next opening ${formatWhen(status.nextChangeAt, now)}.`
      : "No opening time is scheduled.";
  }
  row.append(create("p", statusClass, statusText));

  return row;
}

async function render() {
  const now = new Date();
  const config = await loadConfig();
  const permissions = await Promise.all(
    config.sites.map(async (site) => [site.id, await hasSitePermission(site.domain)]),
  );
  const permissionById = new Map(permissions);

  els.clock.textContent = localClock(now);
  els.empty.hidden = config.sites.length > 0;

  if (config.sites.length === 0) {
    els.summary.textContent = "No sites configured";
    els.list.replaceChildren();
    return;
  }

  const enforced = config.sites.filter((site) => permissionById.get(site.id) === true);
  const blocked = enforced.filter((site) => !getStatus(site, now).allowed).length;
  els.summary.textContent = `${blocked} blocked now · ${enforced.length} of ${config.sites.length} with active access`;

  els.list.replaceChildren(
    ...config.sites.map((site) => createSiteRow(site, now, permissionById.get(site.id) === true)),
  );
}

els.manage.addEventListener("click", async () => {
  await browser.runtime.openOptionsPage();
  window.close();
});

browser.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && Object.prototype.hasOwnProperty.call(changes, "config")) {
    render().catch(() => {});
  }
});

window.setInterval(() => {
  render().catch(() => {});
}, 20_000);

render().catch((error) => {
  els.summary.textContent = `Could not load schedules: ${error instanceof Error ? error.message : String(error)}`;
});
