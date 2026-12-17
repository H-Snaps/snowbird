/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Converts OWA calendar items (EWS CalendarItem structures in JSON) into the
// shared event format.

import { DateTime, IANAZone } from "../../vendor/luxon.js";
import { findIana } from "../../vendor/windows-iana.js";
import {
  AttendeeRole,
  DEFAULT_WEEK_START,
  EventStatus,
  Frequency,
  isSameAddress,
  LAST_WEEK_OF_MONTH,
  Privacy,
  Response,
  ShowAs,
} from "../calendar-source.js";

const FALLBACK_TIME_ZONE = "UTC";
const HTML_BODY_TYPE = "HTML";
const FREE_STATUS = "Free";
const DEFAULT_INTERVAL = 1;
const DATE_TEXT_LENGTH = "YYYY-MM-DD".length;

const DAY_CODE_BY_NAME = {
  Sunday: "SU",
  Monday: "MO",
  Tuesday: "TU",
  Wednesday: "WE",
  Thursday: "TH",
  Friday: "FR",
  Saturday: "SA",
};
const WEEKDAY_CODES = ["MO", "TU", "WE", "TH", "FR"];
const WEEKEND_DAY_CODES = ["SA", "SU"];
// Exchange's names for groups of days.
const DAY_CODES_BY_GROUP_NAME = {
  Day: [...WEEKDAY_CODES, ...WEEKEND_DAY_CODES],
  Weekday: WEEKDAY_CODES,
  WeekendDay: WEEKEND_DAY_CODES,
};
const DAY_NAME_SEPARATOR = /\s+/;

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const WEEK_OF_MONTH_BY_INDEX_NAME = {
  First: 1,
  Second: 2,
  Third: 3,
  Fourth: 4,
  Last: LAST_WEEK_OF_MONTH,
};

// Matched against the start of RecurrencePattern.__type.
const FREQUENCY_BY_PATTERN_PREFIX = [
  ["Daily", Frequency.DAILY],
  ["Weekly", Frequency.WEEKLY],
  ["RelativeMonthly", Frequency.MONTHLY],
  ["AbsoluteMonthly", Frequency.MONTHLY],
  ["RelativeYearly", Frequency.YEARLY],
  ["AbsoluteYearly", Frequency.YEARLY],
];
const NUMBERED_RANGE_PREFIX = "Numbered";
const END_DATE_RANGE_PREFIX = "EndDate";

const PRIVACY_BY_SENSITIVITY = {
  Normal: Privacy.PUBLIC,
  // EWS also defines Personal; it is treated as private to stay on the safe side.
  Personal: Privacy.PRIVATE,
  Private: Privacy.PRIVATE,
  Confidential: Privacy.CONFIDENTIAL,
};

const ORGANIZER_RESPONSE_TYPE = "Organizer";
const RESPONSE_BY_RESPONSE_TYPE = {
  Accept: Response.ACCEPTED,
  Tentative: Response.TENTATIVE,
  Decline: Response.DECLINED,
  Unknown: Response.NONE,
  NoResponseReceived: Response.NONE,
};

/**
 * @param {{Id?: string, Name?: string}|undefined} owaTimeZone - carries
 *   Windows time zone names.
 * @param {(message: string) => void} warn
 * @returns {string} an IANA time zone name.
 */
function ianaTimeZoneOf(owaTimeZone, warn) {
  const candidateNames = [owaTimeZone?.Id, owaTimeZone?.Name].filter(Boolean);
  for (const candidateName of candidateNames) {
    const [mappedZone] = findIana(candidateName);
    if (mappedZone) {
      return mappedZone;
    }
    if (IANAZone.isValidZone(candidateName)) {
      return candidateName;
    }
  }
  if (candidateNames.length > 0) {
    warn(`Unknown time zone "${candidateNames[0]}"; using ${FALLBACK_TIME_ZONE}`);
  }
  return FALLBACK_TIME_ZONE;
}

/**
 * @param {string|undefined} dateText - an ISO date-time from OWA. One without
 *   an offset is taken to be in `timeZone`.
 * @param {string} timeZone - IANA name.
 * @returns {string|null} ISO 8601 with the offset `timeZone` has at that time.
 */
function toZonedIso(dateText, timeZone) {
  if (!dateText) {
    return null;
  }
  const dateTime = DateTime.fromISO(dateText, { zone: timeZone }).setZone(timeZone);
  return dateTime.isValid ? dateTime.toISO({ suppressMilliseconds: true }) : null;
}

