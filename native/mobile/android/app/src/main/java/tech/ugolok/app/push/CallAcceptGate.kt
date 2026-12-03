package tech.ugolok.app.push

import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import tech.ugolok.app.MainActivity
import tech.ugolok.app.vault.CallVaultStore

// Решение «взять трубку» на время жизни процесса. Не prefs: после смерти
// процесса звонок всё равно уже нечем подписать. JS-зеркало правила —
// shouldArmAutoAnswer в src/domain/auth/call-unlock.js.
object CallAcceptGate {
    const val HOLD_MS = 70_000L

    enum class Phase {
        NONE, RINGING, UNLOCKING, CONNECTING, IN_CALL, NEED_PASSWORD, ENDED
    }

    interface Ui {
        fun onGateChanged()
        fun onForceCold()
    }

    // Снимает чёрную заглушку MainActivity. Нативный CONNECTING её не трогает:
    // «Соединяем…» на экране звонка ставится до того, как страница показала плашку.
    fun interface CoverListener {
        fun onJsCallPhase(phase: String)
    }

    private val lock = Any()
    private val main = Handler(Looper.getMainLooper())

    @Volatile var accountId: String? = null
        private set
    @Volatile var accepted: Boolean = false
        private set
    @Volatile var declined: Boolean = false
        private set
    @Volatile var shownAtElapsed: Long = 0L
        private set
    @Volatile var warmAtShow: Boolean = false
        private set
    @Volatile var jsUnlocked: Boolean = false
        private set
    @Volatile var engineHeld: Boolean = false
        private set
    @Volatile var phase: Phase = Phase.NONE
        private set
    @Volatile var title: String = ""
        private set
    // Фаза, которую прислал JS (connecting / in-call / ended). Нативный
    // setPhase(CONNECTING) сюда не пишет.
    @Volatile var jsMedia: String? = null
        private set

    @Volatile var ui: Ui? = null
    @Volatile private var coverListenerRef: CoverListener? = null

    private var pendingCommand: String? = null
    private var commandNotified = false
    private var acceptNotified = false
    private var deliveredToJs = false
    private var awaitingWarmConfirm = false
    private var holdToken = 0
    private var epoch = 0

    @JvmStatic
    fun isEngineHeld(): Boolean = engineHeld

    @JvmStatic
    fun isJsUnlocked(): Boolean = jsUnlocked

    @JvmStatic
    fun coverTitle(): String = title

    @JvmStatic
    fun setCoverListener(listener: CoverListener?) {
        coverListenerRef = listener
    }

    @JvmStatic
    fun clearCoverListener(listener: CoverListener?) {
        if (coverListenerRef === listener) coverListenerRef = null
    }

    @JvmStatic
    fun jsMediaPhase(): String? = jsMedia

    private fun notifyCover(phase: String) {
        val listener = coverListenerRef
        main.post { listener?.onJsCallPhase(phase) }
    }

    fun isOngoing(): Boolean = synchronized(lock) { isOngoingLocked() }

    // Новый пуш подменяет гейт, кроме уже принятого или идущего звонка.
    // Чужой аккаунт идущий разговор не перебивает.
    fun onShown(accountId: String, warm: Boolean): Boolean {
        synchronized(lock) {
            if (isOngoingLocked()) return false
            resetLocked()
            epoch += 1
            this.accountId = accountId
            warmAtShow = warm
            shownAtElapsed = SystemClock.elapsedRealtime()
            phase = Phase.RINGING
            scheduleHoldLocked()
        }
        main.post { ui?.onGateChanged() }
        return true
    }

    fun markAccepted(): Boolean {
        synchronized(lock) {
            if (declined || accountId == null) return false
            accepted = true
            return true
        }
    }

    fun beginWarmWait() {
        synchronized(lock) { awaitingWarmConfirm = true }
    }

    fun setEngineHeld(held: Boolean) {
        engineHeld = held
    }

    fun setPhase(next: Phase) {
        synchronized(lock) {
            if (phase == Phase.NEED_PASSWORD && next != Phase.ENDED && next != Phase.RINGING) return
            if (next != Phase.ENDED && rank(next) < rank(phase)) return
            phase = next
        }
        main.post { ui?.onGateChanged() }
    }

    fun allowRetreatToRinging() {
        synchronized(lock) {
            if (phase != Phase.UNLOCKING) return
            phase = Phase.RINGING
        }
        main.post { ui?.onGateChanged() }
    }

    fun decline(context: Context? = null) {
        synchronized(lock) {
            declined = true
            accepted = false
            awaitingWarmConfirm = false
            engineHeld = false
            pendingCommand = "reject"
            commandNotified = false
            deliveredToJs = false
            phase = Phase.ENDED
            cancelHoldLocked()
        }
        CallVaultStore.clearPending()
        if (context != null) PushChainLog.append(context, "call-phase ended warm=no")
        deliverCommandIfPossible()
        notifyCover("ended")
        main.post { ui?.onGateChanged() }
    }

    fun noteSession(unlocked: Boolean, context: Context) {
        val reopen = synchronized(lock) {
            jsUnlocked = unlocked
            if (unlocked) {
                awaitingWarmConfirm = false
                false
            } else {
                val cold = awaitingWarmConfirm && !engineHeld && !declined
                if (cold) awaitingWarmConfirm = false
                cold
            }
        }
        if (!reopen) return
        main.post {
            val listener = ui
            if (listener == null) reopenCold(context)
            else listener.onForceCold()
        }
    }

    fun takeForJs(): String? {
        synchronized(lock) {
            if (!accepted || declined) return null
            val id = accountId ?: return null
            if (deliveredToJs) return null
            deliveredToJs = true
            return id
        }
    }

