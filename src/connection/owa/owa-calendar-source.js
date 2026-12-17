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
import { MILLISECONDS_PER_MINUTE, MILLISECONDS_PER_SECOND, sleep } from "../clock.js";
import { ConcurrencyLimiter } from "../concurrency-limiter.js";
import { accountFromAccessToken, extractCandidateToken, tokenUrlPatterns } from "./access-token.js";
import {
  OwaClient,
  normaliseBaseUrl,
  responseMessagesOf,
  signInPageUrl,
  ERROR_TYPE_CONNECTION,
  ERROR_TYPE_INVALID_RESPONSE,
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

const SYNC_STATE_VERSION = 2;
const SyncPhase = Object.freeze({ FIRST_SYNC: "firstSync", INCREMENTAL: "incremental" });
const ERROR_TYPE_ITEM_NOT_FOUND = "ErrorItemNotFound";
const SINGLE_ITEM_BATCH_SIZE = 1;
// The types of items that are one occurrence of a series, not an event.
const OCCURRENCE_ITEM_TYPES = ["Exception", "Occurrence"];
const DEFAULT_CALENDAR_NAME = "Calendar";

function newFirstSyncState() {
  return {
    version: SYNC_STATE_VERSION,
    phase: SyncPhase.FIRST_SYNC,
    offset: 0,
    lastSeenModified: null,
    seriesItemIdByUid: {},
  };
}

/**
 * @param {string|null} highWaterMark - the newest modification time read.
 * @param {string[]} itemIdsAtMark - the items read that were modified then.
 * @param {Object<string, string>} seriesItemIdByUid - each series' item id.
 */
function newIncrementalState(highWaterMark, itemIdsAtMark, seriesItemIdByUid) {
  return {
    version: SYNC_STATE_VERSION,
    phase: SyncPhase.INCREMENTAL,
    highWaterMark,
    itemIdsAtMark,
    seriesItemIdByUid,
    scan: null,
  };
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

function isSameTime(firstTimeText, secondTimeText) {
  return Date.parse(firstTimeText) === Date.parse(secondTimeText);
}

/** The server lists a series' changed occurrences as items of their own. */
function isOccurrenceItem(owaItem) {
  return OCCURRENCE_ITEM_TYPES.includes(owaItem.CalendarItemType);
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

/**
 * @param {object} body - the `Body` of a GetItem response.
 * @param {number} requestedCount - how many items were asked for.
 * @returns {object[]} one result per requested item, in the order asked.
 * @throws {ThrottledError} when any result reports throttling.
 */
function readGetItemResults(body, requestedCount) {
  const results = responseMessagesOf(body);
  // Throttling may be reported in a single result for the whole request.
  for (const result of results) {
    try {
      throwIfErrorMessage(result);
    } catch (error) {
      if (error instanceof ThrottledError) {
        throw error;
      }
    }
  }
  if (results.length !== requestedCount) {
    throw new CalendarSourceError(
      ERROR_TYPE_INVALID_RESPONSE,
      `GetItem returned ${results.length} results for ${requestedCount} items`,
    );
  }
  return results;
}

/**
 * @param {Error} error
 * @returns {boolean} whether the server answered and refused this request in
 *   particular, as opposed to a problem with the session or the connection.
 */
function isServerRefusal(error) {
  const isAboutSessionOrLoad =
    error instanceof ThrottledError ||
    error instanceof SessionExpiredError ||
    error instanceof SignInRequiredError;
  return (
    error instanceof CalendarSourceError &&
    !isAboutSessionOrLoad &&
    error.type !== ERROR_TYPE_CONNECTION
  );
}

/**
 * When every item of a batch of several fails, the fault lies with the
 * request or the server, not with one event. The sync must then fail with
 * that error, not carry on as if it had read an empty calendar.
 *
 * @param {{failedItemIds: string[]}} fetched
 * @param {string[]} batchOfIds
 * @param {Error|null} failure - what the server answered.
 */
function throwIfEveryItemFailed(fetched, batchOfIds, failure) {
  const hasSeveralItems = batchOfIds.length > SINGLE_ITEM_BATCH_SIZE;
  if (hasSeveralItems && fetched.failedItemIds.length === batchOfIds.length) {
    throw failure;
  }
}

function splitIntoBatches(values, batchSize) {
  const batches = [];
  for (let startIndex = 0; startIndex < values.length; startIndex += batchSize) {
    batches.push(values.slice(startIndex, startIndex + batchSize));
  }
  return batches;
}

/** Ends a silent sign-in that the user's own sign-in has replaced. */
class SignInSupersededError extends CalendarSourceError {
  constructor() {
    super("SignInSuperseded", "The silent sign-in gave way to the user's sign-in");
  }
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
  // Set only while a silent sign-in is running.
  #silentSignInCanceller = null;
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
    let ownAttempt = null;
    if (interactive && this.#silentSignInCanceller !== null) {
      // The user shouldn't wait for a silent attempt: it is cancelled, and
      // the sign-in window opens as soon as it has gone.
      const cancelledAttempt = this.#signInInProgress;
      this.#silentSignInCanceller.abort(new SignInSupersededError());
      ownAttempt = this.#startSignIn(
        true,
        cancelledAttempt.catch(() => {}),
      );
    }
    // Only one sign-in runs at a time; other callers wait for it.
    while (true) {
      if (this.#signInInProgress === null) {
        if (!interactive && this.#isSilentSignInOnHold()) {
          throw new SignInRequiredError("Waiting before the next silent sign-in attempt");
        }
        ownAttempt = this.#startSignIn(interactive, Promise.resolve());
      }
      const awaitedAttempt = this.#signInInProgress;
      try {
        await awaitedAttempt;
        return;
      } catch (error) {
        // A cancelled silent attempt was replaced by the user's own, which is
        // waited for next. After another caller's failed attempt, only an
        // interactive caller goes round again to try for itself.
        const wasReplaced = error instanceof SignInSupersededError;
        const mayTryForItself = interactive && awaitedAttempt !== ownAttempt;
        if (!wasReplaced && !mayTryForItself) {
          throw error;
        }
      }
    }
  }

  /**
   * Starts a sign-in once `previousAttemptEnded` settles, and records it at once.
   *
   * @returns {Promise<void>} the attempt.
   */
  #startSignIn(interactive, previousAttemptEnded) {
    const canceller = new AbortController();
    const attempt = previousAttemptEnded
      .then(() => this.#performSignIn(interactive, canceller.signal))
      .finally(() => {
        // A cancelled attempt must not clear the record of its replacement.
        if (this.#signInInProgress === attempt) {
          this.#signInInProgress = null;
          this.#silentSignInCanceller = null;
        }
      });
    this.#signInInProgress = attempt;
    this.#silentSignInCanceller = interactive ? null : canceller;
    return attempt;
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
    const fetched = await this.#fetchEvents(
      page.changedItemIds,
      page.nextSyncState.seriesItemIdByUid,
      signal,
    );
    return {
      changedEvents: fetched.events,
      failedEventIds: fetched.failedEventIds,
      deletedEventIds: null,
      nextSyncState: JSON.stringify({
        ...page.nextSyncState,
        seriesItemIdByUid: fetched.seriesItemIdByUid,
      }),
      isComplete: page.isComplete,
    };
  }

  // The calendar id is unused: item ids address events directly.
  async getEvents(calendarId, sourceIds, { signal } = {}) {
    const { events, failedEventIds } = await this.#fetchEvents(sourceIds, {}, signal);
    return { events, failedEventIds };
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
      // A later page may not shrink the total a deletion check is held to.
      totalReported = Math.max(totalReported, page.totalReported);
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
        ? newIncrementalState(lastSeenModified, [], syncState.seriesItemIdByUid)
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
    // The listing can't exclude the mark itself, so the items already read
    // at that very time are remembered and not fetched again.
    const itemIdsReadAtMark = new Set(syncState.itemIdsAtMark);
    const wasReadAtMark = (item) =>
      highWaterMark !== null &&
      isSameTime(item.lastModified, highWaterMark) &&
      itemIdsReadAtMark.has(item.id);

    const newestSeen = syncState.scan?.newestSeen ?? page.items[0]?.lastModified ?? null;
    const itemIdsAtNewest = [
      ...(syncState.scan?.itemIdsAtNewest ?? []),
      ...page.items
        .filter((item) => isSameTime(item.lastModified, newestSeen))
        .map((item) => item.id),
    ];
    const isComplete = page.isLastPage || page.items.some(isBeforeMark);
    const nextMark = laterOf(highWaterMark, newestSeen);
    const isMarkUnchanged = highWaterMark !== null && isSameTime(nextMark, highWaterMark);
    return {
      changedItemIds: page.items
        .filter((item) => !isBeforeMark(item) && !wasReadAtMark(item))
        .map((item) => item.id),
      isComplete,
      nextSyncState: isComplete
        ? newIncrementalState(
            nextMark,
            isMarkUnchanged ? [...itemIdsReadAtMark, ...itemIdsAtNewest] : itemIdsAtNewest,
            syncState.seriesItemIdByUid,
          )
        : { ...syncState, scan: { offset: page.nextOffset, newestSeen, itemIdsAtNewest } },
    };
  }

  async #findItems(findOptions, signal) {
    const result = await this.#call(
      OwaAction.FIND_ITEM,
      buildFindItemBody(findOptions),
      signal,
      singleResultOf,
    );
    const rootFolder = result.RootFolder;
    // A listing without a total must never pass for a complete, empty one.
    if (!Number.isInteger(rootFolder?.TotalItemsInView)) {
      throw new CalendarSourceError(ERROR_TYPE_INVALID_RESPONSE, "The listing has no total");
    }
    const items = (rootFolder.Items ?? [])
      .map((owaItem) => ({ id: owaItem.ItemId?.Id, lastModified: owaItem.LastModifiedTime }))
      .filter((item) => item.id);
    const totalReported = rootFolder.TotalItemsInView;
    const nextOffset = rootFolder.IndexedPagingOffset ?? findOptions.offset + items.length;
    return {
      items,
      totalReported,
      nextOffset,
      isLastPage: items.length === 0 || nextOffset >= totalReported,
    };
  }

  /**
   * Fetches full details, including those of each series' changed
   * occurrences. An event whose details can't be fetched or read is reported
   * as failed instead of failing the others.
   *
   * A changed occurrence that the server listed by itself is not an event:
   * its series is fetched instead, so the series is shown with the change.
   *
   * @param {string[]} itemIds
   * @param {Object<string, string>} seriesItemIdByUid - each known series'
   *   item id, by UID.
   * @param {AbortSignal} [signal]
   * @returns {Promise<{events: object[], failedEventIds: string[],
   *   seriesItemIdByUid: Object<string, string>}>} with the series found
   *   added to `seriesItemIdByUid`.
   */
  async #fetchEvents(itemIds, seriesItemIdByUid, signal) {
    const fetched = await this.#getItems(itemIds, signal);
    const listedOccurrenceItems = fetched.items.filter(isOccurrenceItem);
    const eventItems = fetched.items.filter((owaItem) => !isOccurrenceItem(owaItem));
    const failedEventIds = [...fetched.failedItemIds];

    const knownSeriesItemIdByUid = { ...seriesItemIdByUid };
    eventItems
      .filter((owaItem) => owaItem.Recurrence && owaItem.UID)
      .forEach((owaItem) => {
        knownSeriesItemIdByUid[owaItem.UID] = owaItem.ItemId.Id;
      });
    // A series not yet known is read when its own turn in the listing comes.
    const fetchedEventItemIds = new Set(eventItems.map((owaItem) => owaItem.ItemId.Id));
    const seriesItemIdsToFetch = new Set(
      listedOccurrenceItems
        .map((owaItem) => knownSeriesItemIdByUid[owaItem.UID])
        .filter((seriesItemId) => seriesItemId && !fetchedEventItemIds.has(seriesItemId)),
    );
    const fetchedSeries = await this.#getItems([...seriesItemIdsToFetch], signal);
    eventItems.push(...fetchedSeries.items);
    failedEventIds.push(...fetchedSeries.failedItemIds);

    const occurrenceItemIdsOf = (owaItem) =>
      (owaItem.ModifiedOccurrences ?? [])
        .map((occurrence) => occurrence.ItemId?.Id)
        .filter(Boolean);
    const occurrenceItemsById = new Map(
      listedOccurrenceItems.map((owaItem) => [owaItem.ItemId.Id, owaItem]),
    );
    const fetchedOccurrences = await this.#getItems(
      eventItems
        .flatMap(occurrenceItemIdsOf)
        .filter((occurrenceItemId) => !occurrenceItemsById.has(occurrenceItemId)),
      signal,
    );
    fetchedOccurrences.items.forEach((owaItem) =>
      occurrenceItemsById.set(owaItem.ItemId.Id, owaItem),
    );
    const failedOccurrenceItemIds = new Set(fetchedOccurrences.failedItemIds);
    const conversionOptions = {
      userAddress: this.#account?.address ?? null,
      occurrenceItemsById,
      warn: (message) => this.#log.warn(message),
    };

    const events = [];
    for (const owaItem of eventItems) {
      // A series is only right with all its changed occurrences.
      const isMissingAnOccurrence = occurrenceItemIdsOf(owaItem).some((occurrenceItemId) =>
        failedOccurrenceItemIds.has(occurrenceItemId),
      );
      const event = isMissingAnOccurrence ? null : this.#convertOrNull(owaItem, conversionOptions);
      if (event === null) {
        failedEventIds.push(owaItem.ItemId.Id);
      } else if (event.start === null) {
        this.#log.warn("Skipping an event that has no usable start");
      } else {
        events.push(event);
      }
    }
    return { events, failedEventIds, seriesItemIdByUid: knownSeriesItemIdByUid };
  }

  #convertOrNull(owaItem, conversionOptions) {
    try {
      return convertOwaItem(owaItem, conversionOptions);
    } catch (error) {
      this.#log.warn(`An event could not be converted: ${error.message}`);
      return null;
    }
  }

  /** @returns {Promise<{items: object[], failedItemIds: string[]}>} */
  async #getItems(itemIds, signal, batchSize = OwaLimits.GET_ITEM_BATCH_SIZE) {
    const batches = splitIntoBatches(itemIds, batchSize);
    const fetchedPerBatch = await Promise.all(
      batches.map((batchOfIds) => this.#getItemBatch(batchOfIds, signal)),
    );
    return {
      items: fetchedPerBatch.flatMap((fetched) => fetched.items),
      failedItemIds: fetchedPerBatch.flatMap((fetched) => fetched.failedItemIds),
    };
  }

  async #getItemBatch(batchOfIds, signal) {
    let results;
    try {
      results = await this.#call(OwaAction.GET_ITEM, buildGetItemBody(batchOfIds), signal, (body) =>
        readGetItemResults(body, batchOfIds.length),
      );
    } catch (error) {
      if (!isServerRefusal(error)) {
        throw error;
      }
      if (batchOfIds.length === SINGLE_ITEM_BATCH_SIZE) {
        this.#log.warn(`An event could not be fetched: ${error.type}`);
        return { items: [], failedItemIds: batchOfIds };
      }
      // One bad item can fail its whole batch, so each is asked for alone.
      const fetchedAlone = await this.#getItems(batchOfIds, signal, SINGLE_ITEM_BATCH_SIZE);
      throwIfEveryItemFailed(fetchedAlone, batchOfIds, error);
      return fetchedAlone;
    }
    const fetched = { items: [], failedItemIds: [] };
    let firstFailure = null;
    results.forEach((result, resultIndex) => {
      const hasFailed = Boolean(result.MessageText);
      if (!hasFailed) {
        fetched.items.push(...(result.Items ?? []));
      } else if (result.ResponseCode !== ERROR_TYPE_ITEM_NOT_FOUND) {
        // An item deleted since it was listed is simply left out.
        this.#log.warn(`An event could not be fetched: ${result.ResponseCode}`);
        fetched.failedItemIds.push(batchOfIds[resultIndex]);
        firstFailure ??= new CalendarSourceError(result.ResponseCode, result.MessageText);
      }
    });
    throwIfEveryItemFailed(fetched, batchOfIds, firstFailure);
    return fetched;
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

  async #performSignIn(interactive, signal) {
    if (!interactive) {
      // Without a network the page could never load, and the failure would
      // wrongly look like a sign-in the user has to complete.
      await this.#client.assertReachable(signal);
    }
    const tokenChecks = new Map();
    let isSignInOpen = true;
    const watch = {
      ...tokenUrlPatterns(),
      onNetworkEvent: async (networkEvent) => {
        const candidateToken = extractCandidateToken(networkEvent);
        if (!candidateToken) {
          return false;
        }
        // The page sends the same token many times; it is checked only once.
        if (!tokenChecks.has(candidateToken)) {
          tokenChecks.set(candidateToken, this.#checkToken(candidateToken, tokenChecks));
        }
        const isAccepted = await tokenChecks.get(candidateToken);
        // A check that outlives the sign-in must not bring a token back.
        if (!isAccepted || !isSignInOpen) {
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
        signal,
      });
      this.#lastSilentSignInFailureTime = null;
    } catch (error) {
      if (signal.aborted) {
        throw signal.reason;
      }
      if (!interactive) {
        this.#lastSilentSignInFailureTime = this.#clock.now();
      }
      throw new SignInRequiredError("Sign-in did not complete", { cause: error });
    } finally {
      isSignInOpen = false;
    }
  }

  /**
   * Checks a token with one cheap call before trusting it. A token the server
   * rejects stays rejected; after any other failure it may be checked again.
   *
   * @returns {Promise<boolean>} whether the server accepted the token.
   */
  async #checkToken(candidateToken, tokenChecks) {
    try {
      const body = await this.#client.call(
        OwaAction.GET_FOLDER,
        buildGetFolderBody(MAIN_CALENDAR_ID),
        { accessToken: candidateToken },
      );
      singleResultOf(body);
      return true;
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) {
        tokenChecks.delete(candidateToken);
      }
      this.#log.info(`A candidate token was not accepted: ${error.type ?? error.name}`);
      return false;
    }
  }
}
