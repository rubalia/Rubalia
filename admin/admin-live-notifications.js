
"use strict";

/*
=====================================================
 RUBALIA NETWORK
 FIREBASE PUSH NOTIFICATION CLIENT
=====================================================

Android:
- Receives Firebase Cloud Messaging notifications.
- Registers device token with Cloudflare Worker.
- Dispatches rubalia:push-received event.
- Connects with admin/admin-live-notifications.js.

Backend:
Cloudflare Workers + D1

=====================================================
*/

(async function RubaliaPushNotifications() {

  const API_BASE =
    "https://rubalia-network-api.rubalialml.workers.dev/api";

  const WEBSITE_URL =
    "https://rubalia.github.io/Rubalia/";

  const TOKEN_KEY = "rubalia_token";

  let PushNotifications = null;
  let currentFCMToken = null;
  let initialized = false;
  let listenersRegistered = false;
  let initializing = false;

  /* -----------------------------------------------
     AUTH TOKEN
  ----------------------------------------------- */

  function getAuthToken() {
    try {
      return (
        localStorage.getItem(TOKEN_KEY) ||
        sessionStorage.getItem(TOKEN_KEY) ||
        ""
      );
    } catch (error) {
      console.error(
        "[Rubalia Push] Token access failed:",
        error
      );

      return "";
    }
  }

  /* -----------------------------------------------
     API REQUEST
  ----------------------------------------------- */

  async function apiRequest(endpoint, options = {}) {

    const authToken = getAuthToken();

    if (!authToken) {
      throw new Error(
        "Login required to register this device."
      );
    }

    const response = await fetch(
      API_BASE + endpoint,
      {
        ...options,

        headers: {
          "Authorization": "Bearer " + authToken,
          "Content-Type": "application/json",
          "Accept": "application/json",
          ...(options.headers || {})
        },

        cache: "no-store"
      }
    );

    const data = await response.json().catch(() => ({}));

    if (!response.ok || data.success === false) {
      throw new Error(
        data.message ||
        "Push registration request failed."
      );
    }

    return data;
  }

  /* -----------------------------------------------
     REGISTER ANDROID DEVICE TOKEN
  ----------------------------------------------- */

  async function registerDeviceToken(token) {

    if (
      typeof token !== "string" ||
      token.length < 50 ||
      token.length > 4096
    ) {
      throw new Error("Invalid Firebase device token.");
    }

    const result = await apiRequest(
      "/push/device-token",
      {
        method: "POST",

        body: JSON.stringify({
          token: token,
          platform: "android",
          deviceInfo: "RUBALIA NETWORK Android App"
        })
      }
    );

    currentFCMToken = token;

    try {
      localStorage.setItem(
        "rubalia_fcm_registered",
        "true"
      );

      localStorage.setItem(
        "rubalia_fcm_registered_at",
        new Date().toISOString()
      );
    } catch (_) {}

    console.log(
      "[Rubalia Push] Device registered with Cloudflare Worker."
    );

    window.dispatchEvent(
      new CustomEvent("rubalia:push-registered", {
        detail: {
          success: true,
          platform: "android"
        }
      })
    );

    return result;
  }

  /* -----------------------------------------------
     REMOVE ANDROID DEVICE TOKEN
  ----------------------------------------------- */

  async function removeDeviceToken() {

    if (!currentFCMToken) {
      console.warn(
        "[Rubalia Push] No current FCM token available."
      );

      return;
    }

    try {

      await apiRequest(
        "/push/device-token",
        {
          method: "DELETE",

          body: JSON.stringify({
            token: currentFCMToken
          })
        }
      );

      currentFCMToken = null;

      try {
        localStorage.removeItem(
          "rubalia_fcm_registered"
        );

        localStorage.removeItem(
          "rubalia_fcm_registered_at"
        );
      } catch (_) {}

      console.log(
        "[Rubalia Push] Device token removed."
      );

    } catch (error) {

      console.error(
        "[Rubalia Push] Device removal failed:",
        error.message
      );

      throw error;
    }
  }

  /* -----------------------------------------------
     RECEIVE FOREGROUND NOTIFICATION
  ----------------------------------------------- */

  function handleNotificationReceived(notification) {

    if (!notification) return;

    console.log(
      "[Rubalia Push] Notification received:",
      notification
    );

    /*
     * This event is consumed by:
     * admin/admin-live-notifications.js
     */

    window.dispatchEvent(
      new CustomEvent("rubalia:push-received", {
        detail: notification
      })
    );
  }

  /* -----------------------------------------------
     SAFE NOTIFICATION URL
  ----------------------------------------------- */

  function getSafeNotificationURL(value) {

    if (typeof value !== "string" || !value.trim()) {
      return WEBSITE_URL;
    }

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

  /* -----------------------------------------------
     NOTIFICATION CLICK
  ----------------------------------------------- */

  function handleNotificationAction(action) {

    console.log(
      "[Rubalia Push] Notification opened:",
      action
    );

    const notification =
      action?.notification || {};

    const targetURL = getSafeNotificationURL(
      notification?.data?.url ||
      notification?.data?.link ||
      notification?.data?.notification_link
    );

    window.location.href = targetURL;
  }

  /* -----------------------------------------------
     INITIALIZE PUSH NOTIFICATIONS
  ----------------------------------------------- */

  async function initialize() {

    if (initialized || initializing) {
      return;
    }

    if (!getAuthToken()) {
      console.log(
        "[Rubalia Push] Waiting for login."
      );

      return;
    }

    initializing = true;

    try {

      const coreModule = await import(
        "https://esm.sh/@capacitor/core@7.4.3"
      );

      const Capacitor = coreModule.Capacitor;
      const registerPlugin = coreModule.registerPlugin;

      if (
        !Capacitor ||
        !Capacitor.isNativePlatform()
      ) {
        console.log(
          "[Rubalia Push] Native app required."
        );

        return;
      }

      if (Capacitor.getPlatform() !== "android") {
        console.log(
          "[Rubalia Push] Android platform required."
        );

        return;
      }

      PushNotifications =
        registerPlugin("PushNotifications");

      /* -------------------------------------------
         REGISTER EVENT LISTENERS
      ------------------------------------------- */

      if (!listenersRegistered) {

        await PushNotifications.addListener(
          "registration",
          async data => {

            if (!data?.value) {
              console.error(
                "[Rubalia Push] Empty FCM token."
              );

              return;
            }

            try {

              await registerDeviceToken(data.value);

            } catch (error) {

              console.error(
                "[Rubalia Push] Token registration failed:",
                error.message
              );

              window.dispatchEvent(
                new CustomEvent("rubalia:push-error", {
                  detail: {
                    message: error.message
                  }
                })
              );
            }
          }
        );

        await PushNotifications.addListener(
          "registrationError",
          error => {

            console.error(
              "[Rubalia Push] Registration error:",
              error
            );

            window.dispatchEvent(
              new CustomEvent("rubalia:push-error", {
                detail: {
                  message:
                    error?.message ||
                    "Firebase registration failed."
                }
              })
            );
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

      /* -------------------------------------------
         ANDROID NOTIFICATION CHANNEL
      ------------------------------------------- */

      try {

        await PushNotifications.createChannel({
          id: "rubalia_general",
          name: "Rubalia Notifications",

          description:
            "Orders, payments, wallet and system notifications",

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

      /* -------------------------------------------
         PERMISSION
      ------------------------------------------- */

      const permission =
        await PushNotifications.checkPermissions();

      let receivePermission = permission.receive;

      if (receivePermission !== "granted") {

        const requested =
          await PushNotifications.requestPermissions();

        receivePermission = requested.receive;
      }

      if (receivePermission !== "granted") {

        console.warn(
          "[Rubalia Push] Notification permission denied."
        );

        window.dispatchEvent(
          new CustomEvent(
            "rubalia:push-permission-denied"
          )
        );

        return;
      }

      initialized = true;

      await PushNotifications.register();

      console.log(
        "[Rubalia Push] Firebase registration requested."
      );

    } catch (error) {

      console.error(
        "[Rubalia Push] Initialization failed:",
        error
      );

      window.dispatchEvent(
        new CustomEvent("rubalia:push-error", {
          detail: {
            message:
              error?.message ||
              "Push initialization failed."
          }
        })
      );

    } finally {

      initializing = false;

    }
  }

  /* -----------------------------------------------
     PUBLIC API
  ----------------------------------------------- */

  window.RubaliaPush = {

    initialize,

    removeDeviceToken,

    getCurrentToken() {
      return currentFCMToken;
    },

    isInitialized() {
      return initialized;
    }

  };

  /* -----------------------------------------------
     START
  ----------------------------------------------- */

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
