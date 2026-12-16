/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The sync engine's cache in Thunderbird. Events live in the local calendar
// itself, so there is no second copy to drift apart. Only the sync state, and
// the rare events hidden behind another with the same UID, are kept in the
// add-on's storage.

import { convertEventToICalendar } from "./ical-converter.js";
import { planRemoving, planStoring } from "./uid-clashes.js";

const SYNC_STATE_KEY_PREFIX = "syncState:";
const HIDDEN_EVENTS_KEY_PREFIX = "hiddenEvents:";

function syncStateKey(calendarId) {
  return `${SYNC_STATE_KEY_PREFIX}${calendarId}`;
}

function hiddenEventsKey(calendarId) {
  return `${HIDDEN_EVENTS_KEY_PREFIX}${calendarId}`;
}

/**
 * Forgets what the add-on stored about a Thunderbird calendar, such as one
 * the user deleted.
 *
 * @param {string} calendarId
 * @returns {Promise<void>}
 */
export async function forgetCalendar(calendarId) {
  await browser.storage.local.remove([syncStateKey(calendarId), hiddenEventsKey(calendarId)]);
}

/** @implements {import("../sync/sync-engine.js").EventCache} */
export class ThunderbirdCalendarCache {
  #calendarId;
  #getUserAddress;
  #fetchEvents;
  #log;
  // Listing a large calendar is slow, so the listing is kept until a write.
  #displayedItems = null;
  #hiddenEvents = null;

  /**
   * @param {object} dependencies
   * @param {string} dependencies.calendarId - the Thunderbird calendar's id.
   * @param {() => string|null} dependencies.getUserAddress
   * @param {(sourceIds: string[]) => Promise<import("../connection/calendar-source.js").FetchedEvents>} dependencies.fetchEvents -
   *   fetches events again from the server.
   * @param {{info: Function, warn: Function}} dependencies.log
   */
  constructor({ calendarId, getUserAddress, fetchEvents, log }) {
    this.#calendarId = calendarId;
    this.#getUserAddress = getUserAddress;
    this.#fetchEvents = fetchEvents;
    this.#log = log;
  }

  /** Hidden events count as cached, so they are tracked and deleted like any other. */
  async getAll() {
    return [...(await this.#getDisplayedItems()), ...(await this.#getHiddenEvents())];
  }

  async put(events) {
    const plan = planStoring(
      events,
      await this.#getDisplayedItems(),
      await this.#getHiddenEvents(),
      (message) => this.#log.warn(message),
    );
    await this.#applyChanges(plan.eventsToDisplay, []);
    await this.#saveHiddenEvents(plan.hiddenEvents);
  }

  /**
   * Deletes server items. When a deleted one was displayed and another with
   * the same UID is hidden, that one is shown straight away in its place.
   */
  async remove(sourceIds) {
    const plan = planRemoving(
      sourceIds,
      await this.#getDisplayedItems(),
      await this.#getHiddenEvents(),
    );
    const replacements = await this.#eventsOf(plan.hiddenEventsToDisplay);
    // A replacement that could not be fetched stays hidden, without an item.
    const unavailable = plan.hiddenEventsToDisplay.filter(
      (hiddenEvent) =>
        !replacements.some((replacement) => replacement.sourceId === hiddenEvent.sourceId),
    );
    await this.#applyChanges(replacements, [
      ...plan.itemIdsToDelete,
      ...unavailable.map((hiddenEvent) => hiddenEvent.id),
    ]);
    await this.#saveHiddenEvents([...plan.hiddenEvents, ...unavailable]);
  }

  async getState() {
    const stored = await browser.storage.local.get(syncStateKey(this.#calendarId));
    return stored[syncStateKey(this.#calendarId)] ?? null;
  }

  async setState(state) {
    await browser.storage.local.set({ [syncStateKey(this.#calendarId)]: state });
  }

  /** Empties the calendar and forgets the sync state, for a full new sync. */
  async clear() {
    const itemIds = (await this.#getDisplayedItems()).map((displayedItem) => displayedItem.id);
    await this.#applyChanges([], itemIds);
    this.#hiddenEvents = [];
    await forgetCalendar(this.#calendarId);
  }

  async #getDisplayedItems() {
    if (this.#displayedItems === null) {
      const items = await browser.snowbirdCalendar.listItems(this.#calendarId);
      // Only items Snowbird wrote carry a server id.
      this.#displayedItems = items.filter((item) => item.sourceId);
    }
    return this.#displayedItems;
  }

  async #getHiddenEvents() {
    if (this.#hiddenEvents === null) {
      const key = hiddenEventsKey(this.#calendarId);
      const stored = await browser.storage.local.get(key);
      this.#hiddenEvents = stored[key] ?? [];
    }
    return this.#hiddenEvents;
  }

  async #saveHiddenEvents(hiddenEvents) {
    const hasChanged = JSON.stringify(hiddenEvents) !== JSON.stringify(this.#hiddenEvents);
    this.#hiddenEvents = hiddenEvents;
    if (hasChanged) {
      await browser.storage.local.set({ [hiddenEventsKey(this.#calendarId)]: hiddenEvents });
    }
  }

  /** Uses the details kept with each hidden event, fetching those without any. */
  async #eventsOf(hiddenEvents) {
    const keptEvents = hiddenEvents
      .map((hiddenEvent) => hiddenEvent.event)
      .filter((event) => event !== null);
    const sourceIdsToFetch = hiddenEvents
      .filter((hiddenEvent) => hiddenEvent.event === null)
      .map((hiddenEvent) => hiddenEvent.sourceId);
    if (sourceIdsToFetch.length === 0) {
      return keptEvents;
    }
    try {
      const fetched = await this.#fetchEvents(sourceIdsToFetch);
      return [...keptEvents, ...fetched.events];
    } catch (error) {
      this.#log.warn(`Could not fetch an event to show in a deleted one's place: ${error.message}`);
      return keptEvents;
    }
  }

  async #applyChanges(eventsToDisplay, itemIdsToDelete) {
    if (eventsToDisplay.length === 0 && itemIdsToDelete.length === 0) {
      return;
    }
    const userAddress = this.#getUserAddress();
    this.#displayedItems = null;
    const { unreadableTextCount } = await browser.snowbirdCalendar.applyChanges(this.#calendarId, {
      upsertICalendarTexts: eventsToDisplay.map((event) =>
        convertEventToICalendar(event, { userAddress }),
      ),
      deleteItemIds: itemIdsToDelete,
    });
    if (unreadableTextCount > 0) {
      this.#log.warn(
        `Thunderbird could not read ${unreadableTextCount} event(s); they are not shown`,
      );
    }
  }
}
