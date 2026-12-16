/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A stand-in for the WebExtension APIs and the calendar experiment, so the
// layer 3 wiring can be exercised under Node. It imitates only what the spec
// and the Thunderbird 161 schemas say these APIs do.

import ICAL from "../../src/vendor/ical.js";

const CONTAINER_COOKIE_STORE_ID = "firefox-container-1";
const SERVICE_URL = "https://outlook.office.com/owa/service.svc?action=GetFolder";

function createEventHub() {
  const listeners = new Set();
  return {
    addListener: (listener) => listeners.add(listener),
    removeListener: (listener) => listeners.delete(listener),
    emit: (...details) => [...listeners].map((listener) => listener(...details)),
  };
}

function buildUnsignedJwt(claims) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none" })}.${encode(claims)}.invented-signature`;
}

export class FakeThunderbird {
  /** Calendars by id; each is {name, itemsById: Map<id, {sourceId, lastModified, iCalendarText}>}. */
  calendars = new Map();
  openedWindows = [];
  notifications = [];
  downloads = [];
  storedValues = new Map();
  hasContainer = false;
  /** Whether the Microsoft session cookies allow signing in without the user. */
  hasValidSession = false;
  userAddress = "una.user@example.com";
  #server;
  #createdCalendarCount = 0;
  #issuedTokenCount = 0;
  #sendHeaders = createEventHub();
  #windowRemoved = createEventHub();
  #runtimeMessage = createEventHub();

  /** @param {import("./fake-owa-server.js").FakeOwaServer} server */
  constructor(server) {
    this.#server = server;
  }

  /** Sends a command the way the settings page does. */
  async sendCommand(command, details = {}) {
    const [reply] = this.#runtimeMessage.emit({ command, ...details });
    return reply;
  }

  /** The object to install as the global `browser`. */
  get browser() {
    return {
      storage: { local: this.#storage() },
      contextualIdentities: this.#contextualIdentities(),
      cookies: { getAll: async () => [], remove: async () => {} },
      windows: this.#windows(),
      tabs: { query: async () => [{ id: 1 }] },
      webRequest: {
        onSendHeaders: this.#sendHeaders,
        onBeforeRequest: createEventHub(),
        filterResponseData: () => {
          throw new Error("The fake page makes no token request");
        },
      },
      notifications: {
        create: async (notificationId, options) =>
          this.notifications.push({ notificationId, ...options }),
        clear: async () => {},
        onClicked: createEventHub(),
      },
      downloads: { download: async (options) => this.downloads.push(options) },
      runtime: {
        onMessage: this.#runtimeMessage,
        onInstalled: createEventHub(),
        sendMessage: async () => {},
        openOptionsPage: async () => {},
      },
      snowbirdCalendar: this.#calendarExperiment(),
    };
  }

  #storage() {
    return {
      get: async (key) => (this.storedValues.has(key) ? { [key]: this.storedValues.get(key) } : {}),
      set: async (values) =>
        Object.entries(values).forEach(([key, value]) =>
          this.storedValues.set(key, structuredClone(value)),
        ),
      remove: async (keys) => [keys].flat().forEach((key) => this.storedValues.delete(key)),
    };
  }

  #contextualIdentities() {
    return {
      query: async () => (this.hasContainer ? [{ cookieStoreId: CONTAINER_COOKIE_STORE_ID }] : []),
      create: async () => {
        this.hasContainer = true;
        return { cookieStoreId: CONTAINER_COOKIE_STORE_ID };
      },
      remove: async () => {
        this.hasContainer = false;
        this.hasValidSession = false;
      },
    };
  }

  #windows() {
    return {
      onRemoved: this.#windowRemoved,
      create: async (options) => {
        const windowId = this.openedWindows.length + 1;
        this.openedWindows.push({ windowId, ...options });
        const isInteractive = options.state !== "minimized";
        // An interactive window stands for the user completing the sign-in.
        if (isInteractive || this.hasValidSession) {
          this.hasValidSession = true;
          setImmediate(() => this.#loadOutlookPage(options.cookieStoreId));
        }
        return { id: windowId };
      },
      remove: async () => {},
    };
  }

  /** Outlook on the web calls its service with a fresh token once it has loaded. */
  #loadOutlookPage(cookieStoreId) {
    this.#issuedTokenCount += 1;
    const accessToken = buildUnsignedJwt({
      upn: this.userAddress,
      tokenNumber: this.#issuedTokenCount,
    });
    this.#server.acceptAccessToken(accessToken);
    this.#sendHeaders.emit({
      url: SERVICE_URL,
      cookieStoreId,
      requestHeaders: [{ name: "Authorization", value: `Bearer ${accessToken}` }],
    });
  }

  #calendarExperiment() {
    const requireCalendar = (calendarId) => {
      if (!this.calendars.has(calendarId)) {
        throw new Error(`Calendar ${calendarId} does not exist`);
      }
      return this.calendars.get(calendarId);
    };
    return {
      ensureCalendar: async ({ calendarId, name }) => {
        if (this.calendars.has(calendarId)) {
          return { calendarId, wasCreated: false };
        }
        this.#createdCalendarCount += 1;
        const newCalendarId = `thunderbird-calendar-${this.#createdCalendarCount}`;
        this.calendars.set(newCalendarId, { name, itemsById: new Map() });
        return { calendarId: newCalendarId, wasCreated: true };
      },
      listItems: async (calendarId) =>
        [...requireCalendar(calendarId).itemsById].map(([id, item]) => ({
          id,
          sourceId: item.sourceId,
          lastModified: item.lastModified,
          title: item.title,
        })),
      applyChanges: async (calendarId, { upsertICalendarTexts, deleteItemIds }) => {
        const calendar = requireCalendar(calendarId);
        for (const iCalendarText of upsertICalendarTexts) {
          const mainEvent = new ICAL.Component(ICAL.parse(iCalendarText)).getFirstSubcomponent(
            "vevent",
          );
          calendar.itemsById.set(mainEvent.getFirstPropertyValue("uid"), {
            sourceId: mainEvent.getFirstPropertyValue("x-snowbird-source-id"),
            title: mainEvent.getFirstPropertyValue("summary"),
            lastModified: mainEvent.getFirstPropertyValue("x-snowbird-last-modified"),
            iCalendarText,
          });
        }
        deleteItemIds.forEach((itemId) => calendar.itemsById.delete(itemId));
        return { unreadableTextCount: 0 };
      },
    };
  }
}
