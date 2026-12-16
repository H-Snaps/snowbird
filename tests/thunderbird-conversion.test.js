/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The parts of layer 3 that use no Thunderbird API.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import ICAL from "../src/vendor/ical.js";
import { convertOwaItem } from "../src/connection/owa/owa-event-converter.js";
import { convertEventToICalendar } from "../src/thunderbird/ical-converter.js";
import { planRemoving, planStoring } from "../src/thunderbird/uid-clashes.js";
import { loadFixtureItems } from "./helpers/test-support.js";

const USER_ADDRESS = "una.user@example.com";
const CONVERSION_OPTIONS = { userAddress: USER_ADDRESS };
const FOLDED_LINE_BREAK = /\r\n /g;

/** @returns {Promise<Map<string, string[]>>} unfolded iCalendar lines per item id. */
async function iCalendarLinesOfFixture(fileName) {
  const owaItems = await loadFixtureItems(fileName);
  return new Map(
    owaItems.map((owaItem) => {
      const event = convertOwaItem(owaItem, CONVERSION_OPTIONS);
      const iCalendarText = convertEventToICalendar(event, CONVERSION_OPTIONS);
      return [owaItem.ItemId.Id, iCalendarText.replace(FOLDED_LINE_BREAK, "").split("\r\n")];
    }),
  );
}

function mainEventOf(iCalendarText) {
  return new ICAL.Component(ICAL.parse(iCalendarText)).getFirstSubcomponent("vevent");
}

function htmlAlternativeOf(descriptionProperty) {
  const HTML_ALTERNATIVE_PREFIX = "data:text/html,";
  const alternative = descriptionProperty.getParameter("altrep");
  assert.ok(alternative.startsWith(HTML_ALTERNATIVE_PREFIX));
  return decodeURIComponent(alternative.slice(HTML_ALTERNATIVE_PREFIX.length));
}

function recurrenceRuleOf(lines) {
  return lines.find((line) => line.startsWith("RRULE:"));
}

