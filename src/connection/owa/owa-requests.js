/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Builds the EWS-in-JSON request structures that OWA's service.svc accepts.

const EXCHANGE_TYPE_SUFFIX = ":#Exchange";
const REQUEST_SERVER_VERSION = "Exchange2013";

export const OwaAction = Object.freeze({
  FIND_ITEM: "FindItem",
  GET_ITEM: "GetItem",
  GET_FOLDER: "GetFolder",
});

export const SortOrder = Object.freeze({ ASCENDING: "Ascending", DESCENDING: "Descending" });

export const MAIN_CALENDAR_ID = "calendar";

const LAST_MODIFIED_TIME_FIELD = "item:LastModifiedTime";

const EVENT_DETAIL_FIELDS = [
  "item:Body",
  "item:TextBody",
  "item:Categories",
  "item:Importance",
  "item:DateTimeCreated",
  "item:LastModifiedTime",
  "item:Sensitivity",
  "calendar:IsAllDayEvent",
  "calendar:EnhancedLocation",
  "calendar:IsCancelled",
  "calendar:RequiredAttendees",
  "calendar:OptionalAttendees",
  "calendar:Recurrence",
  "calendar:ModifiedOccurrences",
  "calendar:DeletedOccurrences",
  "calendar:UID",
  "calendar:RecurrenceId",
  "calendar:DateTimeStamp",
  "calendar:StartTimeZone",
  "calendar:EndTimeZone",
  "calendar:IsOnlineMeeting",
  // Not confirmed to be in the default shape, so it is asked for explicitly.
  "calendar:MyResponseType",
];

function exchangeType(typeName) {
  return `${typeName}${EXCHANGE_TYPE_SUFFIX}`;
}

function propertyUri(fieldUri) {
  return { __type: exchangeType("PropertyUri"), FieldURI: fieldUri };
}

function itemShape(baseShape, additionalFieldUris) {
  return {
    __type: exchangeType("ItemResponseShape"),
    BaseShape: baseShape,
    AdditionalProperties: additionalFieldUris.map(propertyUri),
  };
}

/** The main calendar is addressed by its well-known name, others by id. */
function folderId(calendarId) {
  if (calendarId === MAIN_CALENDAR_ID) {
    return { __type: exchangeType("DistinguishedFolderId"), Id: MAIN_CALENDAR_ID };
  }
  return { __type: exchangeType("FolderId"), Id: calendarId };
}

/**
 * Wraps a request body in the envelope every service.svc call uses.
 *
 * @param {string} action
 * @param {object} bodyFields
 * @returns {object}
 */
export function buildRequestEnvelope(action, bodyFields) {
  return {
    __type: exchangeType(`${action}JsonRequest`),
    Header: {
      __type: exchangeType("JsonRequestHeaders"),
      RequestServerVersion: REQUEST_SERVER_VERSION,
    },
    Body: { __type: exchangeType(`${action}Request`), ...bodyFields },
  };
}

/**
 * Lists one page of a calendar folder, sorted by modification time.
 *
 * @param {object} options
 * @param {string} options.calendarId
 * @param {number} options.offset
 * @param {number} options.pageSize
 * @param {string} options.sortOrder - a SortOrder value.
 * @returns {object}
 */
export function buildFindItemBody({ calendarId, offset, pageSize, sortOrder }) {
  return {
    ItemShape: itemShape("IdOnly", [LAST_MODIFIED_TIME_FIELD]),
    ParentFolderIds: [folderId(calendarId)],
    Traversal: "Shallow",
    Paging: {
      __type: exchangeType("IndexedPageView"),
      BasePoint: "Beginning",
      Offset: offset,
      MaxEntriesReturned: pageSize,
    },
    ViewFilter: "All",
    SortOrder: [
      {
        __type: exchangeType("SortResults"),
        Order: sortOrder,
        Path: propertyUri(LAST_MODIFIED_TIME_FIELD),
      },
    ],
  };
}

/**
 * @param {string[]} itemIds
 * @returns {object}
 */
export function buildGetItemBody(itemIds) {
  return {
    ItemShape: itemShape("Default", EVENT_DETAIL_FIELDS),
    ItemIds: itemIds.map((itemId) => ({ __type: exchangeType("ItemId"), Id: itemId })),
  };
}

/**
 * @param {string} calendarId
 * @returns {object}
 */
export function buildGetFolderBody(calendarId) {
  return {
    FolderShape: { __type: exchangeType("FolderResponseShape"), BaseShape: "Default" },
    FolderIds: [folderId(calendarId)],
  };
}
