/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The OWA implementation of CalendarSource. It only reads: FindItem, GetItem
// and GetFolder.

import {
  CalendarSourceError,
  SessionExpiredError,
  SignInRequiredError,
  ThrottledError,
} from "../calendar-source.js";
import { sleep } from "../clock.js";
import { ConcurrencyLimiter } from "../concurrency-limiter.js";
import { accountFromAccessToken, extractCandidateToken, tokenUrlPatterns } from "./access-token.js";
import {
  OwaClient,
  normaliseBaseUrl,
  responseMessagesOf,
  signInPageUrl,
  singleResultOf,
  throwIfErrorMessage,
} from "./owa-client.js";
import { convertOwaItem } from "./owa-event-converter.js";
import {
  MAIN_CALENDAR_ID,
  OwaAction,
  SortOrder,
  buildFindItemBody,
  buildGetFolderBody,
  buildGetItemBody,
} from "./owa-requests.js";

const MILLISECONDS_PER_SECOND = 1000;
const MILLISECONDS_PER_MINUTE = 60 * MILLISECONDS_PER_SECOND;

export const OwaLimits = Object.freeze({
  INITIAL_CONCURRENCY: 5,
  GET_ITEM_BATCH_SIZE: 50,
  FIRST_SYNC_PAGE_SIZE: 250,
  // Each first-sync page starts this many items early, to catch items that
  // slid backwards because earlier ones were modified or deleted meanwhile.
  FIRST_SYNC_PAGE_OVERLAP: 20,
  INCREMENTAL_FIRST_PAGE_SIZE: 5,
  INCREMENTAL_PAGE_SIZE: 50,
  ID_LISTING_PAGE_SIZE: 1000,
  THROTTLE_RETRY_COUNT: 4,
  THROTTLE_FIRST_BACK_OFF_MS: 2 * MILLISECONDS_PER_SECOND,
  THROTTLE_BACK_OFF_MULTIPLIER: 2,
  INTERACTIVE_SIGN_IN_TIME_LIMIT_MS: 10 * MILLISECONDS_PER_MINUTE,
  SILENT_SIGN_IN_TIME_LIMIT_MS: 45 * MILLISECONDS_PER_SECOND,
  SILENT_SIGN_IN_RETRY_INTERVAL_MS: 5 * MILLISECONDS_PER_MINUTE,
});

const SYNC_STATE_VERSION = 1;
const SyncPhase = Object.freeze({ FIRST_SYNC: "firstSync", INCREMENTAL: "incremental" });
const ERROR_TYPE_ITEM_NOT_FOUND = "ErrorItemNotFound";
const DEFAULT_CALENDAR_NAME = "Calendar";

function newFirstSyncState() {
  return {
    version: SYNC_STATE_VERSION,
    phase: SyncPhase.FIRST_SYNC,
    offset: 0,
    lastSeenModified: null,
  };
}

function newIncrementalState(highWaterMark) {
  return { version: SYNC_STATE_VERSION, phase: SyncPhase.INCREMENTAL, highWaterMark, scan: null };
}

/** An unreadable or outdated state starts a first sync again. */
function parseSyncState(syncStateText) {
  if (syncStateText === null) {
    return newFirstSyncState();
  }
  try {
    const syncState = JSON.parse(syncStateText);
    return syncState.version === SYNC_STATE_VERSION ? syncState : newFirstSyncState();
  } catch {
    return newFirstSyncState();
  }
}

function isOlder(firstTimeText, secondTimeText) {
  return Date.parse(firstTimeText) < Date.parse(secondTimeText);
}

function laterOf(firstTimeText, secondTimeText) {
  if (!firstTimeText || !secondTimeText) {
    return firstTimeText ?? secondTimeText ?? null;
  }
  return isOlder(firstTimeText, secondTimeText) ? secondTimeText : firstTimeText;
}

function splitIntoBatches(values, batchSize) {
  const batches = [];
  for (let startIndex = 0; startIndex < values.length; startIndex += batchSize) {
    batches.push(values.slice(startIndex, startIndex + batchSize));
  }
  return batches;
}

/** @implements {import("../calendar-source.js").CalendarSource} */
export class OwaCalendarSource {
  capabilities = Object.freeze({ reportsDeletions: false, canWrite: false });