describe("converting single events to iCalendar", () => {
  it("writes times as local times with the event's time zone", async () => {
    const lines = (await iCalendarLinesOfFixture("get-item-single-events.json")).get(
      "item-new-york",
    );

    assert.ok(lines.includes("DTSTART;TZID=America/New_York:20260714T100000"));
    assert.ok(lines.includes("DTEND;TZID=America/New_York:20260714T110000"));
  });

  it("writes an all-day event as dates", async () => {
    const lines = (await iCalendarLinesOfFixture("get-item-single-events.json")).get(
      "item-all-day",
    );

    assert.ok(lines.includes("DTSTART;VALUE=DATE:20261224"));
    assert.ok(lines.includes("DTEND;VALUE=DATE:20261225"));
    assert.ok(lines.includes("TRANSP:TRANSPARENT"));
  });

  it("writes attendees with their roles and answers", async () => {
    const lines = (await iCalendarLinesOfFixture("get-item-single-events.json")).get(
      "item-meeting",
    );

    assert.ok(lines.includes("ORGANIZER;CN=Olive Organiser:mailto:olive.organiser@example.com"));
    assert.ok(
      lines.includes(
        "ATTENDEE;CN=Derek Decliner;ROLE=REQ-PARTICIPANT;PARTSTAT=DECLINED:mailto:derek.decliner@example.com",
      ),
    );
    assert.ok(
      lines.includes(
        "ATTENDEE;CN=Opal Optional;ROLE=OPT-PARTICIPANT;PARTSTAT=NEEDS-ACTION:mailto:opal.optional@example.com",
      ),
    );
  });

  it("adds the user's own answer when the invitation does not list them", async () => {
    const lines = (await iCalendarLinesOfFixture("get-item-single-events.json")).get(
      "item-new-york",
    );

    assert.ok(
      lines.includes("ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:una.user@example.com"),
    );
  });

  it("adds no attendee for the user when they have not answered or are the organizer", async () => {
    const linesByItemId = await iCalendarLinesOfFixture("get-item-single-events.json");

    for (const itemId of ["item-all-day", "item-private"]) {
      const attendeeLines = linesByItemId.get(itemId).filter((line) => line.startsWith("ATTENDEE"));
      assert.deepEqual(attendeeLines, [], itemId);
    }
  });

  it("marks cancelled, private and confidential events", async () => {
    const linesByItemId = await iCalendarLinesOfFixture("get-item-single-events.json");

    assert.ok(linesByItemId.get("item-cancelled").includes("STATUS:CANCELLED"));
    assert.ok(linesByItemId.get("item-private").includes("CLASS:PRIVATE"));
    assert.ok(linesByItemId.get("item-new-york").includes("CLASS:CONFIDENTIAL"));
  });

  it("keeps the description as text, with the HTML form where Thunderbird looks for it", async () => {
    const [owaItem] = await loadFixtureItems("get-item-single-events.json");
    const event = convertOwaItem(owaItem, CONVERSION_OPTIONS);

    const description = mainEventOf(convertEventToICalendar(event)).getFirstProperty("description");

    assert.equal(description.getFirstValue(), "Agenda & notes");
    assert.equal(htmlAlternativeOf(description), event.descriptionHtml);
  });

  it("keeps a multi-line HTML body from adding properties or reminders", async () => {
    const [owaItem] = await loadFixtureItems("get-item-single-events.json");
    const event = convertOwaItem(owaItem, CONVERSION_OPTIONS);
    event.descriptionHtml = [
      "<html>",
      "<body>",
      "DTSTART:19990101T000000Z",
      "BEGIN:VALARM",
      "TRIGGER:-PT15M",
      "END:VALARM",
      "</body></html>",
    ].join("\r\n");

    const iCalendarText = convertEventToICalendar(event, CONVERSION_OPTIONS);
    const mainEvent = mainEventOf(iCalendarText);

    assert.equal(mainEvent.getAllSubcomponents("valarm").length, 0);
    assert.equal(mainEvent.getAllProperties("dtstart").length, 1);
    assert.equal(
      htmlAlternativeOf(mainEvent.getFirstProperty("description")),
      event.descriptionHtml,
    );
  });

  it("records the server item id and modification time for the cache", async () => {
    const lines = (await iCalendarLinesOfFixture("get-item-single-events.json")).get(
      "item-meeting",
    );

    assert.ok(lines.includes("UID:uid-item-meeting"));
    assert.ok(lines.includes("X-SNOWBIRD-SOURCE-ID:item-meeting"));
    assert.ok(lines.includes("X-SNOWBIRD-LAST-MODIFIED:2026-11-02T09:15:00+00:00"));
  });

  it("writes text that parses back, for every fixture", async () => {
    const fixtureNames = [
      "get-item-single-events.json",
      "get-item-recurrence-patterns.json",
      "get-item-series-with-exceptions.json",
    ];
    for (const fixtureName of fixtureNames) {
      for (const owaItem of await loadFixtureItems(fixtureName)) {
        const event = convertOwaItem(owaItem, CONVERSION_OPTIONS);
        const mainEvent = mainEventOf(convertEventToICalendar(event, CONVERSION_OPTIONS));
        assert.equal(mainEvent.getFirstPropertyValue("uid"), event.id);
      }
    }
  });

  it("never writes a reminder", async () => {
    for (const fileName of ["get-item-single-events.json", "get-item-recurrence-patterns.json"]) {
      for (const lines of (await iCalendarLinesOfFixture(fileName)).values()) {
        assert.equal(lines.includes("BEGIN:VALARM"), false);
      }
    }
  });
});