function mailboxOf(owaAttendeeOrOrganizer) {
  const mailbox = owaAttendeeOrOrganizer?.Mailbox ?? {};
  return { name: mailbox.Name ?? "", email: mailbox.EmailAddress ?? "" };
}

function attendeeResponseOf(responseType) {
  if (responseType === ORGANIZER_RESPONSE_TYPE) {
    return Response.ACCEPTED;
  }
  return RESPONSE_BY_RESPONSE_TYPE[responseType] ?? Response.NONE;
}

function attendeesOf(owaAttendees, role) {
  return (owaAttendees ?? []).map((owaAttendee) => ({
    ...mailboxOf(owaAttendee),
    role,
    response: attendeeResponseOf(owaAttendee.ResponseType),
  }));
}

/**
 * Uses the item's own MyResponseType when the server sent one, and otherwise
 * works the answer out from the organizer and attendees.
 */
function myResponseOf(owaItem, organizer, attendees, userAddress) {
  // The item's own ResponseType is the user's answer; the server has not been
  // seen to send MyResponseType, even when asked for it.
  const myResponseType = owaItem.MyResponseType ?? owaItem.ResponseType;
  if (myResponseType === ORGANIZER_RESPONSE_TYPE) {
    return Response.ORGANIZER;
  }
  if (myResponseType in RESPONSE_BY_RESPONSE_TYPE) {
    return RESPONSE_BY_RESPONSE_TYPE[myResponseType];
  }
  if (isSameAddress(organizer.email, userAddress)) {
    return Response.ORGANIZER;
  }
  const myAttendance = attendees.find((attendee) => isSameAddress(attendee.email, userAddress));
  return myAttendance?.response ?? Response.NONE;
}

function daysOfWeekOf(daysOfWeekText) {
  if (!daysOfWeekText) {
    return [];
  }
  if (daysOfWeekText in DAY_CODES_BY_GROUP_NAME) {
    return DAY_CODES_BY_GROUP_NAME[daysOfWeekText];
  }
  return daysOfWeekText
    .split(DAY_NAME_SEPARATOR)
    .map((dayName) => DAY_CODE_BY_NAME[dayName])
    .filter(Boolean);
}

function monthOfYearOf(monthName) {
  const monthIndex = MONTH_NAMES.indexOf(monthName);
  return monthIndex === -1 ? null : monthIndex + 1;
}

function frequencyOf(patternType = "") {
  const match = FREQUENCY_BY_PATTERN_PREFIX.find(([prefix]) => patternType.startsWith(prefix));
  return match ? match[1] : null;
}

/** At most one of count and until is returned set. */
function rangeEndOf(owaRange = {}) {
  const rangeType = owaRange.__type ?? "";
  const hasCount = owaRange.NumberOfOccurrences !== undefined;
  const isNumbered = rangeType.startsWith(NUMBERED_RANGE_PREFIX);
  const isEndDated = rangeType.startsWith(END_DATE_RANGE_PREFIX);
  if (isNumbered || (hasCount && !isEndDated)) {
    return { count: owaRange.NumberOfOccurrences ?? null, until: null };
  }
  if (isEndDated && owaRange.EndDate) {
    return { count: null, until: owaRange.EndDate.slice(0, DATE_TEXT_LENGTH) };
  }
  return { count: null, until: null };
}

function recurrenceOf(owaRecurrence, warn) {
  const owaPattern = owaRecurrence?.RecurrencePattern;
  if (!owaPattern) {
    return null;
  }
  const frequency = frequencyOf(owaPattern.__type);
  if (!frequency) {
    warn(`Unknown recurrence pattern "${owaPattern.__type}"; treating the event as single`);
    return null;
  }
  return {
    frequency,
    interval: owaPattern.Interval ?? DEFAULT_INTERVAL,
    daysOfWeek: daysOfWeekOf(owaPattern.DaysOfWeek),
    weekStart: DAY_CODE_BY_NAME[owaPattern.FirstDayOfWeek] ?? DEFAULT_WEEK_START,
    weekOfMonth: WEEK_OF_MONTH_BY_INDEX_NAME[owaPattern.DayOfWeekIndex] ?? null,
    dayOfMonth: owaPattern.DayOfMonth ?? null,
    monthOfYear: monthOfYearOf(owaPattern.Month),
    ...rangeEndOf(owaRecurrence.RecurrenceRange),
  };
}

/**
 * @param {(string|null)[]} isoTimes
 * @returns {string|null} the latest of the times given, or null without any.
 */
