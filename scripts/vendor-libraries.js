/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Copies the bundled third-party libraries from node_modules into src/vendor,
// so the add-on never fetches code over the network.

import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectDirectory = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const packagesDirectory = path.join(projectDirectory, "node_modules");
const vendorDirectory = path.join(projectDirectory, "src", "vendor");

const VENDORED_FILES = [
  { from: "ical.js/dist/ical.js", to: "ical.js" },
  { from: "ical.js/LICENSE", to: "ical.js.LICENSE" },
  { from: "luxon/build/es6/luxon.mjs", to: "luxon.js" },
  { from: "luxon/LICENSE.md", to: "luxon.js.LICENSE" },
  { from: "windows-iana/dist/windows-iana.esm.js", to: "windows-iana.js" },
  { from: "windows-iana/LICENSE", to: "windows-iana.js.LICENSE" },
];

await mkdir(vendorDirectory, { recursive: true });
for (const { from, to } of VENDORED_FILES) {
  await copyFile(path.join(packagesDirectory, from), path.join(vendorDirectory, to));
  console.log(`vendored ${from} -> src/vendor/${to}`);
}
