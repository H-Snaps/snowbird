/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ConcurrencyLimiter } from "../src/connection/concurrency-limiter.js";
import {
  accountFromAccessToken,
  extractCandidateToken,
  tokenUrlPatterns,
} from "../src/connection/owa/access-token.js";
import { normaliseBaseUrl, signInPageUrl } from "../src/connection/owa/owa-client.js";
import { buildRequestEnvelope } from "../src/connection/owa/owa-requests.js";
import { ResponseSanitiser } from "../src/connection/owa/response-sanitiser.js";
import { createSyncSetup, loadFixture } from "./helpers/test-support.js";

function buildUnsignedJwt(claims) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none" })}.${encode(claims)}.invented-signature`;
}

describe("base URL", () => {
  it("defaults to outlook.office.com", () => {
    assert.equal(normaliseBaseUrl(undefined), "https://outlook.office.com/owa/");
    assert.equal(normaliseBaseUrl("  "), "https://outlook.office.com/owa/");
  });

  it("treats outlook.office365.com as outlook.office.com", () => {
    assert.equal(
      normaliseBaseUrl("https://outlook.office365.com/owa/"),
      "https://outlook.office.com/owa/",
    );
  });

  it("keeps outlook.cloud.microsoft and repairs the path", () => {
    assert.equal(
      normaliseBaseUrl("https://outlook.cloud.microsoft"),
      "https://outlook.cloud.microsoft/owa/",
    );
  });

  it("refuses a host that is not an Outlook host", () => {
    assert.throws(() => normaliseBaseUrl("https://outlook.example.com/owa/"), {
      type: "UnsupportedHost",
    });
  });

  it("signs in through the mail page of the same host", () => {
    assert.equal(
      signInPageUrl("https://outlook.cloud.microsoft/owa/"),
      "https://outlook.cloud.microsoft/mail/",
    );
  });
});

describe("request envelope", () => {
  it("wraps the body as the service expects", () => {
    assert.deepEqual(buildRequestEnvelope("GetItem", { ItemIds: [] }), {
      __type: "GetItemJsonRequest:#Exchange",
      Header: { __type: "JsonRequestHeaders:#Exchange", RequestServerVersion: "Exchange2013" },
      Body: { __type: "GetItemRequest:#Exchange", ItemIds: [] },
    });
  });

  it("sends the action and the bearer token with each call", async () => {
    const { server, source } = createSyncSetup();

    await source.listCalendars();

    const lastRequest = server.requests.at(-1);
    assert.equal(lastRequest.action, "GetFolder");
    assert.match(lastRequest.accessToken, /^access-token-/);
  });
});

describe("access token", () => {
  it("is taken from the Authorization header of a service request", () => {
    const token = extractCandidateToken({
      kind: "requestHeaders",
      url: "https://outlook.office.com/owa/service.svc?action=FindItem",
      headers: [{ name: "authorization", value: "Bearer invented-token" }],
    });

    assert.equal(token, "invented-token");
  });

  it("is taken from a token response whose scope names Outlook", () => {
    const token = extractCandidateToken({
      kind: "responseBody",
      url: "https://login.microsoftonline.com/invented-tenant/oauth2/v2.0/token",
      requestFormData: {
        grant_type: "refresh_token",
        scope: "https://outlook.office.com/.default openid",
      },
      body: JSON.stringify({ access_token: "invented-token" }),
    });

    assert.equal(token, "invented-token");
  });

  it("is taken from a token response to an authorization code", () => {
    const token = extractCandidateToken({
      kind: "responseBody",
      url: "https://login.microsoftonline.com/invented-tenant/oauth2/v2.0/token",
      requestFormData: { grant_type: "authorization_code" },
      body: JSON.stringify({ access_token: "invented-token" }),
    });

    assert.equal(token, "invented-token");
  });

  it("is ignored when the token response is for another service", () => {
    const token = extractCandidateToken({
      kind: "responseBody",
      url: "https://login.microsoftonline.com/invented-tenant/oauth2/v2.0/token",
      requestFormData: {
        grant_type: "refresh_token",
        scope: "https://graph.microsoft.com/.default",
      },
      body: JSON.stringify({ access_token: "invented-token" }),
    });

    assert.equal(token, null);
  });

  it("watches the service on both Outlook hosts and Microsoft's token endpoint", () => {
    const patterns = tokenUrlPatterns();

    assert.deepEqual(patterns.requestHeaderUrlPatterns, [
      "https://outlook.office.com/owa/service.svc*",
      "https://outlook.cloud.microsoft/owa/service.svc*",
    ]);
    assert.ok(
      patterns.responseBodyUrlPatterns.every((pattern) =>
        pattern.startsWith("https://login.microsoftonline.com/"),
      ),
    );
  });

  it("gives the user's address and name from its claims", () => {
    const token = buildUnsignedJwt({ upn: "una.user@example.com", name: "Una Üser" });

    assert.deepEqual(accountFromAccessToken(token), {
      address: "una.user@example.com",
      name: "Una Üser",
    });
  });

  it("gives no account when it is not a readable JWT", () => {
    assert.equal(accountFromAccessToken("opaque-token"), null);
  });

  it("makes the signed-in account available from the source", async () => {
    const { server, signInHost, source } = createSyncSetup();
    const token = buildUnsignedJwt({ preferred_username: "una.user@example.com" });
    server.acceptAccessToken(token);
    signInHost.accessTokenToPresent = token;

    await source.signIn({ interactive: true });

    assert.equal(source.getAccount().address, "una.user@example.com");
  });
});

