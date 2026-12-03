package tech.ugolok.app.vault

import android.app.Activity
import android.app.KeyguardManager
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.util.Base64
import android.view.WindowManager
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.security.KeyStore
import java.util.concurrent.atomic.AtomicBoolean
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import tech.ugolok.app.push.CallAcceptGate

// Сейф для ответа на звонок без пароля приложения. Приватный ключ шифруется
// ключом Android Keystore. На диск уходит только шифротекст.
// v2: палец на каждое использование (CryptoObject), блокировку телефона
// снимать не нужно. Старый v1 (окно 60 с) при обычном входе перекладывается
// в v2. Обычный вход паролем этот сейф не заменяет.
@CapacitorPlugin(name = "CallVault")
class CallVaultPlugin : Plugin() {

    private var activePrompt: BiometricPrompt? = null

    @PluginMethod
    fun status(call: PluginCall) {
        val accountId = call.getString("accountId") ?: ""
        val version = if (accountId.isEmpty()) 0 else keyVersion(accountId)
        val result = JSObject()
        result.put("available", strongBiometricAvailable())
        result.put("enrolled", accountId.isNotEmpty() && hasEnrollment(accountId))
        // v1 — таймер 60 с без CryptoObject. На закрытом экране после пальца
        // Keystore всё равно требует снять блокировку телефона (NAY-76).
        result.put("legacy", version == 1)
        call.resolve(result)
    }

    @PluginMethod
    fun enroll(call: PluginCall) {
        val accountId = call.getString("accountId")
        val privKeyB64 = call.getString("privKeyB64")
        if (accountId.isNullOrBlank() || privKeyB64.isNullOrBlank()) {
            call.reject("failed")
            return
        }
        if (!strongBiometricAvailable()) {
            call.reject("unavailable")
            return
        }
        val plain = try {
            Base64.decode(privKeyB64, Base64.NO_WRAP)
        } catch (_: IllegalArgumentException) {
            call.reject("failed")
            return
        }
        val act = activity
        if (act == null) {
            plain.fill(0)
            call.reject("failed")
            return
        }
        act.runOnUiThread {
            try {
                deleteKey(alias(accountId))
                deleteKey(aliasV2(accountId))
                // Ключ создаётся ДО пальца: более раннее снятие блокировки
                // новый ключ не открывает. v2 — палец на каждое использование,
                // через CryptoObject, без требования открытого телефона.
                val key = createKeyV2(aliasV2(accountId))
                val cipher = Cipher.getInstance(TRANSFORMATION)
                cipher.init(Cipher.ENCRYPT_MODE, key)
                prompt(call, { plain.fill(0) }, cipher) { result ->
                    val authed = result.cryptoObject?.cipher ?: throw IllegalStateException("no cipher")
                    val ct = authed.doFinal(plain)
                    plain.fill(0)
                    save(accountId, authed.iv, ct, 2)
                    call.resolve()
                }
            } catch (e: Exception) {
                plain.fill(0)
                rejectVault(call, accountId, e)
            }
        }
    }

    // Буфер кладёт экран звонка после пальца. Здесь второго диалога нет:
    // пустой буфер — ошибка порядка, не повод снова спрашивать палец на
    // MainActivity и не повод звать requestDismissKeyguard.
    @PluginMethod
    fun unlock(call: PluginCall) {
        val accountId = call.getString("accountId")
        if (accountId.isNullOrBlank()) {
            call.reject("unavailable")
            return
        }
        val stashed = CallVaultStore.take(accountId)
        if (stashed.isNullOrEmpty()) {
            call.reject("unavailable")
            return
        }
        val result = JSObject()
        result.put("privKeyB64", stashed)
        call.resolve(result)
    }

