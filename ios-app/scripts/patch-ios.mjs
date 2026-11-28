// Native project settings Capacitor doesn't set by itself:
//  - Info.plist: plain http:// to your Docker server, local-network / microphone / speech prompts
//  - PrivacyInfo.xcprivacy: Apple's required "reason" declarations for the APIs the plugins use
// Idempotent; safe to run after every `cap sync`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../ios/App');
const plist = path.join(appDir, 'App/Info.plist');
const project = path.join(appDir, 'App.xcodeproj/project.pbxproj');
if (!fs.existsSync(plist)) {
  console.error('Info.plist not found. Run `npm run ios:add` first.');
  process.exit(1);
}

// ---------- Info.plist ----------
const entries = {
  NSAppTransportSecurity: '<dict>\n\t\t<key>NSAllowsArbitraryLoads</key>\n\t\t<true/>\n\t</dict>',
  NSLocalNetworkUsageDescription: '<string>Connects to your Mandarin Reader server on your local network.</string>',
  // Only standard HTTPS/system crypto is used; avoids the export-compliance prompt in TestFlight.
  ITSAppUsesNonExemptEncryption: '<false/>',
  // Mouse/trackpad support (hover, pointer cursor) on iPad.
  UIApplicationSupportsIndirectInputEvents: '<true/>',
  // Speaking drills.
  NSMicrophoneUsageDescription: '<string>Used in speaking practice to hear your pronunciation.</string>',
  NSSpeechRecognitionUsageDescription: '<string>Used in speaking practice to check which words you said.</string>',
};
let xml = fs.readFileSync(plist, 'utf8');
let changed = false;
for (const [key, value] of Object.entries(entries)) {
  if (xml.includes(`<key>${key}</key>`)) continue;
  xml = xml.replace(/<\/dict>\s*<\/plist>\s*$/, `\t<key>${key}</key>\n\t${value}\n</dict>\n</plist>\n`);
  changed = true;
}
if (changed) fs.writeFileSync(plist, xml);
console.log(changed ? 'Patched Info.plist' : 'Info.plist already patched');

// ---------- privacy manifest ----------
const manifest = path.join(appDir, 'App/PrivacyInfo.xcprivacy');
const reason = (category, code) => `    <dict>
      <key>NSPrivacyAccessedAPIType</key>
      <string>${category}</string>
      <key>NSPrivacyAccessedAPITypeReasons</key>
      <array><string>${code}</string></array>
    </dict>`;
if (!fs.existsSync(manifest)) {
  fs.writeFileSync(manifest, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>NSPrivacyTracking</key>
  <false/>
  <key>NSPrivacyAccessedAPITypes</key>
  <array>
${reason('NSPrivacyAccessedAPICategoryFileTimestamp', 'C617.1')}
${reason('NSPrivacyAccessedAPICategoryUserDefaults', 'CA92.1')}
  </array>
</dict>
</plist>
`);
  console.log('Created PrivacyInfo.xcprivacy');
}

// Add the manifest to the Xcode project so it is copied into the app.
let pbx = fs.readFileSync(project, 'utf8');
if (!pbx.includes('PrivacyInfo.xcprivacy')) {
  const BUILD_ID = 'A1B2C3D4E5F60718293A4B5C';
  const FILE_ID = 'A1B2C3D4E5F60718293A4B5D';
  const insertAfter = (pattern, line) => {
    const match = pbx.match(pattern);
    if (!match) throw new Error(`Unexpected Xcode project layout (missing ${pattern})`);
    const at = match.index + match[0].length;
    pbx = pbx.slice(0, at) + line + pbx.slice(at);
  };
  insertAfter(/\/\* Begin PBXBuildFile section \*\/\r?\n/,
    `\t\t${BUILD_ID} /* PrivacyInfo.xcprivacy in Resources */ = {isa = PBXBuildFile; fileRef = ${FILE_ID} /* PrivacyInfo.xcprivacy */; };\n`);
  insertAfter(/\/\* Begin PBXFileReference section \*\/\r?\n/,
    `\t\t${FILE_ID} /* PrivacyInfo.xcprivacy */ = {isa = PBXFileReference; lastKnownFileType = text.xml; path = PrivacyInfo.xcprivacy; sourceTree = "<group>"; };\n`);
  // the "App" group is the one that lists Info.plist
  insertAfter(/[0-9A-F]{24} \/\* Info\.plist \*\/,\r?\n/, `\t\t\t\t${FILE_ID} /* PrivacyInfo.xcprivacy */,\n`);
  insertAfter(/isa = PBXResourcesBuildPhase;[\s\S]*?files = \(\r?\n/,
    `\t\t\t\t${BUILD_ID} /* PrivacyInfo.xcprivacy in Resources */,\n`);
  fs.writeFileSync(project, pbx);
  console.log('Added PrivacyInfo.xcprivacy to the Xcode project');
}
