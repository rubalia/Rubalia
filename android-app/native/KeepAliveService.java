
package com.rubalia.network;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

import java.net.HttpURLConnection;
import java.net.URL;

public class KeepAliveService extends Service {

    private static final String CHANNEL_ID = "rubalia_keepalive";
    private static final int NOTIFICATION_ID = 5101;

    private static final long INTERVAL =
            10 * 60 * 1000L;

    private static final String HEALTH_URL =
            "https://rubalia.onrender.com/api/health";

    private final android.os.Handler handler =
            new android.os.Handler(
                    android.os.Looper.getMainLooper()
            );

    private volatile boolean running = false;

    private final Runnable healthRunnable = new Runnable() {
        @Override
        public void run() {

            if (!running) return;

            checkServer();

            handler.postDelayed(this, INTERVAL);
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();

        createNotificationChannel();

        startForeground(
                NOTIFICATION_ID,
                createNotification()
        );

        running = true;

        // প্রথম Request সঙ্গে সঙ্গে পাঠাবে
        handler.post(healthRunnable);
    }

    private Notification createNotification() {

        Intent intent = new Intent(this, MainActivity.class);

        PendingIntent pendingIntent =
                PendingIntent.getActivity(
                        this,
                        0,
                        intent,
                        PendingIntent.FLAG_UPDATE_CURRENT |
                        PendingIntent.FLAG_IMMUTABLE
                );

        if (Build.VERSION.SDK_INT >= 26) {

            return new Notification.Builder(this, CHANNEL_ID)
                    .setContentTitle("RUBALIA NETWORK")
                    .setContentText("Background server connection active")
                    .setSmallIcon(android.R.drawable.stat_notify_sync)
                    .setContentIntent(pendingIntent)
                    .setOngoing(true)
                    .build();
        }

        return new Notification.Builder(this)
                .setContentTitle("RUBALIA NETWORK")
                .setContentText("Background server connection active")
                .setSmallIcon(android.R.drawable.stat_notify_sync)
                .setContentIntent(pendingIntent)
                .setOngoing(true)
                .build();
    }

    private void createNotificationChannel() {

        if (Build.VERSION.SDK_INT >= 26) {

            NotificationChannel channel =
                    new NotificationChannel(
                            CHANNEL_ID,
                            "Rubalia Server Connection",
                            NotificationManager.IMPORTANCE_LOW
                    );

            channel.setDescription(
                    "Keeps the Rubalia server connection active"
            );

            NotificationManager manager =
                    getSystemService(NotificationManager.class);

            if (manager != null) {
                manager.createNotificationChannel(channel);
            }
        }
    }

    private void checkServer() {

        new Thread(() -> {

            HttpURLConnection connection = null;
            PowerManager.WakeLock wakeLock = null;

            try {

                PowerManager powerManager =
                        (PowerManager) getSystemService(
                                Context.POWER_SERVICE
                        );

                if (powerManager != null) {

                    wakeLock = powerManager.newWakeLock(
                            PowerManager.PARTIAL_WAKE_LOCK,
                            "Rubalia:KeepAliveWakeLock"
                    );

                    wakeLock.acquire(45000);
                }

                URL url = new URL(HEALTH_URL);

                connection = (HttpURLConnection)
                        url.openConnection();

                connection.setRequestMethod("GET");
                connection.setConnectTimeout(20000);
                connection.setReadTimeout(20000);
                connection.setUseCaches(false);

                connection.setRequestProperty(
                        "Cache-Control",
                        "no-cache"
                );

                int responseCode =
                        connection.getResponseCode();

                android.util.Log.i(
                        "RubaliaKeepAlive",
                        "Health check response: " + responseCode
                );

            } catch (Exception e) {

                android.util.Log.e(
                        "RubaliaKeepAlive",
                        "Health check failed",
                        e
                );

            } finally {

                if (connection != null) {
                    connection.disconnect();
                }

                if (
                        wakeLock != null &&
                        wakeLock.isHeld()
                ) {
                    wakeLock.release();
                }
            }

        }).start();
    }

    @Override
    public int onStartCommand(
            Intent intent,
            int flags,
            int startId
    ) {
        return START_STICKY;
    }

    @Override
    public void onDestroy() {

        running = false;
        handler.removeCallbacksAndMessages(null);

        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