    // Обычный вход уже держит ключ сессии в памяти. Перекладываем его в v2,
    // не дожидаясь следующего звонка. Ошибка не роняет вход: старый сейф
    // остаётся, следующий обычный вход попробует снова.
    @PluginMethod
    fun migrate(call: PluginCall) {
        val accountId = call.getString("accountId")
        val privKeyB64 = call.getString("privKeyB64")
        if (accountId.isNullOrBlank() || privKeyB64.isNullOrBlank()) {
            call.resolve()
            return
        }
        if (keyVersion(accountId) != 1 || !strongBiometricAvailable()) {
            call.resolve()
            return
        }
        val plain = try {
            Base64.decode(privKeyB64, Base64.NO_WRAP)
        } catch (_: IllegalArgumentException) {
            call.resolve()
            return
        }
        val act = activity
        if (act == null) {
            plain.fill(0)
            call.resolve()
            return
        }
        act.runOnUiThread {
            var saved = false
            try {
                deleteKey(aliasV2(accountId))
                val key = createKeyV2(aliasV2(accountId))
                val cipher = Cipher.getInstance(TRANSFORMATION)
                cipher.init(Cipher.ENCRYPT_MODE, key)
                prompt(call, {
                    plain.fill(0)
                    if (!saved) deleteKey(aliasV2(accountId))
                }, cipher) { result ->
                    val authed = result.cryptoObject?.cipher
                    if (authed == null) {
                        plain.fill(0)
                        deleteKey(aliasV2(accountId))
                        call.resolve()
                        return@prompt
                    }
                    val ct = authed.doFinal(plain)
                    plain.fill(0)
                    save(accountId, authed.iv, ct, 2)
                    saved = true
                    deleteKey(alias(accountId))
                    call.resolve()
                }
            } catch (_: Exception) {
                plain.fill(0)
                if (!saved) deleteKey(aliasV2(accountId))
                call.resolve()
            }
        }
    }

    @PluginMethod
    fun clear(call: PluginCall) {
        val accountId = call.getString("accountId") ?: ""
        if (accountId.isNotEmpty()) clearAccount(accountId)
        call.resolve()
    }

    @PluginMethod
    fun setOverLockScreen(call: PluginCall) {
        val enabled = call.getBoolean("enabled") ?: false
        val act = activity
        if (act == null) {
            call.resolve()
            return
        }
        act.runOnUiThread {
            // Поздний setShowWhenLocked из JS на холодном звонке уже показывал
            // системный пароль. Флаг до setContentView ставит MainActivity.
            // Здесь его повторно не включаем.
            val km = act.getSystemService(KeyguardManager::class.java)
            if (enabled && CallAcceptGate.isEngineHeld() && km?.isKeyguardLocked == true) {
                call.resolve()
                return@runOnUiThread
            }
            CallWindow.apply(act, enabled, true)
            call.resolve()
        }
    }

