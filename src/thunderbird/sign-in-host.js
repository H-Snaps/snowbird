/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The SignInHost for Thunderbird. It shows Microsoft's own sign-in page in a
// popup window with its own cookie container, and reports the page's network
// traffic to the connection, which picks its token out of it.

import { NetworkEventKind } from "../connection/calendar-source.js";

const CONTAINER_NAME = "Snowbird";
const CONTAINER_COLOUR = "blue";
const CONTAINER_ICON = "briefcase";
const POPUP_WINDOW_TYPE = "popup";
const INTERACTIVE_WINDOW_SIZE = { width: 600, height: 760 };
// Thunderbird 161 can't open a window unfocused, so silent renewal opens it
// minimised instead.
const SILENT_WINDOW_OPTIONS = { state: "minimized" };
const ALL_FIRST_PARTY_DOMAINS = null;

function cookieUrl(cookie) {
  const host = cookie.domain.startsWith(".") ? cookie.domain.slice(1) : cookie.domain;
  return `https://${host}${cookie.path}`;
}

/** webRequest gives each form field as a list; the connection wants one value. */
function firstValueOfEachField(formData = {}) {
  return Object.fromEntries(
    Object.entries(formData).map(([fieldName, values]) => [fieldName, values[0]]),
  );
}

async function findContainers() {
  return browser.contextualIdentities.query({ name: CONTAINER_NAME });
}

/** The container keeps the Microsoft session apart and lets it persist. */
async function ensureContainerCookieStoreId() {
  const [existingContainer] = await findContainers();
  const container =
    existingContainer ??
    (await browser.contextualIdentities.create({
      name: CONTAINER_NAME,
      color: CONTAINER_COLOUR,
      icon: CONTAINER_ICON,
    }));
  return container.cookieStoreId;
}

/** @implements {import("../connection/calendar-source.js").SignInHost} */
export class ThunderbirdSignInHost {
  #log;

  /** @param {{info: Function, warn: Function}} log */
  constructor(log) {
    this.#log = log;
  }

  async openSignInPage(url, { interactive, timeLimitMs, watch, signal }) {
    const cookieStoreId = await ensureContainerCookieStoreId();
    // A cancellation that came during the lookup would otherwise go unheard.
    signal.throwIfAborted();
    let signInWindowId = null;
    let signInTabId = null;
    let hasEnded = false;
    let finish;
    const outcome = new Promise((resolve, reject) => {
      finish = { succeed: resolve, fail: reject };
    });

    const isFromSignInPage = (requestDetails) =>
      requestDetails.cookieStoreId === undefined
        ? requestDetails.tabId === signInTabId
        : requestDetails.cookieStoreId === cookieStoreId;

    const report = async (networkEvent) => {
      try {
        if (await watch.onNetworkEvent(networkEvent)) {
          finish.succeed();
        }
      } catch (error) {
        this.#log.warn(`Could not check the sign-in page's traffic: ${error.message}`);
      }
    };

    const onSendHeaders = (requestDetails) => {
      if (isFromSignInPage(requestDetails)) {
        report({
          kind: NetworkEventKind.REQUEST_HEADERS,
          url: requestDetails.url,
          headers: requestDetails.requestHeaders,
        });
      }
    };

    // Passes the response through unchanged while keeping a copy of its text.
    const onBeforeRequest = (requestDetails) => {
      if (!isFromSignInPage(requestDetails)) {
        return;
      }
      const responseFilter = browser.webRequest.filterResponseData(requestDetails.requestId);
      const decoder = new TextDecoder();
      let responseText = "";
      responseFilter.ondata = (dataEvent) => {
        responseText += decoder.decode(dataEvent.data, { stream: true });
        responseFilter.write(dataEvent.data);
      };
      responseFilter.onstop = () => {
        responseFilter.close();
        report({
          kind: NetworkEventKind.RESPONSE_BODY,
          url: requestDetails.url,
          requestFormData: firstValueOfEachField(requestDetails.requestBody?.formData),
          body: responseText + decoder.decode(),
        });
      };
    };

    const onWindowRemoved = (removedWindowId) => {
      if (removedWindowId === signInWindowId) {
        finish.fail(new Error("The sign-in window was closed"));
      }
    };

    browser.webRequest.onSendHeaders.addListener(
      onSendHeaders,
      { urls: watch.requestHeaderUrlPatterns },
      ["requestHeaders"],
    );
    browser.webRequest.onBeforeRequest.addListener(
      onBeforeRequest,
      { urls: watch.responseBodyUrlPatterns },
      ["blocking", "requestBody"],
    );
    browser.windows.onRemoved.addListener(onWindowRemoved);
    const onCancelled = () => finish.fail(signal.reason);
    signal.addEventListener("abort", onCancelled, { once: true });
    const timeLimitTimer = setTimeout(
      () => finish.fail(new Error("The sign-in took too long")),
      timeLimitMs,
    );

    // The listeners are in place first, so the page's earliest requests are seen.
    const openWindow = async () => {
      const signInWindow = await browser.windows.create({
        type: POPUP_WINDOW_TYPE,
        url,
        cookieStoreId,
        ...(interactive ? INTERACTIVE_WINDOW_SIZE : SILENT_WINDOW_OPTIONS),
      });
      signInWindowId = signInWindow.id;
      if (hasEnded) {
        // The sign-in ended while the window was still opening.
        await this.#closeWindow(signInWindowId);
        return;
      }
      const [signInTab] = await browser.tabs.query({ windowId: signInWindowId });
      signInTabId = signInTab?.id ?? null;
    };
    try {
      // Racing means the time limit also covers a window that never opens.
      await Promise.race([outcome, openWindow().then(() => outcome)]);
    } finally {
      hasEnded = true;
      clearTimeout(timeLimitTimer);
      browser.webRequest.onSendHeaders.removeListener(onSendHeaders);
      browser.webRequest.onBeforeRequest.removeListener(onBeforeRequest);
      browser.windows.onRemoved.removeListener(onWindowRemoved);
      signal.removeEventListener("abort", onCancelled);
      await this.#closeWindow(signInWindowId);
    }
  }

  async clearSession() {
    for (const container of await findContainers()) {
      const cookies = await browser.cookies.getAll({
        storeId: container.cookieStoreId,
        firstPartyDomain: ALL_FIRST_PARTY_DOMAINS,
      });
      await Promise.all(
        cookies.map((cookie) =>
          browser.cookies.remove({
            url: cookieUrl(cookie),
            name: cookie.name,
            storeId: cookie.storeId,
            firstPartyDomain: cookie.firstPartyDomain,
            partitionKey: cookie.partitionKey,
          }),
        ),
      );
      // Removing the container also discards cookies of hosts the add-on has
      // no permission to list. The next sign-in creates a new container.
      await browser.contextualIdentities.remove(container.cookieStoreId);
    }
  }

  async #closeWindow(windowId) {
    if (windowId === null) {
      return;
    }
    try {
      await browser.windows.remove(windowId);
    } catch {
      // The user had already closed it.
    }
  }
}
