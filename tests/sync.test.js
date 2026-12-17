/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The sync engine and the OWA source working together against a fake server.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  SessionExpiredError,
  SignInRequiredError,
  ThrottledError,
} from "../src/connection/calendar-source.js";
import { OwaLimits } from "../src/connection/owa/owa-calendar-source.js";
import {
  SKIPPED_EVENT_RETRY_INTERVAL_MS,
  SyncStatus,
  skippedEventsOf,
} from "../src/sync/sync-engine.js";
import {
  DEFAULT_REQUEST_TIME_LIMIT_MS,
  DEFAULT_SYNC_TIME_LIMIT_MS,
  RequestTimeLimitError,
  SyncTimeLimitError,
} from "../src/sync/time-limits.js";
import { jsonResponse } from "./helpers/fake-owa-server.js";
import {
  advanceClock,
  createRecordingLog,
  createSyncSetup,
  loadFixture,
  loadFixtureItems,
  minutesAfterStart,
  settle,
  useFakeClock,
} from "./helpers/test-support.js";

const HTTP_STATUS_SERVER_ERROR = 500;
const HTTP_STATUS_UNAUTHORIZED = 401;
const SMALL_CALENDAR_EVENT_COUNT = 10;

function addEvents(server, count, firstNumber = 1) {
  for (let number = firstNumber; number < firstNumber + count; number += 1) {
    server.putSimpleEvent(`item-${number}`, minutesAfterStart(number));
  }
}

function removeEvents(server, count, firstNumber = 1) {
  for (let number = firstNumber; number < firstNumber + count; number += 1) {
    server.removeItem(`item-${number}`);
  }
}

function sourceIdsOfEvents(count, firstNumber = 1) {
  return Array.from({ length: count }, (unused, index) => `item-${firstNumber + index}`).sort();
}

async function syncSuccessfully(engine) {
  const result = await engine.sync();
  assert.equal(result.status, SyncStatus.COMPLETED, result.error?.stack);
}

/** Builds a setup whose first sync of `eventCount` events has already run. */
async function createSyncedSetup(eventCount, setupOptions) {
  const setup = createSyncSetup(setupOptions);
  addEvents(setup.server, eventCount);
  await syncSuccessfully(setup.engine);
  setup.server.requests.length = 0;
  return setup;
}

/** Makes the FindItem request with this number (counting from 1) get `respond`'s reply. */
function interceptFindItemNumber(server, findItemNumber, respond) {
  let seenFindItemCount = 0;
  server.interceptor = (request, signal) => {
    if (request.action !== "FindItem") {
      return null;
    }
    seenFindItemCount += 1;
    return seenFindItemCount === findItemNumber ? respond(request, signal) : null;
  };
}

function isIdListing(request) {
  return (
    request.action === "FindItem" &&
    request.body.Paging.MaxEntriesReturned === OwaLimits.ID_LISTING_PAGE_SIZE
  );
}

function pageSizesOfChangeListings(server) {
  return server
    .requestsFor("FindItem")
    .filter((request) => !isIdListing(request))
    .map((request) => request.body.Paging.MaxEntriesReturned);
}

