
package com.rubalia.network;

import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageInfo;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.Settings;
import android.widget.Toast;

import androidx.activity.OnBackPressedCallback;

import com.getcapacitor.BridgeActivity;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class MainActivity extends BridgeActivity {

    private static final String RELEASE_API =
        "https://api.github.com/repos/rubalia/Rubalia/releases/latest";

    private static final String APK_NAME = "Rubalia.apk";

    private final ExecutorService executor =
        Executors.newSingleThreadExecutor();

    private DownloadManager downloadManager;
    private long downloadId = -1L;
    private String pendingApkUrl = null;

    private boolean updateDialogShown = false;
    private boolean awaitingUnknownSources = false;
    private boolean installerLaunched = false;
    private boolean exitDialogShown = false;

    private final BroadcastReceiver downloadReceiver =
        new BroadcastReceiver() {

        @Override
        public void onReceive(Context context, Intent intent) {

            if (DownloadManager.ACTION_DOWNLOAD_COMPLETE.equals(
                    intent.getAction())) {

                long completedId = intent.getLongExtra(
                    DownloadManager.EXTRA_DOWNLOAD_ID, -1L
                );

                if (completedId == downloadId) {
                    installDownloadedApk();
                }
            }
        }
    };

    @Override
    public void onCreate(Bundle savedInstanceState) {

        // Register custom biometric plugin before Capacitor starts.
        registerPlugin(SecureBiometricPlugin.class);

        super.onCreate(savedInstanceState);

        // =====================================
        // START SERVER KEEP-ALIVE SERVICE
        // =====================================

        Intent keepAliveIntent =
            new Intent(this, KeepAliveService.class);

        try {

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(keepAliveIntent);
            } else {
                startService(keepAliveIntent);
            }

        } catch (Exception e) {
            e.printStackTrace();
        }

        // =====================================
        // BACK BUTTON AND BACK SWIPE
        // =====================================

        getOnBackPressedDispatcher().addCallback(
            this,
            new OnBackPressedCallback(true) {

                @Override
                public void handleOnBackPressed() {

                    if (
                        bridge != null &&
                        bridge.getWebView() != null &&
                        bridge.getWebView().canGoBack()
                    ) {

                        bridge.getWebView().goBack();

                    } else {

                        showExitConfirmation();
                    }
                }
            }
        );

        // =====================================
        // DOWNLOAD MANAGER
        // =====================================

        downloadManager = (DownloadManager)
            getSystemService(DOWNLOAD_SERVICE);

        IntentFilter filter = new IntentFilter(
            DownloadManager.ACTION_DOWNLOAD_COMPLETE
        );

        if (Build.VERSION.SDK_INT >= 33) {

            registerReceiver(
                downloadReceiver,
                filter,
                Context.RECEIVER_NOT_EXPORTED
            );

        } else {

            registerReceiver(downloadReceiver, filter);
        }

        // =====================================
        // AUTO UPDATE CHECK
        // =====================================

        getWindow().getDecorView().postDelayed(
            this::checkForUpdate,
            2500
        );
    }

    // =====================================
    // EXIT CONFIRMATION
    // =====================================

    private void showExitConfirmation() {

        if (isFinishing() || exitDialogShown) {
            return;
        }

        exitDialogShown = true;

        new AlertDialog.Builder(this)

            .setTitle("RUBALIA NETWORK")

            .setMessage(
                "আপনি কি অ্যাপ থেকে বের হতে চান?"
            )

            .setCancelable(true)

            .setNegativeButton(
                "CANCEL",
                (dialog, which) -> {
                    exitDialogShown = false;
                }
            )

            .setPositiveButton(
                "EXIT",
                (dialog, which) -> {
                    exitDialogShown = false;
                    finish();
                }
            )

            .setOnCancelListener(
                dialog -> exitDialogShown = false
            )

            .show();
    }

    // =====================================
    // AUTO UPDATE SYSTEM
    // =====================================

    private void checkForUpdate() {

        if (isFinishing() || updateDialogShown) return;

        executor.execute(() -> {

            HttpURLConnection connection = null;

            try {

                URL url = new URL(RELEASE_API);

                connection = (HttpURLConnection)
                    url.openConnection();

                connection.setRequestMethod("GET");
                connection.setConnectTimeout(12000);
                connection.setReadTimeout(12000);

                connection.setRequestProperty(
                    "Accept",
                    "application/vnd.github+json"
                );

                connection.setRequestProperty(
                    "User-Agent",
                    "Rubalia-Android-Updater"
                );

                if (connection.getResponseCode() != 200) {
                    return;
                }

                StringBuilder body = new StringBuilder();

                try (
                    InputStream input = connection.getInputStream();
                    BufferedReader reader =
                        new BufferedReader(
                            new InputStreamReader(input)
                        )
                ) {

                    String line;

                    while ((line = reader.readLine()) != null) {
                        body.append(line);
                    }
                }

                JSONObject release =
                    new JSONObject(body.toString());

                String tag = release.optString(
                    "tag_name", ""
                );

                String latestVersion = tag
                    .replaceFirst("^android-v", "")
                    .trim();

                String currentVersion = getCurrentVersion();

                if (
                    latestVersion.isEmpty() ||
                    compareVersions(
                        latestVersion,
                        currentVersion
                    ) <= 0
                ) {
                    return;
                }

                JSONArray assets =
                    release.optJSONArray("assets");

                if (assets == null) return;

                String apkUrl = null;

                for (int i = 0; i < assets.length(); i++) {

                    JSONObject asset =
                        assets.optJSONObject(i);

                    if (
                        asset != null &&
                        APK_NAME.equals(
                            asset.optString("name")
                        )
                    ) {

                        apkUrl = asset.optString(
                            "browser_download_url",
                            null
                        );

                        break;
                    }
                }

                if (
                    apkUrl == null ||
                    !apkUrl.startsWith("https://")
                ) {
                    return;
                }

                final String finalApkUrl = apkUrl;
                final String finalVersion = latestVersion;

                runOnUiThread(() ->
                    showUpdateDialog(
                        finalVersion,
                        finalApkUrl
                    )
                );

            } catch (Exception ignored) {

                // Update check failure will not block the app.

            } finally {

                if (connection != null) {
                    connection.disconnect();
                }
            }
        });
    }

    private String getCurrentVersion() {

        try {

            PackageInfo info =
                getPackageManager().getPackageInfo(
                    getPackageName(), 0
                );

            if (Build.VERSION.SDK_INT >= 28) {

                return info.getLongVersionCode()
                    + ":" + info.versionName;
            }

            return info.versionCode
                + ":" + info.versionName;

        } catch (Exception e) {

            return "0.0.0";
        }
    }

    private int compareVersions(
        String latest,
        String currentRaw
    ) {

        String current = currentRaw.contains(":")
            ? currentRaw.substring(
                currentRaw.indexOf(':') + 1
            )
            : currentRaw;

        String[] a = latest.split("\\.");
        String[] b = current.split("\\.");

        for (
            int i = 0;
            i < Math.max(a.length, b.length);
            i++
        ) {

            int x = i < a.length
                ? parsePart(a[i]) : 0;

            int y = i < b.length
                ? parsePart(b[i]) : 0;

            if (x != y) {
                return Integer.compare(x, y);
            }
        }

        return 0;
    }

    private int parsePart(String value) {

        try {

            String digits =
                value.replaceAll("[^0-9].*$", "");

            return digits.isEmpty()
                ? 0
                : Integer.parseInt(digits);

        } catch (Exception e) {

            return 0;
        }
    }

    private void showUpdateDialog(
        String version,
        String apkUrl
    ) {

        if (isFinishing() || updateDialogShown) {
            return;
        }

        updateDialogShown = true;
        pendingApkUrl = apkUrl;

        new AlertDialog.Builder(this)

            .setTitle("RUBALIA NETWORK Update")

            .setMessage(
                "নতুন Version " + version +
                " পাওয়া গেছে। এখন APK ডাউনলোড ও ইনস্টল করবেন?"
            )

            .setCancelable(true)

            .setNegativeButton(
                "পরে",
                (dialog, which) -> {
                    updateDialogShown = false;
                }
            )

            .setPositiveButton(
                "Update Now",
                (dialog, which) -> {
                    startApkDownload();
                }
            )

            .setOnCancelListener(
                dialog -> updateDialogShown = false
            )

            .show();
    }

    private void startApkDownload() {

        if (
            pendingApkUrl == null ||
            downloadManager == null
        ) {

            updateDialogShown = false;
            return;
        }

        try {

            DownloadManager.Request request =
                new DownloadManager.Request(
                    Uri.parse(pendingApkUrl)
                );

            request.setTitle(
                "RUBALIA NETWORK Update"
            );

            request.setDescription(
                "Downloading the latest Rubalia APK"
            );

            request.setMimeType(
                "application/vnd.android.package-archive"
            );

            request.setNotificationVisibility(
                DownloadManager.Request
                    .VISIBILITY_VISIBLE_NOTIFY_COMPLETED
            );

            request.setDestinationInExternalFilesDir(
                this,
                Environment.DIRECTORY_DOWNLOADS,
                APK_NAME
            );

            installerLaunched = false;
            awaitingUnknownSources = false;

            downloadId = downloadManager.enqueue(request);

            Toast.makeText(
                this,
                "APK ডাউনলোড শুরু হয়েছে",
                Toast.LENGTH_LONG
            ).show();

        } catch (Exception e) {

            updateDialogShown = false;

            Toast.makeText(
                this,
                "ডাউনলোড শুরু করা যায়নি",
                Toast.LENGTH_LONG
            ).show();
        }
    }

    private void installDownloadedApk() {

        if (
            downloadId < 0 ||
            installerLaunched
        ) {
            return;
        }

        DownloadManager.Query query =
            new DownloadManager.Query()
                .setFilterById(downloadId);

        Cursor cursor =
            downloadManager.query(query);

        if (cursor == null) return;

        try {

            if (!cursor.moveToFirst()) return;

            int status = cursor.getInt(
                cursor.getColumnIndexOrThrow(
                    DownloadManager.COLUMN_STATUS
                )
            );

            if (
                status != DownloadManager.STATUS_SUCCESSFUL
            ) {

                Toast.makeText(
                    this,
                    "APK ডাউনলোড ব্যর্থ হয়েছে। আবার চেষ্টা করুন।",
                    Toast.LENGTH_LONG
                ).show();

                updateDialogShown = false;
                return;
            }

        } finally {

            cursor.close();
        }

        if (
            Build.VERSION.SDK_INT >= 26 &&
            !getPackageManager().canRequestPackageInstalls()
        ) {

            if (awaitingUnknownSources) return;

            awaitingUnknownSources = true;

            Intent settings = new Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:" + getPackageName())
            );

            startActivity(settings);

            Toast.makeText(
                this,
                "Rubalia-এর জন্য Install unknown apps অনুমতি দিন।",
                Toast.LENGTH_LONG
            ).show();

            return;
        }

        openApkInstaller();
    }

    private void openApkInstaller() {

        if (installerLaunched) return;

        Uri apkUri =
            downloadManager.getUriForDownloadedFile(
                downloadId
            );

        if (apkUri == null) {

            Toast.makeText(
                this,
                "ডাউনলোড করা APK পাওয়া যায়নি।",
                Toast.LENGTH_LONG
            ).show();

            return;
        }

        Intent install = new Intent(Intent.ACTION_VIEW);

        install.setDataAndType(
            apkUri,
            "application/vnd.android.package-archive"
        );

        install.addFlags(
            Intent.FLAG_GRANT_READ_URI_PERMISSION |
            Intent.FLAG_ACTIVITY_NEW_TASK
        );

        try {

            startActivity(install);

            installerLaunched = true;
            awaitingUnknownSources = false;

        } catch (Exception e) {

            Toast.makeText(
                this,
                "APK Installer খোলা যায়নি।",
                Toast.LENGTH_LONG
            ).show();
        }
    }

    // =====================================
    // RESUME
    // =====================================

    @Override
    public void onResume() {

        super.onResume();

        if (
            awaitingUnknownSources &&
            Build.VERSION.SDK_INT >= 26 &&
            getPackageManager().canRequestPackageInstalls()
        ) {

            awaitingUnknownSources = false;

            getWindow().getDecorView().postDelayed(
                this::installDownloadedApk,
                500
            );
        }
    }

    // =====================================
    // DESTROY
    // =====================================

    @Override
    public void onDestroy() {

        try {

            unregisterReceiver(downloadReceiver);

        } catch (Exception ignored) {
        }

        executor.shutdownNow();

        super.onDestroy();
    }
}
