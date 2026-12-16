/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { readFile } from "node:fs/promises";
import { mock } from "node:test";

import { systemClock } from "../../src/connection/clock.js";
import { OwaCalendarSource } from "../../src/connection/owa/owa-calendar-source.js";
import { MAIN_CALENDAR_ID } from "../../src/connection/owa/owa-requests.js";
import { SyncEngine } from "../../src/sync/sync-engine.js";
import { createTimeLimitedFetch } from "../../src/sync/time-limits.js";
import { FakeOwaServer } from "./fake-owa-server.js";
import { FakeSignInHost } from "./fake-sign-in-host.js";
import { InMemoryCache } from "./in-memory-cache.js";

const FIXTURE_DIRECTORY = new URL("../fixtures/owa/", import.meta.url);
const FAKE_CLOCK_START = Date.parse("2026-11-02T12:00:00Z");

export const silentLog = { info: () => {}, warn: () => {} };

/** Collects log lines, for tests that check what was logged. */
export function createRecordingLog() {
  const messages = [];
  const record = (message) => messages.push(message);
  return { messages, info: record, warn: record };
}

/** @returns {Promise<object>} a parsed fixture from tests/fixtures/owa. */
export async function loadFixture(fileName) {
  return JSON.parse(await readFile(new URL(fileName, FIXTURE_DIRECTORY), "utf8"));
}

/** @returns {Promise<object[]>} the calendar items inside a GetItem fixture. */
export async function loadFixtureItems(fileName) {
  const fixture = await loadFixture(fileName);
  return fixture.Body.ResponseMessages.Items.flatMap((result) => result.Items);
}

/**
 * Replaces timers and the date with fakes. `systemClock` then runs on them.
 *
 * @param {import("node:test").TestContext} testContext
 */
export function useFakeClock(testContext) {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: FAKE_CLOCK_START });
  testContext.after(() => mock.timers.reset());
}

/** Lets pending promise callbacks and the fake server's replies run. */
export async function settle() {
  const SETTLE_ROUNDS = 50;
  for (let round = 0; round < SETTLE_ROUNDS; round += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Moves the fake clock forward and lets everything that fired finish. */
export async function advanceClock(durationMs) {
  await settle();
  mock.timers.tick(durationMs);
  await settle();
}

/**
 * Builds a fake server, a source connected to it, a cache and an engine.
 *
 * @param {object} [options]
 * @param {object} [options.log]
 * @param {number} [options.requestTimeLimitMs]
 * @param {number} [options.syncTimeLimitMs]
 */
export function createSyncSetup({ log = silentLog, requestTimeLimitMs, syncTimeLimitMs } = {}) {
  const server = new FakeOwaServer();
  const signInHost = new FakeSignInHost(server);
  const cache = new InMemoryCache();
  const createSource = () =>
    new OwaCalendarSource({
      fetch: createTimeLimitedFetch(server.fetch, systemClock, requestTimeLimitMs),
      clock: systemClock,
      signInHost,
      log,
    });
  const createEngine = (source) =>
    new SyncEngine({
      source,
      cache,
      calendarId: MAIN_CALENDAR_ID,
      clock: systemClock,
      log,
      syncTimeLimitMs,
    });
  const source = createSource();
  return {
    server,
    signInHost,
    cache,
    source,
    engine: createEngine(source),
    createSource,
    createEngine,
  };
}

/** @returns {string} an ISO time `minutes` after a fixed starting point. */
export function minutesAfterStart(minutes) {
  const MILLISECONDS_PER_MINUTE = 60 * 1000;
  return new Date(
    Date.parse("2026-10-01T00:00:00Z") + minutes * MILLISECONDS_PER_MINUTE,
  ).toISOString();
}
