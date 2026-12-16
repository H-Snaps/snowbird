/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The protocol-independent sync engine. It copies one calendar from a
// CalendarSource into a cache, and never clears the cache on failure.

import { MILLISECONDS_PER_MINUTE } from "../connection/clock.js";
import {
  DEFAULT_SYNC_TIME_LIMIT_MS,
  SyncTimeLimitError,
  rejectWhenAborted,
  startTimeLimit,
} from "./time-limits.js";

/**
 * What the engine knows about a cached event.
 *
 * @typedef {object} CachedEventSummary
 * @property {string} sourceId
 * @property {string|null} lastModified
 * @property {string|null} [title]
 */

/**
 * An event whose details could not be fetched.
 *
 * @typedef {object} FailingEvent
 * @property {string} sourceId
 * @property {string|null} title - from the cache, when it holds the event.
 * @property {number} failedCheckCount - consecutive checks that failed.
 * @property {number} lastAttemptTime - milliseconds since the epoch.
 */

/**
 * Where events and the sync state are kept. Entries are keyed by `sourceId`.
 *
 * @typedef {object} EventCache
 * @property {() => Promise<CachedEventSummary[]>} getAll
 * @property {(events: import("../connection/calendar-source.js").CalendarEvent[]) => Promise<void>} put
 * @property {(sourceIds: string[]) => Promise<void|{sourceIdsToFetch: string[]}>} remove -
 *   may name events the cache now needs fetched, by `sourceId`.
 * @property {() => Promise<EngineState|null>} getState
 * @property {(state: EngineState) => Promise<void>} setState
 */

/**
 * @typedef {object} EngineState
 * @property {string|null} sourceSyncState - the source's opaque state.
 * @property {boolean} isFirstSyncComplete
 * @property {string[]|null} pendingLargeDeletion - the `sourceId`s a large
 *   deletion would remove, waiting for the next sync to agree.
 * @property {string|null} lastSuccessfulSyncTime - ISO 8601.
 * @property {{type: string, message: string, time: string}|null} lastError
 * @property {FailingEvent[]} failingEvents
 */

export const SyncStatus = Object.freeze({
  COMPLETED: "completed",
  FAILED: "failed",
  TIMED_OUT: "timedOut",
  SKIPPED: "skipped",
});

/** After this many consecutive failed checks an event is skipped. */
export const FAILED_CHECKS_BEFORE_SKIP = 3;
/** How often a skipped event is tried again. */
export const SKIPPED_EVENT_RETRY_INTERVAL_MS = 60 * MILLISECONDS_PER_MINUTE;

// Deleting more than this share of the cache needs two syncs that agree.
const LARGE_DELETION_SHARE = 0.5;

/** @returns {EngineState} */
export function newEngineState() {
  return {
    sourceSyncState: null,
    isFirstSyncComplete: false,
    pendingLargeDeletion: null,
    lastSuccessfulSyncTime: null,
    lastError: null,
    failingEvents: [],
  };
}

function isSkipped(failingEvent) {
  return failingEvent.failedCheckCount >= FAILED_CHECKS_BEFORE_SKIP;
}

/**
 * @param {EngineState|null} state
 * @returns {FailingEvent[]} the events the sync has given up on for now.
 */
export function skippedEventsOf(state) {
  return (state?.failingEvents ?? []).filter(isSkipped);
}

function haveSameMembers(firstValues, secondValues) {
  const secondSet = new Set(secondValues);
  return (
    firstValues.length === secondSet.size && firstValues.every((value) => secondSet.has(value))
  );
}

export class SyncEngine {
  #source;
  #cache;
  #calendarId;
  #clock;
  #log;
  #syncTimeLimitMs;
  #isSyncRunning = false;

