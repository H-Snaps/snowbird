/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The protocol-independent sync engine. It copies one calendar from a
// CalendarSource into a cache, and never clears the cache on failure.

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
 */

/**
 * Where events and the sync state are kept. Entries are keyed by `sourceId`.
 *
 * @typedef {object} EventCache
 * @property {() => Promise<CachedEventSummary[]>} getAll
 * @property {(events: import("../connection/calendar-source.js").CalendarEvent[]) => Promise<void>} put
 * @property {(sourceIds: string[]) => Promise<void>} remove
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
 */

export const SyncStatus = Object.freeze({
  COMPLETED: "completed",
  FAILED: "failed",
  TIMED_OUT: "timedOut",
  SKIPPED: "skipped",
});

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
  };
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
    progress.state = (await this.#cache.getState()) ?? progress.state;
    const { state } = progress;
    const wasFirstSyncComplete = state.isFirstSyncComplete;
    await this.#collectChanges(state, signal);

    state.isFirstSyncComplete = true;
    // A first sync starts from an empty cache, so it has nothing to delete.
    if (wasFirstSyncComplete && !this.#source.capabilities.reportsDeletions) {
      await this.#detectDeletions(state, signal);
    }
    state.lastSuccessfulSyncTime = new Date(this.#clock.now()).toISOString();
    state.lastError = null;
    signal.throwIfAborted();
    await this.#cache.setState(state);
  }

  /** Stores each page and then saves the state, so an interrupted sync resumes. */
  async #collectChanges(state, signal) {
    let isComplete = false;
    while (!isComplete) {
      const changes = await this.#source.listChanges(this.#calendarId, state.sourceSyncState, {
        signal,
      });
      const eventsToStore = await this.#withoutUnchangedEvents(changes.changedEvents);
      if (eventsToStore.length > 0) {
        signal.throwIfAborted();
        await this.#cache.put(eventsToStore);
      }
      if (changes.deletedEventIds?.length > 0) {
        signal.throwIfAborted();
        await this.#cache.remove(changes.deletedEventIds);
      }
      state.sourceSyncState = changes.nextSyncState;
      signal.throwIfAborted();
      await this.#cache.setState(state);
      isComplete = changes.isComplete;
    }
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
  async #detectDeletions(state, signal) {
    const listing = await this.#source.listAllEventIds(this.#calendarId, { signal });

    const listedSourceIds = new Set(listing.eventIds);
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
    if (deletedSourceIds.length > 0) {
      signal.throwIfAborted();
      await this.#cache.remove(deletedSourceIds);
    }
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
