# Scheduled Site Blocker

A small Firefox extension that blocks chosen websites outside the daily time windows you set. Every fresh install starts with `youtube.com` scheduled: it is available only Monday–Saturday, 16:00–18:00 local time, and **YouTube Shorts** are blocked at all times, even during those hours. On allowed YouTube pages, Shorts shelves, tabs, guide entries and cards are removed from the interface, and Shorts pages (`/shorts/...`, channel Shorts tabs such as `/@name/shorts`, and `/feed/shorts`) are redirected to an always-blocked page. Existing saved schedules are never overwritten by updates; YouTube entries created before the Shorts option existed get Shorts blocking enabled once, while an explicit off choice is preserved.

The toolbar button opens a summary; **Manage schedules** opens the full editor where entries and windows are added, edited and removed, including the **Always block Shorts** option.

No Node, npm, bundler or runtime dependencies are used. The extension is plain browser JavaScript/HTML/CSS. Tests, packaging and signing use Python’s standard library, bash, Zip and Firefox.

## Install

Requirements:

- Firefox 140 or newer.
- Python 3.10+.
- `geckodriver` for the automated in-browser tests (optional when running `install.sh`, required for `--test`/`--integration`).
- Internet access and free Mozilla Add-ons API credentials for a persistent install.

### Persistent install (recommended)

Firefox Release only keeps add-ons that Mozilla has signed. `install.sh` uploads the built XPI to Mozilla’s **unlisted** channel, waits for the signed copy, then opens Firefox’s install prompt. The add-on is not published in the store.

One-time setup:

1. Sign in at <https://addons.mozilla.org/> and create API credentials at <https://addons.mozilla.org/developers/addon/api/key/>. AMO calls these **JWT Issuer** and **JWT Secret**.
2. Provide them in either of these ways:

   **A. A `.env` file next to `install.sh`** (recommended; it is git-ignored):

   ```dotenv
   AMO_API_KEY=user:12345:67
   AMO_API_SECRET=...
   ```

   Protect it so only your account can read it:

   ```bash
   chmod 600 .env
   ```

   **B. Exported shell variables:**

   ```bash
   export AMO_API_KEY='user:12345:67'
   export AMO_API_SECRET='...'
   ```

   Existing exported variables take precedence over `.env`. The script reads only `AMO_API_KEY`, `AMO_API_SECRET`, `WEB_EXT_API_KEY` and `WEB_EXT_API_SECRET` from the file as plain data: it does not `source` it, evaluate shell syntax, or print its contents. Values may be unquoted or wrapped in matching single/double quotes.

3. From this directory run:

   ```bash
   ./install.sh
   ```

The script runs the logic tests, builds `dist/site-scheduler-<version>.xpi`, signs it, downloads the signed copy to `dist/site-scheduler-<version>-signed.xpi`, and opens it in Firefox. Confirm with **Add** to finish. Approval is usually quick but can take a few minutes; `AMO_APPROVAL_TIMEOUT` controls how long to wait (default 900 seconds). Use `NO_OPEN=1 ./install.sh` to only download it.

For updates, increase `version` in `extension/manifest.json` and rerun `./install.sh`. AMO rejects submitting the same version twice.

The older `WEB_EXT_API_KEY` / `WEB_EXT_API_SECRET` environment names are accepted too. To point the script at another AMO instance, set `AMO_BASE_URL`.

### Temporary install without signing

```bash
./install.sh --xpi
```

This runs the tests and builds the unsigned XPI. Open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on…**, and select either the XPI or `extension/manifest.json`. Firefox removes temporary add-ons when it closes.

You can also select `extension/manifest.json` directly in `about:debugging` without building.

`SKIP_TESTS=1 ./install.sh --xpi` packages without running tests when geckodriver is not installed.

## Use

A first install already contains one entry:

- **YouTube** — allowed Mon–Sat, 16:00–18:00; Shorts always blocked.

YouTube access is granted as a required host permission in the manifest so this default works immediately without a permission popup. Access to every other site remains optional and requested only when you add it. The default is seeded only when no saved configuration exists, so edits and removals are respected on later updates and restarts.

To add another site:

1. Click the toolbar icon, then **Manage schedules**.
2. Choose **Add site** and enter a domain or paste a link, such as `reddit.com` or `https://www.reddit.com/r/…`.
3. If you entered a custom display name it is used on the block page; otherwise a name is derived from the domain.
4. Add one or more **allowed windows**. Each window has days, a **From** time and an **Until** time.
5. Optionally tick **Always block Shorts** to block `/shorts` pages on that domain even during allowed windows.

