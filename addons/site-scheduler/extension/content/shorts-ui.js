/*
 * Hides Shorts entry points (shelves, tabs, guide entries and cards) on
 * YouTube pages while the matching site has "Always block Shorts" enabled.
 * This removes the visual surfaces on pages that are otherwise allowed;
 * actually opening a Short is blocked by DNR and the tab-URL guard in
 * background.js.
 *
 * Only the local extension configuration is read. Nothing from the page is
 * collected or sent anywhere.
 */

(() => {
  const ROOT_ATTRIBUTE = "data-ssb-hide-shorts";
  const STORAGE_KEY = "config";
  const HOST = location.hostname.toLowerCase().replace(/\.$/, "");

  function hostMatchesDomain(host, domain) {
    return host === domain || host.endsWith(`.${domain}`);
  }

  function setHidden(hidden) {
    const root = document.documentElement;
    if (!root) {
      return;
    }
    if (hidden) {
      root.setAttribute(ROOT_ATTRIBUTE, "true");
    } else {
      root.removeAttribute(ROOT_ATTRIBUTE);
    }
  }

  async function sync() {
    try {
      const stored = await browser.storage.local.get(STORAGE_KEY);
      const config = stored[STORAGE_KEY];
      const sites = config && Array.isArray(config.sites) ? config.sites : [];
      const hidden = sites.some(
        (site) =>
          site &&
          site.blockShorts === true &&
          typeof site.domain === "string" &&
          hostMatchesDomain(HOST, site.domain),
      );
      setHidden(hidden);
    } catch (error) {
      console.warn("Scheduled Site Blocker: could not update Shorts visibility", error);
    }
  }

  browser.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "local" && Object.prototype.hasOwnProperty.call(changes, STORAGE_KEY)) {
      sync();
    }
  });

  if (document.documentElement) {
    sync();
  } else {
    document.addEventListener("DOMContentLoaded", sync, { once: true });
  }
})();