    fun queueCommand(command: String) {
        if (command != "hangup" && command != "reject") return
        synchronized(lock) {
            pendingCommand = command
            commandNotified = false
        }
        deliverCommandIfPossible()
    }

    fun warmSessionNow(): Boolean {
        return warmAtShow && jsUnlocked && MainActivity.hasLive()
    }

    fun ringLive(): Boolean {
        val shown = shownAtElapsed
        if (shown == 0L) return false
        return SystemClock.elapsedRealtime() - shown < UgolokPushService.CALL_RING_TIMEOUT_MS
    }

    fun ringRemainingMs(): Long {
        val shown = shownAtElapsed
        if (shown == 0L) return 0L
        val left = UgolokPushService.CALL_RING_TIMEOUT_MS - (SystemClock.elapsedRealtime() - shown)
        return if (left > 0) left else 0L
    }

    // Фазы JS не откатывают экран. «ringing» только подписывает имя.
    // ended до «Принять» не съедает новый гудок.
    fun applyJsPhase(raw: String, nextTitle: String?) {
        val ended = synchronized(lock) {
            when (raw) {
                "ended" -> {
                    if (!accepted && (phase == Phase.RINGING || phase == Phase.NONE || phase == Phase.UNLOCKING || phase == Phase.NEED_PASSWORD)) {
                        return
                    }
                    jsMedia = "ended"
                    true
                }
                "ringing" -> {
                    if (phase == Phase.RINGING && !nextTitle.isNullOrBlank()) title = nextTitle
                    false
                }
                "connecting" -> {
                    if (!accepted && phase == Phase.RINGING) return
                    if (rank(Phase.CONNECTING) < rank(phase)) return
                    phase = Phase.CONNECTING
                    jsMedia = "connecting"
                    if (!nextTitle.isNullOrBlank()) title = nextTitle
                    false
                }
                "in-call" -> {
                    if (rank(Phase.IN_CALL) < rank(phase)) return
                    phase = Phase.IN_CALL
                    jsMedia = "in-call"
                    if (!nextTitle.isNullOrBlank()) title = nextTitle
                    false
                }
                else -> return
            }
        }
        if (raw == "ringing") {
            main.post { ui?.onGateChanged() }
            return
        }
        if (ended) {
            notifyCover("ended")
            clear()
            return
        }
        if (raw == "connecting" || raw == "in-call") notifyCover(raw)
        main.post { ui?.onGateChanged() }
    }

    fun flushPendingEvents() {
        deliverAcceptIfPossible()
        deliverCommandIfPossible()
    }

    fun reopenCold(context: Context) {
        val id = accountId ?: return
        val intent = Intent(context, IncomingCallActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            putExtra(IncomingCallActivity.EXTRA_FORCE_COLD, true)
            putExtra(IncomingCallActivity.EXTRA_ACCEPT, true)
            putExtra(UgolokPushPlugin.EXTRA_ACCOUNT_ID, id)
            putExtra(UgolokPushPlugin.EXTRA_ROUTE, UgolokPushPlugin.ROUTE_CALL)
        }
        context.startActivity(intent)
    }

    private fun clear() {
        val epochAtClear = synchronized(lock) {
            val current = epoch
            resetLocked()
            current
        }
        CallVaultStore.clearPending()
        UgolokPushPlugin.clearOpenedForCall()
        main.post {
            if (epoch != epochAtClear) return@post
            ui?.onGateChanged()
        }
    }

    private fun deliverAcceptIfPossible() {
        val plugin = UgolokPushPlugin.live() ?: return
        val id = synchronized(lock) {
            if (acceptNotified || !accepted || declined) return
            val account = accountId ?: return
            acceptNotified = true
            account
        }
        plugin.deliverCallAccept(id)
    }

    private fun deliverCommandIfPossible() {
        val plugin = UgolokPushPlugin.live() ?: return
        val cmd = synchronized(lock) {
            if (commandNotified) return
            val command = pendingCommand ?: return
            commandNotified = true
            command
        }
        plugin.deliverCallCommand(cmd)
    }

    fun notifyAccepted(accountId: String?) {
        if (accountId.isNullOrBlank()) return
        deliverAcceptIfPossible()
    }

    private fun scheduleHoldLocked() {
        holdToken += 1
        val token = holdToken
        main.postDelayed({ holdTick(token) }, HOLD_MS)
    }

    private fun holdTick(token: Int) {
        val action = synchronized(lock) {
            if (token != holdToken) return
            when {
                phase == Phase.IN_CALL || phase == Phase.ENDED -> "stop"
                phase == Phase.UNLOCKING -> "wait"
                accepted && phase == Phase.CONNECTING -> "stop"
                else -> "clear"
            }
        }
        when (action) {
            "wait" -> main.postDelayed({ holdTick(token) }, 1000)
            "clear" -> clear()
        }
    }

    private fun cancelHoldLocked() {
        holdToken += 1
    }

    private fun isOngoingLocked(): Boolean {
        if (accountId == null || declined) return false
        return accepted || phase == Phase.UNLOCKING || phase == Phase.CONNECTING || phase == Phase.IN_CALL
    }

    private fun resetLocked() {
        accountId = null
        accepted = false
        declined = false
        shownAtElapsed = 0L
        warmAtShow = false
        engineHeld = false
        phase = Phase.NONE
        title = ""
        jsMedia = null
        pendingCommand = null
        commandNotified = false
        acceptNotified = false
        deliveredToJs = false
        awaitingWarmConfirm = false
        cancelHoldLocked()
    }

    private fun rank(p: Phase): Int = when (p) {
        Phase.NONE, Phase.RINGING -> 0
        Phase.UNLOCKING, Phase.NEED_PASSWORD -> 1
        Phase.CONNECTING -> 2
        Phase.IN_CALL -> 3
        Phase.ENDED -> 4
    }
}
