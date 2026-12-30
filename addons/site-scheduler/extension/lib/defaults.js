/*
 * First-install configuration. Seeds YouTube with an allowed window of
 * Monday-Saturday 16:00-18:00 and Shorts (/shorts) blocked at all times.
 * Existing saved configurations are never replaced by these defaults.
 */

import { CONFIG_VERSION } from "./config.js";

export const DEFAULT_YOUTUBE_ID = "youtube-default";
export const DEFAULT_YOUTUBE_WINDOW = Object.freeze({
  days: Object.freeze([1, 2, 3, 4, 5, 6]),
  start: 16 * 60,
  end: 18 * 60,
});

export function defaultConfig() {
  return {
    version: CONFIG_VERSION,
    sites: [
      {
        id: DEFAULT_YOUTUBE_ID,
        label: "YouTube",
        domain: "youtube.com",
        blockShorts: true,
        allowed: [
          {
            days: [...DEFAULT_YOUTUBE_WINDOW.days],
            start: DEFAULT_YOUTUBE_WINDOW.start,
            end: DEFAULT_YOUTUBE_WINDOW.end,
          },
        ],
      },
    ],
  };
}