describe("first sync", () => {
  it("pages through everything, oldest change first", async () => {
    const { server, cache, engine } = createSyncSetup();
    const eventCount = OwaLimits.FIRST_SYNC_PAGE_SIZE * 2 + 30;
    addEvents(server, eventCount);

    await syncSuccessfully(engine);

    assert.deepEqual(cache.sourceIds, sourceIdsOfEvents(eventCount));
    const findItemRequests = server.requestsFor("FindItem");
    assert.equal(findItemRequests.length, 3);
    assert.ok(findItemRequests.every((request) => request.body.SortOrder[0].Order === "Ascending"));
    assert.ok((await cache.getState()).isFirstSyncComplete);
  });

  it("fetches details in batches of at most 50, at most 5 at a time", async () => {
    const { server, engine } = createSyncSetup();
    addEvents(server, OwaLimits.FIRST_SYNC_PAGE_SIZE);

    await syncSuccessfully(engine);

    const batchSizes = server.requestsFor("GetItem").map((request) => request.body.ItemIds.length);
    assert.deepEqual(batchSizes, [50, 50, 50, 50, 50]);
    assert.ok(server.highestParallelRequestCount <= OwaLimits.INITIAL_CONCURRENCY);
  });

  it("does not look for deletions", async () => {
    const { server, engine } = createSyncSetup();
    addEvents(server, SMALL_CALENDAR_EVENT_COUNT);

    await syncSuccessfully(engine);

    assert.equal(server.requests.filter(isIdListing).length, 0);
  });

  it("carries on from where an interrupted sync stopped", async () => {
    const { server, cache, engine, createSource, createEngine } = createSyncSetup();
    const eventCount = OwaLimits.FIRST_SYNC_PAGE_SIZE * 3;
    addEvents(server, eventCount);
    interceptFindItemNumber(server, 3, () => jsonResponse({}, HTTP_STATUS_SERVER_ERROR));

    const interruptedResult = await engine.sync();

    assert.equal(interruptedResult.status, SyncStatus.FAILED);
    assert.equal(cache.sourceIds.length, OwaLimits.FIRST_SYNC_PAGE_SIZE * 2);
    assert.equal((await cache.getState()).isFirstSyncComplete, false);

    // A restart loses everything but the cache and its saved state.
    server.interceptor = null;
    server.requests.length = 0;
    await syncSuccessfully(createEngine(createSource()));

    assert.deepEqual(cache.sourceIds, sourceIdsOfEvents(eventCount));
    const resumedFindItems = server.requestsFor("FindItem");
    assert.equal(resumedFindItems.length, 1);
    assert.equal(
      resumedFindItems[0].body.Paging.Offset,
      OwaLimits.FIRST_SYNC_PAGE_SIZE * 2 - OwaLimits.FIRST_SYNC_PAGE_OVERLAP,
    );
  });

  it("still fetches an item that slid into an already-read position", async () => {
    const { server, cache, engine, createSource, createEngine } = createSyncSetup();
    addEvents(server, OwaLimits.FIRST_SYNC_PAGE_SIZE * 2);
    interceptFindItemNumber(server, 2, () => jsonResponse({}, HTTP_STATUS_SERVER_ERROR));
    await engine.sync();
    server.interceptor = null;
    // Deleting an already-read item moves every later item one place earlier.
    server.removeItem("item-1");

    await syncSuccessfully(createEngine(createSource()));

    const firstUnreadSourceId = `item-${OwaLimits.FIRST_SYNC_PAGE_SIZE + 1}`;
    assert.ok(cache.sourceIds.includes(firstUnreadSourceId));
    assert.equal(cache.sourceIds.length, OwaLimits.FIRST_SYNC_PAGE_SIZE * 2);
  });
});

describe("unreliable responses", () => {
  const getItemResult = (fields) => ({ Body: { ResponseMessages: { Items: [fields] } } });

  it("leaves out an item deleted between the listing and the fetch", async () => {
    const { server, cache, engine } = createSyncSetup();
    addEvents(server, SMALL_CALENDAR_EVENT_COUNT);
    interceptFindItemNumber(server, 1, () => {
      server.interceptor = null;
      setImmediate(() => server.removeItem("item-4"));
      return null;
    });

    await syncSuccessfully(engine);

    assert.equal(cache.sourceIds.includes("item-4"), false);
    assert.equal(cache.sourceIds.length, SMALL_CALENDAR_EVENT_COUNT - 1);
  });

  it("skips an event that has no start", async () => {
    const log = createRecordingLog();
    const { server, cache, engine } = createSyncSetup({ log });
    addEvents(server, 2);
    server.putItem({
      ItemId: { Id: "item-without-start" },
      LastModifiedTime: minutesAfterStart(3),
    });

    await syncSuccessfully(engine);

    assert.deepEqual(cache.sourceIds, ["item-1", "item-2"]);
    assert.ok(log.messages.some((message) => message.includes("no usable start")));
  });

  it("does not take a listing without a total for an empty calendar", async () => {
    const { server, cache, engine } = await createSyncedSetup(SMALL_CALENDAR_EVENT_COUNT);
    // The second FindItem of an incremental sync is the full id listing.
    interceptFindItemNumber(server, 2, () =>
      jsonResponse(getItemResult({ ResponseClass: "Success" })),
    );

    const firstResult = await engine.sync();
    interceptFindItemNumber(server, 2, () =>
      jsonResponse(getItemResult({ ResponseClass: "Success" })),
    );
    const secondResult = await engine.sync();

    assert.equal(firstResult.error.type, "InvalidResponse");
    assert.equal(secondResult.error.type, "InvalidResponse");
    assert.equal(cache.sourceIds.length, SMALL_CALENDAR_EVENT_COUNT);
  });

  it("does not mistake an event that mentions OverBudgetException for throttling", async () => {
    const { server, cache, engine } = createSyncSetup();
    server.putSimpleEvent("item-1", minutesAfterStart(1), "Post-mortem: OverBudgetException");

    await syncSuccessfully(engine);

    assert.equal(cache.eventsBySourceId.get("item-1").title, "Post-mortem: OverBudgetException");
    assert.equal(server.requestsFor("GetItem").length, 1);
  });
});

