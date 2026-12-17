/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A stand-in for OWA's service.svc, with just the behaviour the spec describes.

const HTTP_STATUS_OK = 200;
const HTTP_STATUS_UNAUTHORIZED = 401;
const BEARER_PREFIX = "Bearer ";
const DESCENDING = "Descending";
const PROBE_METHOD = "HEAD";
const OCCURRENCE_ITEM_TYPE = "Exception";

function jsonResponse(content, status = HTTP_STATUS_OK) {
  return new Response(JSON.stringify(content), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function successResult(fields) {
  return { ResponseCode: "NoError", ResponseClass: "Success", ...fields };
}

function resultsBody(results) {
  return { Body: { ResponseMessages: { Items: results } } };
}

export class FakeOwaServer {
  /** Every request received, as {action, body, accessToken}. */
  requests = [];
  #itemsById = new Map();
  #validAccessTokens = new Set();
  #issuedTokenCount = 0;
  #plannedResponders = [];
  #runningRequestCount = 0;
  highestParallelRequestCount = 0;
  /** Items whose details the server refuses, one result at a time. */
  failingItemIds = new Set();
  /** Items that make any GetItem request containing them fail as a whole. */
  batchBreakingItemIds = new Set();
  /** False imitates a network outage. */
  isReachable = true;
  /**
   * When set, sees every request first; a Response it returns replaces the
   * normal one.
   *
   * @type {((request: object, signal: AbortSignal) => Response|null|Promise<Response|null>)|null}
   */
  interceptor = null;

  /** Bound, so it can be passed around as `fetch`. */
  fetch = async (url, options) => {
    if (!this.isReachable) {
      throw new TypeError("NetworkError when attempting to fetch resource.");
    }
    if (options.method === PROBE_METHOD) {
      return new Response(null, { status: HTTP_STATUS_OK });
    }
    const request = {
      action: options.headers.Action,
      body: JSON.parse(options.body).Body,
      accessToken: options.headers.Authorization.slice(BEARER_PREFIX.length),
    };
    this.requests.push(request);
    this.#runningRequestCount += 1;
    this.highestParallelRequestCount = Math.max(
      this.highestParallelRequestCount,
      this.#runningRequestCount,
    );
    try {
      // Yields, so parallel callers really overlap.
      await new Promise((resolve) => setImmediate(resolve));
      return await this.#respond(request, options.signal);
    } finally {
      this.#runningRequestCount -= 1;
    }
  };

  /** Adds or replaces a calendar item, given in OWA's own format. */
  putItem(owaItem) {
    this.#itemsById.set(owaItem.ItemId.Id, owaItem);
  }

  /** Adds a minimal single event. */
  putSimpleEvent(itemId, lastModifiedTime, subject = `Event ${itemId}`) {
    this.putItem({
      ItemId: { Id: itemId },
      UID: `uid-${itemId}`,
      Subject: subject,
      Start: "2026-11-05T14:00:00Z",
      End: "2026-11-05T15:00:00Z",
      LastModifiedTime: lastModifiedTime,
      StartTimeZone: { Id: "UTC" },
    });
  }

  removeItem(itemId) {
    this.#itemsById.delete(itemId);
  }

  issueAccessToken() {
    this.#issuedTokenCount += 1;
    const accessToken = `access-token-${this.#issuedTokenCount}`;
    this.acceptAccessToken(accessToken);
    return accessToken;
  }

  acceptAccessToken(accessToken) {
    this.#validAccessTokens.add(accessToken);
  }

  expireAllAccessTokens() {
    this.#validAccessTokens.clear();
  }

  /**
   * Makes the next request for `action` get `responder`'s result instead of
   * the normal one.
   *
   * @param {string} action
   * @param {(request: object, signal: AbortSignal) => Response|Promise<Response>} responder
   */
  respondOnce(action, responder) {
    this.#plannedResponders.push({ action, responder });
  }

  /** Makes the next request for `action` stall until it is aborted. */
  stallOnce(action) {
    this.respondOnce(
      action,
      (request, signal) =>
        new Promise((resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
  }

  requestsFor(action) {
    return this.requests.filter((request) => request.action === action);
  }

  async #respond(request, signal) {
    const plannedIndex = this.#plannedResponders.findIndex(
      (planned) => planned.action === request.action,
    );
    if (plannedIndex !== -1) {
      const [planned] = this.#plannedResponders.splice(plannedIndex, 1);
      return planned.responder(request, signal);
    }
    const interceptedResponse = await this.interceptor?.(request, signal);
    if (interceptedResponse) {
      return interceptedResponse;
    }
    if (!this.#validAccessTokens.has(request.accessToken)) {
      return new Response("", { status: HTTP_STATUS_UNAUTHORIZED });
    }
    switch (request.action) {
      case "FindItem":
        return jsonResponse(this.#findItem(request.body));
      case "GetItem": {
        const responseContent = this.#getItem(request.body);
        const status = responseContent.Body.ErrorCode ?? HTTP_STATUS_OK;
        return jsonResponse(responseContent, status);
      }
      case "GetFolder":
        return jsonResponse(
          resultsBody([successResult({ Folders: [{ DisplayName: "Calendar" }] })]),
        );
      default:
        throw new Error(`The fake server does not know ${request.action}`);
    }
  }

  #findItem(body) {
    const direction = body.SortOrder[0].Order === DESCENDING ? -1 : 1;
    // A series' changed occurrences can be fetched but are not listed.
    const listedItems = [...this.#itemsById.values()].filter(
      (item) => item.CalendarItemType !== OCCURRENCE_ITEM_TYPE,
    );
    const sortedItems = listedItems.sort(
      (first, second) =>
        direction * (Date.parse(first.LastModifiedTime) - Date.parse(second.LastModifiedTime)),
    );
    const { Offset: offset, MaxEntriesReturned: pageSize } = body.Paging;
    const pageItems = sortedItems.slice(offset, offset + pageSize);
    return resultsBody([
      successResult({
        RootFolder: {
          TotalItemsInView: sortedItems.length,
          IndexedPagingOffset: offset + pageItems.length,
          Items: pageItems.map((item) => ({
            ItemId: item.ItemId,
            LastModifiedTime: item.LastModifiedTime,
          })),
        },
      }),
    ]);
  }

  #getItem(body) {
    const requestedItemIds = body.ItemIds.map((itemId) => itemId.Id);
    if (requestedItemIds.some((itemId) => this.batchBreakingItemIds.has(itemId))) {
      return { Body: { ErrorCode: 500, ExceptionName: "InternalServerErrorException" } };
    }
    const failure = (responseCode) => ({
      ResponseClass: "Error",
      ResponseCode: responseCode,
      MessageText: `${responseCode}.`,
    });
    return resultsBody(
      requestedItemIds.map((itemId) => {
        if (this.failingItemIds.has(itemId)) {
          return failure("ErrorInternalServerError");
        }
        return this.#itemsById.has(itemId)
          ? successResult({ Items: [this.#itemsById.get(itemId)] })
          : failure("ErrorItemNotFound");
      }),
    );
  }
}

export { jsonResponse };
