import {
  MAX_LABEL_LENGTH,
  MAX_WINDOWS_PER_SITE,
  domainsOverlap,
  hasSitePermission,
  hostPermissionOrigins,
  labelFromDomain,
  loadConfig,
  normaliseDomain,
  requestSitePermission,
  saveConfig,
  validateSite,
} from "../lib/config.js";
import {
  MINUTES_PER_DAY,
  describeSchedule,
  formatWhen,
  getStatus,
} from "../lib/schedule.js";

const els = {
  addSite: document.querySelector("#add-site"),
  emptyAdd: document.querySelector("#empty-add"),
  emptyState: document.querySelector("#empty-state"),
  siteList: document.querySelector("#site-list"),
  summarySites: document.querySelector("#summary-sites"),
  summaryBlocked: document.querySelector("#summary-blocked"),
  summaryTime: document.querySelector("#summary-time"),
  notice: document.querySelector("#page-notice"),

  editor: document.querySelector("#editor"),
  form: document.querySelector("#editor-form"),
  editorTitle: document.querySelector("#editor-title"),
  closeEditor: document.querySelector("#close-editor"),
  cancelEdit: document.querySelector("#cancel-edit"),
  saveSite: document.querySelector("#save-site"),
  domain: document.querySelector("#site-domain"),
  domainHint: document.querySelector("#domain-hint"),
  label: document.querySelector("#site-label"),
  blockShorts: document.querySelector("#block-shorts"),
  windows: document.querySelector("#windows"),
  noWindows: document.querySelector("#no-windows"),
  addWindow: document.querySelector("#add-window"),
  windowTemplate: document.querySelector("#window-template"),
  error: document.querySelector("#editor-error"),
  schedulePreview: document.querySelector("#schedule-preview"),
  statusPreview: document.querySelector("#status-preview"),
};

const state = {
  config: { version: 1, sites: [] },
  permissions: new Map(),
  editingSiteId: null,
  saving: false,
};

let noticeTimer = null;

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

function createButton(text, className, onClick) {
  const button = create("button", className, text);
  button.type = "button";
  button.addEventListener("click", onClick);
  return button;
}

