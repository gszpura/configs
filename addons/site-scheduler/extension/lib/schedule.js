/*
 * Pure schedule logic shared by the background page, popup, options page,
 * block page and browser tests. No WebExtension APIs are used here.
 *
 * A window is anchored to the day on which it starts:
 *   { days: [1, 2, 3, 4, 5, 6], start: 960, end: 1080 }  // Mon-Sat, 16:00-18:00
 *
 * start and end are minutes since local midnight. end may be greater than
 * 1440, meaning the window continues into the following day. A window is at
 * most 1440 minutes long. No windows means the site is always blocked.
 */

export const MINUTES_PER_DAY = 1440;
export const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DISPLAY_DAY_ORDER = [1, 2, 3, 4, 5, 6, 0];
const SEARCH_DAYS = 8;

/** Whether a site may be visited at the given local date and time. */
export function isAllowed(site, date = new Date()) {
  const windows = site && Array.isArray(site.allowed) ? site.allowed : [];
  const day = date.getDay();
  const previousDay = (day + 6) % 7;
  const minute = date.getHours() * 60 + date.getMinutes();

  for (const window of windows) {
    if (!window || !Array.isArray(window.days)) {
      continue;
    }

    // The part of the window on the day it starts.
    if (
      window.days.includes(day) &&
      minute >= window.start &&
      minute < Math.min(window.end, MINUTES_PER_DAY)
    ) {
      return true;
    }

    // The after-midnight part of a window that started yesterday.
    if (
      window.end > MINUTES_PER_DAY &&
      window.days.includes(previousDay) &&
      minute < window.end - MINUTES_PER_DAY
    ) {
      return true;
    }
  }

  return false;
}

/**
 * The next local minute at which allowed/blocked changes, or null when the
 * state never changes (always allowed or always blocked).
 *
 * A weekly schedule is periodic, so eight days covers every possible
 * transition. Stepping real time by one minute also handles DST clock jumps.
 */
export function nextTransition(site, date = new Date()) {
  const current = isAllowed(site, date);
  const start = new Date(date.getTime());
  start.setSeconds(0, 0);

  for (let minute = 1; minute <= SEARCH_DAYS * MINUTES_PER_DAY; minute += 1) {
    const candidate = new Date(start.getTime() + minute * 60_000);
    if (isAllowed(site, candidate) !== current) {
      return candidate;
    }
  }

  return null;
}

/** Current state plus the next transition, if one exists. */
export function getStatus(site, date = new Date()) {
  const allowed = isAllowed(site, date);
  const nextChangeAt = nextTransition(site, date);
  return {
    allowed,
    nextChangeAt,
    nextChangeToAllowed: nextChangeAt ? !allowed : null,
  };
}

function pad(value) {
  return String(value).padStart(2, "0");
}

function clock(minutes) {
  const normalised = ((minutes % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  return `${pad(Math.floor(normalised / 60))}:${pad(normalised % 60)}`;
}

/** Format the start-end part of one window. */
export function formatWindowTime(window) {
  const { start, end } = window;

  if (start === 0 && end === MINUTES_PER_DAY) {
    return "all day";
  }
  if (end === MINUTES_PER_DAY) {
    return `${clock(start)}–00:00 next day`;
  }
  if (end > MINUTES_PER_DAY) {
    return `${clock(start)}–${clock(end)} next day`;
  }
  return `${clock(start)}–${clock(end)}`;
}

/** Format a set of weekdays compactly, Monday first. */
export function formatDays(days) {
  const selected = new Set(
    (Array.isArray(days) ? days : []).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6),
  );

  if (selected.size === 7) {
    return "Every day";
  }
  if (selected.size === 0) {
    return "No days";
  }

  const ordered = DISPLAY_DAY_ORDER.filter((day) => selected.has(day));
  const runs = [];
  let runStart = 0;

  for (let index = 1; index <= ordered.length; index += 1) {
    const previous = DISPLAY_DAY_ORDER.indexOf(ordered[index - 1]);
    const current = index < ordered.length ? DISPLAY_DAY_ORDER.indexOf(ordered[index]) : null;

    if (current !== previous + 1) {
      const run = ordered.slice(runStart, index);
      if (run.length >= 2) {
        runs.push(`${DAY_NAMES[run[0]]}–${DAY_NAMES[run[run.length - 1]]}`);
      } else {
        runs.push(DAY_NAMES[run[0]]);
      }
      runStart = index;
    }
  }

  return runs.join(", ");
}

/** Human-readable summary used in the manager, popup and block page. */
export function describeSchedule(site) {
  const windows = site && Array.isArray(site.allowed) ? site.allowed : [];
  if (windows.length === 0) {
    return "No allowed times — always blocked";
  }

  return windows
    .map((window) => `${formatDays(window.days)}, ${formatWindowTime(window)}`)
    .join("; ");
}

function sameLocalDate(first, second) {
  return (
    first.getFullYear() === second.getFullYear() &&
    first.getMonth() === second.getMonth() &&
    first.getDate() === second.getDate()
  );
}

/** E.g. "today at 16:00", "tomorrow at 16:00" or "Monday at 16:00". */
export function formatWhen(date, reference = new Date()) {
  const tomorrow = new Date(reference.getTime());
  tomorrow.setDate(tomorrow.getDate() + 1);

  let dayPart;
  if (sameLocalDate(date, reference)) {
    dayPart = "today";
  } else if (sameLocalDate(date, tomorrow)) {
    dayPart = "tomorrow";
  } else {
    dayPart = date.toLocaleDateString(undefined, { weekday: "long" });
  }

  return `${dayPart} at ${clock(date.getHours() * 60 + date.getMinutes())}`;
}
