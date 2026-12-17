/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { convertOwaItem } from "../src/connection/owa/owa-event-converter.js";
import { loadFixtureItems } from "./helpers/test-support.js";

const USER_ADDRESS = "una.user@example.com";

async function convertFixtureItems(fileName, options = { userAddress: USER_ADDRESS }) {
  const owaItems = await loadFixtureItems(fileName);
  return new Map(owaItems.map((owaItem) => [owaItem.ItemId.Id, convertOwaItem(owaItem, options)]));
}

describe("converting single events", () => {
  it("converts a meeting's plain fields", async () => {
    const events = await convertFixtureItems("get-item-single-events.json");
    const meeting = events.get("item-meeting");

    assert.equal(meeting.id, "uid-item-meeting");
    assert.equal(meeting.sourceId, "item-meeting");
    assert.equal(meeting.title, "Project review");
    assert.equal(meeting.location, "Room 4.12");
    assert.equal(meeting.descriptionText, "Agenda & notes");
    assert.match(meeting.descriptionHtml, /<p>Agenda &amp; notes<\/p>/);
    assert.equal(meeting.start, "2026-11-05T14:00:00+00:00");
    assert.equal(meeting.end, "2026-11-05T15:00:00+00:00");
    assert.equal(meeting.timeZone, "Europe/London");
    assert.equal(meeting.isAllDay, false);
    assert.equal(meeting.status, "confirmed");
    assert.equal(meeting.showAs, "busy");
    assert.equal(meeting.privacy, "public");
    assert.deepEqual(meeting.categories, ["Projects", "Quarterly"]);
    assert.deepEqual(meeting.organizer, {
      name: "Olive Organiser",
      email: "olive.organiser@example.com",
    });
    assert.equal(meeting.lastModified, "2026-11-02T09:15:00+00:00");
    assert.equal(meeting.recurrence, null);
    assert.deepEqual(meeting.cancelledOccurrences, []);
    assert.deepEqual(meeting.changedOccurrences, []);
  });

  it("converts attendees with their roles and responses", async () => {
    const events = await convertFixtureItems("get-item-single-events.json");
    const responsesByEmail = Object.fromEntries(
      events
        .get("item-meeting")
        .attendees.map((attendee) => [attendee.email, [attendee.role, attendee.response]]),
    );

    assert.deepEqual(responsesByEmail, {
      "olive.organiser@example.com": ["required", "accepted"],
      "una.user@example.com": ["required", "tentative"],
      "derek.decliner@example.com": ["required", "declined"],
      "opal.optional@example.com": ["optional", "none"],
      "alan.accepter@example.com": ["optional", "accepted"],
    });
  });

  it("takes the user's own response from the matching attendee when MyResponseType is missing", async () => {
    const events = await convertFixtureItems("get-item-single-events.json");

    assert.equal(events.get("item-meeting").myResponse, "tentative");
  });

  it("uses MyResponseType when the server sends it", async () => {
    const events = await convertFixtureItems("get-item-single-events.json");

    assert.equal(events.get("item-private").myResponse, "organizer");
    assert.equal(events.get("item-new-york").myResponse, "accepted");
    assert.equal(events.get("item-cancelled").myResponse, "none");
  });

  it("reads the location from EnhancedLocation or from Location", async () => {
    const events = await convertFixtureItems("get-item-single-events.json");
    const located = (locationField) =>
      convertOwaItem({ ItemId: { Id: "item-1" }, [locationField]: { DisplayName: "Room 1" } });

    assert.equal(events.get("item-meeting").location, "Room 4.12");
    assert.equal(located("EnhancedLocation").location, "Room 1");
    assert.equal(located("Location").location, "Room 1");
  });

  it("reports no response when the user's address is unknown", async () => {
    const events = await convertFixtureItems("get-item-single-events.json", { userAddress: null });

    assert.equal(events.get("item-meeting").myResponse, "none");
  });

  it("converts an all-day event that shows as free", async () => {
    const events = await convertFixtureItems("get-item-single-events.json");
    const holiday = events.get("item-all-day");

    assert.equal(holiday.isAllDay, true);
    assert.equal(holiday.start, "2026-12-24T00:00:00+00:00");
    assert.equal(holiday.end, "2026-12-25T00:00:00+00:00");
    assert.equal(holiday.showAs, "free");
  });

  it("marks a cancelled event", async () => {
    const events = await convertFixtureItems("get-item-single-events.json");

    assert.equal(events.get("item-cancelled").status, "cancelled");
  });

  it("converts sensitivity to privacy, and treats out-of-office as busy", async () => {
    const events = await convertFixtureItems("get-item-single-events.json");

    assert.equal(events.get("item-private").privacy, "private");
    assert.equal(events.get("item-private").showAs, "busy");
    assert.equal(events.get("item-new-york").privacy, "confidential");
  });
});