describe("one failing event", () => {
  const FAILING_SOURCE_ID = "item-4";
  const failingEventsOf = async (cache) => (await cache.getState()).failingEvents;

  async function createSetupWithFailingEvent() {
    const setup = createSyncSetup();
    addEvents(setup.server, SMALL_CALENDAR_EVENT_COUNT);
    setup.server.failingItemIds.add(FAILING_SOURCE_ID);
    await syncSuccessfully(setup.engine);
    return setup;
  }

  it("does not stop the rest from syncing", async () => {
    const { cache } = await createSetupWithFailingEvent();

    assert.equal(cache.sourceIds.length, SMALL_CALENDAR_EVENT_COUNT - 1);
    assert.equal(cache.sourceIds.includes(FAILING_SOURCE_ID), false);
    assert.ok((await cache.getState()).isFirstSyncComplete);
    assert.deepEqual(
      (await failingEventsOf(cache)).map((failingEvent) => [
        failingEvent.sourceId,
        failingEvent.failedCheckCount,
      ]),
      [[FAILING_SOURCE_ID, 1]],
    );
  });

  it("is retried at the next check and stored once it succeeds", async () => {
    const { server, cache, engine } = await createSetupWithFailingEvent();
    server.failingItemIds.clear();

    await syncSuccessfully(engine);

    assert.ok(cache.sourceIds.includes(FAILING_SOURCE_ID));
    assert.deepEqual(await failingEventsOf(cache), []);
  });

  it("is isolated when it makes its whole batch fail", async () => {
    const { server, cache, engine } = createSyncSetup();
    addEvents(server, SMALL_CALENDAR_EVENT_COUNT);
    server.batchBreakingItemIds.add(FAILING_SOURCE_ID);

    await syncSuccessfully(engine);

    assert.equal(cache.sourceIds.length, SMALL_CALENDAR_EVENT_COUNT - 1);
    assert.deepEqual(
      (await failingEventsOf(cache)).map((failingEvent) => failingEvent.sourceId),
      [FAILING_SOURCE_ID],
    );
  });

  it("is not assumed when the server refuses every event: the sync fails instead", async () => {
    const { server, cache, engine } = createSyncSetup();
    addEvents(server, SMALL_CALENDAR_EVENT_COUNT);
    sourceIdsOfEvents(SMALL_CALENDAR_EVENT_COUNT).forEach((sourceId) =>
      server.failingItemIds.add(sourceId),
    );

    const result = await engine.sync();

    assert.equal(result.status, SyncStatus.FAILED);
    assert.equal(result.error.type, "ErrorInternalServerError");
    const state = await cache.getState();
    assert.equal(state.sourceSyncState, null);
    assert.deepEqual(state.failingEvents, []);
    assert.equal(state.lastSuccessfulSyncTime, null);
  });

  it("is not assumed when every request for details fails as a whole", async () => {
    const { server, cache, engine } = createSyncSetup();
    addEvents(server, SMALL_CALENDAR_EVENT_COUNT);
    sourceIdsOfEvents(SMALL_CALENDAR_EVENT_COUNT).forEach((sourceId) =>
      server.batchBreakingItemIds.add(sourceId),
    );

    const result = await engine.sync();

    assert.equal(result.status, SyncStatus.FAILED);
    assert.equal(result.error.type, "HttpError");
    assert.deepEqual((await cache.getState()).failingEvents, []);
  });

  it("does not hold back deletions", async () => {
    const { server, cache, engine } = await createSetupWithFailingEvent();
    server.removeItem("item-1");

    await syncSuccessfully(engine);

    assert.equal(cache.sourceIds.includes("item-1"), false);
  });

  it("is skipped after three failed checks and then retried hourly", async (testContext) => {
    useFakeClock(testContext);
    const { server, cache, engine } = await createSetupWithFailingEvent();
    const requestsForFailingEvent = () =>
      server
        .requestsFor("GetItem")
        .filter((request) => request.body.ItemIds.some((itemId) => itemId.Id === FAILING_SOURCE_ID))
        .length;

    await syncSuccessfully(engine);
    await syncSuccessfully(engine);
    assert.equal(skippedEventsOf(await cache.getState()).length, 1);
    const requestCountWhenSkipped = requestsForFailingEvent();

    await syncSuccessfully(engine);
    assert.equal(requestsForFailingEvent(), requestCountWhenSkipped);

    await advanceClock(SKIPPED_EVENT_RETRY_INTERVAL_MS);
    await syncSuccessfully(engine);
    assert.equal(requestsForFailingEvent(), requestCountWhenSkipped + 1);

    server.failingItemIds.clear();
    await advanceClock(SKIPPED_EVENT_RETRY_INTERVAL_MS);
    await syncSuccessfully(engine);
    assert.ok(cache.sourceIds.includes(FAILING_SOURCE_ID));
    assert.deepEqual(skippedEventsOf(await cache.getState()), []);
  });

  it("is dropped from the list when it disappears from the listing", async () => {
    const { server, cache, engine } = await createSetupWithFailingEvent();
    server.removeItem(FAILING_SOURCE_ID);

    await syncSuccessfully(engine);

    assert.deepEqual(await failingEventsOf(cache), []);
  });

  it("keeps its cached version and reports its title when a later change fails", async () => {
    const { server, cache, engine } = await createSyncedSetup(SMALL_CALENDAR_EVENT_COUNT);
    server.putSimpleEvent(FAILING_SOURCE_ID, minutesAfterStart(100), "Changed title");
    server.failingItemIds.add(FAILING_SOURCE_ID);

    await syncSuccessfully(engine);

    assert.equal(cache.eventsBySourceId.get(FAILING_SOURCE_ID).title, `Event ${FAILING_SOURCE_ID}`);
    assert.equal((await failingEventsOf(cache))[0].title, `Event ${FAILING_SOURCE_ID}`);
  });
});

