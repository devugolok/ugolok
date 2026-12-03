package tech.ugolok.app.vault

import android.content.Context
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

// Шифротекст сейфа лежит в prefs, ключ — в Android Keystore. Плагин Capacitor
// на холодном старте ещё не создан, поэтому экран звонка расшифровывает v2 сам.
// Одноразовый буфер живёт только в памяти процесса: второй палец на MainActivity
// не показывается. Строку base64 затереть нельзя — то же ограничение, что у
// прежнего deliver() в JSObject.
internal object CallVaultStore {
    private const val PREFS = "ugolok_call_vault"
    private const val TRANSFORMATION = "AES/GCM/NoPadding"

    private val lock = Any()
    private var pendingAccount: String? = null
    private var pendingB64: String? = null

    data class DecryptJob(val cipher: Cipher, val ciphertext: ByteArray)

    fun version(context: Context, accountId: String): Int {
        if (accountId.isEmpty()) return 0
        return try {
            val ks = keystore()
            val marked = prefs(context).getInt(verKey(accountId), 0)
            if (marked == 2 && ks.containsAlias(aliasV2(accountId))) return 2
            if (ks.containsAlias(aliasV1(accountId))) return 1
            if (ks.containsAlias(aliasV2(accountId))) return 2
            0
        } catch (_: Exception) {
            0
        }
    }

    fun prepareDecrypt(context: Context, accountId: String): DecryptJob? {
        if (version(context, accountId) != 2) return null
        val stored = prefs(context)
        val ivB64 = stored.getString(ivKey(accountId), null) ?: return null
        val ctB64 = stored.getString(ctKey(accountId), null) ?: return null
        if (ivB64.isEmpty() || ctB64.isEmpty()) return null
        val iv = Base64.decode(ivB64, Base64.NO_WRAP)
        val ct = Base64.decode(ctB64, Base64.NO_WRAP)
        val key = keystore().getKey(aliasV2(accountId), null) as? SecretKey ?: return null
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, iv))
        return DecryptJob(cipher, ct)
    }

    fun stash(accountId: String, b64: String) {
        synchronized(lock) {
            pendingAccount = accountId
            pendingB64 = b64
        }
    }

    fun take(accountId: String): String? {
        synchronized(lock) {
            if (pendingAccount != accountId || pendingB64.isNullOrEmpty()) return null
            val value = pendingB64
            pendingAccount = null
            pendingB64 = null
            return value
        }
    }

    fun clearPending() {
        synchronized(lock) {
            pendingAccount = null
            pendingB64 = null
        }
    }

    fun wipe(context: Context, accountId: String) {
        clearPending()
        if (accountId.isEmpty()) return
        try {
            keystore().deleteEntry(aliasV1(accountId))
        } catch (_: Exception) {
            /* уже нет */
        }
        try {
            keystore().deleteEntry(aliasV2(accountId))
        } catch (_: Exception) {
            /* уже нет */
        }
        prefs(context).edit()
            .remove(ivKey(accountId))
            .remove(ctKey(accountId))
            .remove(verKey(accountId))
            .commit()
    }

    fun isPermanentlyInvalidated(e: Throwable?): Boolean {
        var cur = e
        while (cur != null) {
            if (cur is KeyPermanentlyInvalidatedException) return true
            cur = cur.cause
        }
        return false
    }

    private fun prefs(context: Context) =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private fun keystore(): KeyStore =
        KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    private fun aliasV1(accountId: String) = "ugolok.callvault.v1.$accountId"
    private fun aliasV2(accountId: String) = "ugolok.callvault.v2.$accountId"
    private fun ivKey(accountId: String) = "iv:$accountId"
    private fun ctKey(accountId: String) = "ct:$accountId"
    private fun verKey(accountId: String) = "ver:$accountId"
}