  /**
   * @param {object} dependencies
   * @param {import("../connection/calendar-source.js").CalendarSource} dependencies.source
   * @param {EventCache} dependencies.cache
   * @param {string} dependencies.calendarId
   * @param {import("../connection/clock.js").Clock} dependencies.clock
   * @param {{info: Function, warn: Function}} [dependencies.log]
   * @param {number} [dependencies.syncTimeLimitMs]
   */
  constructor({
    source,
    cache,
    calendarId,
    clock,
    log = console,
    syncTimeLimitMs = DEFAULT_SYNC_TIME_LIMIT_MS,
  }) {
    this.#source = source;
    this.#cache = cache;
    this.#calendarId = calendarId;
    this.#clock = clock;
    this.#log = log;
    this.#syncTimeLimitMs = syncTimeLimitMs;
  }

  /**
   * Runs one sync. It never rejects: failures are reported in the result and
   * recorded in the state.
   *
   * @returns {Promise<{status: string, error?: Error}>}
   */
  async sync() {
    // Two syncs never overlap.
    if (this.#isSyncRunning) {
      return { status: SyncStatus.SKIPPED };
    }
    this.#isSyncRunning = true;
    const timeLimit = startTimeLimit(
      this.#clock,
      this.#syncTimeLimitMs,
      new SyncTimeLimitError(this.#syncTimeLimitMs),
    );
    const progress = { state: newEngineState() };
    // An abandoned sync stops at its next checkpoint. Until it has, no other
    // sync may start, or the two would write to the cache together.
    const work = this.#runSync(progress, timeLimit.signal).finally(() => {
      this.#isSyncRunning = false;
    });
    try {
      await rejectWhenAborted(work, timeLimit.signal);
      return { status: SyncStatus.COMPLETED };
    } catch (error) {
      const hasTimedOut = error instanceof SyncTimeLimitError;
      this.#log.warn(`Sync ${hasTimedOut ? "abandoned" : "failed"}: ${error.message}`);
      await this.#recordError(progress.state, error);
      return { status: hasTimedOut ? SyncStatus.TIMED_OUT : SyncStatus.FAILED, error };
    } finally {
      timeLimit.stop();
    }
  }

  /** Every cache write is preceded by a check that the sync is still wanted. */
  async #runSync(progress, signal) {
    // A state saved by an earlier version may lack newer fields.
    progress.state = { ...progress.state, ...(await this.#cache.getState()) };
    const { state } = progress;
    const wasFirstSyncComplete = state.isFirstSyncComplete;
    // Events already tried in this check, so each counts once per check.
    const triedSourceIds = new Set();
    await this.#collectChanges(state, triedSourceIds, signal);

    state.isFirstSyncComplete = true;
    // A first sync starts from an empty cache, so it has nothing to delete.
    if (wasFirstSyncComplete && !this.#source.capabilities.reportsDeletions) {
      await this.#detectDeletions(state, triedSourceIds, signal);
    }
    // Retrying comes last and after a save, so trouble with a few events
    // can't hold back the changes and deletions above.
    signal.throwIfAborted();
    await this.#cache.setState(state);
    await this.#retryFailingEvents(state, triedSourceIds, signal);
    state.lastSuccessfulSyncTime = new Date(this.#clock.now()).toISOString();
    state.lastError = null;
    signal.throwIfAborted();
    await this.#cache.setState(state);
  }

  /** Stores each page and then saves the state, so an interrupted sync resumes. */
  async #collectChanges(state, triedSourceIds, signal) {
    let isComplete = false;
    while (!isComplete) {
      const changes = await this.#source.listChanges(this.#calendarId, state.sourceSyncState, {
        signal,
      });
      await this.#storeFetchedEvents(state, changes.changedEvents, signal);
      await this.#noteFailedEvents(state, changes.failedEventIds ?? [], triedSourceIds);
      await this.#removeEvents(state, changes.deletedEventIds ?? [], triedSourceIds, signal);
      state.sourceSyncState = changes.nextSyncState;
      signal.throwIfAborted();
      await this.#cache.setState(state);
      isComplete = changes.isComplete;
    }
  }

  /** An event that was fetched is no longer failing, whatever it did before. */
  async #storeFetchedEvents(state, events, signal) {
    const fetchedSourceIds = new Set(events.map((event) => event.sourceId));
    state.failingEvents = state.failingEvents.filter(
      (failingEvent) => !fetchedSourceIds.has(failingEvent.sourceId),
    );
    const eventsToStore = await this.#withoutUnchangedEvents(events);
    if (eventsToStore.length > 0) {
      signal.throwIfAborted();
      await this.#cache.put(eventsToStore);
    }
  }

  /** Counts one more failed check for each event, once per check. */
  async #noteFailedEvents(state, failedSourceIds, triedSourceIds) {
    const newlyFailedSourceIds = failedSourceIds.filter(
      (sourceId) => !triedSourceIds.has(sourceId),
    );
    if (newlyFailedSourceIds.length === 0) {
      return;
    }
    const cachedTitleBySourceId = new Map(
      (await this.#cache.getAll()).map((summary) => [summary.sourceId, summary.title ?? null]),
    );
    const failingEventBySourceId = new Map(
      state.failingEvents.map((failingEvent) => [failingEvent.sourceId, failingEvent]),
    );
    for (const sourceId of newlyFailedSourceIds) {
      triedSourceIds.add(sourceId);
      const failingEvent = failingEventBySourceId.get(sourceId) ?? {
        sourceId,
        title: cachedTitleBySourceId.get(sourceId) ?? null,
        failedCheckCount: 0,
      };
      failingEvent.failedCheckCount += 1;
      failingEvent.lastAttemptTime = this.#clock.now();
      failingEventBySourceId.set(sourceId, failingEvent);
      if (failingEvent.failedCheckCount === FAILED_CHECKS_BEFORE_SKIP) {
        this.#log.warn("Skipping an event after repeated failures; it will be retried hourly");
      }
    }
    state.failingEvents = [...failingEventBySourceId.values()];
  }

  /**
   * One bad event never stops a sync: it is tried again at each check, then
   * skipped and tried hourly. An event that has gone is dropped.
   */
  async #retryFailingEvents(state, triedSourceIds, signal) {
    const now = this.#clock.now();
    const isDue = (failingEvent) =>
      !isSkipped(failingEvent) ||
      now - failingEvent.lastAttemptTime >= SKIPPED_EVENT_RETRY_INTERVAL_MS;
    const dueSourceIds = state.failingEvents
      .filter((failingEvent) => !triedSourceIds.has(failingEvent.sourceId) && isDue(failingEvent))
      .map((failingEvent) => failingEvent.sourceId);
    if (dueSourceIds.length === 0) {
      return;
    }
    const fetched = await this.#source.getEvents(this.#calendarId, dueSourceIds, { signal });
    // An event neither fetched nor failed has gone; it leaves the list too.
    const stillFailingSourceIds = new Set(fetched.failedEventIds);
    state.failingEvents = state.failingEvents.filter(
      (failingEvent) =>
        !dueSourceIds.includes(failingEvent.sourceId) ||
        stillFailingSourceIds.has(failingEvent.sourceId),
    );
    await this.#storeFetchedEvents(state, fetched.events, signal);
    await this.#noteFailedEvents(state, fetched.failedEventIds, triedSourceIds);
    signal.throwIfAborted();
    await this.#cache.setState(state);
  }

  /** Sources may report an event again; storing it again would be wasted work. */
  async #withoutUnchangedEvents(events) {
    if (events.length === 0) {
      return events;
    }
    const cachedLastModifiedBySourceId = new Map(
      (await this.#cache.getAll()).map((summary) => [summary.sourceId, summary.lastModified]),
    );
    return events.filter((event) => {
      const cachedLastModified = cachedLastModifiedBySourceId.get(event.sourceId);
      const isUnchanged =
        Boolean(cachedLastModified) &&
        Boolean(event.lastModified) &&
        Date.parse(cachedLastModified) === Date.parse(event.lastModified);
      return !isUnchanged;
    });
  }

  /** A cached event missing from the source's full listing has been deleted. */
  async #detectDeletions(state, triedSourceIds, signal) {
    const listing = await this.#source.listAllEventIds(this.#calendarId, { signal });

    const listedSourceIds = new Set(listing.eventIds);
    if (listedSourceIds.size >= listing.totalReported) {
      // A failing event that is no longer listed has been deleted.
      state.failingEvents = state.failingEvents.filter((failingEvent) =>
        listedSourceIds.has(failingEvent.sourceId),
      );
    }
    const cachedSummaries = await this.#cache.getAll();
    const deletedSourceIds = cachedSummaries
      .map((summary) => summary.sourceId)
      .filter((sourceId) => !listedSourceIds.has(sourceId));

    const reasonToSkip = this.#reasonToSkipDeletions(
      state,
      listing,
      listedSourceIds,
      cachedSummaries,
      deletedSourceIds,
    );
    if (reasonToSkip) {
      this.#log.warn(`Skipping deletions this time: ${reasonToSkip}`);
      return;
    }
    await this.#removeEvents(state, deletedSourceIds, triedSourceIds, signal);
  }

  /**
   * Removes events from the cache. The cache may name events it now needs,
   * such as one that takes a removed event's place; they are fetched at once.
   */
  async #removeEvents(state, sourceIds, triedSourceIds, signal) {
    if (sourceIds.length === 0) {
      return;
    }
    signal.throwIfAborted();
    const removal = await this.#cache.remove(sourceIds);
    const sourceIdsToFetch = removal?.sourceIdsToFetch ?? [];
    if (sourceIdsToFetch.length > 0) {
      await this.#fetchAndStore(state, sourceIdsToFetch, triedSourceIds, signal);
    }
  }

  /** Fetches events by id. Ones that fail join the failing list; ones that are gone are dropped. */
  async #fetchAndStore(state, sourceIds, triedSourceIds, signal) {
    const fetched = await this.#source.getEvents(this.#calendarId, sourceIds, { signal });
    await this.#storeFetchedEvents(state, fetched.events, signal);
    await this.#noteFailedEvents(state, fetched.failedEventIds, triedSourceIds);
  }

  /**
   * Applies the safety rules. Also keeps `state.pendingLargeDeletion` up to
   * date, which the caller saves.
   *
   * @returns {string|null} why deletions must be skipped, or null to proceed.
   */
  #reasonToSkipDeletions(state, listing, listedSourceIds, cachedSummaries, deletedSourceIds) {
    const previousPendingLargeDeletion = state.pendingLargeDeletion;
    state.pendingLargeDeletion = null;

    if (listedSourceIds.size < listing.totalReported) {
      return `the listing has ${listedSourceIds.size} of ${listing.totalReported} events`;
    }
    const cachedCount = cachedSummaries.length;
    if (cachedCount > 1 && deletedSourceIds.length === cachedCount) {
      return "every cached event would be deleted";
    }
    const isLargeDeletion = deletedSourceIds.length > cachedCount * LARGE_DELETION_SHARE;
    if (!isLargeDeletion) {
      return null;
    }
    const doesPreviousSyncAgree =
      previousPendingLargeDeletion !== null &&
      haveSameMembers(deletedSourceIds, previousPendingLargeDeletion);
    if (doesPreviousSyncAgree) {
      return null;
    }
    state.pendingLargeDeletion = deletedSourceIds;
    return `${deletedSourceIds.length} of ${cachedCount} events would be deleted; waiting for the next sync to agree`;
  }

  async #recordError(state, error) {
    state.lastError = {
      type: error.type ?? error.name,
      message: error.message,
      time: new Date(this.#clock.now()).toISOString(),
    };
    try {
      await this.#cache.setState(state);
    } catch (storageError) {
      this.#log.warn(`Could not record the sync error: ${storageError.message}`);
    }
  }
}
