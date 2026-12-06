#!/usr/bin/env node
/**
 * Fix the Expo prebuild Xcode project for strict pbxproj validation.
 *
 * `expo prebuild` emits a single PBXFileReference named "Info.plist"
 * (path "Info.plist") and lists it as a child of several groups — notably
 * both `expo-sharing-extension` and the widget target group. Xcode's editor
 * tolerates that, but `xcodebuild` (27) rejects the project ("member of
 * more than one group"). This script gives each additional group its own
 * Info.plist reference.
 *
 * Run from the repository root after every `expo prebuild --platform ios`:
 *
 *     node scripts/kcode-fix-ios-pbxproj.mjs [<project-name>]
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const projectName = process.argv[2] ?? "KCode";
const projectPath = NodePath.resolve("apps/mobile/ios", `${projectName}.xcodeproj/project.pbxproj`);
const pbx = NodeFS.readFileSync(projectPath, "utf8");

// The shared reference: name = Info.plist; path = Info.plist (no directory).
const shared =
  /\t\t([0-9A-F]{24}) \/\* Info\.plist \*\/ = \{[^}]*?name = Info\.plist; path = Info\.plist; sourceTree = "<group>"; \};\n/.exec(
    pbx,
  );
if (!shared) {
  console.log("kcode-fix-ios-pbxproj: no shared Info.plist reference — nothing to do.");
  process.exit(0);
}
const sharedId = shared[1];

const lines = pbx.split("\n");

// Locate every group that lists the shared Info.plist as a child, by
// scanning upward from each child occurrence to the owning group header.
const owners = [];
for (let i = 0; i < lines.length; i++) {
  if (!lines[i].includes(`${sharedId} /* Info.plist */,`)) continue;
  for (let j = i - 1; j >= 0; j--) {
    if (lines[j].includes("isa = PBXGroup;")) continue;
    const header = /\t\t([0-9A-F]{24}) \/\* (.+?) \*\/ = \{$/.exec(lines[j]);
    if (header) {
      owners.push({ childLine: i, groupId: header[1], label: header[2] });
      break;
    }
  }
}
if (owners.length < 2) {
  console.log("kcode-fix-ios-pbxproj: Info.plist belongs to a single group — nothing to do.");
  process.exit(0);
}

let out = pbx;
let fixed = 0;
for (const owner of owners.slice(1)) {
  const newId =
    sharedId.slice(0, 16) + (0xf1 + fixed).toString(16).toUpperCase().padStart(2, "0") + "00000600";
  const dir = owner.label.replace(/"/g, "");
  const fileRef = `\t\t${newId} /* Info.plist */ = {isa = PBXFileReference; fileEncoding = 4; lastKnownFileType = text.plist.xml; name = Info.plist; path = ${dir}/Info.plist; sourceTree = "<group>"; };`;
  // Point this group's child at the new reference (bottom-up: last first).
  lines[owner.childLine] = lines[owner.childLine].replace(sharedId, newId);
  // Insert the new file reference before the shared one.
  const refLine = lines.findIndex((line) =>
    line.startsWith(`\t\t${sharedId} /* Info.plist */ = {`),
  );
  lines.splice(refLine, 0, fileRef);
  fixed += 1;
  console.log(
    `kcode-fix-ios-pbxproj: gave "${owner.label}" its own Info.plist reference (${newId}).`,
  );
}
NodeFS.writeFileSync(projectPath, lines.join("\n"));
console.log(`kcode-fix-ios-pbxproj: fixed ${fixed} group(s).`);
