/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Converts an event in the shared format into iCalendar text, which the
// experiment hands to Thunderbird's own parser. It uses no Thunderbird API,
// so it is tested under Node.

import ICAL from "../vendor/ical.js";
import { DateTime } from "../vendor/luxon.js";
import {
  AttendeeRole,
  EventStatus,
  isSameAddress,
  Privacy,
  Response,
  ShowAs,
} from "../connection/calendar-source.js";

const PRODUCT_ID = "-//Snowbird//Read-only Microsoft 365 calendar//EN";
const ICALENDAR_VERSION = "2.0";
const UTC_TIME_ZONE = "UTC";
const MAILTO_PREFIX = "mailto:";
// Thunderbird reads an HTML description from this form of the ALTREP parameter.
const HTML_ALTERNATIVE_PREFIX = "data:text/html,";

/** Custom properties the cache reads back from each Thunderbird item. */
export const SOURCE_ID_PROPERTY = "X-SNOWBIRD-SOURCE-ID";
export const LAST_MODIFIED_PROPERTY = "X-SNOWBIRD-LAST-MODIFIED";

// Exchange moves a day the month doesn't have to the month's last day. Day 31
// is therefore "the last day", and days 29 and 30 are "the last of days 28
// to N". Thunderbird 161's iCalendar library expands both forms correctly.
const SHORTEST_MONTH_LENGTH = 28;
const LONGEST_MONTH_LENGTH = 31;
const LAST_DAY_OF_MONTH = -1;
const LAST_POSITION = -1;

const PARTICIPATION_STATUS_BY_RESPONSE = {
  [Response.ACCEPTED]: "ACCEPTED",
  [Response.TENTATIVE]: "TENTATIVE",
  [Response.DECLINED]: "DECLINED",
  [Response.NONE]: "NEEDS-ACTION",
};
const PARTICIPATION_ROLE_BY_ROLE = {
  [AttendeeRole.REQUIRED]: "REQ-PARTICIPANT",
  [AttendeeRole.OPTIONAL]: "OPT-PARTICIPANT",
};
const CLASS_BY_PRIVACY = {
  [Privacy.PUBLIC]: "PUBLIC",
  [Privacy.PRIVATE]: "PRIVATE",
  [Privacy.CONFIDENTIAL]: "CONFIDENTIAL",
};
const STATUS_BY_EVENT_STATUS = {
  [EventStatus.CONFIRMED]: "CONFIRMED",
  [EventStatus.CANCELLED]: "CANCELLED",
};
const TRANSPARENCY_BY_SHOW_AS = {
  [ShowAs.BUSY]: "OPAQUE",
  [ShowAs.FREE]: "TRANSPARENT",
};

function zonedDateTime(isoText, timeZone) {
  return DateTime.fromISO(isoText, { setZone: true }).setZone(timeZone);
}

function dateValue(dateTime) {
  return ICAL.Time.fromData({
    year: dateTime.year,
    month: dateTime.month,
    day: dateTime.day,
    isDate: true,
  });
}

function timeValue(dateTime, icalTimeZone) {
  return ICAL.Time.fromData(
    {
      year: dateTime.year,
      month: dateTime.month,
      day: dateTime.day,
      hour: dateTime.hour,
      minute: dateTime.minute,
      second: dateTime.second,
      isDate: false,
    },
    icalTimeZone,
  );
}

function utcTimeValue(isoText) {
  return timeValue(zonedDateTime(isoText, UTC_TIME_ZONE), ICAL.Timezone.utcTimezone);
}

/**
 * Adds a date or date-time property. Timed values are local times with a
 * TZID, which Thunderbird resolves from its own time zone data.
 */
function addMoment(component, propertyName, dateTime, { timeZone, isAllDay }) {
  const property = new ICAL.Property(propertyName);
  if (isAllDay) {
    property.setValue(dateValue(dateTime));
  } else if (timeZone === UTC_TIME_ZONE) {
    property.setValue(timeValue(dateTime, ICAL.Timezone.utcTimezone));
  } else {
    property.setValue(timeValue(dateTime));
    property.setParameter("tzid", timeZone);
  }
  component.addProperty(property);
}

