
import fs from "node:fs";
import path from "node:path";

const [version, versionCodeText] = process.argv.slice(2);

if (!version || !versionCodeText) {
  throw new Error(
    "Usage: node scripts/configure-android-release.js <version> <versionCode>"
  );
}

const versionCode = Number(versionCodeText);

if (!Number.isSafeInteger(versionCode) || versionCode < 1) {
  throw new Error("Invalid Android versionCode.");
}

const androidDir = path.resolve("android");
const appDir = path.join(androidDir, "app");

const javaDir = path.join(
  appDir,
  "src/main/java/com/rubalia/network"
);

const manifestPath = path.join(
  appDir,
  "src/main/AndroidManifest.xml"
);

const gradlePath = path.join(
  appDir,
  "build.gradle"
);

const nativeDir = path.resolve("native");

const nativeMainActivity = path.join(
  nativeDir,
  "MainActivity.java"
);

const nativeKeepAliveService = path.join(
  nativeDir,
  "KeepAliveService.java"
);

const nativeBiometricPlugin = path.join(
  nativeDir,
  "SecureBiometricPlugin.java"
);

// =====================================
// VERIFY ANDROID PROJECT
// =====================================

if (
  !fs.existsSync(manifestPath) ||
  !fs.existsSync(gradlePath)
) {
  throw new Error(
    "Generated Capacitor Android project is incomplete."
  );
}

// =====================================
// VERIFY NATIVE JAVA FILES
// =====================================

const requiredFiles = [
  nativeMainActivity,
  nativeKeepAliveService,
  nativeBiometricPlugin
];

for (const file of requiredFiles) {
  if (!fs.existsSync(file)) {
    throw new Error(
      `Required native file not found: ${file}`
    );
  }
}

// =====================================
// COPY NATIVE JAVA FILES
// =====================================

fs.mkdirSync(javaDir, { recursive: true });

fs.copyFileSync(
  nativeMainActivity,
  path.join(javaDir, "MainActivity.java")
);

fs.copyFileSync(
  nativeKeepAliveService,
  path.join(javaDir, "KeepAliveService.java")
);

fs.copyFileSync(
  nativeBiometricPlugin,
  path.join(javaDir, "SecureBiometricPlugin.java")
);

console.log("MainActivity.java copied.");
console.log("KeepAliveService.java copied.");
console.log("SecureBiometricPlugin.java copied.");

// =====================================
// ADD ANDROIDX BIOMETRIC DEPENDENCY
// =====================================

let gradle = fs.readFileSync(gradlePath, "utf8");

const biometricDependency =
  "implementation 'androidx.biometric:biometric:1.1.0'";

if (
  !gradle.includes("androidx.biometric:biometric")
) {
  const dependenciesMatch = gradle.match(
    /dependencies\s*\{/
  );

  if (!dependenciesMatch) {
    throw new Error(
      "Could not locate dependencies block in android/app/build.gradle."
    );
  }

  const insertPosition =
    dependenciesMatch.index + dependenciesMatch[0].length;

  gradle =
    gradle.slice(0, insertPosition) +
    "\n    " + biometricDependency + "\n" +
    gradle.slice(insertPosition);

  console.log("AndroidX Biometric dependency added.");
} else {
  console.log("AndroidX Biometric dependency already exists.");
}

// =====================================
// UPDATE ANDROID VERSION
// =====================================

if (
  !/versionCode\s+\d+/.test(gradle) ||
  !/versionName\s+["'][^"']+["']/.test(gradle)
) {
  throw new Error(
    "Could not locate versionCode/versionName in android/app/build.gradle."
  );
}

gradle = gradle.replace(
  /versionCode\s+\d+/,
  `versionCode ${versionCode}`
);

gradle = gradle.replace(
  /versionName\s+["'][^"']+["']/,
  `versionName "${version}"`
);

fs.writeFileSync(gradlePath, gradle);

console.log(
  `Native Android files installed. versionName=${version}, versionCode=${versionCode}`
);
