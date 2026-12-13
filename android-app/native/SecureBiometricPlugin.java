
package com.rubalia.network;

import android.content.SharedPreferences;
import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricPrompt;
import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.concurrent.Executor;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

@CapacitorPlugin(name = "SecureBiometric")
public class SecureBiometricPlugin extends Plugin {

    private static final String KEY_ALIAS =
        "rubalia_secure_biometric_key_v1";

    private static final String PREFS =
        "rubalia_encrypted_session";

    private static final String TOKEN_KEY =
        "encrypted_token";

    private static final String IV_KEY =
        "encrypted_token_iv";

    private static final int AUTHENTICATORS =
        BiometricManager.Authenticators.BIOMETRIC_STRONG;

    private static final int GCM_TAG_LENGTH = 128;

    private Executor executor;

    @Override
    public void load() {
        executor = ContextCompat.getMainExecutor(getContext());
    }

    // =====================================
    // CHECK BIOMETRIC AVAILABILITY
    // =====================================

    @PluginMethod
    public void isAvailable(PluginCall call) {

        int status = BiometricManager.from(getContext())
            .canAuthenticate(AUTHENTICATORS);

        JSObject result = new JSObject();

        result.put(
            "available",
            status == BiometricManager.BIOMETRIC_SUCCESS
        );

        result.put("status", status);

        call.resolve(result);
    }

    // =====================================
    // CHECK SAVED TOKEN
    // =====================================

    @PluginMethod
    public void hasSavedToken(PluginCall call) {

        SharedPreferences preferences =
            getContext().getSharedPreferences(PREFS, 0);

        boolean exists =
            preferences.contains(TOKEN_KEY) &&
            preferences.contains(IV_KEY);

        JSObject result = new JSObject();

        result.put("exists", exists);

        call.resolve(result);
    }

    // =====================================
    // SAVE ENCRYPTED TOKEN
    // =====================================

    @PluginMethod
    public void saveToken(PluginCall call) {

        String token = call.getString("token");

        if (
            token == null ||
            token.trim().isEmpty() ||
            token.length() > 16384
        ) {
            call.reject("Invalid session token.");
            return;
        }

        try {

            if (!isBiometricAvailable()) {
                call.reject(
                    "Strong biometric authentication is unavailable."
                );
                return;
            }

            Cipher cipher = createCipher(Cipher.ENCRYPT_MODE);

            authenticate(call, cipher, true);

        } catch (Exception error) {

            call.reject(
                "Unable to prepare secure token storage."
            );
        }
    }

    // =====================================
    // RESTORE TOKEN AFTER BIOMETRIC
    // =====================================

    @PluginMethod
    public void getToken(PluginCall call) {

        try {

            if (!isBiometricAvailable()) {
                call.reject(
                    "Strong biometric authentication is unavailable."
                );
                return;
            }

            SharedPreferences preferences =
                getContext().getSharedPreferences(PREFS, 0);

            String encryptedToken =
                preferences.getString(TOKEN_KEY, null);

            String encodedIv =
                preferences.getString(IV_KEY, null);

            if (
                encryptedToken == null ||
                encodedIv == null
            ) {
                call.reject("No secure session was saved.");
                return;
            }

            byte[] iv = Base64.decode(
                encodedIv,
                Base64.NO_WRAP
            );

            if (iv.length != 12) {
                clearStoredToken();
                call.reject("Invalid secure session.");
                return;
            }

            Cipher cipher = createCipher(
                Cipher.DECRYPT_MODE,
                iv
            );

            authenticate(call, cipher, false);

        } catch (Exception error) {

            call.reject(
                "Unable to prepare biometric session."
            );
        }
    }

    // =====================================
    // CLEAR TOKEN
    // =====================================

    @PluginMethod
    public void clearToken(PluginCall call) {

        clearStoredToken();

        try {

            KeyStore keyStore =
                KeyStore.getInstance("AndroidKeyStore");

            keyStore.load(null);

            if (keyStore.containsAlias(KEY_ALIAS)) {
                keyStore.deleteEntry(KEY_ALIAS);
            }

        } catch (Exception ignored) {
        }

        call.resolve();
    }

    private void clearStoredToken() {

        getContext()
            .getSharedPreferences(PREFS, 0)
            .edit()
            .clear()
            .commit();
    }

    // =====================================
    // BIOMETRIC AVAILABILITY
    // =====================================

    private boolean isBiometricAvailable() {

        return BiometricManager.from(getContext())
            .canAuthenticate(AUTHENTICATORS)
            == BiometricManager.BIOMETRIC_SUCCESS;
    }

    // =====================================
    // ANDROID KEYSTORE
    // =====================================

    private SecretKey getOrCreateKey() throws Exception {

        KeyStore keyStore =
            KeyStore.getInstance("AndroidKeyStore");

        keyStore.load(null);

        if (keyStore.containsAlias(KEY_ALIAS)) {

            return (SecretKey)
                keyStore.getKey(KEY_ALIAS, null);
        }

        KeyGenerator generator =
            KeyGenerator.getInstance(
                KeyProperties.KEY_ALGORITHM_AES,
                "AndroidKeyStore"
            );

        KeyGenParameterSpec.Builder builder =
            new KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT |
                KeyProperties.PURPOSE_DECRYPT
            )
            .setKeySize(256)
            .setBlockModes(
                KeyProperties.BLOCK_MODE_GCM
            )
            .setEncryptionPaddings(
                KeyProperties.ENCRYPTION_PADDING_NONE
            )
            .setUserAuthenticationRequired(true)
            .setInvalidatedByBiometricEnrollment(true);

