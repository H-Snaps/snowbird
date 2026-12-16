/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A Thunderbird calendar holds one item per UID. If two server items share a
// UID, the most recently modified one is kept and the clash is logged.

function isNewer(firstLastModified, secondLastModified) {
  return Date.parse(firstLastModified ?? 0) > Date.parse(secondLastModified ?? 0);
}

/**
 * @param {import("../connection/calendar-source.js").CalendarEvent[]} events -
 *   the events about to be stored.
 * @param {{id: string, sourceId: string, lastModified: string|null}[]} storedItems -
 *   what the calendar already holds.
 * @param {(message: string) => void} warn
 * @returns {import("../connection/calendar-source.js").CalendarEvent[]} the
 *   events to store: at most one per UID, and none that would replace a newer
 *   item with the same UID from another server item.
 */
export function withoutUidClashLosers(events, storedItems, warn) {
  const holderByUid = new Map(storedItems.map((storedItem) => [storedItem.id, storedItem]));
  const winningEventByUid = new Map();
  for (const event of events) {
    const holder = holderByUid.get(event.id);
    const isClash = holder !== undefined && holder.sourceId !== event.sourceId;
    if (isClash) {
      warn(`Two server items share the UID of "${event.id}"; keeping the most recently modified`);
    }
    if (isClash && !isNewer(event.lastModified, holder.lastModified)) {
      continue;
    }
    holderByUid.set(event.id, event);
    winningEventByUid.set(event.id, event);
  }
  return [...winningEventByUid.values()];
}