describe("incremental sync", () => {
  const SYNCED_EVENT_COUNT = 60;

  it("reads newest change first and stops at the high-water mark", async () => {
    const { server, cache, engine } = await createSyncedSetup(SYNCED_EVENT_COUNT);
    server.putSimpleEvent("item-10", minutesAfterStart(100), "Changed event");
    server.putSimpleEvent("item-61", minutesAfterStart(101), "New event");

    await syncSuccessfully(engine);

    assert.equal(cache.eventsBySourceId.get("item-10").title, "Changed event");
    assert.equal(cache.eventsBySourceId.get("item-61").title, "New event");
    const [changeListing] = server.requestsFor("FindItem");
    assert.equal(changeListing.body.SortOrder[0].Order, "Descending");
    assert.deepEqual(pageSizesOfChangeListings(server), [OwaLimits.INCREMENTAL_FIRST_PAGE_SIZE]);
    // The item at the mark is fetched again along with the two changes.
    assert.deepEqual(
      server.requestsFor("GetItem")[0].body.ItemIds.map((itemId) => itemId.Id),
      ["item-61", "item-10", `item-${SYNCED_EVENT_COUNT}`],
    );
  });

  it("reads larger pages when the first small page is all new", async () => {
    const changedEventCount = 12;
    const { server, cache, engine } = await createSyncedSetup(SYNCED_EVENT_COUNT);
    for (let number = 1; number <= changedEventCount; number += 1) {
      server.putSimpleEvent(`item-${number}`, minutesAfterStart(100 + number), "Changed event");
    }

    await syncSuccessfully(engine);

    assert.deepEqual(pageSizesOfChangeListings(server), [
      OwaLimits.INCREMENTAL_FIRST_PAGE_SIZE,
      OwaLimits.INCREMENTAL_PAGE_SIZE,
    ]);
    const changedTitles = sourceIdsOfEvents(changedEventCount).map(
      (sourceId) => cache.eventsBySourceId.get(sourceId).title,
    );
    assert.ok(changedTitles.every((title) => title === "Changed event"));
  });

  it("moves the mark forward and does not fetch the item at the mark again", async () => {
    const { server, engine } = await createSyncedSetup(SYNCED_EVENT_COUNT);
    server.putSimpleEvent("item-10", minutesAfterStart(100), "Changed event");
    await syncSuccessfully(engine);
    server.requests.length = 0;

    await syncSuccessfully(engine);
    await syncSuccessfully(engine);

    assert.equal(server.requestsFor("GetItem").length, 0);
  });

  it("still fetches another item modified at the very time of the mark", async () => {
    const { server, cache, engine } = await createSyncedSetup(SYNCED_EVENT_COUNT);
    await syncSuccessfully(engine);
    server.putSimpleEvent("item-late", minutesAfterStart(SYNCED_EVENT_COUNT), "Same-second change");

    await syncSuccessfully(engine);

    assert.ok(cache.sourceIds.includes("item-late"));
  });

  it("does not store an event again when nothing changed", async () => {
    const { cache, engine } = await createSyncedSetup(SYNCED_EVENT_COUNT);
    let storedEventCount = 0;
    const originalPut = cache.put.bind(cache);
    cache.put = async (events) => {
      storedEventCount += events.length;
      await originalPut(events);
    };

    await syncSuccessfully(engine);

    assert.equal(storedEventCount, 0);
  });
});

