"use strict";

/*
=====================================================
 RUBALIA NETWORK
 FIREBASE PUSH NOTIFICATION CLIENT
=====================================================

 Android:
 com.rubalia.network

 Backend:
 https://rubalia.onrender.com/api

 Requires:
 @capacitor/core 7.x
 @capacitor/push-notifications 7.x

 Works for logged-in Admin and Members.
=====================================================
*/

(async function RubaliaPushNotifications() {
  const API_BASE = "https://rubalia.onrender.com/api";
  const WEBSITE_URL = "https://rubalia.github.io/Rubalia/";
  const TOKEN_KEY = "rubalia_token";

  let PushNotifications = null;
  let currentFCMToken = null;
  let initialized = false;
  let listenersRegistered = false;

  function getAuthToken() {
    try {
      return (
        localStorage.getItem(TOKEN_KEY) ||
        sessionStorage.getItem(TOKEN_KEY) ||
        ""
      );
    } catch (error) {
      console.error("[Rubalia Push] Token access failed:", error);
      return "";
    }
  }

  async function apiRequest(endpoint, options = {}) {
    const authToken = getAuthToken();

    if (!authToken) {
      throw new Error("Login required to register this device.");
    }

    const response = await fetch(API_BASE + endpoint, {
      ...options,
      headers: {
        "Authorization": "Bearer " + authToken,
        "Content-Type": "application/json",
        "Accept": "application/json",
        ...(options.headers || {})
      },
      cache: "no-store"
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      throw new Error(
        data.message || "Push registration request failed."
      );
    }

    return data;
  }

  async function registerDeviceToken(token) {
    if (
      typeof token !== "string" ||
      token.length < 50 ||
      token.length > 4096
    ) {
      throw new Error("Invalid Firebase device token.");
    }

    const result = await apiRequest("/push/device-token", {
      method: "POST",
      body: JSON.stringify({
        token,
        platform: "android"
      })
    });

    currentFCMToken = token;

    try {
      localStorage.setItem("rubalia_fcm_registered", "true");
      localStorage.setItem("rubalia_fcm_registered_at", new Date().toISOString());
    } catch (_) {}

    console.log("[Rubalia Push] Device registered successfully.");

    window.dispatchEvent(
      new CustomEvent("rubalia:push-registered", {
        detail: { success: true }
      })
    );

    return result;
  }

  async function removeDeviceToken() {
    if (!currentFCMToken) return;

    try {
      await apiRequest("/push/device-token", {
        method: "DELETE",
        body: JSON.stringify({
          token: currentFCMToken
        })
      });

      currentFCMToken = null;

      try {
        localStorage.removeItem("rubalia_fcm_registered");
        localStorage.removeItem("rubalia_fcm_registered_at");
      } catch (_) {}

      console.log("[Rubalia Push] Device token removed.");

    } catch (error) {
      console.error(
        "[Rubalia Push] Device removal failed:",
        error.message
      );
    }
  }

  function handleNotificationReceived(notification) {
    console.log("[Rubalia Push] Notification received:", notification);

    window.dispatchEvent(
      new CustomEvent("rubalia:push-received", {
        detail: notification
      })
    );
  }

  function getSafeNotificationURL(value) {
    if (typeof value !== "string") return WEBSITE_URL;

    try {
      const url = new URL(value);

      if (
        url.protocol === "https:" &&
        url.origin === "https://rubalia.github.io" &&
        url.pathname.startsWith("/Rubalia/")
      ) {
        return url.href;
      }
    } catch (_) {}

    return WEBSITE_URL;
  }

  function handleNotificationAction(action) {
    console.log("[Rubalia Push] Notification opened:", action);

    const targetURL = getSafeNotificationURL(
      action?.notification?.data?.url ||
      action?.notification?.data?.link
    );

    window.location.href = targetURL;
  }

  async function initialize() {
    if (initialized) return;

    if (!getAuthToken()) {
      console.log("[Rubalia Push] Waiting for login.");
      return;
    }

    try {
      const coreModule = await import(
        "https://esm.sh/@capacitor/core@7.4.3"
      );

      const Capacitor = coreModule.Capacitor;
      const registerPlugin = coreModule.registerPlugin;

      if (!Capacitor || !Capacitor.isNativePlatform()) {
        console.log("[Rubalia Push] Native app required.");
        return;
      }

      if (Capacitor.getPlatform() !== "android") {
        console.log("[Rubalia Push] Android platform required.");
        return;
      }

      PushNotifications = registerPlugin("PushNotifications");

      if (!listenersRegistered) {
        await PushNotifications.addListener(
          "registration",
          async data => {
            if (!data?.value) {
              console.error("[Rubalia Push] Empty FCM token.");
              return;
            }

            try {
              await registerDeviceToken(data.value);
            } catch (error) {
              console.error(
                "[Rubalia Push] Token registration failed:",
                error.message
              );
            }
          }
        );

        await PushNotifications.addListener(
          "registrationError",
          error => {
            console.error("[Rubalia Push] Registration error:", error);
          }
        );

        await PushNotifications.addListener(
          "pushNotificationReceived",
          handleNotificationReceived
        );

        await PushNotifications.addListener(
          "pushNotificationActionPerformed",
          handleNotificationAction
        );

        listenersRegistered = true;
      }

      try {
        await PushNotifications.createChannel({
          id: "rubalia_general",
          name: "Rubalia Notifications",
          description: "Orders, payments, wallet and system notifications",
          importance: 5,
          visibility: 1,
          sound: "default",
          vibration: true
        });
      } catch (error) {
        console.warn(
          "[Rubalia Push] Notification channel:",
          error.message
        );
      }

      const permission =
        await PushNotifications.checkPermissions();

      let receivePermission = permission.receive;

      if (receivePermission !== "granted") {
        const requested =
          await PushNotifications.requestPermissions();

        receivePermission = requested.receive;
      }

      if (receivePermission !== "granted") {
        console.warn("[Rubalia Push] Notification permission denied.");

        window.dispatchEvent(
          new CustomEvent("rubalia:push-permission-denied")
        );

        return;
      }

      initialized = true;

      await PushNotifications.register();

      console.log("[Rubalia Push] Firebase registration requested.");

    } catch (error) {
      console.error("[Rubalia Push] Initialization failed:", error);

      window.dispatchEvent(
        new CustomEvent("rubalia:push-error", {
          detail: { message: error.message }
        })
      );
    }
  }

  window.RubaliaPush = {
    initialize,
    removeDeviceToken,

    getCurrentToken() {
      return currentFCMToken;
    }
  };

  if (document.readyState === "loading") {
    document.addEventListener(
      "DOMContentLoaded",
      initialize,
      { once: true }
    );
  } else {
    initialize();
  }

})();
