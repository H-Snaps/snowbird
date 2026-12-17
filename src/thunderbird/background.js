/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Wires the connection and the sync engine to Thunderbird: it schedules the
// checks, reacts to sign-in problems and answers the settings page.

import { SignInRequiredError, isSameAddress } from "../connection/calendar-source.js";
import { MILLISECONDS_PER_MINUTE, systemClock } from "../connection/clock.js";
import { OwaCalendarSource } from "../connection/owa/owa-calendar-source.js";
import { ERROR_TYPE_CONNECTION } from "../connection/owa/owa-client.js";
import { MAIN_CALENDAR_ID } from "../connection/owa/owa-requests.js";
import { SyncEngine, SyncStatus, skippedEventsOf } from "../sync/sync-engine.js";
import {
  TimeLimitError,
  createTimeLimitedFetch,
  rejectWhenAborted,
  startTimeLimit,
} from "../sync/time-limits.js";
import { ThunderbirdCalendarCache, forgetCalendar } from "./calendar-cache.js";
import { FixtureRecorder } from "./fixture-recorder.js";
import { Command, STATUS_CHANGED_EVENT, SignInState } from "./messages.js";
import { loadSettings, saveSettings, validateUserSettings } from "./settings-store.js";
import { ThunderbirdSignInHost } from "./sign-in-host.js";

// Longer than a whole sync, so it only ends work that has truly stalled.
const OPERATION_TIME_LIMIT_MS = 10 * MILLISECONDS_PER_MINUTE;
const LOG_PREFIX = "Snowbird:";
const ADD_ON_NAME = "Snowbird";
const FALLBACK_CALENDAR_NAME = "Microsoft 365";
const SIGN_IN_NOTIFICATION_ID = "snowbird-sign-in-required";
const SIGN_IN_NOTIFICATION_MESSAGE =
  "Your Microsoft 365 calendar needs you to sign in again. Click this message to sign in.";
const INSTALL_REASON = "install";
const OFFLINE_ERROR_TYPE = "Offline";
const OFFLINE_ERROR_MESSAGE = "Thunderbird is offline. Cached events stay visible.";
const SYNC_STILL_RUNNING_ERROR_TYPE = "SyncStillRunning";
const SYNC_STILL_RUNNING_ERROR_MESSAGE = "The previous sync has not finished.";
const OPERATION_TIME_LIMIT_ERROR_TYPE = "OperationTimeLimit";
const SIGNED_OUT_ERROR_MESSAGE = "Sign in first.";
// Raised whenever an update changes which events are stored, so that a
// calendar filled by an earlier version is emptied once and filled afresh.
// Version 2: a series' changed occurrences are no longer stored as events.
const CACHE_FORMAT_VERSION = 2;

// Logs stay in the local console and never contain tokens.
const log = {
  info: (message) => console.info(LOG_PREFIX, message),
  warn: (message) => console.warn(LOG_PREFIX, message),
};

class SnowbirdController {
  #settings;
  #signInHost = new ThunderbirdSignInHost(log);
  #fixtureRecorder = new FixtureRecorder(log);
  #source = null;
  #cache = null;
  #engine = null;
  #signInState = SignInState.SIGNED_OUT;
  #hasCheckedConnection = false;
  #hasNotifiedSignInRequired = false;
  #checkTimer = null;
  // Syncs and other calendar work run one after another, never together.
  #lastOperation = Promise.resolve();
  #waitingOperationCount = 0;
  #engineState = null;
  #cachedEventCount = null;
  // A failure before the engine could run, which the engine's state can't record.
  #connectionError = null;
  #startup = null;

  /** @returns {Promise<void>} settles once the settings are loaded. */
  start() {
    this.#startup ??= this.#loadAndStart();
    return this.#startup;
  }