describe("converting time zones", () => {
  it("maps a Windows time zone name to IANA and gives times that zone's offset", async () => {
    const events = await convertFixtureItems("get-item-single-events.json");
    const call = events.get("item-new-york");

    assert.equal(call.timeZone, "America/New_York");
    assert.equal(call.start, "2026-07-14T10:00:00-04:00");
    assert.equal(call.end, "2026-07-14T11:00:00-04:00");
  });

  it("keeps a name that is already an IANA name", () => {
    const event = convertOwaItem({
      ItemId: { Id: "item-1" },
      Start: "2026-01-10T09:00:00Z",
      End: "2026-01-10T10:00:00Z",
      StartTimeZone: { Id: "Europe/Berlin" },
    });

    assert.equal(event.timeZone, "Europe/Berlin");
    assert.equal(event.start, "2026-01-10T10:00:00+01:00");
  });

  it("falls back to UTC and warns when the time zone is unknown", () => {
    const warnings = [];
    const event = convertOwaItem(
      {
        ItemId: { Id: "item-1" },
        Start: "2026-01-10T09:00:00Z",
        End: "2026-01-10T10:00:00Z",
        StartTimeZone: { Id: "Middle Earth Standard Time" },
      },
      { warn: (message) => warnings.push(message) },
    );

    assert.equal(event.timeZone, "UTC");
    assert.equal(event.start, "2026-01-10T09:00:00Z");
    assert.equal(warnings.length, 1);
  });

  it("uses the item id when the item has no UID", () => {
    const event = convertOwaItem({ ItemId: { Id: "item-1" }, Start: "2026-01-10T09:00:00Z" });

    assert.equal(event.id, "item-1");
  });
});

describe("converting recurrence patterns", () => {
  const NO_END = { count: null, until: null };

  it("converts a daily pattern with a number of occurrences", async () => {
    const events = await convertFixtureItems("get-item-recurrence-patterns.json");

    assert.deepEqual(events.get("item-daily").recurrence, {
      frequency: "daily",
      interval: 2,
      daysOfWeek: [],
      weekStart: "MO",
      weekOfMonth: null,
      dayOfMonth: null,
      monthOfYear: null,
      count: 10,
      until: null,
    });
  });

  it("converts a weekly pattern with an end date", async () => {
    const events = await convertFixtureItems("get-item-recurrence-patterns.json");

    assert.deepEqual(events.get("item-weekly").recurrence, {
      frequency: "weekly",
      interval: 1,
      daysOfWeek: ["MO", "WE"],
      weekStart: "MO",
      weekOfMonth: null,
      dayOfMonth: null,
      monthOfYear: null,
      count: null,
      until: "2027-03-31",
    });
  });

  it("converts an absolute monthly pattern", async () => {
    const events = await convertFixtureItems("get-item-recurrence-patterns.json");

    assert.deepEqual(events.get("item-absolute-monthly").recurrence, {
      frequency: "monthly",
      interval: 1,
      daysOfWeek: [],
      weekStart: "MO",
      weekOfMonth: null,
      dayOfMonth: 15,
      monthOfYear: null,
      ...NO_END,
    });
  });

  it("converts a relative monthly pattern on the last week", async () => {
    const events = await convertFixtureItems("get-item-recurrence-patterns.json");

    assert.deepEqual(events.get("item-relative-monthly").recurrence, {
      frequency: "monthly",
      interval: 3,
      daysOfWeek: ["TU"],
      weekStart: "MO",
      weekOfMonth: -1,
      dayOfMonth: null,
      monthOfYear: null,
      ...NO_END,
    });
  });

  it("converts an absolute yearly pattern, which has no interval", async () => {
    const events = await convertFixtureItems("get-item-recurrence-patterns.json");

    assert.deepEqual(events.get("item-absolute-yearly").recurrence, {
      frequency: "yearly",
      interval: 1,
      daysOfWeek: [],
      weekStart: "MO",
      weekOfMonth: null,
      dayOfMonth: 12,
      monthOfYear: 6,
      ...NO_END,
    });
  });

  it("converts a relative yearly pattern on a group of days", async () => {
    const events = await convertFixtureItems("get-item-recurrence-patterns.json");

    assert.deepEqual(events.get("item-relative-yearly").recurrence, {
      frequency: "yearly",
      interval: 1,
      daysOfWeek: ["MO", "TU", "WE", "TH", "FR"],
      weekStart: "MO",
      weekOfMonth: 1,
      dayOfMonth: null,
      monthOfYear: 5,
      ...NO_END,
    });
  });

  it("takes the week start from FirstDayOfWeek and defaults to Monday", async () => {
    const [, weeklyItem] = await loadFixtureItems("get-item-recurrence-patterns.json");
    weeklyItem.Recurrence.RecurrencePattern.FirstDayOfWeek = "Sunday";
    const weekStartOf = (owaItem) => convertOwaItem(owaItem).recurrence.weekStart;

    assert.equal(weekStartOf(weeklyItem), "SU");
    delete weeklyItem.Recurrence.RecurrencePattern.FirstDayOfWeek;
    assert.equal(weekStartOf(weeklyItem), "MO");
  });

  it("treats an unknown pattern as a single event and warns", () => {
    const warnings = [];
    const event = convertOwaItem(
      {
        ItemId: { Id: "item-1" },
        Start: "2026-01-10T09:00:00Z",
        Recurrence: { RecurrencePattern: { __type: "LunarRecurrence:#Exchange" } },
      },
      { warn: (message) => warnings.push(message) },
    );

    assert.equal(event.recurrence, null);
    assert.equal(warnings.length, 1);
  });
});

