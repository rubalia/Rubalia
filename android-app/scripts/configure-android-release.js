import fs from "node:fs";
import path from "node:path";

const [version, versionCodeText] = process.argv.slice(2);
if (!version || !versionCodeText) {
  throw new Error("Usage: node scripts/configure-android-release.js <version> <versionCode>");
}
const versionCode = Number(versionCodeText);
if (!Number.isSafeInteger(versionCode) || versionCode < 1) {
  throw new Error("Invalid Android versionCode.");
}

const androidDir = path.resolve("android");
const appDir = path.join(androidDir, "app");
const javaDir = path.join(appDir, "src/main/java/com/rubalia/network");
const manifestPath = path.join(appDir, "src/main/AndroidManifest.xml");
const gradlePath = path.join(appDir, "build.gradle");
const nativeMainActivity = path.resolve("native/MainActivity.java");

if (!fs.existsSync(manifestPath) || !fs.existsSync(gradlePath)) {
  throw new Error("Generated Capacitor Android project is incomplete.");
}

fs.mkdirSync(javaDir, { recursive: true });
fs.copyFileSync(nativeMainActivity, path.join(javaDir, "MainActivity.java"));

let gradle = fs.readFileSync(gradlePath, "utf8");
if (!/versionCode\s+\d+/.test(gradle) || !/versionName\s+["'][^"']+["']/.test(gradle)) {
  throw new Error("Could not locate versionCode/versionName in android/app/build.gradle.");
}
gradle = gradle.replace(/versionCode\s+\d+/, `versionCode ${versionCode}`);
gradle = gradle.replace(/versionName\s+["'][^"']+["']/, `versionName "${version}"`);
fs.writeFileSync(gradlePath, gradle);

console.log(`Native updater installed. versionName=${version}, versionCode=${versionCode}`);
