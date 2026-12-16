/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The settings page. It shows what the background script reports and sends
// it the user's commands.

import {
  Command,
  MINIMUM_CHECK_INTERVAL_MINUTES,
  STATUS_CHANGED_EVENT,
  SignInState,
} from "../messages.js";

const NOT_AVAILABLE_TEXT = "Not yet known";
const NEVER_TEXT = "Never";
const NO_ERROR_SYMBOL = "✓";
const NO_ERROR_TEXT = "None";
const ERROR_SYMBOL = "⚠";
const UNKNOWN_TITLE_TEXT = "(title not known)";
const MESSAGE_PREFIX_PROBLEM = "⚠ Problem: ";
const MESSAGE_PREFIX_DONE = "✓ ";
const RELOAD_HINT = "Reload this page in a moment.";

// Each state has its own symbol and its own wording.
const SIGN_IN_STATE_DISPLAY = {
  [SignInState.SIGNED_OUT]: { symbol: "○", text: "Not signed in" },
  [SignInState.SIGNING_IN]: { symbol: "…", text: "Signing in. Finish in the sign-in window." },
  [SignInState.SIGNED_IN]: { symbol: "✓", text: "Signed in" },
  [SignInState.SIGN_IN_REQUIRED]: {
    symbol: "⚠",
    text: "Sign-in needed. Cached events stay visible; choose Sign in to resume updates.",
  },
};

const element = (elementId) => document.getElementById(elementId);

// The form is filled from the status once, so later updates don't overwrite typing.
let isFormFilled = false;

function formatTime(isoTime) {
  return isoTime ? new Date(isoTime).toLocaleString() : NEVER_TEXT;
}

function showMessage(text) {
  element("message").textContent = text;
  element("message").hidden = !text;
}

function showSkippedEvents(skippedEventTitles) {
  const hasSkippedEvents = skippedEventTitles.length > 0;
  element("skipped-events-symbol").textContent = hasSkippedEvents ? ERROR_SYMBOL : NO_ERROR_SYMBOL;
  element("skipped-events-text").textContent = hasSkippedEvents
    ? String(skippedEventTitles.length)
    : NO_ERROR_TEXT;
  element("skipped-event-titles").replaceChildren(
    ...skippedEventTitles.map((title) => {
      const listItem = document.createElement("li");
      listItem.textContent = title ?? UNKNOWN_TITLE_TEXT;
      return listItem;
    }),
  );
}

function showStatus(status) {
  const signInDisplay = SIGN_IN_STATE_DISPLAY[status.signInState];
  element("sign-in-state-symbol").textContent = signInDisplay.symbol;
  element("sign-in-state-text").textContent = signInDisplay.text;
  element("account-address").textContent = status.accountAddress ?? NOT_AVAILABLE_TEXT;

  const isSigningIn = status.signInState === SignInState.SIGNING_IN;
  const isSignedOut = status.signInState === SignInState.SIGNED_OUT;
  element("sign-in").disabled = isSigningIn || status.signInState === SignInState.SIGNED_IN;
  element("sign-out").disabled = isSigningIn || isSignedOut;
  element("sync-now").disabled = isSignedOut || status.isWorking;
  element("rebuild-calendar").disabled = isSignedOut || status.isWorking;

  element("activity").textContent = status.isWorking ? "… Working" : "Idle";
  element("last-successful-sync").textContent = formatTime(status.lastSuccessfulSyncTime);
  element("last-error-symbol").textContent = status.lastError ? ERROR_SYMBOL : NO_ERROR_SYMBOL;
  element("last-error-text").textContent = status.lastError
    ? `${status.lastError.message} (${status.lastError.type}, ${formatTime(status.lastError.time)})`
    : NO_ERROR_TEXT;
  element("cached-event-count").textContent = status.cachedEventCount ?? NOT_AVAILABLE_TEXT;
  showSkippedEvents(status.skippedEventTitles);

  if (!isFormFilled) {
    element("base-url").value = status.baseUrl;
    element("check-interval").value = status.checkIntervalMinutes;
    element("save-sanitised-responses").checked = status.saveSanitisedResponses;
    isFormFilled = true;
  }
}

/**
 * Sends a command to the background script and shows the outcome.
 *
 * @param {string} command - a Command value.
 * @param {object} [details] - more fields for the message.
 * @param {string} [doneText] - shown when the command succeeds.
 * @returns {Promise<boolean>} whether the command succeeded.
 */
async function send(command, details = {}, doneText = "") {
  showMessage("");
  let reply;
  try {
    reply = await browser.runtime.sendMessage({ command, ...details });
  } catch (error) {
    // The background script may not have started yet.
    showMessage(`${MESSAGE_PREFIX_PROBLEM}${error.message} ${RELOAD_HINT}`);
    return false;
  }
  showStatus(reply.status);
  if (reply.errorMessage) {
    showMessage(`${MESSAGE_PREFIX_PROBLEM}${reply.errorMessage}`);
    return false;
  }
  if (doneText) {
    showMessage(`${MESSAGE_PREFIX_DONE}${doneText}`);
  }
  return true;
}

async function saveOptions(submitEvent) {
  submitEvent.preventDefault();
  const userSettings = {
    baseUrl: element("base-url").value,
    checkIntervalMinutes: Number(element("check-interval").value),
    saveSanitisedResponses: element("save-sanitised-responses").checked,
  };
  const isSaved = await send(Command.SAVE_SETTINGS, { settings: userSettings }, "Options saved.");
  if (isSaved) {
    // Shows the saved, normalised values. After a refusal the typing stays.
    isFormFilled = false;
    await send(Command.GET_STATUS, {}, "Options saved.");
  }
}

element("check-interval").min = MINIMUM_CHECK_INTERVAL_MINUTES;
element("sign-in").addEventListener("click", () => send(Command.SIGN_IN));
element("sign-out").addEventListener("click", () => send(Command.SIGN_OUT, {}, "Signed out."));
element("sync-now").addEventListener("click", () => send(Command.SYNC_NOW, {}, "Sync finished."));
element("rebuild-calendar").addEventListener("click", () =>
  send(Command.REBUILD_CALENDAR, {}, "Calendar rebuilt."),
);
element("settings-form").addEventListener("submit", saveOptions);

browser.runtime.onMessage.addListener((message) => {
  if (message.event === STATUS_CHANGED_EVENT) {
    showStatus(message.status);
  }
});

send(Command.GET_STATUS);
