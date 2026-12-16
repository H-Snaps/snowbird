/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Picks the access token out of the sign-in page's network traffic, and reads
// the user's address from the token's claims. Tokens are never logged.

import { NetworkEventKind } from "../calendar-source.js";
import { SUPPORTED_HOSTS, baseUrlOfHost, serviceUrl } from "./owa-client.js";

const TOKEN_ENDPOINT_PATTERNS = [
  "https://login.microsoftonline.com/*/oauth2/v2.0/token*",
  "https://login.microsoftonline.com/*/oauth2/token*",
];
const OUTLOOK_SCOPE = "https://outlook.office.com/.default";
const AUTHORIZATION_CODE_GRANT = "authorization_code";
const AUTHORIZATION_HEADER_NAME = "authorization";
const BEARER_PREFIX = "Bearer ";

// Claims that may hold the user's address, in order of preference.
const ADDRESS_CLAIMS = ["upn", "preferred_username", "unique_name", "email"];
const NAME_CLAIM = "name";
const JWT_PART_SEPARATOR = ".";
const JWT_PAYLOAD_INDEX = 1;

/**
 * The page may be served from either Outlook host, so both are watched.
 *
 * @returns {{requestHeaderUrlPatterns: string[], responseBodyUrlPatterns: string[]}}
 */
export function tokenUrlPatterns() {
  return {
    requestHeaderUrlPatterns: SUPPORTED_HOSTS.map((host) => `${serviceUrl(baseUrlOfHost(host))}*`),
    responseBodyUrlPatterns: TOKEN_ENDPOINT_PATTERNS,
  };
}

function tokenFromRequestHeaders(headers = []) {
  const authorization = headers.find(
    (header) => header.name.toLowerCase() === AUTHORIZATION_HEADER_NAME,
  );
  return authorization?.value?.startsWith(BEARER_PREFIX)
    ? authorization.value.slice(BEARER_PREFIX.length)
    : null;
}

function tokenFromTokenResponse(requestFormData = {}, body = "") {
  const isForOutlook = (requestFormData.scope ?? "").includes(OUTLOOK_SCOPE);
  const isAuthorizationCodeGrant = requestFormData.grant_type === AUTHORIZATION_CODE_GRANT;
  if (!isForOutlook && !isAuthorizationCodeGrant) {
    return null;
  }
  try {
    return JSON.parse(body).access_token ?? null;
  } catch {
    return null;
  }
}

/**
 * @param {import("../calendar-source.js").NetworkEvent} networkEvent
 * @returns {string|null} a token that may be usable, or null.
 */
export function extractCandidateToken(networkEvent) {
  if (networkEvent.kind === NetworkEventKind.REQUEST_HEADERS) {
    return tokenFromRequestHeaders(networkEvent.headers);
  }
  if (networkEvent.kind === NetworkEventKind.RESPONSE_BODY) {
    return tokenFromTokenResponse(networkEvent.requestFormData, networkEvent.body);
  }
  return null;
}

function decodeBase64Url(base64UrlText) {
  const base64Text = base64UrlText.replaceAll("-", "+").replaceAll("_", "/");
  const bytes = Uint8Array.from(atob(base64Text), (character) => character.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/**
 * Reads the signed-in user from the token's claims, without any network call.
 *
 * @param {string} accessToken
 * @returns {import("../calendar-source.js").Account|null} null when the token
 *   isn't a readable JWT or names no address.
 */
export function accountFromAccessToken(accessToken) {
  try {
    const payload = accessToken.split(JWT_PART_SEPARATOR)[JWT_PAYLOAD_INDEX];
    const claims = JSON.parse(decodeBase64Url(payload));
    const addressClaim = ADDRESS_CLAIMS.find((claimName) => claims[claimName]);
    if (!addressClaim) {
      return null;
    }
    return { address: claims[addressClaim], name: claims[NAME_CLAIM] ?? null };
  } catch {
    return null;
  }
}
