/*
 * Pure helpers for turning site schedules into declarativeNetRequest rules
 * and block-page URLs.
 */

export const BLOCK_PAGE_PATH = "pages/blocked.html";
export const SHORTS_PATH = "/shorts";

/*
 * Top-level navigations with a /shorts path segment: /shorts, /shorts/ID,
 * channel tabs such as /@name/shorts or /channel/UC.../shorts, and feeds such
 * as /feed/shorts. Combined with the rule's requestDomains condition, this
 * covers the domain, its subdomains, and any port without catching lookalike
 * domains or paths such as /shortsomething.
 */
export const SHORTS_PATH_REGEX = "^https?://[^/]+/(?:.*/)?shorts(?:[/?#]|$)";

/** Whether a URL pathname contains a /shorts path segment. */
export function isShortsPath(pathname) {
  const path = typeof pathname === "string" ? pathname : "";
  return path.split("/").includes("shorts");
}

/** A hostname is covered by a site when it is the site or one of its subdomains. */
export function hostMatchesDomain(hostname, domain) {
  const host = String(hostname).toLowerCase().replace(/\.$/, "");
  return host === domain || host.endsWith(`.${domain}`);
}

export function blockedPagePath(domain, alwaysBlockedPath = null) {
  let path = `/${BLOCK_PAGE_PATH}?site=${encodeURIComponent(domain)}`;
  if (alwaysBlockedPath) {
    path += `&path=${encodeURIComponent(alwaysBlockedPath)}`;
  }
  return path;
}

function siteRedirectRule(id, domain, alwaysBlockedPath = null) {
  return {
    id,
    priority: alwaysBlockedPath ? 2 : 1,
    action: {
      type: "redirect",
      redirect: {
        extensionPath: blockedPagePath(domain, alwaysBlockedPath),
      },
    },
    condition: {
      requestDomains: [domain],
      ...(alwaysBlockedPath ? { regexFilter: SHORTS_PATH_REGEX } : {}),
      resourceTypes: ["main_frame"],
    },
  };
}

/**
 * Build the complete dynamic ruleset.
 *
 * Each entry describes one configured site:
 *   { domain, blockSite, blockShorts }
 *
 * - blockSite adds a rule covering the whole domain while it is outside its
 *   allowed windows.
 * - blockShorts adds a higher-priority rule for /shorts paths regardless of
 *   whether the whole site is blocked or allowed.
 *
 * Only top-level page navigations are matched; embedded frames and
 * subresources are deliberately untouched. IDs are unique within the call
 * because the background replaces the extension's whole dynamic ruleset.
 */
export function buildRules(sites) {
  const entries = (sites || []).filter((site) => site && typeof site.domain === "string");
  const rules = [];
  let nextId = 1;

  for (const site of entries) {
    if (site.blockSite) {
      rules.push(siteRedirectRule(nextId, site.domain));
      nextId += 1;
    }
  }
  for (const site of entries) {
    if (site.blockShorts) {
      rules.push(siteRedirectRule(nextId, site.domain, SHORTS_PATH));
      nextId += 1;
    }
  }

  return rules;
}

/**
 * URL used when the background moves an already-open tab to the block page.
 * Passing the original URL (for a whole-site block) lets the block page offer
 * to resume exactly where the user left off once the site is available.
 * Shorts redirects pass the blocked path instead and never offer to resume.
 */
export function blockedTabUrl(pageBaseUrl, domain, originalUrl, alwaysBlockedPath = null) {
  const base = pageBaseUrl.endsWith("/") ? pageBaseUrl : `${pageBaseUrl}/`;
  const target = new URL(`/${BLOCK_PAGE_PATH}`, base);
  target.searchParams.set("site", domain);
  if (alwaysBlockedPath) {
    target.searchParams.set("path", alwaysBlockedPath);
  }
  if (!alwaysBlockedPath && typeof originalUrl === "string" && originalUrl.length > 0) {
    target.searchParams.set("return", originalUrl);
  }
  return target.href;
}
