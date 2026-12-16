/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

export const MINIMUM_CONCURRENCY = 1;

/** Runs tasks with no more than `limit` in flight; the limit can be lowered. */
export class ConcurrencyLimiter {
  #limit;
  #runningCount = 0;
  #waitingStarters = [];

  /** @param {number} limit */
  constructor(limit) {
    this.#limit = Math.max(MINIMUM_CONCURRENCY, limit);
  }

  get limit() {
    return this.#limit;
  }

  /**
   * Lowers the limit to the server's allowance when it gave one, and
   * otherwise halves it. The limit never rises and never drops below one.
   *
   * @param {number|null} allowedConcurrency
   */
  reduce(allowedConcurrency) {
    const halved = Math.floor(this.#limit / 2);
    const target = allowedConcurrency === null ? halved : Math.min(allowedConcurrency, this.#limit);
    this.#limit = Math.max(MINIMUM_CONCURRENCY, target);
  }

  /**
   * @template Result
   * @param {() => Promise<Result>} task
   * @returns {Promise<Result>}
   */
  async run(task) {
    // The check and the count change happen without a pause between them, and
    // the check is repeated after waking because the limit may have dropped.
    while (this.#runningCount >= this.#limit) {
      await new Promise((resolve) => this.#waitingStarters.push(resolve));
    }
    this.#runningCount += 1;
    try {
      return await task();
    } finally {
      this.#runningCount -= 1;
      this.#startNextWaiting();
    }
  }

  #startNextWaiting() {
    const startNext = this.#waitingStarters.shift();
    startNext?.();
  }
}
