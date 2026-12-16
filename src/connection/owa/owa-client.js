/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Makes one call to OWA's service.svc and turns every kind of failure into a
// typed error. Retrying is the caller's job.

import { CalendarSourceError, SessionExpiredError, ThrottledError } from "../calendar-source.js";
import { buildRequestEnvelope } from "./owa-requests.js";

export const DEFAULT_BASE_URL = "https://outlook.office.com/owa/";

const SERVICE_PATH = "service.svc";
const OWA_PATH = "/owa/";
const SIGN_IN_PAGE_PATH = "/mail/";
// This host only redirects to the canonical one.
const REDIRECTING_HOST = "outlook.office365.com";
const CANONICAL_HOST = "outlook.office.com";

const HTTP_STATUS_UNAUTHORIZED = 401;
const HTTP_STATUS_LOGIN_TIMEOUT = 440;
const SESSION_EXPIRED_STATUSES = [HTTP_STATUS_UNAUTHORIZED, HTTP_STATUS_LOGIN_TIMEOUT];

const THROTTLING_RESPONSE_CODES = ["ErrorTooManyObjectsOpened", "ErrorExceededConnectionCount"];
const OVER_BUDGET_EXCEPTION_NAME = "OverBudgetException";
// Matches the allowance in text like: 'MaxConcurrency' ... '3' ... 'Owa'.
const ALLOWED_CONCURRENCY_PATTERN = /'MaxConcurrency'[^]*?'(\d+)'[^]*?'Owa'/;

const ERROR_TYPE_INVALID_RESPONSE = "InvalidResponse";
const ERROR_TYPE_HTTP = "HttpError";
const ERROR_TYPE_UNKNOWN = "UnknownError";

/**
 * Turns the base URL setting into its canonical form, ending in "/owa/".
 *
 * @param {string} [baseUrlSetting]
 * @returns {string}
 */
export function normaliseBaseUrl(baseUrlSetting) {
  const url = new URL(baseUrlSetting?.trim() || DEFAULT_BASE_URL);
  const host = url.host === REDIRECTING_HOST ? CANONICAL_HOST : url.host;
  return `https://${host}${OWA_PATH}`;
}

/**
 * @param {string} baseUrl - a normalised base URL.
 * @returns {string} the Outlook on the web page to sign in through.
 */
export function signInPageUrl(baseUrl) {
  return new URL(SIGN_IN_PAGE_PATH, baseUrl).href;
}

/**
 * @param {string} baseUrl - a normalised base URL.
 * @returns {string}
 */
export function serviceUrl(baseUrl) {
  return `${baseUrl}${SERVICE_PATH}`;
}

function readAllowedConcurrency(text) {
  const match = ALLOWED_CONCURRENCY_PATTERN.exec(text);
  return match ? Number(match[1]) : null;
}

/**
 * Throws the right error for a result entry that reports a failure.
 *
 * @param {object} responseMessage - an entry of `ResponseMessages.Items`, or
 *   a body that carries its own error.
 */
export function throwIfErrorMessage(responseMessage) {
  const messageText = responseMessage?.MessageText;
  if (!messageText) {
    return;
  }
  const responseCode = responseMessage.ResponseCode ?? ERROR_TYPE_UNKNOWN;
  if (THROTTLING_RESPONSE_CODES.includes(responseCode)) {
    throw new ThrottledError(messageText, readAllowedConcurrency(messageText));
  }
  throw new CalendarSourceError(responseCode, messageText);
}

/**
 * @param {object} body - the `Body` of a response.
 * @returns {object[]} its result entries.
 */
export function responseMessagesOf(body) {
  throwIfErrorMessage(body);
  const responseMessages = body?.ResponseMessages?.Items;
  if (!Array.isArray(responseMessages) || responseMessages.length === 0) {
    throw new CalendarSourceError(ERROR_TYPE_INVALID_RESPONSE, "The response has no result");
  }
  return responseMessages;
}

/**
 * @param {object} body - the `Body` of a response with exactly one result.
 * @returns {object} that result.
 */
export function singleResultOf(body) {
  const [result] = responseMessagesOf(body);
  throwIfErrorMessage(result);
  return result;
}

export class OwaClient {
  #fetch;
  #baseUrl;
  #onResponse;

  /**
   * @param {object} dependencies
   * @param {typeof fetch} dependencies.fetch
   * @param {string} dependencies.baseUrl - a normalised base URL.
   * @param {(action: string, response: object) => void} [dependencies.onResponse] -
   *   receives every parsed response, for the developer's fixture recorder.
   */
  constructor({ fetch, baseUrl, onResponse }) {
    this.#fetch = fetch;
    this.#baseUrl = baseUrl;
    this.#onResponse = onResponse;
  }

  /**
   * @param {string} action - an OwaAction value.
   * @param {object} bodyFields
   * @param {object} options
   * @param {string} options.accessToken
   * @param {AbortSignal} [options.signal]
   * @returns {Promise<object>} the `Body` of the response.
   */
  async call(action, bodyFields, { accessToken, signal }) {
    const response = await this.#fetch(serviceUrl(this.#baseUrl), {
      method: "POST",
      headers: {
        Action: action,
        "Content-Type": "application/json; charset=utf-8",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(buildRequestEnvelope(action, bodyFields)),
      credentials: "omit",
      signal,
    });
    if (SESSION_EXPIRED_STATUSES.includes(response.status)) {
      throw new SessionExpiredError(`${action} was rejected with HTTP ${response.status}`);
    }

    const responseText = await response.text();
    if (responseText.includes(OVER_BUDGET_EXCEPTION_NAME)) {
      throw new ThrottledError(
        `${action} was throttled: ${OVER_BUDGET_EXCEPTION_NAME}`,
        readAllowedConcurrency(responseText),
      );
    }

    const parsedResponse = this.#parseJson(action, response, responseText);
    this.#onResponse?.(action, parsedResponse);
    if (!response.ok) {
      throwIfErrorMessage(parsedResponse.Body);
      throw new CalendarSourceError(
        ERROR_TYPE_HTTP,
        `${action} failed with HTTP ${response.status}`,
      );
    }
    return parsedResponse.Body;
  }

  #parseJson(action, response, responseText) {
    try {
      return JSON.parse(responseText);
    } catch {
      // An expired session answers with the sign-in page instead of JSON.
      if (response.ok) {
        throw new SessionExpiredError(`${action} returned a page instead of JSON`);
      }
      throw new CalendarSourceError(
        ERROR_TYPE_HTTP,
        `${action} failed with HTTP ${response.status}`,
      );
    }
  }
}