  async #loadAndStart() {
    this.#settings = await loadSettings();
    this.#signInState = this.#settings.isSignedOut ? SignInState.SIGNED_OUT : SignInState.SIGNED_IN;
    this.#createSource();
    this.#scheduleChecks();
    this.#checkNow();
  }

  /**
   * @param {{command: string, settings?: object}} message - from the settings page.
   * @returns {Promise<{status: object, errorMessage?: string}>}
   */
  async handleCommand(message) {
    await this.start();
    try {
      await this.#runCommand(message);
      return { status: this.#status() };
    } catch (error) {
      return { status: this.#status(), errorMessage: error.message };
    }
  }

  async signInInteractively() {
    this.#setSignInState(SignInState.SIGNING_IN);
    try {
      await this.#source.signIn({ interactive: true });
    } catch (error) {
      this.#setSignInState(
        this.#settings.isSignedOut ? SignInState.SIGNED_OUT : SignInState.SIGN_IN_REQUIRED,
      );
      throw error;
    }
    await this.#updateSettings({ isSignedOut: false });
    this.#noteSignedIn();
    this.#checkNow();
  }

  async #runCommand({ command, settings }) {
    switch (command) {
      case Command.GET_STATUS:
        return;
      case Command.SIGN_IN:
        await this.signInInteractively();
        return;
      case Command.SIGN_OUT:
        await this.#runExclusively(() => this.#signOut());
        return;
      case Command.SYNC_NOW:
        await this.#runExclusively(() => this.#sync());
        return;
      case Command.REBUILD_CALENDAR:
        await this.#runExclusively(() => this.#rebuildCalendar());
        return;
      case Command.SAVE_SETTINGS:
        await this.#saveUserSettings(settings);
        return;
      default:
        throw new Error(`Unknown command "${command}"`);
    }
  }

  #createSource() {
    this.#source = new OwaCalendarSource({
      fetch: createTimeLimitedFetch((url, options) => fetch(url, options), systemClock),
      clock: systemClock,
      signInHost: this.#signInHost,
      baseUrl: this.#settings.baseUrl,
      log,
      onResponse: (action, response) => {
        if (this.#settings.saveSanitisedResponses) {
          this.#fixtureRecorder.save(action, response);
        }
      },
    });
    this.#engine = null;
    this.#hasCheckedConnection = false;
  }

  #scheduleChecks() {
    clearInterval(this.#checkTimer);
    this.#checkTimer = setInterval(
      () => this.#checkNow(),
      this.#settings.checkIntervalMinutes * MILLISECONDS_PER_MINUTE,
    );
  }

  /** Starts a sync unless calendar work is already running or waiting. */
  #checkNow() {
    if (this.#waitingOperationCount === 0) {
      // Failures are logged by #runExclusively and shown in the settings page.
      this.#runExclusively(() => this.#sync()).catch(() => {});
    }
  }

  /** Runs calendar work after any already waiting, within a time limit. */
  #runExclusively(operation) {
    this.#waitingOperationCount += 1;
    this.#publishStatus();
    const runWithinTimeLimit = async () => {
      const timeLimit = startTimeLimit(
        systemClock,
        OPERATION_TIME_LIMIT_MS,
        new TimeLimitError(OPERATION_TIME_LIMIT_ERROR_TYPE, "The calendar work took too long"),
      );
      try {
        return await rejectWhenAborted(operation(), timeLimit.signal);
      } finally {
        timeLimit.stop();
      }
    };
    const result = this.#lastOperation.then(runWithinTimeLimit).finally(() => {
      this.#waitingOperationCount -= 1;
      this.#publishStatus();
    });
    this.#lastOperation = result.catch((error) => log.warn(error.message));
    return result;
  }

  async #sync() {
    if (this.#settings.isSignedOut) {
      return;
    }
    // Without a network a sign-in attempt would only fail and alarm the user.
    if (!navigator.onLine) {
      this.#noteConnectionError(OFFLINE_ERROR_TYPE, OFFLINE_ERROR_MESSAGE);
      return;
    }
    let hasEngineRun = false;
    try {
      await this.#prepareEngine();
      const result = await this.#engine.sync();
      if (result.status === SyncStatus.SKIPPED) {
        // Nothing was learnt about the sign-in, so its state is left alone.
        this.#noteConnectionError(SYNC_STILL_RUNNING_ERROR_TYPE, SYNC_STILL_RUNNING_ERROR_MESSAGE);
        return;
      }
      hasEngineRun = true;
      this.#connectionError = null;
      if (result.error) {
        throw result.error;
      }
      this.#noteSignedIn();
    } catch (error) {
      if (error instanceof SignInRequiredError) {
        this.#noteSignInRequired();
      } else if (!hasEngineRun) {
        // The engine records its own failures; this one happened before it ran.
        this.#noteConnectionError(error.type ?? ERROR_TYPE_CONNECTION, error.message);
      }
      throw error;
    } finally {
      await this.#refreshSyncDetails();
    }
  }

  /**
   * Makes sure the Thunderbird calendar exists. A calendar the user deleted
   * is replaced by a new, empty one, which then gets a full sync.
   */
  async #prepareEngine() {
    if (!this.#hasCheckedConnection) {
      // Signs in if needed, so the account is known when naming the calendar.
      await this.#source.listCalendars();
      this.#hasCheckedConnection = true;
    }
    const accountAddress = this.#source.getAccount()?.address ?? null;
    const storedAccountAddress = this.#settings.accountAddress;
    const hasAccountChanged =
      accountAddress !== null &&
      storedAccountAddress !== null &&
      !isSameAddress(accountAddress, storedAccountAddress);
    // Another account gets a calendar of its own and a full sync, so its
    // events never mix with the earlier account's. The earlier calendar is
    // left for the user to delete.
    const calendarIdToReuse = hasAccountChanged ? null : this.#settings.calendarId;
    const { calendarId, wasCreated } = await browser.snowbirdCalendar.ensureCalendar({
      calendarId: calendarIdToReuse ?? undefined,
      name: accountAddress ?? FALLBACK_CALENDAR_NAME,
    });
    if (calendarId !== this.#settings.calendarId) {
      if (this.#settings.calendarId !== null) {
        await forgetCalendar(this.#settings.calendarId);
      }
      await this.#updateSettings({ calendarId });
      this.#engine = null;
    }
    if (accountAddress !== null && accountAddress !== storedAccountAddress) {
      await this.#updateSettings({ accountAddress });
    }
    if (wasCreated) {
      await this.#updateSettings({ cacheFormatVersion: CACHE_FORMAT_VERSION });
    }
    if (this.#engine === null) {
      this.#cache = new ThunderbirdCalendarCache({
        calendarId,
        getUserAddress: () => this.#source.getAccount()?.address ?? null,
        log,
      });
      this.#engine = new SyncEngine({
        source: this.#source,
        cache: this.#cache,
        calendarId: MAIN_CALENDAR_ID,
        clock: systemClock,
        log,
      });
    }
    if (this.#settings.cacheFormatVersion !== CACHE_FORMAT_VERSION) {
      log.info("Refilling the calendar after an update");
      await this.#clearCalendar();
    }
  }

  /** Nothing is removed until the server has answered a signed-in call. */
  async #rebuildCalendar() {
    if (this.#settings.isSignedOut) {
      throw new Error(SIGNED_OUT_ERROR_MESSAGE);
    }
    if (!navigator.onLine) {
      throw new Error(OFFLINE_ERROR_MESSAGE);
    }
    await this.#prepareEngine();
    await this.#clearCalendar();
    await this.#sync();
  }

  /** Empties the calendar, but only once events are known to be fetchable. */
  async #clearCalendar() {
    // Reading the first page proves that.
    await this.#source.listChanges(MAIN_CALENDAR_ID, null);
    await this.#cache.clear();
    await this.#updateSettings({ cacheFormatVersion: CACHE_FORMAT_VERSION });
  }

  async #signOut() {
    await this.#source.signOut();
    await this.#updateSettings({ isSignedOut: true });
    this.#hasCheckedConnection = false;
    this.#hasNotifiedSignInRequired = false;
    await browser.notifications.clear(SIGN_IN_NOTIFICATION_ID);
    this.#setSignInState(SignInState.SIGNED_OUT);
  }

  async #saveUserSettings(userInput) {
    const validSettings = validateUserSettings(userInput);
    const hasBaseUrlChanged = validSettings.baseUrl !== this.#settings.baseUrl;
    await this.#updateSettings(validSettings);
    if (hasBaseUrlChanged) {
      this.#createSource();
    }
    this.#scheduleChecks();
  }

  async #updateSettings(changes) {
    this.#settings = { ...this.#settings, ...changes };
    await saveSettings(this.#settings);
  }

  #noteSignedIn() {
    this.#hasNotifiedSignInRequired = false;
    browser.notifications.clear(SIGN_IN_NOTIFICATION_ID);
    this.#setSignInState(SignInState.SIGNED_IN);
  }

  /** Tells the user once; the settings page shows the state until it is fixed. */
  #noteSignInRequired() {
    this.#setSignInState(SignInState.SIGN_IN_REQUIRED);
    if (this.#hasNotifiedSignInRequired) {
      return;
    }
    this.#hasNotifiedSignInRequired = true;
    browser.notifications.create(SIGN_IN_NOTIFICATION_ID, {
      type: "basic",
      title: ADD_ON_NAME,
      message: SIGN_IN_NOTIFICATION_MESSAGE,
    });
  }

  #noteConnectionError(type, message) {
    this.#connectionError = { type, message, time: new Date().toISOString() };
    this.#publishStatus();
  }

  async #refreshSyncDetails() {
    if (this.#cache === null) {
      return;
    }
    try {
      this.#engineState = await this.#cache.getState();
      this.#cachedEventCount = (await this.#cache.getAll()).length;
    } catch (error) {
      log.warn(`Could not read the calendar: ${error.message}`);
    }
  }

  #setSignInState(signInState) {
    this.#signInState = signInState;
    this.#publishStatus();
  }

  #status() {
    return {
      signInState: this.#signInState,
      accountAddress: this.#source?.getAccount()?.address ?? null,
      baseUrl: this.#settings.baseUrl,
      checkIntervalMinutes: this.#settings.checkIntervalMinutes,
      saveSanitisedResponses: this.#settings.saveSanitisedResponses,
      isWorking: this.#waitingOperationCount > 0,
      lastSuccessfulSyncTime: this.#engineState?.lastSuccessfulSyncTime ?? null,
      lastError: this.#connectionError ?? this.#engineState?.lastError ?? null,
      cachedEventCount: this.#cachedEventCount,
      skippedEventTitles: skippedEventsOf(this.#engineState).map(
        (skippedEvent) => skippedEvent.title,
      ),
    };
  }

  #publishStatus() {
    // Nobody is listening unless the settings page is open.
    browser.runtime
      .sendMessage({ event: STATUS_CHANGED_EVENT, status: this.#status() })
      .catch(() => {});
  }
}

const controller = new SnowbirdController();

browser.runtime.onMessage.addListener((message) =>
  message.command ? controller.handleCommand(message) : undefined,
);

browser.notifications.onClicked.addListener((notificationId) => {
  if (notificationId === SIGN_IN_NOTIFICATION_ID) {
    controller.signInInteractively().catch((error) => log.warn(error.message));
  }
});

browser.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === INSTALL_REASON) {
    browser.runtime.openOptionsPage();
  }
});

controller.start().catch((error) => log.warn(`Could not start: ${error.message}`));
