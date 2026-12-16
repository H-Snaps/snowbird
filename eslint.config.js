/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import js from "@eslint/js";
import globals from "globals";

const sharedGlobals = {
  AbortController: "readonly",
  TextDecoder: "readonly",
  TextEncoder: "readonly",
  URL: "readonly",
  atob: "readonly",
  console: "readonly",
  encodeURIComponent: "readonly",
  clearTimeout: "readonly",
  setTimeout: "readonly",
};

export default [
  { ignores: ["src/vendor/", "dist/", "node_modules/"] },
  js.configs.recommended,
  {
    // Layers 1 and 2 may use nothing from Thunderbird, WebExtensions or the DOM.
    files: ["src/connection/**", "src/sync/**", "src/thunderbird/ical-converter.js"],
    languageOptions: { globals: sharedGlobals },
  },
  {
    files: ["src/thunderbird/**"],
    ignores: ["src/thunderbird/ical-converter.js"],
    languageOptions: { globals: { ...globals.browser, ...globals.webextensions } },
  },
  {
    files: ["src/experiments/**"],
    languageOptions: {
      sourceType: "script",
      globals: {
        ChromeUtils: "readonly",
        Ci: "readonly",
        Services: "readonly",
        console: "readonly",
      },
    },
  },
  {
    files: ["tests/**", "scripts/**", "eslint.config.js"],
    languageOptions: { globals: globals.node },
  },
];