describe("a series whose changed occurrence is listed as an item of its own", () => {
  const SERIES_SOURCE_ID = "item-series";
  const OCCURRENCE_SOURCE_ID = "item-series-moved";

  async function createSetupWithSeries() {
    const setup = createSyncSetup();
    const [seriesItem] = await loadFixtureItems("get-item-series-with-exceptions.json");
    const [occurrenceItem] = await loadFixtureItems("get-item-changed-occurrence.json");
    addEvents(setup.server, SMALL_CALENDAR_EVENT_COUNT);
    setup.server.putItem({ ...seriesItem, LastModifiedTime: minutesAfterStart(20) });
    setup.server.putItem({ ...occurrenceItem, LastModifiedTime: minutesAfterStart(21) });
    await syncSuccessfully(setup.engine);
    return { ...setup, occurrenceItem };
  }

  it("is stored as one event, with the occurrence inside it", async () => {
    const { server, cache } = await createSetupWithSeries();

    assert.equal(cache.sourceIds.includes(OCCURRENCE_SOURCE_ID), false);
    const series = cache.eventsBySourceId.get(SERIES_SOURCE_ID);
    assert.equal(series.changedOccurrences.length, 1);
    assert.equal(series.changedOccurrences[0].title, "Weekly catch-up (moved)");
    // The occurrence's details are fetched once, not again for its series.
    const fetchCountOfOccurrence = server
      .requestsFor("GetItem")
      .flatMap((request) => request.body.ItemIds)
      .filter((itemId) => itemId.Id === OCCURRENCE_SOURCE_ID).length;
    assert.equal(fetchCountOfOccurrence, 1);
  });

  it("is updated when only the occurrence changes", async () => {
    const { server, cache, engine, occurrenceItem } = await createSetupWithSeries();
    server.putItem({
      ...occurrenceItem,
      Subject: "Weekly catch-up (moved again)",
      LastModifiedTime: minutesAfterStart(30),
    });

    await syncSuccessfully(engine);

    const series = cache.eventsBySourceId.get(SERIES_SOURCE_ID);
    assert.equal(series.changedOccurrences[0].title, "Weekly catch-up (moved again)");
    assert.equal(cache.sourceIds.includes(OCCURRENCE_SOURCE_ID), false);
  });

  it("stays when a sync finds nothing new, and goes when the series is deleted", async () => {
    const { server, cache, engine } = await createSetupWithSeries();

    await syncSuccessfully(engine);
    assert.ok(cache.sourceIds.includes(SERIES_SOURCE_ID));

    server.removeItem(SERIES_SOURCE_ID);
    server.removeItem(OCCURRENCE_SOURCE_ID);
    await syncSuccessfully(engine);
    assert.equal(cache.sourceIds.includes(SERIES_SOURCE_ID), false);
  });
});

describe("deletion safety", () => {
  it("removes a deleted event at the next sync", async () => {
    const { server, cache, engine } = await createSyncedSetup(SMALL_CALENDAR_EVENT_COUNT);
    server.removeItem("item-3");

    await syncSuccessfully(engine);

    assert.equal(cache.sourceIds.includes("item-3"), false);
    assert.equal(cache.sourceIds.length, SMALL_CALENDAR_EVENT_COUNT - 1);
  });

  it("never deletes on a partial listing", async () => {
    const log = createRecordingLog();
    const { server, cache, engine } = await createSyncedSetup(SMALL_CALENDAR_EVENT_COUNT, { log });
    const listedSourceIds = sourceIdsOfEvents(SMALL_CALENDAR_EVENT_COUNT - 1);
    // The second FindItem of an incremental sync is the full id listing.
    interceptFindItemNumber(server, 2, () =>
      jsonResponse({
        Body: {
          ResponseMessages: {
            Items: [
              {
                ResponseClass: "Success",
                RootFolder: {
                  TotalItemsInView: SMALL_CALENDAR_EVENT_COUNT,
                  IndexedPagingOffset: SMALL_CALENDAR_EVENT_COUNT,
                  Items: listedSourceIds.map((sourceId) => ({ ItemId: { Id: sourceId } })),
                },
              },
            ],
          },
        },
      }),
    );

    await syncSuccessfully(engine);

    assert.equal(cache.sourceIds.length, SMALL_CALENDAR_EVENT_COUNT);
    assert.ok(log.messages.some((message) => message.includes("Skipping deletions")));
  });

  it("never deletes every cached event", async () => {
    const { server, cache, engine } = await createSyncedSetup(SMALL_CALENDAR_EVENT_COUNT);
    removeEvents(server, SMALL_CALENDAR_EVENT_COUNT);

    await syncSuccessfully(engine);
    await syncSuccessfully(engine);

    assert.equal(cache.sourceIds.length, SMALL_CALENDAR_EVENT_COUNT);
  });

  it("deletes more than half the cache only when two syncs in a row agree", async () => {
    const deletedCount = SMALL_CALENDAR_EVENT_COUNT / 2 + 1;
    const { server, cache, engine } = await createSyncedSetup(SMALL_CALENDAR_EVENT_COUNT);
    removeEvents(server, deletedCount);

    await syncSuccessfully(engine);
    assert.equal(cache.sourceIds.length, SMALL_CALENDAR_EVENT_COUNT);

    await syncSuccessfully(engine);
    assert.equal(cache.sourceIds.length, SMALL_CALENDAR_EVENT_COUNT - deletedCount);
  });

  it("waits again when the second sync disagrees with the first", async () => {
    const deletedCount = SMALL_CALENDAR_EVENT_COUNT / 2 + 1;
    const { server, cache, engine } = await createSyncedSetup(SMALL_CALENDAR_EVENT_COUNT);
    removeEvents(server, deletedCount);
    await syncSuccessfully(engine);
    removeEvents(server, 1, deletedCount + 1);

    await syncSuccessfully(engine);
    assert.equal(cache.sourceIds.length, SMALL_CALENDAR_EVENT_COUNT);

    await syncSuccessfully(engine);
    assert.equal(cache.sourceIds.length, SMALL_CALENDAR_EVENT_COUNT - deletedCount - 1);
  });

  it("deletes exactly half the cache straight away", async () => {
    const deletedCount = SMALL_CALENDAR_EVENT_COUNT / 2;
    const { server, cache, engine } = await createSyncedSetup(SMALL_CALENDAR_EVENT_COUNT);
    removeEvents(server, deletedCount);

    await syncSuccessfully(engine);

    assert.equal(cache.sourceIds.length, SMALL_CALENDAR_EVENT_COUNT - deletedCount);
  });

  it("does not let a failed sync empty the cache", async () => {
    const { server, cache, engine } = await createSyncedSetup(SMALL_CALENDAR_EVENT_COUNT);
    server.interceptor = () => jsonResponse({}, HTTP_STATUS_SERVER_ERROR);

    const result = await engine.sync();

    assert.equal(result.status, SyncStatus.FAILED);
    assert.equal(cache.sourceIds.length, SMALL_CALENDAR_EVENT_COUNT);
    const state = await cache.getState();
    assert.equal(state.lastError.type, "HttpError");
    assert.ok(state.lastSuccessfulSyncTime);
  });
});

