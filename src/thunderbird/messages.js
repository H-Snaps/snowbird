/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The messages the settings page and the background script exchange.

export const Command = Object.freeze({
  GET_STATUS: "getStatus",
  SIGN_IN: "signIn",
  SIGN_OUT: "signOut",
  SYNC_NOW: "syncNow",
  REBUILD_CALENDAR: "rebuildCalendar",
  SAVE_SETTINGS: "saveSettings",
});

export const STATUS_CHANGED_EVENT = "statusChanged";

export const SignInState = Object.freeze({
  SIGNED_OUT: "signedOut",
  SIGNING_IN: "signingIn",
  SIGNED_IN: "signedIn",
  SIGN_IN_REQUIRED: "signInRequired",
});

export const MINIMUM_CHECK_INTERVAL_MINUTES = 1;
export const DEFAULT_CHECK_INTERVAL_MINUTES = 1;