describe("converting cancelled and changed occurrences", () => {
  async function convertSeries() {
    const [seriesItem] = await loadFixtureItems("get-item-series-with-exceptions.json");
    const occurrenceItems = await loadFixtureItems("get-item-changed-occurrence.json");
    return convertOwaItem(seriesItem, {
      userAddress: USER_ADDRESS,
      occurrenceItemsById: new Map(occurrenceItems.map((owaItem) => [owaItem.ItemId.Id, owaItem])),
    });
  }

  it("lists the original start of each cancelled occurrence", async () => {
    const series = await convertSeries();

    assert.deepEqual(series.cancelledOccurrences, ["2026-11-17T10:00:00+00:00"]);
  });

  it("gives each changed occurrence its full details and original start", async () => {
    const series = await convertSeries();
    const [movedOccurrence] = series.changedOccurrences;

    assert.equal(series.changedOccurrences.length, 1);
    assert.equal(movedOccurrence.originalStart, "2026-11-10T10:00:00+00:00");
    assert.equal(movedOccurrence.start, "2026-11-11T15:00:00+00:00");
    assert.equal(movedOccurrence.title, "Weekly catch-up (moved)");
    assert.equal(movedOccurrence.location, "Room 2.01");
    assert.equal(movedOccurrence.id, series.id);
    assert.equal(movedOccurrence.recurrence, null);
  });

  it("leaves out a changed occurrence that has no original start, and warns", async () => {
    const [seriesItem] = await loadFixtureItems("get-item-series-with-exceptions.json");
    const [occurrenceItem] = await loadFixtureItems("get-item-changed-occurrence.json");
    delete occurrenceItem.RecurrenceId;
    delete seriesItem.ModifiedOccurrences[0].OriginalStart;
    const warnings = [];

    const series = convertOwaItem(seriesItem, {
      occurrenceItemsById: new Map([[occurrenceItem.ItemId.Id, occurrenceItem]]),
      warn: (message) => warnings.push(message),
    });

    assert.deepEqual(series.changedOccurrences, []);
    assert.equal(warnings.length, 1);
  });

  it("leaves out a changed occurrence whose details are missing, and warns", async () => {
    const [seriesItem] = await loadFixtureItems("get-item-series-with-exceptions.json");
    const warnings = [];
    const series = convertOwaItem(seriesItem, { warn: (message) => warnings.push(message) });

    assert.deepEqual(series.changedOccurrences, []);
    assert.equal(warnings.length, 1);
  });
});
