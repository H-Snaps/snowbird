/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Time limits, so one stalled request can never stop later syncs.

import { MILLISECONDS_PER_MINUTE } from "../connection/clock.js";

export const DEFAULT_REQUEST_TIME_LIMIT_MS = 2 * MILLISECONDS_PER_MINUTE;
export const DEFAULT_SYNC_TIME_LIMIT_MS = 5 * MILLISECONDS_PER_MINUTE;

export class TimeLimitError extends Error {
  /**
   * @param {string} type
   * @param {string} message
   */
  constructor(type, message) {
    super(message);
    this.name = this.constructor.name;
    this.type = type;
  }
}

export class RequestTimeLimitError extends TimeLimitError {
  constructor(limitMs) {
    super("RequestTimeLimit", `A request took longer than ${limitMs} ms`);
  }
}

export class SyncTimeLimitError extends TimeLimitError {
  constructor(limitMs) {
    super("SyncTimeLimit", `The sync took longer than ${limitMs} ms`);
  }
}

/**
 * Starts a timer that aborts with `error` when the limit passes. Aborting
 * `outerSignal` aborts it too.
 *
 * @param {import("../connection/clock.js").Clock} clock
 * @param {number} limitMs
 * @param {Error} error
 * @param {AbortSignal} [outerSignal]
 * @returns {{signal: AbortSignal, stop: () => void}} call `stop` when done.
 */
export function startTimeLimit(clock, limitMs, error, outerSignal) {
  const abortController = new AbortController();
  const abortWithOuterReason = () => abortController.abort(outerSignal.reason);
  if (outerSignal?.aborted) {
    abortWithOuterReason();
  }
  outerSignal?.addEventListener("abort", abortWithOuterReason, { once: true });
  const timer = clock.setTimeout(() => abortController.abort(error), limitMs);
  return {
    signal: abortController.signal,
    stop: () => {
      clock.clearTimeout(timer);
      outerSignal?.removeEventListener("abort", abortWithOuterReason);
    },
  };
}

/**
 * Settles like `promise`, unless the signal aborts first.
 *
 * @template Result
 * @param {Promise<Result>} promise
 * @param {AbortSignal} signal
 * @returns {Promise<Result>}
 */
export function rejectWhenAborted(promise, signal) {
  return new Promise((resolve, reject) => {
    const rejectWithReason = () => reject(signal.reason);
    if (signal.aborted) {
      rejectWithReason();
      return;
    }
    signal.addEventListener("abort", rejectWithReason, { once: true });
    promise.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", rejectWithReason);
    });
  });
}

/**
 * Wraps `fetch` so that a request, including reading its body, is abandoned
 * when it takes longer than the limit.
 *
 * @param {typeof fetch} fetch
 * @param {import("../connection/clock.js").Clock} clock
 * @param {number} [limitMs]
 * @returns {typeof fetch} resolves to the parts of a Response the connection
 *   uses, with the body already read.
 */
export function createTimeLimitedFetch(fetch, clock, limitMs = DEFAULT_REQUEST_TIME_LIMIT_MS) {
  return async (url, options = {}) => {
    const timeLimit = startTimeLimit(
      clock,
      limitMs,
      new RequestTimeLimitError(limitMs),
      options.signal,
    );
    const readResponse = async () => {
      const response = await fetch(url, { ...options, signal: timeLimit.signal });
      const bodyText = await response.text();
      return {
        status: response.status,
        ok: response.ok,
        headers: response.headers,
        text: async () => bodyText,
      };
    };
    try {
      // The race also covers a fetch that ignores its abort signal.
      return await rejectWhenAborted(readResponse(), timeLimit.signal);
    } finally {
      timeLimit.stop();
    }
  };
}
