/*
 * Configuration schema, validation, storage and site-permission helpers.
 * Storage helpers are only called from extension pages, never from tests.
 */

import { MINUTES_PER_DAY } from "./schedule.js";

export const CONFIG_KEY = "config";
export const CONFIG_VERSION = 1;
export const MAX_SITES = 200;
export const MAX_WINDOWS_PER_SITE = 32;
export const MAX_LABEL_LENGTH = 80;

export function emptyConfig() {
  return { version: CONFIG_VERSION, sites: [] };
}

function validDay(day) {
  return Number.isInteger(day) && day >= 0 && day <= 6;
}

/**
 * Turn pasted URLs or bare hostnames into a canonical registrable host.
 * Returns { ok: true, domain } or { ok: false, error }.
 */
export function normaliseDomain(raw) {
  let text = typeof raw === "string" ? raw.trim() : "";
  if (!text) {
    return { ok: false, error: "Enter a website, for example youtube.com." };
  }

  // Treat bare hostnames and host/path input as HTTPS URLs. Explicit
  // non-HTTP schemes are rejected rather than silently converted.
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    text = `https://${text}`;
  }

  let url;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, error: "That does not look like a website address." };
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, error: "Only http and https websites can be scheduled." };
  }

  let host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("www.")) {
    host = host.slice(4);
  }

  if (!host || host.length > 253 || host.includes(":") || host.startsWith("[") || host.endsWith("]")) {
    return { ok: false, error: "Enter a domain name, not an IP address." };
  }
  if (host === "localhost" || !host.includes(".")) {
    return { ok: false, error: "Enter a public domain, for example youtube.com." };
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    return { ok: false, error: "Enter a domain name, not an IP address." };
  }
  if (!/^[a-z0-9.-]+$/.test(host)) {
    return { ok: false, error: "That domain contains characters Firefox cannot block by name." };
  }

  const labels = host.split(".");
  if (labels.some((label) => !label || label.length > 63 || label.startsWith("-") || label.endsWith("-"))) {
    return { ok: false, error: "That does not look like a valid domain name." };
  }

  return { ok: true, domain: host };
}

/** Whether a canonical domain is YouTube or one of its subdomains. */
export function isYouTubeDomain(domain) {
  const host = String(domain || "").toLowerCase().replace(/\.$/, "");
  return host === "youtube.com" || host.endsWith(".youtube.com");
}

/** A friendly default label; the user can always supply a better one. */
export function labelFromDomain(domain) {
  const first = String(domain).split(".")[0] || "Site";
  return first.charAt(0).toUpperCase() + first.slice(1);
}

/** Validate and canonicalise one allowed window. Returns an error or null. */
export function validateWindow(window) {
  if (!window || typeof window !== "object") {
    return "An allowed window is missing its settings.";
  }
  if (!Array.isArray(window.days) || window.days.length === 0 || !window.days.every(validDay)) {
    return "Choose at least one day for each allowed window.";
  }
  if (!Number.isInteger(window.start) || window.start < 0 || window.start >= MINUTES_PER_DAY) {
    return "A window has an invalid start time.";
  }
  if (!Number.isInteger(window.end) || window.end <= window.start || window.end > window.start + MINUTES_PER_DAY) {
    return "A window must end after it starts and last no longer than 24 hours.";
  }
  return null;
}

/** Validate one site. Returns a user-facing error or null. */
export function validateSite(site) {
  if (!site || typeof site !== "object") {
    return "The site entry is invalid.";
  }
  if (typeof site.id !== "string" || site.id.length === 0) {
    return "The site entry is missing its identifier.";
  }
  if (typeof site.label !== "string" || site.label.trim().length === 0) {
    return "Enter a name for the site.";
  }
  if (site.label.trim().length > MAX_LABEL_LENGTH) {
    return `Site names can be at most ${MAX_LABEL_LENGTH} characters.`;
  }
  const domain = normaliseDomain(site.domain);
  if (!domain.ok || domain.domain !== site.domain) {
    return "The site domain is invalid.";
  }
  if (!Array.isArray(site.allowed) || site.allowed.length > MAX_WINDOWS_PER_SITE) {
    return `A site can have at most ${MAX_WINDOWS_PER_SITE} allowed windows.`;
  }
  for (const window of site.allowed) {
    const error = validateWindow(window);
    if (error) {
      return error;
    }
  }
  if (site.blockShorts !== undefined && typeof site.blockShorts !== "boolean") {
    return "The Shorts setting is invalid.";
  }
  return null;
}

