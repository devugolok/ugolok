package tech.ugolok.app.push

import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.os.Bundle
import android.util.Base64
import android.view.View
import android.widget.Button
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import tech.ugolok.app.MainActivity
import tech.ugolok.app.R
import tech.ugolok.app.vault.CallVaultStore
import tech.ugolok.app.vault.CallWindow

// Непрозрачный экран входящего звонка поверх блокировки. На тёплом сеансе
// не остаётся: живая страница уже умеет быть поверх блокировки, второе окно
// останавливает WebView. После пальца страница сама встаёт поверх блокировки.
// Этот экран не возвращает себя из onPause: одноразовый reorder 13.11.2026
// в 23:15 съел фокус «Завершить» и оставил страницу остановленной. Уступаем
// ей только когда она уже resumed. Палец — только здесь, и только для сейфа v2.
class IncomingCallActivity : AppCompatActivity(), CallAcceptGate.Ui {
    private lateinit var titleView: TextView
    private lateinit var detailView: TextView
    private lateinit var declineButton: Button
    private lateinit var acceptButton: Button
    private var prompt: BiometricPrompt? = null
    private var prompting = false
    private var loggedPhase: CallAcceptGate.Phase? = null
    private var userPresentReceiver: BroadcastReceiver? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        live = this
        CallAcceptGate.ui = this
        if (Build.VERSION.SDK_INT >= 27) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        }
        CallWindow.apply(this, true)
        setContentView(R.layout.activity_incoming_call)
        titleView = findViewById(R.id.call_title)
        detailView = findViewById(R.id.call_detail)
        declineButton = findViewById(R.id.call_decline)
        acceptButton = findViewById(R.id.call_accept)
        if (savedInstanceState != null && CallAcceptGate.phase != CallAcceptGate.Phase.NONE) {
            render()
            return
        }
        handleIntent(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntent(intent)
    }

    override fun onStart() {
        super.onStart()
        val filter = IntentFilter(Intent.ACTION_USER_PRESENT)
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context?, intent: Intent?) {
                maybeYieldToApp()
            }
        }
        userPresentReceiver = receiver
        if (Build.VERSION.SDK_INT >= 33) {
            registerReceiver(receiver, filter, RECEIVER_NOT_EXPORTED)
        } else {
            @Suppress("UnspecifiedRegisterReceiverFlag")
            registerReceiver(receiver, filter)
        }
    }

    override fun onResume() {
        super.onResume()
        maybeYieldToApp()
    }

    override fun onStop() {
        userPresentReceiver?.let {
            try {
                unregisterReceiver(it)
            } catch (_: Exception) {
                /* уже снят */
            }
        }
        userPresentReceiver = null
        super.onStop()
    }

    override fun onDestroy() {
        prompt?.cancelAuthentication()
        prompt = null
        if (live === this) live = null
        if (CallAcceptGate.ui === this) CallAcceptGate.ui = null
        super.onDestroy()
    }

    override fun onGateChanged() {
        if (isFinishing) return
        when (CallAcceptGate.phase) {
            CallAcceptGate.Phase.NONE, CallAcceptGate.Phase.ENDED -> finish()
            else -> render()
        }
    }

    override fun onForceCold() {
        if (isFinishing || isDestroyed) {
            CallAcceptGate.reopenCold(applicationContext)
            return
        }
        beginAccept(forceCold = true)
    }

    private fun handleIntent(source: Intent?) {
        if (source == null) {
            render()
            return
        }
        val routed = source.hasExtra(UgolokPushPlugin.EXTRA_ROUTE) ||
            source.hasExtra(EXTRA_ACCEPT) ||
            source.hasExtra(EXTRA_FORCE_COLD)
        if (!routed) return
        val account = source.getStringExtra(UgolokPushPlugin.EXTRA_ACCOUNT_ID)
        if (!account.isNullOrBlank() &&
            CallAcceptGate.accountId != null &&
            account != CallAcceptGate.accountId &&
            CallAcceptGate.isOngoing()
        ) {
            return
        }
        val accept = source.getBooleanExtra(EXTRA_ACCEPT, false)
        val forceCold = source.getBooleanExtra(EXTRA_FORCE_COLD, false)
        val phase = CallAcceptGate.phase
        if (accept && (phase == CallAcceptGate.Phase.UNLOCKING ||
                phase == CallAcceptGate.Phase.CONNECTING ||
                phase == CallAcceptGate.Phase.IN_CALL)
        ) {
            return
        }
        val warm = !forceCold && CallAcceptGate.warmSessionNow()
        PushChainLog.append(this, "call-open accept=$accept warm=${if (warm) "yes" else "no"}")
        if (!accept) {
            if (warm && phase != CallAcceptGate.Phase.CONNECTING && phase != CallAcceptGate.Phase.IN_CALL) {
                finish()
                return
            }
            render()
            return
        }
        beginAccept(forceCold)
    }

    private fun beginAccept(forceCold: Boolean) {
        if (CallAcceptGate.declined) {
            finish()
            return
        }
        val phase = CallAcceptGate.phase
        if (phase == CallAcceptGate.Phase.UNLOCKING ||
            phase == CallAcceptGate.Phase.CONNECTING ||
            phase == CallAcceptGate.Phase.IN_CALL
        ) {
            return
        }
        if (!forceCold && CallAcceptGate.warmSessionNow()) {
            acceptWarm()
            return
        }
        val id = CallAcceptGate.accountId
        if (id.isNullOrBlank()) {
            showNeedPassword()
            return
        }
        val version = try {
            CallVaultStore.version(this, id)
        } catch (_: Exception) {
            0
        }
        if (version != 2) {
            showNeedPassword()
            return
        }
        CallAcceptGate.setPhase(CallAcceptGate.Phase.UNLOCKING)
        UgolokPushService.cancelIncomingCallNotification(this)
        render()
        startBiometric(id)
    }

    private fun acceptWarm() {
        if (!CallAcceptGate.markAccepted()) {
            finish()
            return
        }
        UgolokPushService.cancelIncomingCallNotification(this)
        CallAcceptGate.beginWarmWait()
        CallAcceptGate.notifyAccepted(CallAcceptGate.accountId)
        if (MainActivity.hasLive()) {
            finish()
            return
        }
        val id = CallAcceptGate.accountId ?: return
        startEngine(id)
    }

    private fun startBiometric(accountId: String) {
        if (prompting) return
        val job = try {
            CallVaultStore.prepareDecrypt(this, accountId)
        } catch (e: Exception) {
            if (CallVaultStore.isPermanentlyInvalidated(e)) CallVaultStore.wipe(this, accountId)
            showNeedPassword()
            return
        }
        if (job == null) {
            showNeedPassword()
            return
        }
        prompting = true
        val info = BiometricPrompt.PromptInfo.Builder()
            .setTitle(getString(R.string.app_name))
            .setSubtitle(getString(R.string.call_confirm_finger))
            .setNegativeButtonText(getString(R.string.call_biometric_cancel))
            .setConfirmationRequired(false)
            .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
            .build()
        val biometric = BiometricPrompt(
            this,
            ContextCompat.getMainExecutor(this),
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    prompting = false
                    prompt = null
                    val cipher = result.cryptoObject?.cipher
                    if (cipher == null) {
                        showNeedPassword()
                        return
                    }
                    try {
                        val plain = cipher.doFinal(job.ciphertext)
                        val encoded = Base64.encodeToString(plain, Base64.NO_WRAP)
                        plain.fill(0)
                        CallVaultStore.stash(accountId, encoded)
                    } catch (e: Exception) {
                        if (CallVaultStore.isPermanentlyInvalidated(e)) CallVaultStore.wipe(this@IncomingCallActivity, accountId)
                        showNeedPassword()
                        return
                    }
                    onVaultReady(accountId)
                }

                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    prompting = false
                    prompt = null
                    if (isFinishing || CallAcceptGate.declined || CallAcceptGate.phase != CallAcceptGate.Phase.UNLOCKING) return
                    when (errorCode) {
                        BiometricPrompt.ERROR_USER_CANCELED,
                        BiometricPrompt.ERROR_NEGATIVE_BUTTON,
                        BiometricPrompt.ERROR_CANCELED,
                        -> retreatToRinging()
                        else -> showNeedPassword()
                    }
                }
            },
        )
        prompt = biometric
        biometric.authenticate(info, BiometricPrompt.CryptoObject(job.cipher))
    }

    private fun onVaultReady(accountId: String) {
        if (!CallAcceptGate.markAccepted()) {
            CallVaultStore.clearPending()
            finish()
            return
        }
        UgolokPushService.cancelIncomingCallNotification(this)
        startEngine(accountId)
    }

    private fun startEngine(accountId: String) {
        CallAcceptGate.setEngineHeld(true)
        val forward = Intent(this, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NO_ANIMATION)
            putExtra(UgolokPushPlugin.EXTRA_ROUTE, UgolokPushPlugin.ROUTE_CALL)
            putExtra(UgolokPushPlugin.EXTRA_ACCOUNT_ID, accountId)
        }
        startActivity(forward)
        @Suppress("DEPRECATION")
        overridePendingTransition(0, 0)
        CallAcceptGate.setPhase(CallAcceptGate.Phase.CONNECTING)
        render()
    }

    private fun retreatToRinging() {
        CallAcceptGate.allowRetreatToRinging()
        render()
        val id = CallAcceptGate.accountId ?: return
        if (CallAcceptGate.ringLive()) UgolokPushService.reshowIncomingCall(this, id)
    }

    private fun showNeedPassword() {
        CallAcceptGate.setPhase(CallAcceptGate.Phase.NEED_PASSWORD)
        render()
    }

    private fun declineCall() {
        CallAcceptGate.decline(this)
        UgolokPushService.cancelIncomingCallNotification(this)
        finish()
    }

    private fun hangupCall() {
        if (!CallAcceptGate.jsUnlocked) {
            declineCall()
            return
        }
        CallAcceptGate.queueCommand("hangup")
        finish()
    }

    private fun maybeYieldToApp() {
        if (isFinishing) return
        val phase = CallAcceptGate.phase
        if (phase != CallAcceptGate.Phase.CONNECTING && phase != CallAcceptGate.Phase.IN_CALL) return
        val locked = getSystemService(KeyguardManager::class.java)?.isKeyguardLocked == true
        if (locked) return
        val up = Intent(this, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        startActivity(up)
        finish()
    }

    private fun render() {
        val phase = CallAcceptGate.phase
        if (loggedPhase != phase) {
            loggedPhase = phase
            val warm = if (CallAcceptGate.warmSessionNow()) "yes" else "no"
            PushChainLog.append(this, "call-phase ${phaseName(phase)} warm=$warm")
        }
        val name = CallAcceptGate.title
        when (phase) {
            CallAcceptGate.Phase.NONE, CallAcceptGate.Phase.RINGING -> {
                titleView.text = getString(R.string.call_ringing)
                detailView.text = name
                acceptButton.visibility = View.VISIBLE
                acceptButton.text = getString(R.string.call_accept)
                declineButton.text = getString(R.string.call_decline)
                acceptButton.setOnClickListener { beginAccept(forceCold = false) }
                declineButton.setOnClickListener { declineCall() }
            }
            CallAcceptGate.Phase.UNLOCKING -> {
                titleView.text = getString(R.string.call_ringing)
                detailView.text = getString(R.string.call_confirm_finger)
                acceptButton.visibility = View.GONE
                declineButton.text = getString(R.string.call_decline)
                declineButton.setOnClickListener { declineCall() }
            }
            CallAcceptGate.Phase.NEED_PASSWORD -> {
                titleView.text = getString(R.string.call_ringing)
                detailView.text = getString(R.string.call_need_password)
                acceptButton.visibility = View.GONE
                declineButton.text = getString(R.string.call_decline)
                declineButton.setOnClickListener { declineCall() }
            }
            CallAcceptGate.Phase.CONNECTING -> {
                titleView.text = getString(R.string.call_connecting)
                detailView.text = name
                acceptButton.visibility = View.GONE
                declineButton.text = getString(R.string.call_hangup)
                declineButton.setOnClickListener { hangupCall() }
            }
            CallAcceptGate.Phase.IN_CALL -> {
                titleView.text = getString(R.string.call_in_call)
                detailView.text = name
                acceptButton.visibility = View.GONE
                declineButton.text = getString(R.string.call_hangup)
                declineButton.setOnClickListener { hangupCall() }
            }
            CallAcceptGate.Phase.ENDED -> finish()
        }
    }

    private fun phaseName(phase: CallAcceptGate.Phase): String = when (phase) {
        CallAcceptGate.Phase.UNLOCKING -> "unlocking"
        CallAcceptGate.Phase.CONNECTING -> "connecting"
        CallAcceptGate.Phase.IN_CALL -> "in-call"
        CallAcceptGate.Phase.NEED_PASSWORD -> "need-password"
        CallAcceptGate.Phase.ENDED -> "ended"
        else -> "ringing"
    }

    companion object {
        const val EXTRA_ACCEPT = "ugolok_call_accept"
        const val EXTRA_FORCE_COLD = "ugolok_call_force_cold"

        @Volatile
        private var live: IncomingCallActivity? = null

        fun dismissFromNotification() {
            live?.finish()
        }

        // JS уже сбросил гейт. Закрыть оставшийся экран, но не трогать новый гудок.
        @JvmStatic
        fun finishIfIdle() {
            if (CallAcceptGate.isEngineHeld()) return
            val phase = CallAcceptGate.phase
            if (phase == CallAcceptGate.Phase.RINGING || phase == CallAcceptGate.Phase.UNLOCKING || phase == CallAcceptGate.Phase.NEED_PASSWORD) return
            val act = live ?: return
            act.runOnUiThread {
                if (act.isFinishing) return@runOnUiThread
                act.finish()
                @Suppress("DEPRECATION")
                act.overridePendingTransition(0, 0)
            }
        }

        // Страница уже resumed и держит звонок. Закрыть этот экран, не отклоняя
        // вызов: отдельная задача сверху снова остановит окно WebView.
        @JvmStatic
        fun yieldToPage() {
            val act = live ?: return
            if (!CallAcceptGate.isEngineHeld()) return
            val phase = CallAcceptGate.phase
            if (phase != CallAcceptGate.Phase.CONNECTING && phase != CallAcceptGate.Phase.IN_CALL) return
            act.runOnUiThread {
                if (act.isFinishing) return@runOnUiThread
                act.finish()
                @Suppress("DEPRECATION")
                act.overridePendingTransition(0, 0)
            }
        }
    }
}