function localClock(date) {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function notify(message) {
  window.clearTimeout(noticeTimer);
  els.notice.textContent = message;
  els.notice.hidden = false;
  noticeTimer = window.setTimeout(() => {
    els.notice.hidden = true;
  }, 8000);
}

function badgeFor(status) {
  if (status.allowed) {
    return {
      text: status.nextChangeAt ? "Allowed now" : "Allowed at all times",
      className: "badge badge-allowed",
    };
  }
  return {
    text: status.nextChangeAt ? "Blocked now" : "Always blocked",
    className: "badge badge-blocked",
  };
}

function statusLine(status, now) {
  if (status.allowed) {
    return status.nextChangeAt
      ? `Closes ${formatWhen(status.nextChangeAt, now)}.`
      : "Available at all times.";
  }
  return status.nextChangeAt
    ? `Next opening ${formatWhen(status.nextChangeAt, now)}.`
    : "No opening time is scheduled.";
}

async function refreshPermissions() {
  const entries = await Promise.all(
    state.config.sites.map(async (site) => [site.id, await hasSitePermission(site.domain)]),
  );
  state.permissions = new Map(entries);
}

async function refresh() {
  state.config = await loadConfig();
  await refreshPermissions();
  render();
}

function render() {
  const now = new Date();
  const sites = state.config.sites;
  const enforcedBlocked = sites.filter(
    (site) => state.permissions.get(site.id) === true && !getStatus(site, now).allowed,
  ).length;

  els.summarySites.textContent = String(sites.length);
  els.summaryBlocked.textContent = String(enforcedBlocked);
  els.summaryTime.textContent = localClock(now);
  els.emptyState.hidden = sites.length > 0;
  els.siteList.replaceChildren(...sites.map((site) => createSiteCard(site, now)));
}

function createSiteCard(site, now) {
  const status = getStatus(site, now);
  const permitted = state.permissions.get(site.id) === true;
  const badge = badgeFor(status);

  const card = create(
    "article",
    `site-card ${!permitted ? "is-warning" : status.allowed ? "is-allowed" : "is-blocked"}`,
  );

  const top = create("div", "site-top");
  const identity = create("div", "site-identity");
  identity.append(create("h3", "", site.label), create("p", "site-domain", site.domain));

  const badges = create("div", "site-badges");
  badges.append(create("span", badge.className, badge.text));
  if (!permitted) {
    badges.append(create("span", "badge badge-warning", "Access missing"));
  }
  top.append(identity, badges);

  card.append(top);
  card.append(create("p", "site-schedule", describeSchedule(site)));
  if (permitted && site.blockShorts) {
    card.append(create("p", "site-shorts-note", "Shorts are always blocked, even during allowed windows."));
  }

  if (permitted) {
    card.append(create("p", "site-status", statusLine(status, now)));
  } else {
    const warning = create("div", "site-warning");
    warning.append(create("span", "", "Firefox site access is missing, so this schedule is not being enforced."));
    warning.append(createButton("Grant access", "secondary small", () => grantAccess(site)));
    card.append(warning);
  }

  const actions = create("div", "site-actions");
  actions.append(
    createButton("Edit schedule", "ghost edit-button", () => openEditor(site)),
    createButton("Remove", "ghost danger-button", () => removeSite(site)),
  );
  card.append(actions);

  return card;
}

function showError(message) {
  els.error.textContent = message;
  els.error.hidden = false;
}

function clearError() {
  els.error.textContent = "";
  els.error.hidden = true;
}

function setSaving(saving) {
  state.saving = saving;
  els.saveSite.disabled = saving;
  els.cancelEdit.disabled = saving;
  els.closeEditor.disabled = saving;
  els.addWindow.disabled = saving;
  els.saveSite.textContent = saving ? "Saving…" : "Save site";
}

function minuteToTime(minutes) {
  const normalised = ((minutes % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  return `${String(Math.floor(normalised / 60)).padStart(2, "0")}:${String(normalised % 60).padStart(2, "0")}`;
}

function parseTime(value) {
  const match = /^(\d{2}):(\d{2})$/.exec(value || "");
  if (!match) {
    return null;
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) {
    return null;
  }
  return hours * 60 + minutes;
}

function renumberWindows() {
  const cards = els.windows.querySelectorAll(".window-card");
  cards.forEach((card, index) => {
    const number = card.querySelector("[data-window-number]");
    if (number) {
      number.textContent = String(index + 1);
    }
  });
  els.noWindows.hidden = cards.length > 0;
}

function appendWindowEditor(windowValue) {
  const fragment = els.windowTemplate.content.cloneNode(true);
  const card = fragment.querySelector(".window-card");

  const selectedDays = windowValue && Array.isArray(windowValue.days) ? windowValue.days : [];
  for (const checkbox of card.querySelectorAll(".day-chip input")) {
    checkbox.checked = selectedDays.includes(Number(checkbox.value));
  }

  const startInput = card.querySelector('[data-field="start"]');
  const endInput = card.querySelector('[data-field="end"]');
  startInput.value = windowValue ? minuteToTime(windowValue.start) : "16:00";
  endInput.value = windowValue ? minuteToTime(windowValue.end) : "18:00";

  card.querySelector('[data-action="remove-window"]').addEventListener("click", () => {
    card.remove();
    renumberWindows();
    updatePreview();
  });

  els.windows.append(fragment);
}

function readWindowsFromDom() {
  const windows = [];
  const cards = els.windows.querySelectorAll(".window-card");

  for (let index = 0; index < cards.length; index += 1) {
    const card = cards[index];
    const number = index + 1;
    const days = [...card.querySelectorAll(".day-chip input:checked")]
      .map((checkbox) => Number(checkbox.value))
      .sort((a, b) => a - b);

    if (days.length === 0) {
      return { error: `Window ${number}: choose at least one day.` };
    }

    const start = parseTime(card.querySelector('[data-field="start"]').value);
    const endInput = parseTime(card.querySelector('[data-field="end"]').value);
    if (start === null || endInput === null) {
      return { error: `Window ${number}: enter both a start and an end time.` };
    }

    // Same or earlier end time means the window finishes on the following
    // day. 00:00 to 00:00 is therefore a full 24-hour window.
    const end = endInput <= start ? MINUTES_PER_DAY + endInput : endInput;
    windows.push({ days, start, end });
  }

  return { windows };
}

function updatePreview() {
  const now = new Date();
  const cards = els.windows.querySelectorAll(".window-card");

  let statusText;

  if (cards.length === 0) {
    els.schedulePreview.textContent = "Always blocked";
    statusText = "No allowed windows are configured.";
  } else {
    const collected = readWindowsFromDom();
    if (collected.error) {
      els.schedulePreview.textContent = "Complete each window to see the preview.";
      els.statusPreview.textContent = collected.error;
      return;
    }

    const site = { allowed: collected.windows };
    const status = getStatus(site, now);
    els.schedulePreview.textContent = describeSchedule(site);
    statusText = statusLine(status, now);
  }

  if (els.blockShorts.checked) {
    statusText += " Shorts are always blocked.";
  }
  els.statusPreview.textContent = statusText;
}

function openEditor(site) {
  state.editingSiteId = site ? site.id : null;
  els.form.reset();
  clearError();
  setSaving(false);

  els.domain.readOnly = Boolean(site);
  els.domain.value = site ? site.domain : "";
  els.label.value = site ? site.label : "";
  els.blockShorts.checked = Boolean(site && site.blockShorts);
  els.editorTitle.textContent = site ? `Edit ${site.label}` : "Add a site";
  els.domainHint.textContent = site
    ? "The domain is fixed. Remove this entry and add it again to change it."
    : "Paste a link or enter a domain. Subdomains such as music.youtube.com are included.";

  els.windows.replaceChildren();
  for (const windowValue of site ? site.allowed : []) {
    appendWindowEditor(windowValue);
  }
  renumberWindows();
  updatePreview();

  els.editor.showModal();
  if (site) {
    els.label.focus();
    els.label.select();
  } else {
    els.domain.focus();
  }
}

function uniqueWindows(windows) {
  const seen = new Set();
  return windows.filter((windowValue) => {
    const key = JSON.stringify(windowValue);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

async function saveEditor(event) {
  event.preventDefault();
  if (state.saving) {
    return;
  }
  clearError();

  const editingSite = state.editingSiteId
    ? state.config.sites.find((site) => site.id === state.editingSiteId) || null
    : null;

  const domainResult = normaliseDomain(els.domain.value);
  if (!domainResult.ok) {
    showError(domainResult.error);
    els.domain.focus();
    return;
  }
  const domain = domainResult.domain;

  if (state.config.sites.some((site) => site.domain === domain && site.id !== editingSite?.id)) {
    showError(`${domain} is already scheduled. Edit that entry instead.`);
    els.domain.focus();
    return;
  }

  const collected = readWindowsFromDom();
  if (collected.error) {
    showError(collected.error);
    return;
  }
  if (collected.windows.length > MAX_WINDOWS_PER_SITE) {
    showError(`A site can have at most ${MAX_WINDOWS_PER_SITE} allowed windows.`);
    return;
  }

  const label = els.label.value.trim() || labelFromDomain(domain);
  if (label.length > MAX_LABEL_LENGTH) {
    showError(`Site names can be at most ${MAX_LABEL_LENGTH} characters.`);
    els.label.focus();
    return;
  }

  const site = {
    id: editingSite ? editingSite.id : crypto.randomUUID(),
    label,
    domain,
    blockShorts: els.blockShorts.checked,
    allowed: uniqueWindows(collected.windows),
  };

  const validationError = validateSite(site);
  if (validationError) {
    showError(validationError);
    return;
  }

  setSaving(true);
  try {
    // This must be the first await in the submit flow so Firefox still sees
    // the click as the user gesture that allows a permission prompt.
    const granted = await requestSitePermission(domain);
    if (!granted) {
      showError(`Firefox site access for ${domain} was not granted. Nothing was changed.`);
      return;
    }

    const sites = editingSite
      ? state.config.sites.map((existing) => (existing.id === editingSite.id ? site : existing))
      : [...state.config.sites, site];

    await saveConfig({ version: 1, sites });

    const response = await browser.runtime
      .sendMessage({ type: "reconcile" })
      .catch((error) => ({ ok: false, error: error instanceof Error ? error.message : String(error) }));

    await refresh();
    els.editor.close();
    if (!response || response.ok !== true) {
      notify("Saved, but Firefox did not confirm the update. It will be retried automatically.");
    }
  } catch (error) {
    showError(error instanceof Error ? error.message : String(error));
  } finally {
    setSaving(false);
  }
}

async function removeSite(site) {
  const confirmed = window.confirm(
    `Remove ${site.label} (${site.domain}) from your schedules? Its website will no longer be blocked by this extension.`,
  );
  if (!confirmed) {
    return;
  }

  try {
    const remaining = state.config.sites.filter((candidate) => candidate.id !== site.id);
    await saveConfig({ version: 1, sites: remaining });

    const response = await browser.runtime
      .sendMessage({ type: "reconcile" })
      .catch((error) => ({ ok: false, error: error instanceof Error ? error.message : String(error) }));

    // Keep access if a remaining entry covers this host or a parent/child of
    // it; removing the broader permission could break that other schedule.
    const related = remaining.some((candidate) => domainsOverlap(candidate.domain, site.domain));
    if (!related) {
      await browser.permissions
        .remove({ origins: hostPermissionOrigins(site.domain) })
        .catch(() => false);
    }

    await refresh();
    if (!response || response.ok !== true) {
      notify("Removed, but Firefox did not confirm the update. It will be retried automatically.");
    }
  } catch (error) {
    notify(error instanceof Error ? error.message : String(error));
  }
}

async function grantAccess(site) {
  try {
    // Again, the permission request is the first await in the click flow.
    const granted = await requestSitePermission(site.domain);
    if (!granted) {
      return;
    }
    await browser.runtime.sendMessage({ type: "reconcile" }).catch(() => null);
    await refresh();
  } catch (error) {
    notify(error instanceof Error ? error.message : String(error));
  }
}

function addBlankWindow() {
  if (els.windows.querySelectorAll(".window-card").length >= MAX_WINDOWS_PER_SITE) {
    showError(`A site can have at most ${MAX_WINDOWS_PER_SITE} allowed windows.`);
    return;
  }
  appendWindowEditor(null);
  renumberWindows();
  updatePreview();
  const cards = els.windows.querySelectorAll(".window-card");
  const lastCard = cards[cards.length - 1];
  if (lastCard) {
    lastCard.scrollIntoView({ block: "nearest" });
    const firstDay = lastCard.querySelector(".day-chip input");
    if (firstDay) {
      firstDay.focus();
    }
  }
}

els.addSite.addEventListener("click", () => openEditor(null));
els.emptyAdd.addEventListener("click", () => openEditor(null));
els.addWindow.addEventListener("click", addBlankWindow);
els.form.addEventListener("submit", saveEditor);
els.cancelEdit.addEventListener("click", () => els.editor.close());
els.closeEditor.addEventListener("click", () => els.editor.close());
els.editor.addEventListener("cancel", (event) => {
  if (state.saving) {
    event.preventDefault();
  }
});
els.windows.addEventListener("input", updatePreview);
els.windows.addEventListener("change", updatePreview);
els.blockShorts.addEventListener("change", updatePreview);

browser.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && Object.prototype.hasOwnProperty.call(changes, "config") && !els.editor.open) {
    refresh().catch((error) => notify(error instanceof Error ? error.message : String(error)));
  }
});

if (browser.permissions && browser.permissions.onAdded) {
  browser.permissions.onAdded.addListener(() => {
    if (!els.editor.open) {
      refresh().catch(() => {});
    }
  });
  browser.permissions.onRemoved.addListener(() => {
    if (!els.editor.open) {
      refresh().catch(() => {});
    }
  });
}

window.setInterval(() => {
  if (!els.editor.open) {
    render();
  }
}, 20_000);

refresh().catch((error) => {
  notify(`Could not load your schedules: ${error instanceof Error ? error.message : String(error)}`);
});