function addText(component, propertyName, text) {
  if (text) {
    component.addPropertyWithValue(propertyName, text);
  }
}

/**
 * The HTML form travels percent-encoded in a parameter, so nothing in an
 * event's body can break out into the surrounding iCalendar text.
 */
function addDescription(component, event) {
  if (!event.descriptionText && !event.descriptionHtml) {
    return;
  }
  const description = new ICAL.Property("description");
  description.setValue(event.descriptionText);
  if (event.descriptionHtml) {
    description.setParameter(
      "altrep",
      `${HTML_ALTERNATIVE_PREFIX}${encodeURIComponent(event.descriptionHtml)}`,
    );
  }
  component.addProperty(description);
}

function addStartAndEnd(component, event) {
  const start = zonedDateTime(event.start, event.timeZone);
  let end = zonedDateTime(event.end ?? event.start, event.timeZone);
  // An all-day event ends on the day after its last day.
  if (event.isAllDay && end.startOf("day") <= start.startOf("day")) {
    end = start.plus({ days: 1 });
  }
  addMoment(component, "dtstart", start, event);
  addMoment(component, "dtend", end, event);
}

function addParticipant(component, propertyName, participant, parameters = {}) {
  if (!participant.email) {
    return;
  }
  const property = new ICAL.Property(propertyName);
  property.setValue(`${MAILTO_PREFIX}${participant.email}`);
  if (participant.name) {
    property.setParameter("cn", participant.name);
  }
  Object.entries(parameters).forEach(([parameterName, parameterValue]) =>
    property.setParameter(parameterName, parameterValue),
  );
  component.addProperty(property);
}

/**
 * Makes sure the user's own answer is on their attendee entry, adding one
 * when the user answered an invitation that doesn't list them. Thunderbird
 * reads the answer there.
 */
function attendeesWithOwnResponse(event, userAddress) {
  const isInvitedByAnother =
    Boolean(userAddress) &&
    event.myResponse !== Response.ORGANIZER &&
    Boolean(event.organizer.email) &&
    !isSameAddress(event.organizer.email, userAddress);
  if (!isInvitedByAnother) {
    return event.attendees;
  }
  const hasAnswered = event.myResponse !== Response.NONE;
  const isListed = event.attendees.some((attendee) => isSameAddress(attendee.email, userAddress));
  if (!isListed && !hasAnswered) {
    return event.attendees;
  }
  if (!isListed) {
    const ownAttendance = {
      name: "",
      email: userAddress,
      role: AttendeeRole.REQUIRED,
      response: event.myResponse,
    };
    return [...event.attendees, ownAttendance];
  }
  return event.attendees.map((attendee) =>
    isSameAddress(attendee.email, userAddress) && hasAnswered
      ? { ...attendee, response: event.myResponse }
      : attendee,
  );
}

function dayOfMonthParts(dayOfMonth) {
  if (dayOfMonth <= SHORTEST_MONTH_LENGTH) {
    return { bymonthday: [dayOfMonth] };
  }
  if (dayOfMonth >= LONGEST_MONTH_LENGTH) {
    return { bymonthday: [LAST_DAY_OF_MONTH] };
  }
  const candidateDays = [];
  for (let day = SHORTEST_MONTH_LENGTH; day <= dayOfMonth; day += 1) {
    candidateDays.push(day);
  }
  return { bymonthday: candidateDays, bysetpos: [LAST_POSITION] };
}

function daysOfWeekParts({ daysOfWeek, weekOfMonth }) {
  if (daysOfWeek.length === 0) {
    return {};
  }
  if (weekOfMonth === null) {
    return { byday: daysOfWeek };
  }
  if (daysOfWeek.length === 1) {
    return { byday: [`${weekOfMonth}${daysOfWeek[0]}`] };
  }
  // "The first weekday" is the first of all the days that match.
  return { byday: daysOfWeek, bysetpos: [weekOfMonth] };
}

function untilValue(untilDate, event) {
  const lastDay = DateTime.fromISO(untilDate, { zone: event.timeZone });
  return event.isAllDay ? dateValue(lastDay) : utcTimeValue(lastDay.endOf("day").toISO());
}

