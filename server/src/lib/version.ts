import fs from "fs";
import path from "path";

// The program's version: server/package.json's "version" (the same file in the source folder and in an installed copy), plus the build
// stamp the release script writes beside it (VERSION), if any.
function readVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8"));
    return String(pkg.version ?? "dev");
  } catch {
    return "dev";
  }
}

export const APP_VERSION = readVersion();
