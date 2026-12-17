/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The add-on's settings, kept in its own local storage.

import { CalendarSourceError } from "../connection/calendar-source.js";
import { DEFAULT_BASE_URL, normaliseBaseUrl } from "../connection/owa/owa-client.js";
import { DEFAULT_CHECK_INTERVAL_MINUTES, MINIMUM_CHECK_INTERVAL_MINUTES } from "./messages.js";

const SETTINGS_KEY = "settings";

/**
 * @typedef {object} Settings
 * @property {string} baseUrl - the Outlook address.
 * @property {number} checkIntervalMinutes
 * @property {boolean} saveSanitisedResponses - the developer's fixture recorder.
 * @property {string|null} calendarId - the Thunderbird calendar in use.
 * @property {boolean} isSignedOut - true until the user first signs in, and
 *   after they sign out; no silent sign-in is tried meanwhile.
 * @property {string|null} accountAddress - whose events the calendar holds.
 * @property {number|null} cacheFormatVersion - how the calendar was filled.
 */

/** @type {Settings} */
const DEFAULT_SETTINGS = Object.freeze({
  baseUrl: DEFAULT_BASE_URL,
  checkIntervalMinutes: DEFAULT_CHECK_INTERVAL_MINUTES,
  saveSanitisedResponses: false,
  calendarId: null,
  isSignedOut: true,
  accountAddress: null,
  cacheFormatVersion: null,
});

/** @returns {Promise<Settings>} */
export async function loadSettings() {
  const stored = await browser.storage.local.get(SETTINGS_KEY);
  return { ...DEFAULT_SETTINGS, ...stored[SETTINGS_KEY] };
}

/**
 * @param {Settings} settings
 * @returns {Promise<void>}
 */
export async function saveSettings(settings) {
  await browser.storage.local.set({ [SETTINGS_KEY]: settings });
}

/**
 * Checks what the user typed in the settings page.
 *
 * @param {{baseUrl: string, checkIntervalMinutes: number, saveSanitisedResponses: boolean}} input
 * @returns {Partial<Settings>} the valid, normalised values.
 * @throws {Error} with a message for the user when a value is invalid.
 */
export function validateUserSettings(input) {
  let baseUrl;
  try {
    baseUrl = normaliseBaseUrl(input.baseUrl);
  } catch (error) {
    // An unsupported host has its own message; anything else is not a URL.
    throw new Error(
      error instanceof CalendarSourceError
        ? error.message
        : "The Outlook address is not a valid web address.",
    );
  }
  const checkIntervalMinutes = Number(input.checkIntervalMinutes);
  if (
    !Number.isInteger(checkIntervalMinutes) ||
    checkIntervalMinutes < MINIMUM_CHECK_INTERVAL_MINUTES
  ) {
    throw new Error(
      `The check interval must be a whole number of at least ${MINIMUM_CHECK_INTERVAL_MINUTES}.`,
    );
  }
  return {
    baseUrl,
    checkIntervalMinutes,
    saveSanitisedResponses: Boolean(input.saveSanitisedResponses),
  };
}
