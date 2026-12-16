/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/** The in-memory EventCache the engine's tests use. */
export class InMemoryCache {
  eventsBySourceId = new Map();
  #state = null;

  async getAll() {
    return [...this.eventsBySourceId.values()].map((event) => ({
      sourceId: event.sourceId,
      lastModified: event.lastModified,
      title: event.title,
    }));
  }

  async put(events) {
    events.forEach((event) => this.eventsBySourceId.set(event.sourceId, event));
  }

  async remove(sourceIds) {
    sourceIds.forEach((sourceId) => this.eventsBySourceId.delete(sourceId));
  }

  async getState() {
    return structuredClone(this.#state);
  }

  async setState(state) {
    this.#state = structuredClone(state);
  }

  get sourceIds() {
    return [...this.eventsBySourceId.keys()].sort();
  }
}
