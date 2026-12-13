
package com.rubalia.network;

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

    private static final String KEY_ALIAS = "rubalia_biometric_key";
    private static final String PREFS = "rubalia_secure_session";
    private static final String TOKEN = "encrypted_token";
    private static final String IV = "token_iv";

    private static final int AUTHENTICATORS =
        BiometricManager.Authenticators.BIOMETRIC_STRONG;

    private Executor executor;

    @Override
    public void load() {
        executor = ContextCompat.getMainExecutor(getContext());
    }

    @PluginMethod
    public void isAvailable(PluginCall call) {
        int result = BiometricManager.from(getContext())
            .canAuthenticate(AUTHENTICATORS);

        JSObject response = new JSObject();
        response.put("available", result == BiometricManager.BIOMETRIC_SUCCESS);
        response.put("status", result);
        call.resolve(response);
    }

    @PluginMethod
    public void hasSavedToken(PluginCall call) {
        boolean exists = getContext()
            .getSharedPreferences(PREFS, 0)
            .contains(TOKEN);

        JSObject response = new JSObject();
        response.put("exists", exists);
        call.resolve(response);
    }

    @PluginMethod
    public void clearToken(PluginCall call) {
        getContext()
            .getSharedPreferences(PREFS, 0)
            .edit()
            .clear()
            .apply();

        try {
            KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
            keyStore.load(null);

            if (keyStore.containsAlias(KEY_ALIAS)) {
                keyStore.deleteEntry(KEY_ALIAS);
            }
        } catch (Exception ignored) {
        }

        call.resolve();
    }

    @PluginMethod
    public void saveToken(PluginCall call) {
        String token = call.getString("token");

        if (token == null || token.trim().isEmpty()) {
            call.reject("A valid session token is required.");
            return;
        }

        try {
            if (!isBiometricAvailable()) {
                call.reject("Strong biometric authentication is unavailable.");
                return;
            }

            Cipher cipher = createCipher(Cipher.ENCRYPT_MODE);
            authenticate(call, cipher, true);

        } catch (Exception error) {
            call.reject("Unable to prepare secure biometric storage.");
        }
    }

    @PluginMethod
    public void getToken(PluginCall call) {
        try {
            if (!isBiometricAvailable()) {
                call.reject("Strong biometric authentication is unavailable.");
                return;
            }

            android.content.SharedPreferences prefs =
                getContext().getSharedPreferences(PREFS, 0);

            String encrypted = prefs.getString(TOKEN, null);
            String encodedIv = prefs.getString(IV, null);

            if (encrypted == null || encodedIv == null) {
                call.reject("No saved secure session exists.");
                return;
            }

            byte[] iv = Base64.decode(encodedIv, Base64.NO_WRAP);
            byte[] encryptedBytes =
                Base64.decode(encrypted, Base64.NO_WRAP);

            Cipher cipher = createCipher(Cipher.DECRYPT_MODE, iv);

            authenticate(call, cipher, false);

        } catch (Exception error) {
            call.reject("Unable to prepare secure session.");
        }
    }

    private boolean isBiometricAvailable() {
        return BiometricManager.from(getContext())
            .canAuthenticate(AUTHENTICATORS)
            == BiometricManager.BIOMETRIC_SUCCESS;
    }

    private SecretKey getOrCreateKey() throws Exception {
        KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
        keyStore.load(null);

        if (keyStore.containsAlias(KEY_ALIAS)) {
            return (SecretKey) keyStore.getKey(KEY_ALIAS, null);
        }

        KeyGenerator generator = KeyGenerator.getInstance(
            KeyProperties.KEY_ALGORITHM_AES,
            "AndroidKeyStore"
        );

        KeyGenParameterSpec.Builder builder =
            new KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT |
                KeyProperties.PURPOSE_DECRYPT
            )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(
                KeyProperties.ENCRYPTION_PADDING_NONE
            )
            .setKeySize(256)
            .setUserAuthenticationRequired(true)
            .setInvalidatedByBiometricEnrollment(true);

        if (android.os.Build.VERSION.SDK_INT >= 30) {
            builder.setUserAuthenticationParameters(
                0,
                KeyProperties.AUTH_BIOMETRIC_STRONG
            );
        } else {
            builder.setUserAuthenticationValidityDurationSeconds(-1);
        }

        generator.init(builder.build());
        return generator.generateKey();
    }

    private Cipher createCipher(int mode) throws Exception {
        return createCipher(mode, null);
    }

    private Cipher createCipher(int mode, byte[] iv) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        SecretKey key = getOrCreateKey();

        if (mode == Cipher.ENCRYPT_MODE) {
            cipher.init(mode, key);
        } else {
            cipher.init(
                mode,
                key,
                new GCMParameterSpec(128, iv)
            );
        }

        return cipher;
    }

    private void authenticate(
        PluginCall call,
        Cipher cipher,
        boolean encrypt
    ) {
        BiometricPrompt prompt = new BiometricPrompt(
            getActivity(),
            executor,
            new BiometricPrompt.AuthenticationCallback() {

                @Override
                public void onAuthenticationSucceeded(
                    BiometricPrompt.AuthenticationResult result
                ) {
                    super.onAuthenticationSucceeded(result);

                    try {
                        Cipher authenticatedCipher =
                            result.getCryptoObject().getCipher();

                        if (authenticatedCipher == null) {
                            call.reject("Secure authentication failed.");
                            return;
                        }

                        if (encrypt) {
                            String token = call.getString("token");

                            byte[] encryptedBytes =
                                authenticatedCipher.doFinal(
                                    token.getBytes(StandardCharsets.UTF_8)
                                );

                            String encodedToken = Base64.encodeToString(
                                encryptedBytes,
                                Base64.NO_WRAP
                            );

                            String encodedIv = Base64.encodeToString(
                                authenticatedCipher.getIV(),
                                Base64.NO_WRAP
                            );

                            getContext()
                                .getSharedPreferences(PREFS, 0)
                                .edit()
                                .putString(TOKEN, encodedToken)
                                .putString(IV, encodedIv)
                                .apply();

                            JSObject response = new JSObject();
                            response.put("saved", true);
                            call.resolve(response);

                        } else {
                            android.content.SharedPreferences prefs =
                                getContext().getSharedPreferences(PREFS, 0);

                            byte[] encryptedBytes = Base64.decode(
                                prefs.getString(TOKEN, ""),
                                Base64.NO_WRAP
                            );

                            byte[] plainBytes =
                                authenticatedCipher.doFinal(encryptedBytes);

                            String token = new String(
                                plainBytes,
                                StandardCharsets.UTF_8
                            );

                            JSObject response = new JSObject();
                            response.put("token", token);
                            call.resolve(response);
                        }

                    } catch (Exception error) {
                        call.reject("Secure session operation failed.");
                    }
                }

                @Override
                public void onAuthenticationError(
                    int errorCode,
                    CharSequence errString
                ) {
                    super.onAuthenticationError(errorCode, errString);
                    call.reject("Biometric authentication was not completed.");
                }

                @Override
                public void onAuthenticationFailed() {
                    super.onAuthenticationFailed();
                    // Allow Android to retry biometric authentication.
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
                    "Verify using your device's strong biometric security."
                )
                .setNegativeButtonText("Use Password")
                .setAllowedAuthenticators(AUTHENTICATORS)
                .build();

        prompt.authenticate(
            promptInfo,
            new BiometricPrompt.CryptoObject(cipher)
        );
    }
}