function recurrenceRule(event) {
  const { recurrence } = event;
  const ruleParts = {
    freq: recurrence.frequency.toUpperCase(),
    interval: recurrence.interval,
    // The library leaves out a Monday week start, which is iCalendar's default.
    wkst: recurrence.weekStart,
    ...daysOfWeekParts(recurrence),
    ...(recurrence.dayOfMonth === null ? {} : dayOfMonthParts(recurrence.dayOfMonth)),
  };
  if (recurrence.monthOfYear !== null) {
    ruleParts.bymonth = [recurrence.monthOfYear];
  }
  if (recurrence.count !== null) {
    ruleParts.count = recurrence.count;
  } else if (recurrence.until !== null) {
    ruleParts.until = untilValue(recurrence.until, event);
  }
  return ICAL.Recur.fromData(ruleParts);
}

/** Adds the properties whole events and changed occurrences have in common. */
function addCommonProperties(component, event, uid, userAddress) {
  component.addPropertyWithValue("uid", uid);
  addText(component, "summary", event.title);
  addText(component, "location", event.location);
  addDescription(component, event);
  addStartAndEnd(component, event);
  component.addPropertyWithValue("status", STATUS_BY_EVENT_STATUS[event.status]);
  component.addPropertyWithValue("transp", TRANSPARENCY_BY_SHOW_AS[event.showAs]);
  component.addPropertyWithValue("class", CLASS_BY_PRIVACY[event.privacy]);
  addParticipant(component, "organizer", event.organizer);
  attendeesWithOwnResponse(event, userAddress).forEach((attendee) =>
    addParticipant(component, "attendee", attendee, {
      role: PARTICIPATION_ROLE_BY_ROLE[attendee.role],
      partstat: PARTICIPATION_STATUS_BY_RESPONSE[attendee.response],
    }),
  );
  if (event.categories.length > 0) {
    const categories = new ICAL.Property("categories");
    categories.setValues(event.categories);
    component.addProperty(categories);
  }
  if (event.created) {
    component.addPropertyWithValue("created", utcTimeValue(event.created));
  }
  const stamp = event.lastModified ?? event.created;
  if (stamp) {
    component.addPropertyWithValue("last-modified", utcTimeValue(stamp));
    component.addPropertyWithValue("dtstamp", utcTimeValue(stamp));
  }
}

/**
 * @param {import("../connection/calendar-source.js").CalendarEvent} event
 * @param {object} [options]
 * @param {string|null} [options.userAddress] - the signed-in user's address.
 * @returns {string} a VCALENDAR holding the event and one VEVENT per changed
 *   occurrence. It never contains a VALARM.
 */
export function convertEventToICalendar(event, { userAddress = null } = {}) {
  const calendar = new ICAL.Component("vcalendar");
  calendar.addPropertyWithValue("prodid", PRODUCT_ID);
  calendar.addPropertyWithValue("version", ICALENDAR_VERSION);

  const mainComponent = new ICAL.Component("vevent");
  addCommonProperties(mainComponent, event, event.id, userAddress);
  mainComponent.addPropertyWithValue(SOURCE_ID_PROPERTY.toLowerCase(), event.sourceId);
  if (event.lastModified) {
    mainComponent.addPropertyWithValue(LAST_MODIFIED_PROPERTY.toLowerCase(), event.lastModified);
  }
  if (event.recurrence) {
    mainComponent.addPropertyWithValue("rrule", recurrenceRule(event));
    event.cancelledOccurrences.forEach((originalStart) =>
      addMoment(mainComponent, "exdate", zonedDateTime(originalStart, event.timeZone), event),
    );
  }
  calendar.addSubcomponent(mainComponent);

  // A changed occurrence only makes sense as an exception to a series.
  const changedOccurrences = event.recurrence ? event.changedOccurrences : [];
  for (const changedOccurrence of changedOccurrences) {
    const exceptionComponent = new ICAL.Component("vevent");
    addCommonProperties(exceptionComponent, changedOccurrence, event.id, userAddress);
    // The original start is written the way the series' own start is.
    addMoment(
      exceptionComponent,
      "recurrence-id",
      zonedDateTime(changedOccurrence.originalStart, event.timeZone),
      event,
    );
    calendar.addSubcomponent(exceptionComponent);
  }
  return calendar.toString();
}
