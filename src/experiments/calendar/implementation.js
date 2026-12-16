/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The only privileged code in Snowbird. It keeps one built-in local
// ("storage") calendar read-only for the user and writes events into it.

"use strict";

var { ExtensionCommon } = ChromeUtils.importESModule(
  "resource://gre/modules/ExtensionCommon.sys.mjs",
);
var { ExtensionUtils } = ChromeUtils.importESModule(
  "resource://gre/modules/ExtensionUtils.sys.mjs",
);
var { cal } = ChromeUtils.importESModule("resource:///modules/calendar/calUtils.sys.mjs");
var { CalIcsParser } = ChromeUtils.importESModule("resource:///modules/CalIcsParser.sys.mjs");

const LOCAL_CALENDAR_TYPE = "storage";
const LOCAL_CALENDAR_URI = "moz-storage-calendar://";
const SOURCE_ID_PROPERTY = "X-SNOWBIRD-SOURCE-ID";
const LAST_MODIFIED_PROPERTY = "X-SNOWBIRD-LAST-MODIFIED";
const NO_ITEM_LIMIT = 0;
const LOG_PREFIX = "Snowbird:";

function findCalendar(calendarId) {
  // Listing the calendars first makes the manager load them from the
  // preferences, so a calendar that exists is never mistaken for a deleted one.
  cal.manager.getCalendars();
  const calendar = calendarId ? cal.manager.getCalendarById(calendarId) : null;
  return calendar?.type === LOCAL_CALENDAR_TYPE ? calendar : null;
}

function requireCalendar(calendarId) {
  const calendar = findCalendar(calendarId);
  if (!calendar) {
    throw new ExtensionUtils.ExtensionError(`Calendar ${calendarId} does not exist`);
  }
  return calendar;
}

function createCalendar(name) {
  const calendar = cal.manager.createCalendar(
    LOCAL_CALENDAR_TYPE,
    Services.io.newURI(LOCAL_CALENDAR_URI),
  );
  // Properties are only saved once registering has given the calendar an id.
  cal.manager.registerCalendar(calendar);
  calendar.name = name;
  // Snowbird stores no reminders; alerts are another add-on's job.
  calendar.setProperty("suppressAlarms", true);
  calendar.readOnly = true;
  return calendar;
}

function parseItems(iCalendarText) {
  const parser = new CalIcsParser();
  // Without a listener the parser works synchronously. Changed occurrences
  // come back attached to their series.
  parser.parseString(iCalendarText);
  return parser.getItems();
}

async function upsertItem(calendar, item) {
  const storedItem = await calendar.getItem(item.id);
  if (storedItem) {
    // Unlike adding, modifying doesn't give the new item its calendar, and
    // the views ignore a changed item that has none.
    item.calendar = calendar;
    await calendar.modifyItem(item, storedItem);
  } else {
    await calendar.addItem(item);
  }
}

async function deleteItem(calendar, itemId) {
  const storedItem = await calendar.getItem(itemId);
  if (storedItem) {
    await calendar.deleteItem(storedItem);
  }
}

/**
 * The storage calendar refuses every write while it is read-only, so
 * read-only is lifted for the batch and always restored.
 */
async function writeToReadOnlyCalendar(calendar, write) {
  calendar.readOnly = false;
  calendar.startBatch();
  try {
    await write();
  } finally {
    calendar.endBatch();
    calendar.readOnly = true;
  }
}

// Thunderbird finds the API by this variable's name.
/* exported snowbirdCalendar */
var snowbirdCalendar = class extends ExtensionCommon.ExtensionAPI {
  getAPI() {
    return {
      snowbirdCalendar: {
        async ensureCalendar({ calendarId, name }) {
          const existingCalendar = findCalendar(calendarId);
          if (existingCalendar) {
            // Restores read-only if an earlier write was cut short.
            existingCalendar.readOnly = true;
            return { calendarId: existingCalendar.id, wasCreated: false };
          }
          return { calendarId: createCalendar(name).id, wasCreated: true };
        },

        async listItems(calendarId) {
          const items = await requireCalendar(calendarId).getItemsAsArray(
            Ci.calICalendar.ITEM_FILTER_ALL_ITEMS,
            NO_ITEM_LIMIT,
            null,
            null,
          );
          return items.map((item) => ({
            id: item.id,
            title: item.title ?? undefined,
            sourceId: item.getProperty(SOURCE_ID_PROPERTY) ?? undefined,
            lastModified: item.getProperty(LAST_MODIFIED_PROPERTY) ?? undefined,
          }));
        },

        async applyChanges(calendarId, { upsertICalendarTexts, deleteItemIds }) {
          const calendar = requireCalendar(calendarId);
          let unstoredEventCount = 0;
          await writeToReadOnlyCalendar(calendar, async () => {
            for (const iCalendarText of upsertICalendarTexts) {
              // One event Thunderbird can't read or store must not stop the
              // rest. The parser logs an unreadable text instead of throwing.
              try {
                const items = parseItems(iCalendarText);
                unstoredEventCount += items.length === 0 ? 1 : 0;
                for (const item of items) {
                  await upsertItem(calendar, item);
                }
              } catch (error) {
                unstoredEventCount += 1;
                console.warn(`${LOG_PREFIX} An event could not be stored: ${error.message}`);
              }
            }
            for (const itemId of deleteItemIds) {
              await deleteItem(calendar, itemId);
            }
          });
          return { unstoredEventCount };
        },
      },
    };
  }
};