  #client;
  #clock;
  #signInHost;
  #log;
  #baseUrl;
  #limiter = new ConcurrencyLimiter(OwaLimits.INITIAL_CONCURRENCY);
  #accessToken = null;
  #account = null;
  #signInInProgress = null;
  #lastSilentSignInFailureTime = null;

  /**
   * @param {object} dependencies
   * @param {typeof fetch} dependencies.fetch
   * @param {import("../clock.js").Clock} dependencies.clock
   * @param {import("../calendar-source.js").SignInHost} dependencies.signInHost
   * @param {string} [dependencies.baseUrl] - the base URL setting.
   * @param {{info: Function, warn: Function}} [dependencies.log]
   * @param {(action: string, response: object) => void} [dependencies.onResponse]
   */
  constructor({ fetch, clock, signInHost, baseUrl, log = console, onResponse }) {
    this.#baseUrl = normaliseBaseUrl(baseUrl);
    this.#client = new OwaClient({ fetch, baseUrl: this.#baseUrl, onResponse });
    this.#clock = clock;
    this.#signInHost = signInHost;
    this.#log = log;
  }

  async signIn({ interactive }) {
    // Only one sign-in runs at a time; later callers wait for it.
    while (this.#signInInProgress) {
      try {
        await this.#signInInProgress;
        return;
      } catch (error) {
        // An interactive caller goes on to try for itself after a failed one.
        if (!interactive) {
          throw error;
        }
      }
    }
    if (!interactive && this.#isSilentSignInOnHold()) {
      throw new SignInRequiredError("Waiting before the next silent sign-in attempt");
    }
    this.#signInInProgress = this.#performSignIn(interactive).finally(() => {
      this.#signInInProgress = null;
    });
    await this.#signInInProgress;
  }

  async signOut() {
    this.#accessToken = null;
    this.#account = null;
    this.#lastSilentSignInFailureTime = null;
    await this.#signInHost.clearSession();
  }

  getAccount() {
    return this.#account;
  }

  async listCalendars({ signal } = {}) {
    const result = await this.#call(
      OwaAction.GET_FOLDER,
      buildGetFolderBody(MAIN_CALENDAR_ID),
      signal,
      singleResultOf,
    );
    const [mainFolder] = result.Folders ?? [];
    return [
      {
        id: MAIN_CALENDAR_ID,
        name: mainFolder?.DisplayName ?? DEFAULT_CALENDAR_NAME,
        isMain: true,
      },
    ];
  }

  async listChanges(calendarId, syncStateText, { signal } = {}) {
    const syncState = parseSyncState(syncStateText);
    const page =
      syncState.phase === SyncPhase.FIRST_SYNC
        ? await this.#readFirstSyncPage(calendarId, syncState, signal)
        : await this.#readIncrementalPage(calendarId, syncState, signal);
    return {
      changedEvents: await this.#fetchEvents(page.changedItemIds, signal),
      deletedEventIds: null,
      nextSyncState: JSON.stringify(page.nextSyncState),
      isComplete: page.isComplete,
    };
  }

  async listAllEventIds(calendarId, { signal } = {}) {
    const eventIds = new Set();
    let offset = 0;
    let totalReported = 0;
    let hasMorePages = true;
    while (hasMorePages) {
      const page = await this.#findItems(
        {
          calendarId,
          offset,
          pageSize: OwaLimits.ID_LISTING_PAGE_SIZE,
          sortOrder: SortOrder.ASCENDING,
        },
        signal,
      );
      page.items.forEach((item) => eventIds.add(item.id));
      totalReported = page.totalReported;
      offset = page.nextOffset;
      hasMorePages = !page.isLastPage;
    }
    return { eventIds: [...eventIds], totalReported };
  }

  /**
   * The first sync reads everything, oldest change first. Its progress is in
   * the sync state, so an interrupted sync carries on where it stopped.
   */
  async #readFirstSyncPage(calendarId, syncState, signal) {
    const requestOffset = Math.max(0, syncState.offset - OwaLimits.FIRST_SYNC_PAGE_OVERLAP);
    const overlapCount = syncState.offset - requestOffset;
    const page = await this.#findItems(
      {
        calendarId,
        offset: requestOffset,
        pageSize: OwaLimits.FIRST_SYNC_PAGE_SIZE + overlapCount,
        sortOrder: SortOrder.ASCENDING,
      },
      signal,
    );
    // Overlap items older than the last one read were fetched by an earlier page.
    const unreadItems = page.items.filter((item, itemIndex) => {
      const isInOverlap = itemIndex < overlapCount;
      const wasAlreadyRead =
        isInOverlap &&
        syncState.lastSeenModified !== null &&
        isOlder(item.lastModified, syncState.lastSeenModified);
      return !wasAlreadyRead;
    });
    const lastSeenModified = page.items.at(-1)?.lastModified ?? syncState.lastSeenModified;
    return {
      changedItemIds: unreadItems.map((item) => item.id),
      isComplete: page.isLastPage,
      nextSyncState: page.isLastPage
        ? newIncrementalState(lastSeenModified)
        : { ...syncState, offset: page.nextOffset, lastSeenModified },
    };
  }

  /**
   * The listing can't be filtered by date, so later syncs read newest change
   * first and stop at the first item older than the saved high-water mark.
   */
  async #readIncrementalPage(calendarId, syncState, signal) {
    const offset = syncState.scan?.offset ?? 0;
    const page = await this.#findItems(
      {
        calendarId,
        offset,
        pageSize:
          offset === 0 ? OwaLimits.INCREMENTAL_FIRST_PAGE_SIZE : OwaLimits.INCREMENTAL_PAGE_SIZE,
        sortOrder: SortOrder.DESCENDING,
      },
      signal,
    );
    const { highWaterMark } = syncState;
    const isBeforeMark = (item) =>
      highWaterMark !== null && isOlder(item.lastModified, highWaterMark);
    const newestSeen = syncState.scan?.newestSeen ?? page.items[0]?.lastModified ?? null;
    const isComplete = page.isLastPage || page.items.some(isBeforeMark);
    return {
      // Items modified exactly at the mark are fetched again, which is harmless.
      changedItemIds: page.items.filter((item) => !isBeforeMark(item)).map((item) => item.id),
      isComplete,
      nextSyncState: isComplete
        ? newIncrementalState(laterOf(highWaterMark, newestSeen))
        : { ...syncState, scan: { offset: page.nextOffset, newestSeen } },
    };
  }

  async #findItems(findOptions, signal) {
    const result = await this.#call(
      OwaAction.FIND_ITEM,
      buildFindItemBody(findOptions),
      signal,
      singleResultOf,
    );
    const rootFolder = result.RootFolder ?? {};
    const items = (rootFolder.Items ?? []).map((owaItem) => ({
      id: owaItem.ItemId.Id,
      lastModified: owaItem.LastModifiedTime,
    }));
    const totalReported = rootFolder.TotalItemsInView ?? items.length;
    const nextOffset = rootFolder.IndexedPagingOffset ?? findOptions.offset + items.length;
    return {
      items,
      totalReported,
      nextOffset,
      isLastPage: items.length === 0 || nextOffset >= totalReported,
    };
  }

  /** Fetches full details, including those of each series' changed occurrences. */
  async #fetchEvents(itemIds, signal) {
    const owaItems = await this.#getItems(itemIds, signal);
    const occurrenceItemIds = owaItems.flatMap((owaItem) =>
      (owaItem.ModifiedOccurrences ?? []).map((occurrence) => occurrence.ItemId.Id),
    );
    const occurrenceItems = await this.#getItems(occurrenceItemIds, signal);
    const conversionOptions = {
      userAddress: this.#account?.address ?? null,
      occurrenceItemsById: new Map(occurrenceItems.map((owaItem) => [owaItem.ItemId.Id, owaItem])),
      warn: (message) => this.#log.warn(message),
    };
    return owaItems.map((owaItem) => convertOwaItem(owaItem, conversionOptions));
  }

  async #getItems(itemIds, signal) {
    const batches = splitIntoBatches(itemIds, OwaLimits.GET_ITEM_BATCH_SIZE);
    const readItems = (body) =>
      responseMessagesOf(body).flatMap((result) => this.#itemsOfGetItemResult(result));
    const itemsPerBatch = await Promise.all(
      batches.map((batchOfIds) =>
        this.#call(OwaAction.GET_ITEM, buildGetItemBody(batchOfIds), signal, readItems),
      ),
    );
    return itemsPerBatch.flat();
  }

  /** One unreadable item is skipped, so it can't block every later sync. */
  #itemsOfGetItemResult(result) {
    try {
      throwIfErrorMessage(result);
    } catch (error) {
      if (error instanceof ThrottledError) {
        throw error;
      }
      if (error.type !== ERROR_TYPE_ITEM_NOT_FOUND) {
        this.#log.warn(`Skipping an item the server could not return: ${error.type}`);
      }
      return [];
    }
    return result.Items ?? [];
  }

  /**
   * Calls the server within the concurrency limit, backing off when throttled.
   * `readResult` interprets the response body here, because throttling can
   * also be reported inside it.
   */
  async #call(action, bodyFields, signal, readResult) {
    let backOffMs = OwaLimits.THROTTLE_FIRST_BACK_OFF_MS;
    for (let retryCount = 0; ; retryCount += 1) {
      try {
        return await this.#limiter.run(async () =>
          readResult(await this.#callWithSessionRenewal(action, bodyFields, signal)),
        );
      } catch (error) {
        const canRetry =
          error instanceof ThrottledError && retryCount < OwaLimits.THROTTLE_RETRY_COUNT;
        if (!canRetry) {
          throw error;
        }
        this.#limiter.reduce(error.allowedConcurrency);
        this.#log.info(`Throttled; now using ${this.#limiter.limit} parallel request(s)`);
        await sleep(this.#clock, backOffMs, signal);
        backOffMs *= OwaLimits.THROTTLE_BACK_OFF_MULTIPLIER;
      }
    }
  }

  /** When the session has expired, signs in again silently and retries once. */
  async #callWithSessionRenewal(action, bodyFields, signal) {
    const accessToken = await this.#currentAccessToken();
    try {
      return await this.#client.call(action, bodyFields, { accessToken, signal });
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) {
        throw error;
      }
      // Another call may already have renewed the token.
      if (this.#accessToken === accessToken) {
        this.#accessToken = null;
      }
      const renewedAccessToken = await this.#currentAccessToken();
      return await this.#client.call(action, bodyFields, {
        accessToken: renewedAccessToken,
        signal,
      });
    }
  }

  async #currentAccessToken() {
    if (this.#accessToken === null) {
      await this.signIn({ interactive: false });
    }
    return this.#accessToken;
  }

  #isSilentSignInOnHold() {
    return (
      this.#lastSilentSignInFailureTime !== null &&
      this.#clock.now() - this.#lastSilentSignInFailureTime <
        OwaLimits.SILENT_SIGN_IN_RETRY_INTERVAL_MS
    );
  }

  async #performSignIn(interactive) {
    const rejectedTokens = new Set();
    const watch = {
      ...tokenUrlPatterns(this.#baseUrl),
      onNetworkEvent: async (networkEvent) => {
        const candidateToken = extractCandidateToken(networkEvent);
        if (!candidateToken || rejectedTokens.has(candidateToken)) {
          return false;
        }
        if (!(await this.#isTokenAccepted(candidateToken))) {
          rejectedTokens.add(candidateToken);
          return false;
        }
        this.#accessToken = candidateToken;
        this.#account = accountFromAccessToken(candidateToken);
        return true;
      },
    };
    try {
      await this.#signInHost.openSignInPage(signInPageUrl(this.#baseUrl), {
        interactive,
        timeLimitMs: interactive
          ? OwaLimits.INTERACTIVE_SIGN_IN_TIME_LIMIT_MS
          : OwaLimits.SILENT_SIGN_IN_TIME_LIMIT_MS,
        watch,
      });
      this.#lastSilentSignInFailureTime = null;
    } catch (error) {
      if (!interactive) {
        this.#lastSilentSignInFailureTime = this.#clock.now();
      }
      throw new SignInRequiredError("Sign-in did not complete", { cause: error });
    }
  }

  /** Checks a token with one cheap call before trusting it. */
  async #isTokenAccepted(candidateToken) {
    try {
      const body = await this.#client.call(
        OwaAction.GET_FOLDER,
        buildGetFolderBody(MAIN_CALENDAR_ID),
        {
          accessToken: candidateToken,
        },
      );
      singleResultOf(body);
      return true;
    } catch (error) {
      const errorType = error instanceof CalendarSourceError ? error.type : error.name;
      this.#log.info(`A candidate token was not accepted: ${errorType}`);
      return false;
    }
  }
}