describe("converting recurrence to iCalendar", () => {
  const EXPECTED_RULE_BY_ITEM_ID = {
    "item-daily": "RRULE:FREQ=DAILY;COUNT=10;INTERVAL=2",
    // The last day is in British Summer Time, so its end is 22:59:59 UTC.
    "item-weekly": "RRULE:FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20270331T225959Z",
    "item-absolute-monthly": "RRULE:FREQ=MONTHLY;BYMONTHDAY=15",
    "item-relative-monthly": "RRULE:FREQ=MONTHLY;INTERVAL=3;BYDAY=-1TU",
    "item-absolute-yearly": "RRULE:FREQ=YEARLY;BYMONTHDAY=12;BYMONTH=6",
    "item-relative-yearly": "RRULE:FREQ=YEARLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=1;BYMONTH=5",
  };

  for (const [itemId, expectedRule] of Object.entries(EXPECTED_RULE_BY_ITEM_ID)) {
    it(`writes the rule of ${itemId}`, async () => {
      const lines = (await iCalendarLinesOfFixture("get-item-recurrence-patterns.json")).get(
        itemId,
      );

      assert.equal(recurrenceRuleOf(lines), expectedRule);
    });
  }

  async function ruleForDayOfMonth(dayOfMonth) {
    const [owaItem] = await loadFixtureItems("get-item-recurrence-patterns.json");
    const event = convertOwaItem(owaItem);
    event.recurrence = {
      ...event.recurrence,
      frequency: "monthly",
      interval: 1,
      count: null,
      dayOfMonth,
    };
    return recurrenceRuleOf(convertEventToICalendar(event).split("\r\n"));
  }

  it("writes a week start other than Monday as WKST", async () => {
    const [, weeklyItem] = await loadFixtureItems("get-item-recurrence-patterns.json");
    Object.assign(weeklyItem.Recurrence.RecurrencePattern, {
      Interval: 2,
      DaysOfWeek: "Sunday Monday",
      FirstDayOfWeek: "Sunday",
    });
    weeklyItem.Recurrence.RecurrenceRange = { __type: "NoEndRecurrence:#Exchange" };

    const lines = convertEventToICalendar(convertOwaItem(weeklyItem)).split("\r\n");

    assert.equal(recurrenceRuleOf(lines), "RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,MO;WKST=SU");
  });

  it("writes day 31 as the last day of the month", async () => {
    assert.equal(await ruleForDayOfMonth(31), "RRULE:FREQ=MONTHLY;BYMONTHDAY=-1");
  });

  it("writes day 30 as the last of the days that exist", async () => {
    assert.equal(await ruleForDayOfMonth(30), "RRULE:FREQ=MONTHLY;BYMONTHDAY=28,29,30;BYSETPOS=-1");
  });

  it("writes cancelled occurrences as exclusions and changed ones as exceptions", async () => {
    const [seriesItem] = await loadFixtureItems("get-item-series-with-exceptions.json");
    const occurrenceItems = await loadFixtureItems("get-item-changed-occurrence.json");
    const series = convertOwaItem(seriesItem, {
      ...CONVERSION_OPTIONS,
      occurrenceItemsById: new Map(occurrenceItems.map((owaItem) => [owaItem.ItemId.Id, owaItem])),
    });

    const lines = convertEventToICalendar(series, CONVERSION_OPTIONS).split("\r\n");

    assert.ok(lines.includes("RRULE:FREQ=WEEKLY;BYDAY=TU"));
    assert.ok(lines.includes("EXDATE;TZID=Europe/London:20261117T100000"));
    assert.equal(lines.filter((line) => line === "BEGIN:VEVENT").length, 2);
    assert.equal(lines.filter((line) => line === "UID:uid-item-series").length, 2);
    assert.ok(lines.includes("RECURRENCE-ID;TZID=Europe/London:20261110T100000"));
    assert.ok(lines.includes("DTSTART;TZID=Europe/London:20261111T150000"));
    assert.ok(lines.includes("SUMMARY:Weekly catch-up (moved)"));
  });
});

