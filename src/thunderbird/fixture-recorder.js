/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The developer setting that saves the server's responses, sanitised, into a
// folder inside the downloads folder. Nothing leaves the computer.

import { MILLISECONDS_PER_MINUTE } from "../connection/clock.js";
import { ResponseSanitiser } from "../connection/owa/response-sanitiser.js";

const FIXTURE_FOLDER = "snowbird-fixtures";
const JSON_INDENT = 2;
const OBJECT_URL_LIFETIME_MS = MILLISECONDS_PER_MINUTE;
const UNSAFE_FILE_NAME_CHARACTERS = /[^0-9A-Za-z-]/g;

export class FixtureRecorder {
  // One sanitiser per session, so ids stay consistent across the saved files.
  #sanitiser = new ResponseSanitiser();
  #savedCount = 0;
  #log;

  /** @param {{info: Function, warn: Function}} log */
  constructor(log) {
    this.#log = log;
  }

  /**
   * @param {string} action - the service action the response answers.
   * @param {object} response - the parsed response, as received.
   */
  async save(action, response) {
    try {
      this.#savedCount += 1;
      const sanitisedText = JSON.stringify(this.#sanitiser.sanitise(response), null, JSON_INDENT);
      const objectUrl = URL.createObjectURL(
        new Blob([sanitisedText], { type: "application/json" }),
      );
      setTimeout(() => URL.revokeObjectURL(objectUrl), OBJECT_URL_LIFETIME_MS);
      const timestamp = new Date().toISOString().replace(UNSAFE_FILE_NAME_CHARACTERS, "-");
      await browser.downloads.download({
        url: objectUrl,
        filename: `${FIXTURE_FOLDER}/${timestamp}-${this.#savedCount}-${action}.json`,
        saveAs: false,
        conflictAction: "uniquify",
      });
    } catch (error) {
      this.#log.warn(`Could not save a sanitised response: ${error.message}`);
    }
  }
}
