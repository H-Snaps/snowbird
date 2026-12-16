/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A stand-in for the Thunderbird sign-in window.

export class FakeSignInHost {
  /** Every call to openSignInPage, as {url, interactive}. */
  openedPages = [];
  clearSessionCount = 0;
  /** Whether the Microsoft session cookies still allow a silent sign-in. */
  hasValidSession = true;
  /** When set, the page presents this token instead of a newly issued one. */
  accessTokenToPresent = null;
  /** How many of the page's requests carry the token. */
  repeatedTokenEventCount = 1;
  /** When true, a silent attempt waits, as a page needing the user would. */
  doSilentAttemptsStall = false;
  #server;

  /** @param {import("./fake-owa-server.js").FakeOwaServer} server */
  constructor(server) {
    this.#server = server;
  }

  async openSignInPage(url, { interactive, watch, signal }) {
    this.openedPages.push({ url, interactive });
    if (this.doSilentAttemptsStall && !interactive) {
      await new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    if (!this.hasValidSession && !interactive) {
      throw new Error("The sign-in page waited for the user");
    }
    // The page calls service.svc with its fresh token, as Outlook on the web does.
    const accessToken = this.accessTokenToPresent ?? this.#server.issueAccessToken();
    const networkEvent = {
      kind: "requestHeaders",
      url: watch.requestHeaderUrlPatterns[0],
      headers: [{ name: "Authorization", value: `Bearer ${accessToken}` }],
    };
    const outcomes = await Promise.all(
      Array.from({ length: this.repeatedTokenEventCount }, () =>
        watch.onNetworkEvent(networkEvent),
      ),
    );
    const hasSucceeded = outcomes.some(Boolean);
    if (!hasSucceeded) {
      throw new Error("The token was not accepted");
    }
    this.hasValidSession = true;
  }

  async clearSession() {
    this.clearSessionCount += 1;
    this.hasValidSession = false;
  }
}
