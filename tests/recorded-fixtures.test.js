/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Runs responses recorded from a real account, sanitised and reduced, through
// the conversion. See tests/fixtures/owa/README.md for what was done to them.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { convertOwaItem } from "../src/connection/owa/owa-event-converter.js";
import { convertEventToICalendar } from "../src/thunderbird/ical-converter.js";
import ICAL from "../src/vendor/ical.js";
import { loadFixture, loadFixtureItems } from "./helpers/test-support.js";

// More than any recorded series needs for its changed occurrences to be reached.
const OCCURRENCES_TO_EXPAND = 200;

async function loadRecordedSeries() {
  const seriesItems = await loadFixtureItems("recorded-get-item-series.json");
  const occurrenceItems = await loadFixtureItems("recorded-get-item-occurrences.json");
  const occurrenceItemsById = new Map(
    occurrenceItems.map((owaItem) => [owaItem.ItemId.Id, owaItem]),
  );
  const warnings = [];
  const events = seriesItems.map((seriesItem) =>
    convertOwaItem(seriesItem, { occurrenceItemsById, warn: (message) => warnings.push(message) }),
  );
  return { seriesItems, events, warnings };
}

function recurrenceRuleOf(event) {
  return new ICAL.Component(ICAL.parse(convertEventToICalendar(event)))
    .getFirstSubcomponent("vevent")
    .getFirstPropertyValue("rrule")
    .toString();
}

describe("recorded responses", () => {
  it("convert without a warning", async () => {
    const { events, warnings } = await loadRecordedSeries();

    assert.equal(events.length, 3);
    assert.deepEqual(warnings, []);
  });

  it("give every series its changed occurrences", async () => {
    const { seriesItems, events } = await loadRecordedSeries();

    events.forEach((event, index) => {
      assert.equal(event.changedOccurrences.length, seriesItems[index].ModifiedOccurrences.length);
      assert.ok(event.changedOccurrences.length > 0);
    });
  });

  it("carry the location, the user's own answer and the week start", async () => {
    const { events } = await loadRecordedSeries();

    for (const event of events) {
      assert.notEqual(event.location, "");
      assert.equal(event.myResponse, "accepted");
      assert.equal(event.timeZone, "Europe/London");
    }
    assert.equal(events[0].recurrence.weekStart, "SU");
  });

  it("produce the recurrence rules of the recorded patterns", async () => {
    const { events } = await loadRecordedSeries();
    const rules = events.map((event) => recurrenceRuleOf(event).replace(/;UNTIL=[^;]+/, ""));

    assert.deepEqual(rules, [
      "FREQ=WEEKLY;BYDAY=MO,TU,TH,FR;WKST=SU",
      "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;WKST=SU",
      "FREQ=MONTHLY;INTERVAL=3;BYDAY=2TU",
    ]);
  });

  it("place every changed occurrence on its series' rule", async () => {
    const { events } = await loadRecordedSeries();

    for (const event of events) {
      const calendar = new ICAL.Component(ICAL.parse(convertEventToICalendar(event)));
      const [mainComponent, ...exceptionComponents] = calendar.getAllSubcomponents("vevent");
      const expansion = new ICAL.RecurExpansion({
        component: mainComponent,
        dtstart: mainComponent.getFirstPropertyValue("dtstart"),
      });
      const occurrenceStarts = new Set();
      for (let count = 0; count < OCCURRENCES_TO_EXPAND; count += 1) {
        const next = expansion.next();
        if (!next) {
          break;
        }
        occurrenceStarts.add(next.toString());
      }
      for (const exceptionComponent of exceptionComponents) {
        const originalStart = exceptionComponent.getFirstPropertyValue("recurrence-id").toString();
        assert.ok(occurrenceStarts.has(originalStart), `${originalStart} is not on the rule`);
      }
    }
  });

  it("list the series but not their changed occurrences", async () => {
    const listing = await loadFixture("recorded-find-item.json");
    const seriesItems = await loadFixtureItems("recorded-get-item-series.json");
    const occurrenceItems = await loadFixtureItems("recorded-get-item-occurrences.json");
    const [{ RootFolder: rootFolder }] = listing.Body.ResponseMessages.Items;
    const listedItemIds = rootFolder.Items.map((listedItem) => listedItem.ItemId.Id).sort();

    assert.deepEqual(listedItemIds, seriesItems.map((owaItem) => owaItem.ItemId.Id).sort());
    assert.equal(rootFolder.TotalItemsInView, listedItemIds.length);
    assert.ok(occurrenceItems.every((owaItem) => !listedItemIds.includes(owaItem.ItemId.Id)));
  });
});