    private fun prompt(
        call: PluginCall,
        cleanup: () -> Unit = {},
        crypto: Cipher? = null,
        onOk: (BiometricPrompt.AuthenticationResult) -> Unit,
    ) {
        val act = activity
        if (act == null) {
            cleanup()
            call.reject("failed")
            return
        }
        val settled = AtomicBoolean(false)
        fun finish(block: () -> Unit) {
            if (!settled.compareAndSet(false, true)) return
            activePrompt = null
            try {
                block()
            } catch (e: Exception) {
                try {
                    cleanup()
                } catch (_: Exception) {
                    /* байты уже стёрты */
                }
                rejectVault(call, call.getString("accountId") ?: "", e)
            }
        }
        val info = BiometricPrompt.PromptInfo.Builder()
            .setTitle(call.getString("title")?.takeIf { it.isNotBlank() } ?: "Ugolok")
            .setSubtitle(call.getString("subtitle") ?: "")
            .setNegativeButtonText(call.getString("cancel")?.takeIf { it.isNotBlank() } ?: "Cancel")
            .setConfirmationRequired(false)
            .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
            .build()
        val prompt = BiometricPrompt(
            act,
            ContextCompat.getMainExecutor(act),
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    finish { onOk(result) }
                }

                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    finish {
                        cleanup()
                        call.reject(
                            when (errorCode) {
                                BiometricPrompt.ERROR_USER_CANCELED,
                                BiometricPrompt.ERROR_NEGATIVE_BUTTON,
                                BiometricPrompt.ERROR_CANCELED -> "cancelled"
                                BiometricPrompt.ERROR_NO_BIOMETRICS,
                                BiometricPrompt.ERROR_HW_NOT_PRESENT,
                                BiometricPrompt.ERROR_HW_UNAVAILABLE -> "unavailable"
                                else -> "failed"
                            },
                        )
                    }
                }
            },
        )
        // Без поля диалог на части прошивок собирает GC до нажатия пальца.
        activePrompt = prompt
        if (crypto != null) prompt.authenticate(info, BiometricPrompt.CryptoObject(crypto))
        else prompt.authenticate(info)
    }

    private fun rejectVault(call: PluginCall, accountId: String, e: Exception) {
        if (isPermanentlyInvalidated(e)) {
            if (accountId.isNotEmpty()) clearAccount(accountId)
            call.reject("unavailable")
        } else {
            call.reject("failed")
        }
    }

    private fun strongBiometricAvailable(): Boolean {
        val code = BiometricManager.from(context).canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG)
        return code == BiometricManager.BIOMETRIC_SUCCESS
    }

    private fun hasEnrollment(accountId: String): Boolean {
        val stored = prefs()
        if (stored.getString(ctKey(accountId), null).isNullOrEmpty()) return false
        if (stored.getString(ivKey(accountId), null).isNullOrEmpty()) return false
        return keyVersion(accountId) != 0
    }

    private fun keyVersion(accountId: String): Int {
        return try {
            val ks = keystore()
            val marked = prefs().getInt(verKey(accountId), 0)
            if (marked == 2 && ks.containsAlias(aliasV2(accountId))) return 2
            if (ks.containsAlias(alias(accountId))) return 1
            if (ks.containsAlias(aliasV2(accountId))) return 2
            0
        } catch (_: Exception) {
            0
        }
    }

    private fun createKeyV2(alias: String): SecretKey {
        val builder = KeyGenParameterSpec.Builder(
            alias,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setUserAuthenticationRequired(true)
            .setInvalidatedByBiometricEnrollment(true)
        if (Build.VERSION.SDK_INT >= 28) {
            builder.setUnlockedDeviceRequired(false)
        }
        // 0 / -1: палец на каждое использование, только через CryptoObject.
        // Таймер 60 с (v1) на закрытом экране всё равно вёл в пароль телефона.
        if (Build.VERSION.SDK_INT >= 30) {
            builder.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG)
        } else {
            @Suppress("DEPRECATION")
            builder.setUserAuthenticationValidityDurationSeconds(-1)
        }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(builder.build())
        return generator.generateKey()
    }

    private fun save(accountId: String, iv: ByteArray, ciphertext: ByteArray, version: Int) {
        prefs().edit()
            .putString(ivKey(accountId), Base64.encodeToString(iv, Base64.NO_WRAP))
            .putString(ctKey(accountId), Base64.encodeToString(ciphertext, Base64.NO_WRAP))
            .putInt(verKey(accountId), version)
            .commit()
    }

    private fun clearAccount(accountId: String) {
        deleteKey(alias(accountId))
        deleteKey(aliasV2(accountId))
        prefs().edit().remove(ivKey(accountId)).remove(ctKey(accountId)).remove(verKey(accountId)).commit()
    }

    private fun deleteKey(alias: String) {
        try {
            keystore().deleteEntry(alias)
        } catch (_: Exception) {
            /* уже нет */
        }
    }

    private fun keystore(): KeyStore =
        KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    private fun prefs() = context.getSharedPreferences(PREFS, android.content.Context.MODE_PRIVATE)

    private fun alias(accountId: String) = "ugolok.callvault.v1.$accountId"
    private fun aliasV2(accountId: String) = "ugolok.callvault.v2.$accountId"
    private fun ivKey(accountId: String) = "iv:$accountId"
    private fun ctKey(accountId: String) = "ct:$accountId"
    private fun verKey(accountId: String) = "ver:$accountId"

    private fun isPermanentlyInvalidated(e: Throwable?): Boolean {
        var cur = e
        while (cur != null) {
            if (cur is KeyPermanentlyInvalidatedException) return true
            cur = cur.cause
        }
        return false
    }

    companion object {
        private const val PREFS = "ugolok_call_vault"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
    }
}

object CallWindow {
    @Volatile
    private var heldByCall: Boolean = false

    @JvmStatic
    fun isHeldByCall(): Boolean = heldByCall

    @Suppress("DEPRECATION")
    @JvmStatic
    @JvmOverloads
    fun apply(act: Activity, enabled: Boolean, fromApp: Boolean = false) {
        if (fromApp) heldByCall = enabled
        // Служба снимает флаг через 70 с, если человек так и не открыл звонок.
        // Пока приложение само держит окно, это снятие ничего не делает.
        if (!enabled && heldByCall && !fromApp) return
        if (Build.VERSION.SDK_INT >= 27) {
            act.setShowWhenLocked(enabled)
            act.setTurnScreenOn(enabled)
        }
        val flags = WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON or
            WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
            WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
        if (enabled) {
            act.window.addFlags(flags)
            // Уведомление не снимаем: его рингтон должен звучать, пока свой
            // экран звонка не заиграл или трубку не взяли. Иначе полноэкранный
            // вызов открывает окно и сразу оставляет тишину (NAY-75).
        } else {
            act.window.clearFlags(flags)
        }
    }
}
