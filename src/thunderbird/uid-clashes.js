/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A Thunderbird calendar holds one item per UID. If several server items
// share a UID, the most recently modified one is displayed and the others
// are kept hidden, ready to take its place the moment it is deleted.

/**
 * A stored item, displayed or hidden.
 *
 * @typedef {object} StoredItem
 * @property {string} id - the UID.
 * @property {string} sourceId
 * @property {string|null} lastModified
 * @property {string|null} [title]
 */

/**
 * @typedef {StoredItem & {event: import("../connection/calendar-source.js").CalendarEvent|null}} HiddenEvent
 *   `event` is null for an item that was displayed before it lost its place;
 *   its details are fetched again if it is ever needed.
 */

// An item with no modification time counts as older than any that has one.
const OLDEST_TIME = Number.NEGATIVE_INFINITY;

function timeOf(lastModified) {
  return lastModified ? Date.parse(lastModified) : OLDEST_TIME;
}

function isNewer(firstLastModified, secondLastModified) {
  return timeOf(firstLastModified) > timeOf(secondLastModified);
}

function newestOf(storedItems) {
  return storedItems.reduce((newest, storedItem) =>
    isNewer(storedItem.lastModified, newest.lastModified) ? storedItem : newest,
  );
}

function hiddenEventFrom(storedItem, event) {
  return {
    id: storedItem.id,
    sourceId: storedItem.sourceId,
    lastModified: storedItem.lastModified ?? null,
    title: storedItem.title ?? null,
    event,
  };
}

/**
 * Decides which of the events about to be stored are displayed.
 *
 * @param {import("../connection/calendar-source.js").CalendarEvent[]} events
 * @param {StoredItem[]} displayedItems - what the calendar shows now.
 * @param {HiddenEvent[]} hiddenEvents - what is hidden now.
 * @param {(message: string) => void} warn
 * @returns {{eventsToDisplay: import("../connection/calendar-source.js").CalendarEvent[],
 *   hiddenEvents: HiddenEvent[]}} at most one event to display per UID, and
 *   the new hidden list.
 */
export function planStoring(events, displayedItems, hiddenEvents, warn) {
  const incomingSourceIds = new Set(events.map((event) => event.sourceId));
  // An event stored again is placed afresh.
  const nextHiddenEvents = hiddenEvents.filter(
    (hiddenEvent) => !incomingSourceIds.has(hiddenEvent.sourceId),
  );
  // What will be displayed for each UID, with the event when it is in this batch.
  const holderByUid = new Map(
    displayedItems.map((displayedItem) => [displayedItem.id, { item: displayedItem, event: null }]),
  );
  const eventToDisplayByUid = new Map();
  const display = (event) => {
    holderByUid.set(event.id, { item: event, event });
    eventToDisplayByUid.set(event.id, event);
  };

  for (const event of events) {
    const holder = holderByUid.get(event.id);
    const isClash = holder !== undefined && holder.item.sourceId !== event.sourceId;
    if (!isClash) {
      display(event);
      continue;
    }
    warn(`Two server items share the UID of "${event.id}"; showing the most recently modified`);
    if (isNewer(event.lastModified, holder.item.lastModified)) {
      // A displayed item that is also in this batch is placed when its own
      // turn comes; hiding its old version too would list it twice.
      const isHolderStillToCome =
        holder.event === null && incomingSourceIds.has(holder.item.sourceId);
      if (!isHolderStillToCome) {
        nextHiddenEvents.push(hiddenEventFrom(holder.item, holder.event));
      }
      display(event);
    } else {
      nextHiddenEvents.push(hiddenEventFrom(event, event));
    }
  }
  return { eventsToDisplay: [...eventToDisplayByUid.values()], hiddenEvents: nextHiddenEvents };
}

/**
 * Decides what happens when server items are deleted.
 *
 * @param {string[]} sourceIds - the deleted items.
 * @param {StoredItem[]} displayedItems
 * @param {HiddenEvent[]} hiddenEvents
 * @returns {{itemIdsToDelete: string[], hiddenEventsToDisplay: HiddenEvent[],
 *   hiddenEvents: HiddenEvent[]}} the calendar items to delete, the hidden
 *   events that take a deleted item's place (no longer in the hidden list),
 *   and the new hidden list.
 */
export function planRemoving(sourceIds, displayedItems, hiddenEvents) {
  const removedSourceIds = new Set(sourceIds);
  let nextHiddenEvents = hiddenEvents.filter(
    (hiddenEvent) => !removedSourceIds.has(hiddenEvent.sourceId),
  );
  const itemIdsToDelete = [];
  const hiddenEventsToDisplay = [];
  for (const displayedItem of displayedItems) {
    if (!removedSourceIds.has(displayedItem.sourceId)) {
      continue;
    }
    const hiddenWithSameUid = nextHiddenEvents.filter(
      (hiddenEvent) => hiddenEvent.id === displayedItem.id,
    );
    if (hiddenWithSameUid.length === 0) {
      itemIdsToDelete.push(displayedItem.id);
      continue;
    }
    const replacement = newestOf(hiddenWithSameUid);
    hiddenEventsToDisplay.push(replacement);
    nextHiddenEvents = nextHiddenEvents.filter((hiddenEvent) => hiddenEvent !== replacement);
  }
  return { itemIdsToDelete, hiddenEventsToDisplay, hiddenEvents: nextHiddenEvents };
}
