/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Runs the real background script against fake WebExtension APIs and a fake
// server. This checks the wiring only; behaviour inside Thunderbird itself is
// covered by docs/manual-tests.md.

import assert from "node:assert/strict";
import { before, describe, it, mock } from "node:test";

import { FakeOwaServer } from "./helpers/fake-owa-server.js";
import { FakeThunderbird } from "./helpers/fake-thunderbird.js";
import { minutesAfterStart, settle } from "./helpers/test-support.js";

const EVENT_COUNT = 6;
const EARLIER_CALENDAR_ID = "thunderbird-calendar-earlier";

const server = new FakeOwaServer();
const thunderbird = new FakeThunderbird(server);

function onlyCalendar() {
  assert.equal(thunderbird.calendars.size, 1);
  return [...thunderbird.calendars.values()][0];
}

function storedSettings() {
  return thunderbird.storedValues.get("settings");
}

// The steps build on each other, like a user's first hour with the add-on.
describe("background script", () => {
  before(async () => {
    // The periodic check and long timers must not keep the test process alive.
    mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
    globalThis.browser = thunderbird.browser;
    globalThis.fetch = server.fetch;
    Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });
    // A calendar filled by an earlier version, holding an item it shouldn't.
    thunderbird.calendars.set(EARLIER_CALENDAR_ID, {
      name: "una.user@example.com",
      itemsById: new Map([
        ["uid-stale", { sourceId: "item-stale-occurrence", lastModified: null, title: "Stale" }],
      ]),
    });
    thunderbird.storedValues.set("settings", { calendarId: EARLIER_CALENDAR_ID });
    for (let number = 1; number <= EVENT_COUNT; number += 1) {
      server.putSimpleEvent(`item-${number}`, minutesAfterStart(number));
    }
    await import("../src/thunderbird/background.js");
    await settle();
  });

  it("does nothing before the user has signed in", async () => {
    const reply = await thunderbird.sendCommand("getStatus");

    assert.equal(reply.status.signInState, "signedOut");
    assert.equal(thunderbird.openedWindows.length, 0);
    assert.equal(server.requests.length, 0);
  });

  it("signs in through a popup window in its own cookie container", async () => {
    const reply = await thunderbird.sendCommand("signIn");

    assert.equal(reply.errorMessage, undefined);
    const [signInWindow] = thunderbird.openedWindows;
    assert.equal(signInWindow.type, "popup");
    assert.equal(signInWindow.url, "https://outlook.office.com/mail/");
    assert.equal(signInWindow.cookieStoreId, "firefox-container-1");
    assert.equal(signInWindow.state, undefined);
    assert.equal(reply.status.signInState, "signedIn");
    assert.equal(reply.status.accountAddress, "una.user@example.com");
    assert.equal(storedSettings().isSignedOut, false);
  });

  it("empties a calendar filled by an earlier version and fills it afresh", async () => {
    await thunderbird.sendCommand("syncNow");

    assert.equal(onlyCalendar().itemsById.has("uid-stale"), false);
    assert.equal(storedSettings().calendarId, EARLIER_CALENDAR_ID);
    assert.equal(storedSettings().cacheFormatVersion, 2);
  });

  it("names the calendar after the account and fills it", async () => {
    const reply = await thunderbird.sendCommand("syncNow");

    assert.equal(reply.errorMessage, undefined);
    assert.equal(onlyCalendar().name, "una.user@example.com");
    assert.equal(onlyCalendar().itemsById.size, EVENT_COUNT);
    assert.equal(reply.status.cachedEventCount, EVENT_COUNT);
    assert.ok(reply.status.lastSuccessfulSyncTime);
    assert.equal(reply.status.lastError, null);
    assert.ok(storedSettings().calendarId);
  });

  it("removes a deleted event at the next sync", async () => {
    server.removeItem("item-2");

    await thunderbird.sendCommand("syncNow");

    assert.equal(onlyCalendar().itemsById.has("uid-item-2"), false);
    assert.equal(onlyCalendar().itemsById.size, EVENT_COUNT - 1);
  });

  it("renews an expired token in a minimised window without the user", async () => {
    const windowCountBefore = thunderbird.openedWindows.length;
    server.expireAllAccessTokens();
    server.putSimpleEvent("item-new", minutesAfterStart(100));

    const reply = await thunderbird.sendCommand("syncNow");

    assert.equal(reply.errorMessage, undefined);
    assert.equal(thunderbird.openedWindows.length, windowCountBefore + 1);
    assert.equal(thunderbird.openedWindows.at(-1).state, "minimized");
    assert.ok(onlyCalendar().itemsById.has("uid-item-new"));
  });

  it("rejects an invalid check interval", async () => {
    const reply = await thunderbird.sendCommand("saveSettings", {
      settings: { baseUrl: "https://outlook.office.com/owa/", checkIntervalMinutes: 0 },
    });

    assert.match(reply.errorMessage, /at least 1/);
    assert.equal(reply.status.checkIntervalMinutes, 1);
  });

  it("saves sanitised responses when the developer setting is on", async () => {
    await thunderbird.sendCommand("saveSettings", {
      settings: {
        baseUrl: "https://outlook.office.com/owa/",
        checkIntervalMinutes: 2,
        saveSanitisedResponses: true,
      },
    });

    await thunderbird.sendCommand("syncNow");
    await settle();

    assert.ok(thunderbird.downloads.length > 0);
    assert.ok(
      thunderbird.downloads.every((download) => download.filename.startsWith("snowbird-fixtures/")),
    );
    assert.equal(thunderbird.downloads[0].saveAs, false);
    await thunderbird.sendCommand("saveSettings", {
      settings: {
        baseUrl: "https://outlook.office.com/owa/",
        checkIntervalMinutes: 1,
        saveSanitisedResponses: false,
      },
    });
  });

  it("rebuilds the calendar with a full sync", async () => {
    const reply = await thunderbird.sendCommand("rebuildCalendar");

    assert.equal(reply.errorMessage, undefined);
    assert.equal(onlyCalendar().itemsById.size, EVENT_COUNT);
  });

  it("creates a new calendar and syncs fully when the user deleted the old one", async () => {
    thunderbird.calendars.clear();

    await thunderbird.sendCommand("syncNow");

    assert.equal(onlyCalendar().itemsById.size, EVENT_COUNT);
  });

  it("shows the other item with the same UID straight away when the displayed one is deleted", async () => {
    const sharedUidItem = (itemId, minutes) => ({
      ItemId: { Id: itemId },
      UID: "uid-shared",
      Subject: `Subject of ${itemId}`,
      Start: "2026-11-05T14:00:00Z",
      End: "2026-11-05T15:00:00Z",
      LastModifiedTime: minutesAfterStart(minutes),
      StartTimeZone: { Id: "UTC" },
    });
    const displayedSourceId = () => onlyCalendar().itemsById.get("uid-shared")?.sourceId;

    server.putItem(sharedUidItem("item-first", 200));
    await thunderbird.sendCommand("syncNow");
    assert.equal(displayedSourceId(), "item-first");

    server.putItem(sharedUidItem("item-second", 201));
    await thunderbird.sendCommand("syncNow");
    assert.equal(displayedSourceId(), "item-second");
    assert.equal(onlyCalendar().itemsById.size, EVENT_COUNT + 1);

    // The first item's details were not kept, so they are fetched again.
    server.removeItem("item-second");
    await thunderbird.sendCommand("syncNow");
    assert.equal(displayedSourceId(), "item-first");
    assert.equal(onlyCalendar().itemsById.get("uid-shared").title, "Subject of item-first");

    server.removeItem("item-first");
    await thunderbird.sendCommand("syncNow");
    assert.equal(displayedSourceId(), undefined);
    assert.equal(onlyCalendar().itemsById.size, EVENT_COUNT);
  });

  it("shows a replacement at the next check when fetching it failed at first", async () => {
    const sharedUidItem = (itemId, minutes) => ({
      ItemId: { Id: itemId },
      UID: "uid-retried",
      Subject: `Subject of ${itemId}`,
      Start: "2026-11-05T14:00:00Z",
      End: "2026-11-05T15:00:00Z",
      LastModifiedTime: minutesAfterStart(minutes),
      StartTimeZone: { Id: "UTC" },
    });
    const displayedSourceId = () => onlyCalendar().itemsById.get("uid-retried")?.sourceId;
    server.putItem(sharedUidItem("item-kept", 210));
    await thunderbird.sendCommand("syncNow");
    server.putItem(sharedUidItem("item-newer", 211));
    await thunderbird.sendCommand("syncNow");

    server.removeItem("item-newer");
    server.failingItemIds.add("item-kept");
    await thunderbird.sendCommand("syncNow");
    assert.equal(displayedSourceId(), undefined);

    server.failingItemIds.clear();
    await thunderbird.sendCommand("syncNow");
    assert.equal(displayedSourceId(), "item-kept");

    server.removeItem("item-kept");
    await thunderbird.sendCommand("syncNow");
    assert.equal(onlyCalendar().itemsById.size, EVENT_COUNT);
  });

  it("reports a skipped event with its title after three failed checks", async () => {
    server.putSimpleEvent("item-1", minutesAfterStart(300), "Changed and unreadable");
    server.failingItemIds.add("item-1");

    await thunderbird.sendCommand("syncNow");
    const replyAfterOneFailure = await thunderbird.sendCommand("syncNow");
    const replyAfterThreeFailures = await thunderbird.sendCommand("syncNow");

    assert.deepEqual(replyAfterOneFailure.status.skippedEventTitles, []);
    assert.deepEqual(replyAfterThreeFailures.status.skippedEventTitles, ["Event item-1"]);
    assert.equal(replyAfterThreeFailures.errorMessage, undefined);

    server.failingItemIds.clear();
  });

  it("does not empty the calendar when a rebuild finds events can't be fetched", async () => {
    const allSourceIds = [...onlyCalendar().itemsById.values()].map(
      (storedItem) => storedItem.sourceId,
    );
    allSourceIds.forEach((sourceId) => server.failingItemIds.add(sourceId));

    const reply = await thunderbird.sendCommand("rebuildCalendar");
    server.failingItemIds.clear();

    assert.ok(reply.errorMessage);
    assert.equal(onlyCalendar().itemsById.size, EVENT_COUNT);
  });

  it("does not empty the calendar when a rebuild cannot reach the server", async () => {
    globalThis.navigator.onLine = false;

    const reply = await thunderbird.sendCommand("rebuildCalendar");
    globalThis.navigator.onLine = true;

    assert.match(reply.errorMessage, /offline/);
    assert.equal(onlyCalendar().itemsById.size, EVENT_COUNT);
  });

  it("keeps the events and notifies once when the user must sign in again", async () => {
    server.expireAllAccessTokens();
    thunderbird.hasValidSession = false;

    const syncPromise = thunderbird.sendCommand("syncNow");
    await settle();
    // The minimised window waits for a user who never comes.
    mock.timers.tick(60 * 1000);
    const reply = await syncPromise;
    const secondReply = await thunderbird.sendCommand("syncNow");

    assert.ok(reply.errorMessage);
    assert.equal(secondReply.status.signInState, "signInRequired");
    assert.equal(thunderbird.notifications.length, 1);
    assert.equal(onlyCalendar().itemsById.size, EVENT_COUNT);
  });

  it("recovers after the user signs in from the settings page", async () => {
    const reply = await thunderbird.sendCommand("signIn");
    await thunderbird.sendCommand("syncNow");

    assert.equal(reply.status.signInState, "signedIn");
  });

  it("signs out by clearing the session and stops syncing, keeping the events", async () => {
    const reply = await thunderbird.sendCommand("signOut");
    const requestCountAfterSignOut = server.requests.length;
    await thunderbird.sendCommand("syncNow");

    assert.equal(reply.status.signInState, "signedOut");
    assert.equal(thunderbird.hasContainer, false);
    assert.equal(storedSettings().isSignedOut, true);
    assert.equal(server.requests.length, requestCountAfterSignOut);
    assert.equal(onlyCalendar().itemsById.size, EVENT_COUNT);
  });

  it("gives another account a calendar of its own with a full sync", async () => {
    thunderbird.userAddress = "other.user@example.com";

    await thunderbird.sendCommand("signIn");
    const reply = await thunderbird.sendCommand("syncNow");

    assert.equal(reply.errorMessage, undefined);
    const calendarNames = [...thunderbird.calendars.values()].map((calendar) => calendar.name);
    assert.deepEqual(calendarNames, ["una.user@example.com", "other.user@example.com"]);
    const newCalendar = [...thunderbird.calendars.values()].at(-1);
    assert.equal(newCalendar.itemsById.size, EVENT_COUNT);
    assert.equal(storedSettings().accountAddress, "other.user@example.com");
  });
});