describe("time limits", () => {
  it("abandons a request that stalls, and syncs normally afterwards", async (testContext) => {
    useFakeClock(testContext);
    const { server, cache, engine } = createSyncSetup();
    addEvents(server, SMALL_CALENDAR_EVENT_COUNT);
    server.stallOnce("FindItem");

    const stalledSync = engine.sync();
    await advanceClock(DEFAULT_REQUEST_TIME_LIMIT_MS);
    const stalledResult = await stalledSync;

    assert.equal(stalledResult.status, SyncStatus.FAILED);
    assert.ok(stalledResult.error instanceof RequestTimeLimitError);

    await syncSuccessfully(engine);
    assert.equal(cache.sourceIds.length, SMALL_CALENDAR_EVENT_COUNT);
  });

  it("abandons a whole sync at its limit and keeps the partial results", async (testContext) => {
    useFakeClock(testContext);
    // The request limit is set above the sync limit, so the sync limit acts.
    const { server, cache, engine } = createSyncSetup({
      requestTimeLimitMs: DEFAULT_SYNC_TIME_LIMIT_MS * 2,
    });
    addEvents(server, OwaLimits.FIRST_SYNC_PAGE_SIZE * 2);
    interceptFindItemNumber(
      server,
      2,
      (request, signal) =>
        new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );

    const stalledSync = engine.sync();
    await advanceClock(DEFAULT_SYNC_TIME_LIMIT_MS);
    const stalledResult = await stalledSync;

    assert.equal(stalledResult.status, SyncStatus.TIMED_OUT);
    assert.ok(stalledResult.error instanceof SyncTimeLimitError);
    assert.equal(cache.sourceIds.length, OwaLimits.FIRST_SYNC_PAGE_SIZE);
    assert.equal((await cache.getState()).lastError.type, "SyncTimeLimit");

    server.interceptor = null;
    await syncSuccessfully(engine);
    assert.equal(cache.sourceIds.length, OwaLimits.FIRST_SYNC_PAGE_SIZE * 2);
  });

  it("stops an abandoned sync before it writes, and lets no other sync run beside it", async (testContext) => {
    useFakeClock(testContext);
    const { server, cache, engine } = createSyncSetup();
    addEvents(server, SMALL_CALENDAR_EVENT_COUNT);
    let releaseSlowWrite;
    const originalPut = cache.put.bind(cache);
    cache.put = async (events) => {
      cache.put = originalPut;
      await new Promise((resolve) => {
        releaseSlowWrite = resolve;
      });
      await originalPut(events);
    };

    const slowSync = engine.sync();
    await advanceClock(DEFAULT_SYNC_TIME_LIMIT_MS);
    const slowResult = await slowSync;
    const overlappingResult = await engine.sync();

    assert.equal(slowResult.status, SyncStatus.TIMED_OUT);
    assert.equal(overlappingResult.status, SyncStatus.SKIPPED);

    releaseSlowWrite();
    await settle();

    // The abandoned sync stored its page but did not move the saved state on.
    assert.equal((await cache.getState()).sourceSyncState, null);
    await syncSuccessfully(engine);
    assert.equal(cache.sourceIds.length, SMALL_CALENDAR_EVENT_COUNT);
  });

  it("skips a sync that falls due while one is still running", async (testContext) => {
    useFakeClock(testContext);
    const { server, engine } = createSyncSetup();
    addEvents(server, SMALL_CALENDAR_EVENT_COUNT);
    server.stallOnce("FindItem");

    const runningSync = engine.sync();
    await settle();
    const overlappingResult = await engine.sync();
    await advanceClock(DEFAULT_REQUEST_TIME_LIMIT_MS);
    await runningSync;

    assert.equal(overlappingResult.status, SyncStatus.SKIPPED);
  });
});