function latestOf(isoTimes) {
  return isoTimes
    .filter(Boolean)
    .reduce(
      (latest, isoTime) =>
        latest === null || Date.parse(isoTime) > Date.parse(latest) ? isoTime : latest,
      null,
    );
}

/** The fields shared by whole events and changed occurrences. */
function convertCommonFields(owaItem, timeZone, userAddress) {
  const organizer = mailboxOf(owaItem.Organizer);
  const attendees = [
    ...attendeesOf(owaItem.RequiredAttendees, AttendeeRole.REQUIRED),
    ...attendeesOf(owaItem.OptionalAttendees, AttendeeRole.OPTIONAL),
  ];
  const freeBusyStatus = owaItem.LegacyFreeBusyStatus ?? owaItem.FreeBusyType;
  return {
    id: owaItem.UID ?? owaItem.ItemId.Id,
    sourceId: owaItem.ItemId.Id,
    title: owaItem.Subject ?? "",
    // The server has been seen to send the location under either name.
    location: owaItem.EnhancedLocation?.DisplayName ?? owaItem.Location?.DisplayName ?? "",
    descriptionText: owaItem.TextBody?.Value ?? "",
    descriptionHtml: owaItem.Body?.BodyType === HTML_BODY_TYPE ? (owaItem.Body.Value ?? "") : "",
    start: toZonedIso(owaItem.Start, timeZone),
    end: toZonedIso(owaItem.End, timeZone),
    timeZone,
    isAllDay: Boolean(owaItem.IsAllDayEvent),
    status: owaItem.IsCancelled ? EventStatus.CANCELLED : EventStatus.CONFIRMED,
    showAs: freeBusyStatus === FREE_STATUS ? ShowAs.FREE : ShowAs.BUSY,
    organizer,
    attendees,
    myResponse: myResponseOf(owaItem, organizer, attendees, userAddress),
    categories: owaItem.Categories ?? [],
    privacy: PRIVACY_BY_SENSITIVITY[owaItem.Sensitivity] ?? Privacy.PUBLIC,
    created: toZonedIso(owaItem.DateTimeCreated, timeZone),
    lastModified: toZonedIso(owaItem.LastModifiedTime, timeZone),
  };
}

/**
 * @param {object} owaItem - a calendar item from GetItem.
 * @param {object} [options]
 * @param {string|null} [options.userAddress] - the signed-in user's address.
 * @param {Map<string, object>} [options.occurrenceItemsById] - full details
 *   of the item's changed occurrences, keyed by item id.
 * @param {(message: string) => void} [options.warn]
 * @returns {import("../calendar-source.js").CalendarEvent}
 */
export function convertOwaItem(
  owaItem,
  { userAddress = null, occurrenceItemsById = new Map(), warn = () => {} } = {},
) {
  const timeZone = ianaTimeZoneOf(owaItem.StartTimeZone, warn);

  const changedOccurrences = [];
  for (const occurrenceReference of owaItem.ModifiedOccurrences ?? []) {
    const occurrenceItem = occurrenceItemsById.get(occurrenceReference.ItemId?.Id);
    if (!occurrenceItem) {
      warn("A changed occurrence could not be fetched; showing it unchanged");
      continue;
    }
    const occurrenceTimeZone = ianaTimeZoneOf(
      occurrenceItem.StartTimeZone ?? owaItem.StartTimeZone,
      warn,
    );
    const originalStart = toZonedIso(
      occurrenceItem.RecurrenceId ?? occurrenceReference.OriginalStart,
      timeZone,
    );
    const changedOccurrence = convertCommonFields(occurrenceItem, occurrenceTimeZone, userAddress);
    if (originalStart === null || changedOccurrence.start === null) {
      warn("A changed occurrence has no usable start; showing it unchanged");
      continue;
    }
    changedOccurrences.push({
      ...changedOccurrence,
      recurrence: null,
      cancelledOccurrences: [],
      changedOccurrences: [],
      originalStart,
    });
  }

  const commonFields = convertCommonFields(owaItem, timeZone, userAddress);
  return {
    ...commonFields,
    // A series counts as changed whenever one of its occurrences has.
    lastModified: latestOf([
      commonFields.lastModified,
      ...changedOccurrences.map((changedOccurrence) => changedOccurrence.lastModified),
    ]),
    recurrence: recurrenceOf(owaItem.Recurrence, warn),
    cancelledOccurrences: (owaItem.DeletedOccurrences ?? [])
      .map((deletedOccurrence) => toZonedIso(deletedOccurrence.Start, timeZone))
      .filter(Boolean),
    changedOccurrences,
  };
}