export function validateConfig(config) {
  if (!config || typeof config !== "object" || config.version !== CONFIG_VERSION || !Array.isArray(config.sites)) {
    return "The saved settings are not in a supported format.";
  }
  if (config.sites.length > MAX_SITES) {
    return `At most ${MAX_SITES} sites can be scheduled.`;
  }

  const ids = new Set();
  const domains = new Set();
  for (const site of config.sites) {
    const error = validateSite(site);
    if (error) {
      return error;
    }
    if (ids.has(site.id) || domains.has(site.domain)) {
      return "Each site must have a unique entry.";
    }
    ids.add(site.id);
    domains.add(site.domain);
  }
  return null;
}

function canonicalWindow(window) {
  return {
    days: [...new Set(window.days)].sort((a, b) => a - b),
    start: window.start,
    end: window.end,
  };
}

/**
 * Repair safe-to-normalise details (whitespace, day order, duplicate windows)
 * and drop unusable entries. Used when reading storage so one damaged entry
 * cannot disable every other schedule.
 */
export function normalizeConfig(raw) {
  const result = emptyConfig();
  if (!raw || typeof raw !== "object" || raw.version !== CONFIG_VERSION || !Array.isArray(raw.sites)) {
    return result;
  }

  const ids = new Set();
  const domains = new Set();
  let examined = 0;
  for (const candidate of raw.sites) {
    examined += 1;
    if (examined > MAX_SITES * 4 || result.sites.length >= MAX_SITES) {
      break;
    }
    if (!candidate || typeof candidate !== "object") {
      continue;
    }

    const domain = normaliseDomain(candidate.domain);
    if (!domain.ok) {
      continue;
    }

    const site = {
      id: typeof candidate.id === "string" ? candidate.id : "",
      label: typeof candidate.label === "string" ? candidate.label.trim() : "",
      domain: domain.domain,
      // Schedules saved before the Shorts option existed have no
      // blockShorts field. Enable it for YouTube entries during that
      // one-time upgrade; an explicit false (the user turned it off) is
      // always preserved.
      blockShorts:
        typeof candidate.blockShorts === "boolean"
          ? candidate.blockShorts
          : isYouTubeDomain(domain.domain),
      allowed: Array.isArray(candidate.allowed) ? candidate.allowed : [],
    };

    if (
      !site.id ||
      !site.label ||
      site.label.length > MAX_LABEL_LENGTH ||
      ids.has(site.id) ||
      domains.has(site.domain) ||
      site.allowed.length > MAX_WINDOWS_PER_SITE
    ) {
      continue;
    }

    const windows = [];
    const seen = new Set();
    for (const candidateWindow of site.allowed) {
      if (validateWindow(candidateWindow)) {
        continue;
      }
      const window = canonicalWindow(candidateWindow);
      const key = JSON.stringify(window);
      if (!seen.has(key)) {
        seen.add(key);
        windows.push(window);
      }
    }

    site.allowed = windows;
    if (validateSite(site)) {
      continue;
    }

    ids.add(site.id);
    domains.add(site.domain);
    if (result.sites.length < MAX_SITES) {
      result.sites.push(site);
    }
  }

  return result;
}

export async function loadConfig() {
  const stored = await browser.storage.local.get(CONFIG_KEY);
  return normalizeConfig(stored[CONFIG_KEY]);
}

export async function saveConfig(config) {
  const normalized = normalizeConfig(config);
  const error = validateConfig(normalized);
  if (error) {
    throw new Error(error);
  }
  await browser.storage.local.set({ [CONFIG_KEY]: normalized });
  return normalized;
}

export function findSite(config, domain) {
  return (config.sites || []).find((site) => site.domain === domain) || null;
}

/**
 * Match pattern for one site and its subdomains. In Firefox's match-pattern
 * syntax, `*.example.com` covers both example.com and its subdomains.
 * Host access is required for DNR redirects and for reading tab URLs when
 * redirecting already-open tabs.
 */
export function hostPermissionOrigins(domain) {
  return [`*://*.${domain}/*`];
}

export async function hasSitePermission(domain) {
  return browser.permissions.contains({ origins: hostPermissionOrigins(domain) });
}

/**
 * Must be called directly from a user click/submit handler: Firefox only
 * shows a permission prompt while handling user input. Requesting access
 * that is already granted resolves true without a prompt.
 */
export async function requestSitePermission(domain) {
  return browser.permissions.request({ origins: hostPermissionOrigins(domain) });
}

/** True when two site entries cover an overlapping host. */
export function domainsOverlap(first, second) {
  return first === second || first.endsWith(`.${second}`) || second.endsWith(`.${first}`);
}
