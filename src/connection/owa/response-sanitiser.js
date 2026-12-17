/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Replaces everything personal in an OWA response with invented values, so
// the developer's fixture recorder never writes real data. Text is kept only
// when its field is known to hold structure, such as a type or a date.

const INVENTED_EMAIL_DOMAIN = "example.com";

// Fields whose text describes structure and is safe to keep.
const STRUCTURAL_FIELD_NAMES = new Set([
  "__type",
  "ResponseClass",
  "ResponseCode",
  "BodyType",
  "Start",
  "End",
  "OriginalStart",
  "RecurrenceId",
  "LastModifiedTime",
  "LastResponseTime",
  "DateTimeCreated",
  "DateTimeStamp",
  "StartDate",
  "EndDate",
  "Sensitivity",
  "Importance",
  "LegacyFreeBusyStatus",
  "FreeBusyType",
  "ResponseType",
  "MyResponseType",
  "CalendarItemType",
  "ItemClass",
  "FolderClass",
  "DaysOfWeek",
  "DayOfWeekIndex",
  "Month",
  "FirstDayOfWeek",
  "RoutingType",
  "MailboxType",
]);

// Objects whose Id and Name are time zone names, not personal data.
const TIME_ZONE_FIELD_NAMES = new Set(["StartTimeZone", "EndTimeZone"]);
const TIME_ZONE_TEXT_FIELD_NAMES = new Set(["Id", "Name"]);

// How to invent a replacement, by field name. Anything else becomes "text".
const INVENTED_KIND_BY_FIELD_NAME = {
  Id: "id",
  ChangeKey: "change-key",
  UID: "uid",
  EmailAddress: "email",
  Name: "name",
  DisplayName: "name",
  Subject: "subject",
  Value: "body",
  Preview: "body",
  Categories: "category",
};
const DEFAULT_INVENTED_KIND = "text";

export class ResponseSanitiser {
  // The same real value always gets the same invented one, so ids still match
  // across the responses of one recording.
  #inventedValueByRealValue = new Map();
  #inventedCountByKind = new Map();

  /**
   * @param {unknown} response - a parsed OWA response.
   * @returns {unknown} a deep copy with all personal text replaced.
   */
  sanitise(response) {
    return this.#sanitiseValue(response, null, null);
  }

  #sanitiseValue(value, fieldName, parentFieldName) {
    if (Array.isArray(value)) {
      return value.map((entry) => this.#sanitiseValue(entry, fieldName, parentFieldName));
    }
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([childFieldName, childValue]) => [
          childFieldName,
          this.#sanitiseValue(childValue, childFieldName, fieldName),
        ]),
      );
    }
    if (typeof value !== "string" || this.#isStructuralText(fieldName, parentFieldName)) {
      return value;
    }
    return this.#inventedValueFor(
      value,
      INVENTED_KIND_BY_FIELD_NAME[fieldName] ?? DEFAULT_INVENTED_KIND,
    );
  }

  #isStructuralText(fieldName, parentFieldName) {
    const isTimeZoneName =
      TIME_ZONE_FIELD_NAMES.has(parentFieldName) && TIME_ZONE_TEXT_FIELD_NAMES.has(fieldName);
    return isTimeZoneName || STRUCTURAL_FIELD_NAMES.has(fieldName);
  }

  #inventedValueFor(realValue, kind) {
    const lookupKey = `${kind}\n${realValue}`;
    if (!this.#inventedValueByRealValue.has(lookupKey)) {
      const count = (this.#inventedCountByKind.get(kind) ?? 0) + 1;
      this.#inventedCountByKind.set(kind, count);
      const inventedValue =
        kind === "email" ? `person-${count}@${INVENTED_EMAIL_DOMAIN}` : `invented-${kind}-${count}`;
      this.#inventedValueByRealValue.set(lookupKey, inventedValue);
    }
    return this.#inventedValueByRealValue.get(lookupKey);
  }
}