Firefox asks for access to a newly added site when you save. Access is requested per site and is needed for Firefox to redirect the site. If you decline, the entry is not saved. If an already-configured site loses access (for example, after you revoke it in Firefox's add-on manager), the manager shows **Access missing** and a **Grant access** button.

### Schedule rules

- A site is **blocked by default**; it is available only during its allowed windows.
- No allowed windows means the site is blocked at all times.
- **Always block Shorts** is independent of those windows: any URL path with a `shorts` segment (`/shorts`, `/shorts/ID`, `/@name/shorts`, `/channel/UC.../shorts`, `/feed/shorts`) redirects to an always-blocked page even while the rest of the site is allowed. The check applies to the configured domain and its subdomains, at the top-level navigation level, just like a whole-site block. Shorts rule priority is higher than the whole-site rule, so a Shorts URL opened outside allowed hours still gets the Shorts-specific message.
- Tabs that are already open on a Shorts URL are also redirected when the setting is enabled or when rules are reconciled. Because YouTube is a single-page app, the background additionally watches tab URL changes: clicking a Short on an allowed YouTube page is redirected even when YouTube only changes the URL with `history.pushState` instead of loading a new page.
- While YouTube itself is allowed, a small content script also hides Shorts surfaces in the page: Shorts shelves, Shorts guide/mini-guide entries, channel Shorts tabs, Shorts feed/tab elements and cards linking to Shorts. This goes a step beyond URL blocking so the Shorts section is not left sitting on an allowed home or channel page. It is CSS-only hiding under an attribute set from local config, and it updates immediately when the checkbox changes.
- Unticking the Shorts checkbox removes the Shorts URL rules and the hiding attribute; existing Shorts block-page tabs recover, the hidden UI reappears, and normal site rules apply again.
- A window belongs to the day on which it starts.
- If **Until** is the same as or earlier than **From**, the window ends on the next day. For example, `Mon 22:00–06:00` covers Monday night into Tuesday morning.
- `00:00` to `00:00` means the whole day. Every day at `00:00`–`00:00` means always available.
- Multiple windows on the same days are allowed; overlapping windows are fine.
- Times follow the browser’s current local time zone. Daylight-saving changes are handled by local-clock comparisons.
- Changing a schedule applies immediately, including redirecting tabs that are already open on a site that just became blocked.
- At an allowed boundary, an open tab that is still on the block page updates itself to show that the site is now available, with a link to continue.

Removing an entry stops blocking it, including its Shorts check. Its optional host access is also removed unless another entry overlaps that domain. YouTube's required host permission stays because it is declared in the manifest, so adding YouTube again does not need another prompt.

## What gets blocked

Blocking applies to **top-level navigation** to the domain and its subdomains: links, bookmarks, address-bar entries, redirects and new tabs. Embedded players or other subresources on a different website are not touched, so a YouTube embed or Shorts player embedded on another site can still load. On allowed YouTube pages, the Shorts interface is hidden as described above, and Shorts URLs with a `shorts` path segment are blocked. Embedded Shorts on other sites are outside this scope.

The extension records no history, makes no analytics or network requests, and stores schedules only in Firefox’s local extension storage. `data_collection_permissions` is declared as `none`.

This is a self-discipline tool, not a tamper-proof parental control. Anyone with access to the Firefox profile can edit the schedules or disable the extension.

## Project layout

```text
extension/
  manifest.json          MV3 manifest, local-only permissions
  background.js          DNR rules, alarms, open-tab redirects, serialized reconcile
  lib/schedule.js        pure schedule evaluation and formatting
  lib/config.js          validation, normalisation, storage and permission helpers
  lib/defaults.js        first-install YouTube schedule and Shorts default
  lib/rules.js           DNR rules (whole site + /shorts paths) and block-page URLs
  content/shorts-ui.*    hides Shorts shelves/tabs/cards on allowed YouTube pages
  pages/options.*        schedule manager and editor
  pages/popup.*          toolbar summary
  pages/blocked.*        local block page
  icons/                 generated PNG icons
tests/
  browser-tests.*        logic tests that run inside Firefox
  run_tests.py           headless Firefox + geckodriver driver for those tests
  integration_test.py    end-to-end test of manager UI, DNR, block page and tabs
scripts/
  build.py               manifest checks and deterministic XPI packaging
  sign_amo.py            direct AMO API upload, signing and download
install.sh               test/build/sign/open wrapper
```

### How blocking works

`declarativeNetRequest` dynamic rules redirect top-level (`main_frame`) requests to `pages/blocked.html`. There are two rule kinds:

- A whole-site rule (priority 1) for a configured site while it is outside its allowed windows.
- A `shorts`-segment rule (priority 2) for any configured site with **Always block Shorts** enabled. Its regex matches `/shorts`, `/shorts/...`, channel tabs like `/@name/shorts`, and `/feed/shorts`, combined with the site's `requestDomains`. It applies regardless of the clock and wins over the whole-site rule when both match, so the block page can show the Shorts-specific message.

DNR catches direct navigations, reloads, bookmarks and links that load a new page. A small `tabs.onUpdated` guard catches in-page URL changes on single-page sites such as YouTube: when a permitted tab's URL becomes a configured Shorts path, the background moves that tab to the Shorts block page. It first re-checks the tab's current URL, so a quick Back navigation is not redirected by a stale event. The tab guard needs no broad `tabs` permission.

On YouTube specifically, `content/shorts-ui.js` and `content/shorts-ui.css` hide Shorts interface elements while the matching site has the Shorts option enabled. The script only reads this extension's local `config` entry from storage and toggles `data-ssb-hide-shorts` on the page root; the stylesheet does the hiding. It does not inspect or transmit page content. Because YouTube can change its markup, the stylesheet uses a conservative set of YouTube elements plus `:has()` selectors for links into Shorts; URL blocking remains the enforcement layer if a visual selector stops matching.

Because DNR cannot evaluate a clock, `background.js` recalculates the rules whenever a schedule boundary, settings change, browser startup, install, or permission change occurs, and on a one-minute watchdog. It replaces the extension’s dynamic rules atomically, redirects matching open tabs, and sets an alarm for the next exact boundary.

Firefox uses an event page rather than a persistent background page. All listeners are registered at the top level, and every run re-reads stored settings, so the page can be suspended between events safely.

Host permissions are optional for user-added sites and requested only for the configured domains. The one exception is `*://*.youtube.com/*`, which is a required host permission so the first-install YouTube default is enforced immediately. The extension does not request the `tabs` permission; it can see URLs only for sites for which host access was granted. That is enough to move already-open blocked tabs to the block page while leaving other tabs private.

## Tests

```bash
./install.sh --test
./install.sh --integration
./install.sh --integration --boundary    # adds a wait for a real schedule boundary (~1 minute)
```

- **Logic tests** load the actual shared modules in headless Firefox via geckodriver and cover boundaries, overnight/all-day windows, next-transition calculations, domain normalisation, validation, config repair (including the legacy Shorts migration), formatting, the install defaults, Shorts path-segment detection for main/channel/feed URLs, and DNR rule construction/priority. No JavaScript runtime other than Firefox is used.
- **Integration test** installs a temporary copy of the extension in a throwaway Firefox profile. It verifies the seeded YouTube schedule and Shorts checkbox, adds another site through the real manager UI, checks that a blocked navigation never reaches the test site, verifies subdomains, allows the test site all day and confirms Shorts is still blocked. On allowed fake-YouTube pages it verifies that Shorts shelf/tab/card elements are hidden, then unticking the setting makes them visible and lets an in-page Shorts navigation through, and re-enabling/blocking works again. It covers both an in-page `history.pushState` navigation with no network request and a direct `/shorts/...` navigation, checks the Shorts-specific block-page content, verifies that changing a schedule blocks an already-open tab, and checks the popup. The test copy extends the content-script match and grants host access up front so no native permission popup needs to be clicked. The boundary test additionally waits for the alarm-driven transition and checks that an open, allowed tab is redirected.

If geckodriver is missing, `install.sh` warns and skips the logic tests for packaging/signing; use `--test` to require it. Firefox and geckodriver are the only external test tools.

## Installer notes

- **AMO signing:** `scripts/sign_amo.py` implements the JWT-authenticated upload/poll/submit/download flow directly with `urllib`, `hmac` and `zipfile`. The signed file is checked for signature files under `META-INF/` before being saved.
- **No Node:** no script downloads or executes Node packages. `web-ext` and Selenium are not required.
- **Why a confirmation click is unavoidable:** Firefox Release refuses to persistently install unsigned extensions. The script automates everything up to Mozilla’s signed installer; Firefox still requires the user to confirm **Add** once.

If a schedule does not seem to be enforced, open the manager and check for an **Access missing** badge. Firefox can revoke optional host access from the add-on manager; **Grant access** restores it.