describe("items that share a UID", () => {
  const item = (id, sourceId, lastModified) => ({ id, sourceId, lastModified, title: sourceId });
  const sourceIdsOf = (items) => items.map((storedItem) => storedItem.sourceId);
  const ignoreWarnings = () => {};

  it("displays an event normally when its UID is not in use", () => {
    const events = [item("uid-1", "item-1", "2026-11-02T10:00:00Z")];

    const plan = planStoring(events, [], [], assert.fail);

    assert.deepEqual(plan.eventsToDisplay, events);
    assert.deepEqual(plan.hiddenEvents, []);
  });

  it("lets an event replace its own earlier version", () => {
    const events = [item("uid-1", "item-1", "2026-11-02T10:00:00Z")];
    const displayedItems = [item("uid-1", "item-1", "2026-11-01T10:00:00Z")];

    const plan = planStoring(events, displayedItems, [], assert.fail);

    assert.deepEqual(plan.eventsToDisplay, events);
    assert.deepEqual(plan.hiddenEvents, []);
  });

  it("hides an event that is older than the displayed item with its UID, and logs it", () => {
    const warnings = [];
    const olderEvent = item("uid-1", "item-2", "2026-11-01T10:00:00Z");
    const displayedItems = [item("uid-1", "item-1", "2026-11-02T10:00:00Z")];

    const plan = planStoring([olderEvent], displayedItems, [], (message) => warnings.push(message));

    assert.deepEqual(plan.eventsToDisplay, []);
    assert.deepEqual(sourceIdsOf(plan.hiddenEvents), ["item-2"]);
    assert.equal(plan.hiddenEvents[0].event, olderEvent);
    assert.equal(warnings.length, 1);
  });

  it("displays a newer event and hides the item it replaces", () => {
    const newerEvent = item("uid-1", "item-2", "2026-11-03T10:00:00Z");
    const displayedItems = [item("uid-1", "item-1", "2026-11-02T10:00:00Z")];

    const plan = planStoring([newerEvent], displayedItems, [], ignoreWarnings);

    assert.deepEqual(plan.eventsToDisplay, [newerEvent]);
    assert.deepEqual(sourceIdsOf(plan.hiddenEvents), ["item-1"]);
    // The replaced item's details are not at hand; they are fetched if needed.
    assert.equal(plan.hiddenEvents[0].event, null);
  });

  it("displays only the newest of two clashing events in one batch and keeps the other", () => {
    const olderEvent = item("uid-1", "item-1", "2026-11-02T10:00:00Z");
    const newerEvent = item("uid-1", "item-2", "2026-11-03T10:00:00Z");

    const plan = planStoring([olderEvent, newerEvent], [], [], ignoreWarnings);

    assert.deepEqual(plan.eventsToDisplay, [newerEvent]);
    assert.equal(plan.hiddenEvents[0].event, olderEvent);
  });

  it("lists a displayed item once when it and a newer clashing event arrive together", () => {
    const displayedItems = [item("uid-1", "item-1", "2026-11-01T10:00:00Z")];
    const updatedEvent = item("uid-1", "item-1", "2026-11-02T10:00:00Z");
    const newerEvent = item("uid-1", "item-2", "2026-11-03T10:00:00Z");

    // A newest-first listing delivers the newer event first.
    const plan = planStoring([newerEvent, updatedEvent], displayedItems, [], ignoreWarnings);

    assert.deepEqual(plan.eventsToDisplay, [newerEvent]);
    assert.deepEqual(sourceIdsOf(plan.hiddenEvents), ["item-1"]);
    assert.equal(plan.hiddenEvents[0].event, updatedEvent);
  });

  it("treats an item with no modification time as the oldest", () => {
    const datedEvent = item("uid-1", "item-2", "1999-01-01T00:00:00Z");
    const displayedItems = [item("uid-1", "item-1", null)];

    const plan = planStoring([datedEvent], displayedItems, [], ignoreWarnings);

    assert.deepEqual(plan.eventsToDisplay, [datedEvent]);
  });

  it("shows the newest hidden item straight away when the displayed one is deleted", () => {
    const displayedItems = [item("uid-1", "item-3", "2026-11-03T10:00:00Z")];
    const hiddenEvents = [
      { ...item("uid-1", "item-1", "2026-11-01T10:00:00Z"), event: null },
      { ...item("uid-1", "item-2", "2026-11-02T10:00:00Z"), event: null },
    ];

    const plan = planRemoving(["item-3"], displayedItems, hiddenEvents);

    assert.deepEqual(plan.itemIdsToDelete, []);
    assert.deepEqual(sourceIdsOf(plan.hiddenEventsToDisplay), ["item-2"]);
    assert.deepEqual(sourceIdsOf(plan.hiddenEvents), ["item-1"]);
  });

  it("deletes the calendar item when nothing else has its UID", () => {
    const displayedItems = [item("uid-1", "item-1", "2026-11-03T10:00:00Z")];

    const plan = planRemoving(["item-1"], displayedItems, []);

    assert.deepEqual(plan.itemIdsToDelete, ["uid-1"]);
    assert.deepEqual(plan.hiddenEventsToDisplay, []);
  });

  it("forgets a hidden item that is deleted, leaving the displayed one alone", () => {
    const displayedItems = [item("uid-1", "item-2", "2026-11-03T10:00:00Z")];
    const hiddenEvents = [{ ...item("uid-1", "item-1", "2026-11-01T10:00:00Z"), event: null }];

    const plan = planRemoving(["item-1"], displayedItems, hiddenEvents);

    assert.deepEqual(plan.itemIdsToDelete, []);
    assert.deepEqual(plan.hiddenEvents, []);
  });

  it("does not replace a deleted item with one deleted at the same time", () => {
    const displayedItems = [item("uid-1", "item-2", "2026-11-03T10:00:00Z")];
    const hiddenEvents = [{ ...item("uid-1", "item-1", "2026-11-01T10:00:00Z"), event: null }];

    const plan = planRemoving(["item-1", "item-2"], displayedItems, hiddenEvents);

    assert.deepEqual(plan.itemIdsToDelete, ["uid-1"]);
    assert.deepEqual(plan.hiddenEventsToDisplay, []);
  });
});
