/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The CalendarSource interface, the shared event format and the errors every
// connection uses. Nothing here depends on Thunderbird.

/**
 * @typedef {object} CalendarSourceCapabilities
 * @property {boolean} reportsDeletions - listChanges returns deletedEventIds.
 * @property {boolean} canWrite - the connection can change the server.
 */

/**
 * @typedef {object} CalendarSummary
 * @property {string} id
 * @property {string} name
 * @property {boolean} isMain
 */

/**
 * @typedef {object} Account
 * @property {string} address - the signed-in user's address.
 * @property {string|null} name - the user's display name, when known.
 */

/**
 * @typedef {object} ChangeSet
 * @property {CalendarEvent[]} changedEvents
 * @property {string[]} failedEventIds - `sourceId`s of changed events whose
 *   details could not be fetched. The sync state moves past them all the
 *   same; the engine retries them with getEvents.
 * @property {string[]|null} deletedEventIds - `sourceId`s of deleted events,
 *   or null when the source can't report deletions.
 * @property {string} nextSyncState - opaque; pass it to the next call.
 * @property {boolean} isComplete - false when more pages remain.
 */

/**
 * @typedef {object} FetchedEvents
 * @property {CalendarEvent[]} events
 * @property {string[]} failedEventIds - `sourceId`s that could not be
 *   fetched. An id in neither list no longer exists.
 */

/**
 * @typedef {object} EventIdListing
 * @property {string[]} eventIds - the `sourceId` of every event currently
 *   visible in the calendar view.
 * @property {number} totalReported - the total the server claims.
 */

/**
 * @typedef {object} CallOptions
 * @property {AbortSignal} [signal] - abandons the call when aborted.
 */

/**
 * Every connection to a calendar server implements this.
 *
 * @typedef {object} CalendarSource
 * @property {CalendarSourceCapabilities} capabilities
 * @property {(options: {interactive: boolean}) => Promise<void>} signIn -
 *   Obtains credentials. When `interactive` is false and the user would have
 *   to act, rejects with SignInRequiredError instead of showing anything.
 * @property {() => Promise<void>} signOut - Forgets the credentials.
 * @property {() => Account|null} getAccount - The signed-in account, or null.
 * @property {(options?: CallOptions) => Promise<CalendarSummary[]>} listCalendars
 * @property {(calendarId: string, syncState: string|null,
 *   options?: CallOptions) => Promise<ChangeSet>} listChanges
 * @property {(calendarId: string, sourceIds: string[],
 *   options?: CallOptions) => Promise<FetchedEvents>} getEvents - Fetches
 *   events by `sourceId`, to retry ones that failed earlier.
 * @property {(calendarId: string,
 *   options?: CallOptions) => Promise<EventIdListing>} listAllEventIds
 */

/**
 * What the sign-in page's network traffic is checked against.
 *
 * @typedef {object} SignInWatch
 * @property {string[]} requestHeaderUrlPatterns - match patterns of requests
 *   whose headers are reported.
 * @property {string[]} responseBodyUrlPatterns - match patterns of requests
 *   whose response bodies are reported.
 * @property {(event: NetworkEvent) => Promise<boolean>} onNetworkEvent -
 *   resolves true once the sign-in has succeeded.
 */

/**
 * @typedef {object} NetworkEvent
 * @property {"requestHeaders"|"responseBody"} kind
 * @property {string} url
 * @property {{name: string, value: string}[]} [headers] - for requestHeaders.
 * @property {Object<string, string>} [requestFormData] - for responseBody,
 *   the fields of the form the request posted.
 * @property {string} [body] - for responseBody, the response text.
 */

/**
 * Layer 3 provides this, so connections stay free of Thunderbird code.
 *
 * @typedef {object} SignInHost
 * @property {(url: string, options: {interactive: boolean,
 *   timeLimitMs: number, watch: SignInWatch,
 *   signal: AbortSignal}) => Promise<void>} openSignInPage -
 *   Resolves when `watch` reports success. Rejects if the user closes the
 *   page or the time limit passes. When `signal` aborts, closes the page and
 *   rejects with the signal's reason.
 * @property {() => Promise<void>} clearSession - Removes every cookie the
 *   sign-in page has stored.
 */

/**
 * @typedef {"accepted"|"tentative"|"declined"|"none"} AttendeeResponse
 */

/**
 * @typedef {object} Attendee
 * @property {string} name
 * @property {string} email
 * @property {"required"|"optional"} role
 * @property {AttendeeResponse} response
 */

