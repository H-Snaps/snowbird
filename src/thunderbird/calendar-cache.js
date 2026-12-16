/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The sync engine's cache in Thunderbird. Events live in the local calendar
// itself, so there is no second copy to drift apart; only the sync state is
// kept in the add-on's storage.

import { convertEventToICalendar } from "./ical-converter.js";
import { withoutUidClashLosers } from "./uid-clashes.js";

const SYNC_STATE_KEY_PREFIX = "syncState:";

function syncStateKey(calendarId) {
  return `${SYNC_STATE_KEY_PREFIX}${calendarId}`;
}

/**
 * Forgets the sync state of a Thunderbird calendar, such as one the user deleted.
 *
 * @param {string} calendarId
 * @returns {Promise<void>}
 */
export async function removeSyncState(calendarId) {
  await browser.storage.local.remove(syncStateKey(calendarId));
}

/** @implements {import("../sync/sync-engine.js").EventCache} */
export class ThunderbirdCalendarCache {
  #calendarId;
  #getUserAddress;
  #log;
  // Listing a large calendar is slow, so the listing is kept until a write.
  #storedItems = null;

  /**
   * @param {object} dependencies
   * @param {string} dependencies.calendarId - the Thunderbird calendar's id.
   * @param {() => string|null} dependencies.getUserAddress
   * @param {{info: Function, warn: Function}} dependencies.log
   */
  constructor({ calendarId, getUserAddress, log }) {
    this.#calendarId = calendarId;
    this.#getUserAddress = getUserAddress;
    this.#log = log;
  }

  async getAll() {
    if (this.#storedItems === null) {
      const items = await browser.snowbirdCalendar.listItems(this.#calendarId);
      // Only items Snowbird wrote carry a server id.
      this.#storedItems = items.filter((item) => item.sourceId);
    }
    return this.#storedItems;
  }

  async put(events) {
    const eventsToStore = withoutUidClashLosers(events, await this.getAll(), (message) =>
      this.#log.warn(message),
    );
    const userAddress = this.#getUserAddress();
    await this.#applyChanges({
      upsertICalendarTexts: eventsToStore.map((event) =>
        convertEventToICalendar(event, { userAddress }),
      ),
      deleteItemIds: [],
    });
  }

  async remove(sourceIds) {
    const sourceIdsToRemove = new Set(sourceIds);
    const itemIds = (await this.getAll())
      .filter((storedItem) => sourceIdsToRemove.has(storedItem.sourceId))
      .map((storedItem) => storedItem.id);
    await this.#applyChanges({ upsertICalendarTexts: [], deleteItemIds: itemIds });
  }

  async getState() {
    const stored = await browser.storage.local.get(this.#stateKey);
    return stored[this.#stateKey] ?? null;
  }

  async setState(state) {
    await browser.storage.local.set({ [this.#stateKey]: state });
  }

  /** Empties the calendar and forgets the sync state, for a full new sync. */
  async clear() {
    const sourceIds = (await this.getAll()).map((storedItem) => storedItem.sourceId);
    await this.remove(sourceIds);
    await removeSyncState(this.#calendarId);
  }

  get #stateKey() {
    return syncStateKey(this.#calendarId);
  }

  async #applyChanges(changes) {
    this.#storedItems = null;
    const { unreadableTextCount } = await browser.snowbirdCalendar.applyChanges(
      this.#calendarId,
      changes,
    );
    if (unreadableTextCount > 0) {
      this.#log.warn(
        `Thunderbird could not read ${unreadableTextCount} event(s); they are not shown`,
      );
    }
  }
}