describe("expired session", () => {
  it("signs in again silently and retries the call once", async () => {
    const { server, signInHost, cache, engine } = await createSyncedSetup(
      SMALL_CALENDAR_EVENT_COUNT,
    );
    server.expireAllAccessTokens();
    addEvents(server, 1, SMALL_CALENDAR_EVENT_COUNT + 1);

    await syncSuccessfully(engine);

    assert.equal(cache.sourceIds.length, SMALL_CALENDAR_EVENT_COUNT + 1);
    assert.deepEqual(
      signInHost.openedPages.map((page) => page.interactive),
      [false, false],
    );
    assert.equal(signInHost.openedPages[1].url, "https://outlook.office.com/mail/");
    const firstFindItemTokens = server
      .requestsFor("FindItem")
      .slice(0, 2)
      .map((request) => request.accessToken);
    assert.notEqual(firstFindItemTokens[0], firstFindItemTokens[1]);
  });

  it("treats a page returned instead of JSON as an expired session", async () => {
    const { server, signInHost, engine } = await createSyncedSetup(SMALL_CALENDAR_EVENT_COUNT);
    server.respondOnce(
      "FindItem",
      () =>
        new Response("<html><body>Sign in</body></html>", {
          headers: { "Content-Type": "text/html" },
        }),
    );

    await syncSuccessfully(engine);

    assert.equal(signInHost.openedPages.length, 2);
  });

  it("retries only once", async () => {
    const { server, engine } = await createSyncedSetup(SMALL_CALENDAR_EVENT_COUNT);
    server.interceptor = (request) =>
      request.action === "FindItem" ? new Response("", { status: HTTP_STATUS_UNAUTHORIZED }) : null;

    const result = await engine.sync();

    assert.equal(result.status, SyncStatus.FAILED);
    assert.ok(result.error instanceof SessionExpiredError);
    assert.equal(server.requestsFor("FindItem").length, 2);
  });

  it("keeps the cache and waits five minutes between silent attempts when the user must act", async (testContext) => {
    useFakeClock(testContext);
    const { server, signInHost, cache, engine } = await createSyncedSetup(
      SMALL_CALENDAR_EVENT_COUNT,
    );
    server.expireAllAccessTokens();
    signInHost.hasValidSession = false;
    signInHost.openedPages.length = 0;

    const firstResult = await engine.sync();
    const secondResult = await engine.sync();

    assert.ok(firstResult.error instanceof SignInRequiredError);
    assert.ok(secondResult.error instanceof SignInRequiredError);
    assert.equal(signInHost.openedPages.length, 1);
    assert.equal(cache.sourceIds.length, SMALL_CALENDAR_EVENT_COUNT);

    await advanceClock(OwaLimits.SILENT_SIGN_IN_RETRY_INTERVAL_MS);
    await engine.sync();

    assert.equal(signInHost.openedPages.length, 2);
  });

  it("reports an unreachable server as a connection error, without opening the sign-in page", async () => {
    const { server, signInHost, cache, createSource, createEngine } = await createSyncedSetup(
      SMALL_CALENDAR_EVENT_COUNT,
    );
    signInHost.openedPages.length = 0;
    server.isReachable = false;

    // A restart loses the token, so the new source has to sign in first.
    const result = await createEngine(createSource()).sync();

    assert.equal(result.status, SyncStatus.FAILED);
    assert.equal(result.error.type, "ConnectionError");
    assert.equal(signInHost.openedPages.length, 0);
    assert.equal(cache.sourceIds.length, SMALL_CALENDAR_EVENT_COUNT);
  });

  it("checks a token the page sends repeatedly only once", async () => {
    const { server, signInHost, source } = createSyncSetup();
    signInHost.repeatedTokenEventCount = 3;

    await source.signIn({ interactive: true });

    assert.equal(server.requestsFor("GetFolder").length, 1);
  });

  it("recovers once the user has signed in interactively", async () => {
    const { server, signInHost, source, engine } = await createSyncedSetup(
      SMALL_CALENDAR_EVENT_COUNT,
    );
    server.expireAllAccessTokens();
    signInHost.hasValidSession = false;
    await engine.sync();

    await source.signIn({ interactive: true });

    await syncSuccessfully(engine);
  });

  it("cancels a silent attempt and opens the window at once when the user signs in", async () => {
    const { server, signInHost, cache, source, engine } = createSyncSetup();
    addEvents(server, SMALL_CALENDAR_EVENT_COUNT);
    signInHost.doSilentAttemptsStall = true;

    // The sync's first call starts a silent sign-in, which stalls.
    const syncWaitingForSignIn = engine.sync();
    await settle();
    await source.signIn({ interactive: true });
    const syncResult = await syncWaitingForSignIn;

    assert.deepEqual(
      signInHost.openedPages.map((page) => page.interactive),
      [false, true],
    );
    // The waiting sync carried on with the user's sign-in instead of failing.
    assert.equal(syncResult.status, SyncStatus.COMPLETED);
    assert.equal(cache.sourceIds.length, SMALL_CALENDAR_EVENT_COUNT);
  });

  it("does not hold back the next silent attempt after a cancelled one", async () => {
    const { server, signInHost, source } = createSyncSetup();
    signInHost.doSilentAttemptsStall = true;
    const cancelledAttempt = source.signIn({ interactive: false });
    await settle();
    await source.signIn({ interactive: true });
    await cancelledAttempt;
    signInHost.doSilentAttemptsStall = false;
    server.expireAllAccessTokens();

    await source.listCalendars();

    assert.deepEqual(
      signInHost.openedPages.map((page) => page.interactive),
      [false, true, false],
    );
  });

  it("runs only one sign-in at a time", async () => {
    const { signInHost, source } = createSyncSetup();

    await Promise.all([
      source.signIn({ interactive: false }),
      source.signIn({ interactive: false }),
    ]);

    assert.equal(signInHost.openedPages.length, 1);
  });

  it("clears the session on sign-out", async () => {
    const { signInHost, source } = createSyncSetup();
    await source.signIn({ interactive: true });

    await source.signOut();

    assert.equal(signInHost.clearSessionCount, 1);
    assert.equal(source.getAccount(), null);
  });
});

