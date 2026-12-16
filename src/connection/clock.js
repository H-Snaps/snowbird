/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The clock is passed into layers 1 and 2, so tests can control time.

export const MILLISECONDS_PER_SECOND = 1000;
export const MILLISECONDS_PER_MINUTE = 60 * MILLISECONDS_PER_SECOND;

/**
 * @typedef {object} Clock
 * @property {() => number} now - milliseconds since the epoch.
 * @property {(callback: () => void, delayMs: number) => unknown} setTimeout
 * @property {(handle: unknown) => void} clearTimeout
 */

/** @type {Clock} */
export const systemClock = Object.freeze({
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle),
});

/**
 * Waits, and gives up early when the signal aborts.
 *
 * @param {Clock} clock
 * @param {number} durationMs
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
export function sleep(clock, durationMs, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const stopWaiting = () => {
      clock.clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = clock.setTimeout(() => {
      signal?.removeEventListener("abort", stopWaiting);
      resolve();
    }, durationMs);
    signal?.addEventListener("abort", stopWaiting, { once: true });
  });
}