        if (Build.VERSION.SDK_INT >= 30) {

            builder.setUserAuthenticationParameters(
                0,
                KeyProperties.AUTH_BIOMETRIC_STRONG
            );

        } else {

            builder.setUserAuthenticationValidityDurationSeconds(
                -1
            );
        }

        generator.init(builder.build());

        return generator.generateKey();
    }

    // =====================================
    // CREATE ENCRYPTION CIPHER
    // =====================================

    private Cipher createCipher(int mode) throws Exception {

        Cipher cipher =
            Cipher.getInstance("AES/GCM/NoPadding");

        cipher.init(
            mode,
            getOrCreateKey()
        );

        return cipher;
    }

    // =====================================
    // CREATE DECRYPTION CIPHER
    // =====================================

    private Cipher createCipher(
        int mode,
        byte[] iv
    ) throws Exception {

        Cipher cipher =
            Cipher.getInstance("AES/GCM/NoPadding");

        cipher.init(
            mode,
            getOrCreateKey(),
            new GCMParameterSpec(
                GCM_TAG_LENGTH,
                iv
            )
        );

        return cipher;
    }

    // =====================================
    // BIOMETRIC AUTHENTICATION
    // =====================================

    private void authenticate(
        PluginCall call,
        Cipher cipher,
        boolean encrypt
    ) {

        BiometricPrompt biometricPrompt =
            new BiometricPrompt(
                getActivity(),
                executor,
                new BiometricPrompt.AuthenticationCallback() {

                    @Override
                    public void onAuthenticationSucceeded(
                        BiometricPrompt.AuthenticationResult result
                    ) {

                        super.onAuthenticationSucceeded(result);

                        try {

                            if (
                                result.getCryptoObject() == null ||
                                result.getCryptoObject().getCipher() == null
                            ) {

                                call.reject(
                                    "Secure biometric verification failed."
                                );

                                return;
                            }

                            Cipher authenticatedCipher =
                                result.getCryptoObject().getCipher();

                            if (encrypt) {

                                saveEncryptedToken(
                                    call,
                                    authenticatedCipher
                                );

                            } else {

                                restoreEncryptedToken(
                                    call,
                                    authenticatedCipher
                                );
                            }

                        } catch (Exception error) {

                            call.reject(
                                "Secure session operation failed."
                            );
                        }
                    }

                    @Override
                    public void onAuthenticationError(
                        int errorCode,
                        CharSequence errorMessage
                    ) {

                        super.onAuthenticationError(
                            errorCode,
                            errorMessage
                        );

                        call.reject(
                            "Biometric authentication cancelled or failed."
                        );
                    }

                    @Override
                    public void onAuthenticationFailed() {

                        super.onAuthenticationFailed();

                        // Android system may allow another attempt.
                    }
                }
            );

        BiometricPrompt.PromptInfo promptInfo =
            new BiometricPrompt.PromptInfo.Builder()
                .setTitle("RUBALIA NETWORK")
                .setSubtitle(
                    encrypt
                        ? "Enable secure biometric login"
                        : "Unlock your RUBALIA account"
                )
                .setDescription(
                    "Verify your identity using your device biometrics."
                )
                .setNegativeButtonText("Use Password")
                .setAllowedAuthenticators(AUTHENTICATORS)
                .build();

        biometricPrompt.authenticate(
            promptInfo,
            new BiometricPrompt.CryptoObject(cipher)
        );
    }

    // =====================================
    // ENCRYPT AND SAVE TOKEN
    // =====================================

    private void saveEncryptedToken(
        PluginCall call,
        Cipher cipher
    ) throws Exception {

        String token = call.getString("token");

        if (token == null || token.isEmpty()) {
            call.reject("Session token is missing.");
            return;
        }

        byte[] encryptedBytes =
            cipher.doFinal(
                token.getBytes(StandardCharsets.UTF_8)
            );

        byte[] iv = cipher.getIV();

        if (iv == null || iv.length != 12) {
            call.reject("Invalid encryption parameters.");
            return;
        }

        String encodedToken =
            Base64.encodeToString(
                encryptedBytes,
                Base64.NO_WRAP
            );

        String encodedIv =
            Base64.encodeToString(
                iv,
                Base64.NO_WRAP
            );

        boolean saved = getContext()
            .getSharedPreferences(PREFS, 0)
            .edit()
            .putString(TOKEN_KEY, encodedToken)
            .putString(IV_KEY, encodedIv)
            .commit();

        if (!saved) {
            call.reject("Unable to save encrypted session.");
            return;
        }

        JSObject result = new JSObject();

        result.put("saved", true);

        call.resolve(result);
    }

    // =====================================
    // DECRYPT TOKEN
    // =====================================

    private void restoreEncryptedToken(
        PluginCall call,
        Cipher cipher
    ) throws Exception {

        SharedPreferences preferences =
            getContext().getSharedPreferences(PREFS, 0);

        String encryptedToken =
            preferences.getString(TOKEN_KEY, null);

        if (
            encryptedToken == null ||
            encryptedToken.isEmpty()
        ) {
            call.reject("Secure session no longer exists.");
            return;
        }

        byte[] encryptedBytes =
            Base64.decode(
                encryptedToken,
                Base64.NO_WRAP
            );

        byte[] decryptedBytes =
            cipher.doFinal(encryptedBytes);

        String token = new String(
            decryptedBytes,
            StandardCharsets.UTF_8
        );

        if (token.isEmpty()) {
            call.reject("Invalid decrypted session.");
            return;
        }

        JSObject result = new JSObject();

        result.put("token", token);

        call.resolve(result);
    }
}