describe("throttling", () => {
  async function respondWithFixtureOnce(server, action, fixtureName, status) {
    const fixture = await loadFixture(fixtureName);
    server.respondOnce(action, () => jsonResponse(fixture, status));
  }

  it("backs off and retries when the server reports too many objects opened", async (testContext) => {
    useFakeClock(testContext);
    const { server, cache, engine } = createSyncSetup();
    addEvents(server, SMALL_CALENDAR_EVENT_COUNT);
    await respondWithFixtureOnce(server, "GetItem", "error-too-many-objects.json");

    const sync = engine.sync();
    await settle();
    assert.equal(server.requestsFor("GetItem").length, 1);

    await advanceClock(OwaLimits.THROTTLE_FIRST_BACK_OFF_MS);
    const result = await sync;

    assert.equal(result.status, SyncStatus.COMPLETED);
    assert.equal(server.requestsFor("GetItem").length, 2);
    assert.equal(cache.sourceIds.length, SMALL_CALENDAR_EVENT_COUNT);
  });

  it("doubles the wait after each throttled attempt", async (testContext) => {
    useFakeClock(testContext);
    const { server, engine } = createSyncSetup();
    addEvents(server, SMALL_CALENDAR_EVENT_COUNT);
    await respondWithFixtureOnce(server, "GetItem", "error-too-many-objects.json");
    await respondWithFixtureOnce(server, "GetItem", "error-too-many-objects.json");

    const sync = engine.sync();
    await advanceClock(OwaLimits.THROTTLE_FIRST_BACK_OFF_MS);
    assert.equal(server.requestsFor("GetItem").length, 2);

    await advanceClock(OwaLimits.THROTTLE_FIRST_BACK_OFF_MS);
    assert.equal(server.requestsFor("GetItem").length, 2);

    await advanceClock(OwaLimits.THROTTLE_FIRST_BACK_OFF_MS);
    assert.equal((await sync).status, SyncStatus.COMPLETED);
    assert.equal(server.requestsFor("GetItem").length, 3);
  });

  it("lowers the parallel requests to the concurrency an OverBudgetException allows", async (testContext) => {
    useFakeClock(testContext);
    const allowedConcurrency = 3;
    const { server, engine } = createSyncSetup();
    addEvents(server, OwaLimits.FIRST_SYNC_PAGE_SIZE * 2);
    await respondWithFixtureOnce(
      server,
      "FindItem",
      "error-over-budget.json",
      HTTP_STATUS_SERVER_ERROR,
    );

    const sync = engine.sync();
    await advanceClock(OwaLimits.THROTTLE_FIRST_BACK_OFF_MS);
    const result = await sync;

    assert.equal(result.status, SyncStatus.COMPLETED);
    assert.equal(server.highestParallelRequestCount, allowedConcurrency);
  });

  it("gives up after the retry limit and keeps the cache", async (testContext) => {
    useFakeClock(testContext);
    const { server, cache, engine } = await createSyncedSetup(SMALL_CALENDAR_EVENT_COUNT);
    const throttledResponse = await loadFixture("error-too-many-objects.json");
    server.interceptor = (request) =>
      request.action === "FindItem" ? jsonResponse(throttledResponse) : null;

    const sync = engine.sync();
    let backOffMs = OwaLimits.THROTTLE_FIRST_BACK_OFF_MS;
    for (let retryCount = 0; retryCount < OwaLimits.THROTTLE_RETRY_COUNT; retryCount += 1) {
      await advanceClock(backOffMs);
      backOffMs *= OwaLimits.THROTTLE_BACK_OFF_MULTIPLIER;
    }
    const result = await sync;

    assert.equal(result.status, SyncStatus.FAILED);
    assert.ok(result.error instanceof ThrottledError);
    assert.equal(server.requestsFor("FindItem").length, OwaLimits.THROTTLE_RETRY_COUNT + 1);
    assert.equal(cache.sourceIds.length, SMALL_CALENDAR_EVENT_COUNT);
  });
});