/**
 * @typedef {object} Recurrence
 * @property {"daily"|"weekly"|"monthly"|"yearly"} frequency
 * @property {number} interval
 * @property {string[]} daysOfWeek - "MO", "TU", ...
 * @property {string} weekStart - "MO", "SU", ...; the first day of the week.
 * @property {number|null} weekOfMonth - 1-4, or -1 for last.
 * @property {number|null} dayOfMonth
 * @property {number|null} monthOfYear
 * @property {number|null} count - at most one of count and until is set.
 * @property {string|null} until - a date, "YYYY-MM-DD".
 */

/**
 * The shared event format. Dates are ISO 8601 strings with an offset.
 *
 * @typedef {object} CalendarEvent
 * @property {string} id - stable across syncs (the iCalendar UID).
 * @property {string} sourceId - the connection's own item id.
 * @property {string} title
 * @property {string} location
 * @property {string} descriptionText
 * @property {string} descriptionHtml
 * @property {string} start
 * @property {string} end
 * @property {string} timeZone - an IANA time zone name.
 * @property {boolean} isAllDay
 * @property {"confirmed"|"cancelled"} status
 * @property {"busy"|"free"} showAs
 * @property {{name: string, email: string}} organizer
 * @property {Attendee[]} attendees
 * @property {AttendeeResponse|"organizer"} myResponse
 * @property {string[]} categories
 * @property {"public"|"private"|"confidential"} privacy
 * @property {string|null} created
 * @property {string|null} lastModified
 * @property {Recurrence|null} recurrence
 * @property {string[]} cancelledOccurrences - original start of each removed
 *   occurrence.
 * @property {(CalendarEvent & {originalStart: string})[]} changedOccurrences
 */

export const EventStatus = Object.freeze({ CONFIRMED: "confirmed", CANCELLED: "cancelled" });
export const ShowAs = Object.freeze({ BUSY: "busy", FREE: "free" });
export const Privacy = Object.freeze({
  PUBLIC: "public",
  PRIVATE: "private",
  CONFIDENTIAL: "confidential",
});
export const AttendeeRole = Object.freeze({ REQUIRED: "required", OPTIONAL: "optional" });
export const Response = Object.freeze({
  ACCEPTED: "accepted",
  TENTATIVE: "tentative",
  DECLINED: "declined",
  NONE: "none",
  ORGANIZER: "organizer",
});
export const Frequency = Object.freeze({
  DAILY: "daily",
  WEEKLY: "weekly",
  MONTHLY: "monthly",
  YEARLY: "yearly",
});
export const LAST_WEEK_OF_MONTH = -1;
export const DEFAULT_WEEK_START = "MO";
export const NetworkEventKind = Object.freeze({
  REQUEST_HEADERS: "requestHeaders",
  RESPONSE_BODY: "responseBody",
});

/**
 * @param {string|null|undefined} firstAddress
 * @param {string|null|undefined} secondAddress
 * @returns {boolean} whether both are the same email address.
 */
export function isSameAddress(firstAddress, secondAddress) {
  return (
    Boolean(firstAddress) &&
    Boolean(secondAddress) &&
    firstAddress.toLowerCase() === secondAddress.toLowerCase()
  );
}

/** Base class, so callers can tell connection errors from programming errors. */
export class CalendarSourceError extends Error {
  /**
   * @param {string} type - a short machine-readable kind, such as a server
   *   response code.
   * @param {string} message
   * @param {ErrorOptions} [options]
   */
  constructor(type, message, options) {
    super(message, options);
    this.name = this.constructor.name;
    this.type = type;
  }
}

/** The user has to act before the connection can sign in. */
export class SignInRequiredError extends CalendarSourceError {
  constructor(message = "Sign-in is required", options) {
    super("SignInRequired", message, options);
  }
}

/** The server rejected the credentials; signing in again may fix it. */
export class SessionExpiredError extends CalendarSourceError {
  constructor(message = "The session has expired", options) {
    super("SessionExpired", message, options);
  }
}

/** The server asked the client to slow down. */
export class ThrottledError extends CalendarSourceError {
  /**
   * @param {string} message
   * @param {number|null} allowedConcurrency - what the server said it allows.
   */
  constructor(message, allowedConcurrency = null) {
    super("Throttled", message);
    this.allowedConcurrency = allowedConcurrency;
  }
}
