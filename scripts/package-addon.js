/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Builds dist/snowbird-<version>.xpi, the file the user installs in
// Thunderbird. Only what the add-on needs at run time goes in.

import { createWriteStream } from "node:fs";
import { mkdir, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

import yazl from "yazl";

const projectDirectory = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const outputDirectory = path.join(projectDirectory, "dist");
const PACKAGED_FILES = ["manifest.json", "LICENSE"];
const PACKAGED_DIRECTORIES = ["src"];
const SOURCE_MAP_REFERENCE = /^\/\/# sourceMappingURL=.*$/m;

async function listFiles(directory) {
  const entries = await readdir(path.join(projectDirectory, directory), { withFileTypes: true });
  const nestedFiles = await Promise.all(
    entries.map((entry) => {
      const entryPath = path.join(directory, entry.name);
      return entry.isDirectory() ? listFiles(entryPath) : [entryPath];
    }),
  );
  return nestedFiles.flat().sort();
}

const manifest = JSON.parse(await readFile(path.join(projectDirectory, "manifest.json"), "utf8"));
const outputPath = path.join(outputDirectory, `snowbird-${manifest.version}.xpi`);
const filesOfDirectories = await Promise.all(PACKAGED_DIRECTORIES.map(listFiles));
const packagedFiles = [...PACKAGED_FILES, ...filesOfDirectories.flat()];

await mkdir(outputDirectory, { recursive: true });
const archive = new yazl.ZipFile();
for (const packagedFile of packagedFiles) {
  const content = await readFile(path.join(projectDirectory, packagedFile), "utf8");
  // The vendored libraries point at source maps that are not shipped.
  const archivePath = packagedFile.split(path.sep).join("/");
  archive.addBuffer(Buffer.from(content.replace(SOURCE_MAP_REFERENCE, "")), archivePath);
}
archive.end();
await pipeline(archive.outputStream, createWriteStream(outputPath));
console.log(
  `packaged ${packagedFiles.length} files into ${path.relative(projectDirectory, outputPath)}`,
);