describe("concurrency limiter", () => {
  it("never runs more tasks at once than its limit", async () => {
    const limit = 3;
    const limiter = new ConcurrencyLimiter(limit);
    let runningCount = 0;
    let highestRunningCount = 0;
    const task = async () => {
      runningCount += 1;
      highestRunningCount = Math.max(highestRunningCount, runningCount);
      await new Promise((resolve) => setImmediate(resolve));
      runningCount -= 1;
    };

    await Promise.all(Array.from({ length: 10 }, () => limiter.run(task)));

    assert.equal(highestRunningCount, limit);
  });

  it("halves its limit, uses the server's allowance, and never drops below one", () => {
    const limiter = new ConcurrencyLimiter(5);

    limiter.reduce(null);
    assert.equal(limiter.limit, 2);
    limiter.reduce(8);
    assert.equal(limiter.limit, 2);
    limiter.reduce(1);
    assert.equal(limiter.limit, 1);
    limiter.reduce(null);
    assert.equal(limiter.limit, 1);
  });
});

describe("response sanitiser", () => {
  it("replaces names, addresses, subjects, bodies, locations and ids", async () => {
    const response = await loadFixture("get-item-single-events.json");

    const sanitisedText = JSON.stringify(new ResponseSanitiser().sanitise(response));

    for (const personalText of [
      "Olive Organiser",
      "olive.organiser@example.com",
      "Project review",
      "Agenda",
      "Room 4.12",
      "item-meeting",
      "uid-item-meeting",
      "Projects",
    ]) {
      assert.equal(sanitisedText.includes(personalText), false, `"${personalText}" was kept`);
    }
  });

  it("keeps structure, dates and time zone names", async () => {
    const response = await loadFixture("get-item-single-events.json");

    const sanitised = new ResponseSanitiser().sanitise(response);
    const [meeting] = sanitised.Body.ResponseMessages.Items[0].Items;

    assert.equal(meeting.__type, "CalendarItem:#Exchange");
    assert.equal(meeting.Start, "2026-11-05T14:00:00Z");
    assert.equal(meeting.StartTimeZone.Id, "GMT Standard Time");
    assert.equal(meeting.RequiredAttendees[1].ResponseType, "Tentative");
    assert.equal(meeting.IsCancelled, false);
  });

  it("gives the same real value the same invented value", async () => {
    const response = await loadFixture("get-item-single-events.json");

    const sanitised = new ResponseSanitiser().sanitise(response);
    const [meeting] = sanitised.Body.ResponseMessages.Items[0].Items;

    assert.equal(
      meeting.Organizer.Mailbox.EmailAddress,
      meeting.RequiredAttendees[0].Mailbox.EmailAddress,
    );
    assert.notEqual(
      meeting.Organizer.Mailbox.EmailAddress,
      meeting.RequiredAttendees[1].Mailbox.EmailAddress,
    );
  });

  it("does not change the response it was given", async () => {
    const response = await loadFixture("get-item-single-events.json");
    const originalText = JSON.stringify(response);

    new ResponseSanitiser().sanitise(response);

    assert.equal(JSON.stringify(response), originalText);
  });
});
