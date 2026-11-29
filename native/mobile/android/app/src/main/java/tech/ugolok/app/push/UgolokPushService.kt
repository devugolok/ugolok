package tech.ugolok.app.push

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.Uri
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.Person
import java.net.URLEncoder
import androidx.lifecycle.ProcessLifecycleOwner
import org.json.JSONArray
import org.json.JSONObject
import tech.ugolok.app.MainActivity
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.atomic.AtomicBoolean

// Э-PUSH (TZ-PUSH-ANDROID.md, П2.1) — foreground-service типа connectedDevice
// (решение П0.5, PUSH-E0-REPORT.md), держит РОВНО ОДНО SSE-соединение к ntfy
// на ВСЕ зарегистрированные топики разом — ntfy поддерживает подписку на
// несколько топиков через запятую в одном URL (.../topicA,topicB/sse), это
// подтверждено официальной документацией при проектировании (не домысел);
// каждое входящее сообщение несёт поле "topic" — по нему сервис узнаёт, какому
// аккаунту оно адресовано. Сетевая часть (чтение построчно, keepalive от ntfy
// раз в ~45с без своего дополнительного пинга — П0.6, реконнект по таймауту
// чтения) — тот же код, что уже живьём проверен на реальном телефоне владельца
// в native/push-probe-android/ProbeService.kt (П0.4), расширенный на
// мультитопик + реальную категоризацию push (m/c) вместо лога.
class UgolokPushService : Service() {

    companion object {
        const val ACTION_START = "tech.ugolok.app.push.START"
        const val ACTION_STOP = "tech.ugolok.app.push.STOP"
        const val EXTRA_TOPICS_JSON = "topics_json"

        // Живой прогон 12.11.2026 (NAY-75): канал push_messages на телефоне
        // остался тихим. Важность и звук Android не поднимает у уже созданного
        // канала — тот же приём, что push_calls_v2. Старый id удаляется.
        private const val CHANNEL_MESSAGES = "push_messages_v2"
        private const val CHANNEL_MESSAGES_LEGACY = "push_messages"
        // Живой баг (найден live-тестом, 2026-10-04): звук канала уведомлений
        // Android фиксирует НАВСЕГДА при первом createNotificationChannel() —
        // повторные вызовы с другими параметрами (даже после обновления кода)
        // молча игнорируются системой, канал не пересоздаётся и не обновляется.
        // На тестовом телефоне "push_calls" был создан ДО того, как звук стал
        // настраиваться правильно (RingtoneManager + USAGE_NOTIFICATION_RINGTONE)
        // — остался навсегда с generic content://settings/system/notification_sound
        // и USAGE_NOTIFICATION (без рингтона). Единственный штатный способ
        // починить уже установленным пользователям — новый id канала, не
        // патч существующего (см. createChannels() ниже — createNotificationChannel
        // для "v2" создаст канал с нуля с правильным звуком).
        // NAY-75: на телефоне канал v2 уже был, звук в логе sound=true, но
        // рингтона человек не слышал. Повторный setSound существующий канал
        // не меняет, поэтому новый id. URI — системный рингтон, не
        // content-адрес файла, который уведомлению может быть нельзя проиграть.
        private const val CHANNEL_CALLS = "push_calls_v3"
        // Живая жалоба (2026-10-04): «Уголок на связи» вечно висит в шторке и на экране
        // блокировки, а текст мигает «переподключение…» ⇄ «на связи». Настройки канала
        // (важность, видимость на экране блокировки, значок) Android фиксирует при первом
        // создании — на уже установленных телефонах прежний "push_background" мог быть
        // поднят пользователем или создан без lockscreenVisibility, поэтому новый id
        // ("v2", тот же приём, что push_calls_v2 выше), а старый канал удаляется.
        private const val CHANNEL_BACKGROUND = "push_background_v2"
        private const val CHANNEL_BACKGROUND_LEGACY = "push_background"

        private const val STATUS_NOTIF_ID = 9001
        private const val MESSAGE_NOTIF_ID = 9002 // П2.4: один и тот же id — повторные push заменяют, не плодят новые
        private const val CALL_NOTIF_ID = 9003

        @JvmStatic
        fun cancelIncomingCallNotification(context: Context) {
            context.getSystemService(NotificationManager::class.java)?.cancel(CALL_NOTIF_ID)
        }

        fun reshowIncomingCall(context: Context, accountId: String) {
            showIncomingCallBanner(context, accountId, fresh = false)
        }

        // fresh=false — повтор после отмены пальца: shownAt не сдвигается,
        // звук возвращается только пока исходные 60 с ещё не вышли.
        internal fun showIncomingCallBanner(context: Context, accountId: String, fresh: Boolean) {
            if (fresh) {
                val warm = MainActivity.hasLive()
                if (!CallAcceptGate.onShown(accountId, warm)) {
                    PushChainLog.append(context, "call-notif skip-ongoing")
                    return
                }
                MainActivity.armIncomingCall()
                PushChainLog.append(context, "lock-armed activity=$warm")
            } else if (!CallAcceptGate.ringLive()) {
                return
            }
            val timeoutMs = if (fresh) CALL_RING_TIMEOUT_MS else CallAcceptGate.ringRemainingMs()
            if (timeoutMs <= 0L) return
            val nm = context.getSystemService(NotificationManager::class.java) ?: return
            val showIntent = incomingCallPending(context, accountId, false)
            val acceptIntent = incomingCallPending(context, accountId, true)
            val dismissIntent = PendingIntent.getBroadcast(
                context, CALL_NOTIF_ID,
                Intent(context, PushDismissReceiver::class.java).putExtra(PushDismissReceiver.EXTRA_NOTIF_ID, CALL_NOTIF_ID),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            val fullScreenAllowed = nm.areNotificationsEnabled() &&
                (android.os.Build.VERSION.SDK_INT < 34 || nm.canUseFullScreenIntent())
            val caller = Person.Builder().setName("Уголок").setImportant(true).build()
            val builder = NotificationCompat.Builder(context, CHANNEL_CALLS)
                .setContentTitle("Уголок — Вам звонят")
                .setContentText("Входящий звонок")
                .setSmallIcon(android.R.drawable.sym_call_incoming)
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setAutoCancel(true)
                .setOngoing(true)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setTimeoutAfter(timeoutMs)
                .setContentIntent(showIntent)
                .setStyle(NotificationCompat.CallStyle.forIncomingCall(caller, dismissIntent, acceptIntent))
            if (fullScreenAllowed) builder.setFullScreenIntent(showIntent, true)
            PushChainLog.append(context, "call-notif fullscreen=$fullScreenAllowed fresh=$fresh")
            nm.notify(CALL_NOTIF_ID, builder.build())
        }

        // Два разных requestCode: иначе FLAG_UPDATE_CURRENT затирает extra «принять».
        private fun incomingCallPending(context: Context, accountId: String, accept: Boolean): PendingIntent {
            val intent = Intent(context, IncomingCallActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(UgolokPushPlugin.EXTRA_ROUTE, UgolokPushPlugin.ROUTE_CALL)
                putExtra(UgolokPushPlugin.EXTRA_ACCOUNT_ID, accountId)
                putExtra(IncomingCallActivity.EXTRA_ACCEPT, accept)
            }
            val requestCode = CALL_NOTIF_ID xor (if (accept) 0xA11 else 0x510)
            return PendingIntent.getActivity(context, requestCode, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        }

        // RING_TIMEOUT из src/domain/calls/call-fsm.js (60000мс) — то же значение,
        // синхронизированное вручную, что уже использует agent/internal/pushbridge/
        // coalesce.go::CallSessionGap на стороне моста. Нет автосвязи Kotlin↔JS↔Go
        // между модулями сборки — если таймер звонка когда-нибудь изменят,
        // здесь тоже нужно поправить руками.
        internal const val CALL_RING_TIMEOUT_MS = 60_000L

        private const val MIN_BACKOFF_MS = 2_000L
        private const val MAX_BACKOFF_MS = 60_000L
        // П0.6: дефолтный интервал keepalive ntfy (~45с) пережил 30+ минут
        // полной неподвижности без единого разрыва (живой тест, PUSH-E0-REPORT.md).
        // 120с даёт запас в 2.5x на случай худшей сети, не полагаясь на точное
        // совпадение с измеренным интервалом.
        private const val READ_TIMEOUT_MS = 120_000

        private const val PREFS = "ugolok_push_prefs"
        private const val PREF_TOPICS_JSON = "topics_json"
        private const val PREF_LAST_CONNECTED_AT = "last_connected_at"
        // id последнего сообщения ntfy. При обрыве SSE подписываемся с since=,
        // чтобы добрать пропущенные «m»/«c», а не молчать до следующего события.
        private const val PREF_LAST_NTFY_ID = "last_ntfy_id"

        // Состояние для UgolokPushPlugin.status() (П2.5) — читается синхронно с
        // JS-стороны через PluginCall, поэтому просто статические поля процесса,
        // не межпроцессный IPC: сервис и плагин всегда в одном процессе приложения.
        @Volatile
        var isRunning: Boolean = false
            private set

        fun lastConnectedAt(context: Context): Long? {
            val v = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getLong(PREF_LAST_CONNECTED_AT, -1L)
            return if (v > 0) v else null
        }

        fun currentTopicsJson(context: Context): String? =
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(PREF_TOPICS_JSON, null)
    }

    private data class PushTopic(val accountId: String, val topic: String, val endpoint: String)

    private val running = AtomicBoolean(false)
    private var workerThread: Thread? = null
    private var topics: List<PushTopic> = emptyList()
    private lateinit var prefs: SharedPreferences
    private var connectivityManager: ConnectivityManager? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private val reconnectLock = Object()
    @Volatile private var reconnectRequested = false
    @Volatile private var activeConn: HttpURLConnection? = null

    // П2.4 «m → если интерфейс приложения сейчас на экране — ничего не
    // показывать». ProcessLifecycleOwner — состояние ВСЕГО процесса приложения
    // (не одной Activity), верно даже если WebView открыт в другой задаче/окне.
    private val isAppForeground: Boolean
        get() = ProcessLifecycleOwner.get().lifecycle.currentState.isAtLeast(androidx.lifecycle.Lifecycle.State.STARTED)

    override fun onCreate() {
        super.onCreate()
        prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        connectivityManager = getSystemService(ConnectivityManager::class.java)
        createChannels()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopEverything()
            return START_NOT_STICKY
        }

        val topicsJson = intent?.getStringExtra(EXTRA_TOPICS_JSON) ?: prefs.getString(PREF_TOPICS_JSON, null)
        if (topicsJson.isNullOrBlank()) {
            stopSelf()
            return START_NOT_STICKY
        }
        val parsed = parseTopics(topicsJson)
        if (parsed.isEmpty()) {
            stopEverything()
            return START_NOT_STICKY
        }
        topics = parsed
        prefs.edit().putString(PREF_TOPICS_JSON, topicsJson).apply()

        if (running.compareAndSet(false, true)) {
            isRunning = true
            startForeground(STATUS_NOTIF_ID, buildStatusNotification())
            registerNetworkCallback()
            startWorker()
        } else {
            // топики поменялись у уже работающего сервиса (вступление/выход из
            // группы, смена аккаунта) — не пересоздаём процесс, будим воркер,
            // он перечитает this.topics на следующей итерации reconnect-цикла.
            triggerReconnect()
        }
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        stopEverything()
        super.onDestroy()
    }

    private fun stopEverything() {
        val wasRunning = running.getAndSet(false)
        isRunning = false
        unregisterNetworkCallback()
        if (wasRunning) {
            workerThread?.interrupt()
        }
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun triggerReconnect() {
        // Иначе воркер сидит в readLine до readTimeout (до 120 с, а в Doze и
        // дольше) и не добирает пропущенное. disconnect с другого потока
        // прерывает блокирующее чтение.
        try {
            activeConn?.disconnect()
        } catch (_: Exception) {
            // соединение уже закрыто
        }
        synchronized(reconnectLock) {
            reconnectRequested = true
            reconnectLock.notifyAll()
        }
    }

    // «Реакция на смену сети» (П2.1) — активный разрыв старого соединения при
    // потере/смене сети произойдёт сам (readTimeout/IOException), но ждать до
    // 120с таймаута чтения после того, как сеть УЖЕ вернулась — нужная задержка
    // отзывчивости, которую можно убрать: как только onAvailable, будим воркер
    // немедленно вместо того, чтобы ждать естественного разрыва.
    private fun registerNetworkCallback() {
        val cm = connectivityManager ?: return
        val request = NetworkRequest.Builder()
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .build()
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                triggerReconnect()
            }
        }
        try {
            cm.registerNetworkCallback(request, callback)
            networkCallback = callback
        } catch (e: Exception) {
            // некоторые OEM-прошивки режут это разрешение/API — не критично,
            // просто не будет проактивного реконнекта, пассивный (по таймауту
            // чтения) всё ещё работает.
        }
    }

    private fun unregisterNetworkCallback() {
        val cb = networkCallback ?: return
        try {
            connectivityManager?.unregisterNetworkCallback(cb)
        } catch (e: Exception) {
            // сервис уже мог быть в процессе уничтожения ОС — не фатально
        }
        networkCallback = null
    }

    private fun startWorker() {
        workerThread = Thread {
            var attempt = 0
            while (running.get()) {
                attempt++
                try {
                    connectAndRead(::onEvent)
                    attempt = 0 // успешное (хоть и завершившееся) соединение — сброс нарастающей паузы
                } catch (e: InterruptedException) {
                    break
                } catch (e: Exception) {
                    // тихо: сеть нестабильна по определению на мобильном устройстве,
                    // это не ошибка приложения — реконнект ниже сам всё восстановит.
                    // Текст исключения не пишем: в нём бывает адрес сервера.
                    PushChainLog.append(this@UgolokPushService, "sse-fail")
                }
                if (!running.get()) break
                val backoff = minOf(MIN_BACKOFF_MS * (1L shl minOf(attempt, 6)), MAX_BACKOFF_MS)
                // Текст уведомления больше не переключается на «переподключение…»: на
                // мобильной сети обрывы штатны, каждое обновление шторки — шум без пользы
                // (человеку важно получать push, а не наблюдать за реконнектами).
                waitForReconnect(backoff)
            }
        }
        workerThread?.isDaemon = true
        workerThread?.start()
    }

    private fun waitForReconnect(timeoutMs: Long) {
        synchronized(reconnectLock) {
            if (reconnectRequested) {
                reconnectRequested = false
                return
            }
            try {
                reconnectLock.wait(timeoutMs)
            } catch (e: InterruptedException) {
                Thread.currentThread().interrupt()
            }
            reconnectRequested = false
        }
    }

    // Анти-дубликат звонков — тот же приём (скользящее окно сессии), что
    // agent/internal/pushbridge/coalesce.go::ShouldPush на стороне моста
    // (PUSH-P1-REPORT.md, решение 3): каждое "c"-событие сдвигает окно,
    // push-уведомление показывается только на событие, начинающее новую
    // сессию. Здесь это ВТОРОЙ независимый уровень защиты (мост уже
    // склеивает на своей стороне) — на случай прямого повторного визита в
    // приложение без пересоздания топика или гонки доставки.
    @Volatile private var lastCallEventAt = 0L

    private fun isNewCallSession(now: Long): Boolean {
        val isNew = (now - lastCallEventAt) >= CALL_RING_TIMEOUT_MS
        lastCallEventAt = now
        return isNew
    }

    private fun connectAndRead(onEvent: (JSONObject) -> Unit) {
        val current = topics
        if (current.isEmpty()) return
        val base = current.first().endpoint.substringBeforeLast("/")
        val combinedTopics = current.joinToString(",") { it.topic }
        val url = URL(sseUrl(base, combinedTopics))

        val conn = url.openConnection() as HttpURLConnection
        conn.requestMethod = "GET"
        conn.setRequestProperty("Accept", "text/event-stream")
        conn.connectTimeout = 15_000
        conn.readTimeout = READ_TIMEOUT_MS
        conn.doInput = true
        activeConn = conn
        try {
            PushChainLog.append(this, "sse-connect")
            conn.connect()
            val code = conn.responseCode
            PushChainLog.append(this, "sse-http $code")
            if (code != 200) {
                return
            }

            prefs.edit().putLong(PREF_LAST_CONNECTED_AT, System.currentTimeMillis()).apply()

            BufferedReader(InputStreamReader(conn.inputStream)).use { reader ->
                while (running.get()) {
                    val line = reader.readLine() ?: break
                    if (!line.startsWith("data:")) continue
                    val json = line.removePrefix("data:").trim()
                    if (json.isEmpty()) continue
                    try {
                        val obj = JSONObject(json)
                        if (obj.optString("event") == "message") onEvent(obj)
                    } catch (e: Exception) {
                        // строка не JSON/битый keepalive-комментарий — пропускаем, не рвём поток
                    }
                }
            }
        } finally {
            if (activeConn === conn) activeConn = null
            conn.disconnect()
        }
    }

    // since=<id> у ntfy исключительный: последнее уже виденное сообщение
    // повторно не приходит, всё что после него — приходит.
    private fun sseUrl(base: String, topics: String): String {
        val since = prefs.getString(PREF_LAST_NTFY_ID, null)?.trim().orEmpty()
        if (since.isEmpty()) return "$base/$topics/sse"
        return "$base/$topics/sse?since=" + URLEncoder.encode(since, "UTF-8")
    }

    private fun onEvent(msg: JSONObject) {
        val id = msg.optString("id")
        if (id.isNotBlank()) prefs.edit().putString(PREF_LAST_NTFY_ID, id).apply()

        val topic = msg.optString("topic")
        val body = msg.optString("message") // ИП1: ровно "m" или "c", ничего больше — не проверяем содержимое сверх этого
        val match = topics.find { it.topic == topic } ?: return

        when (body) {
            "m" -> {
                if (!isAppForeground) {
                    PushChainLog.append(this, "m-show")
                    showMessageNotification()
                } else {
                    PushChainLog.append(this, "m-skip-foreground")
                }
            }
            "c" -> {
                // Догон после долгого обрыва не должен звонить по давно
                // законченному вызову. Свежий «c» (и без поля time) — звонит.
                val timeSec = msg.optLong("time", 0L)
                if (timeSec > 0L) {
                    val ageMs = System.currentTimeMillis() - timeSec * 1000L
                    if (ageMs > CALL_RING_TIMEOUT_MS) {
                        PushChainLog.append(this, "c-skip-stale")
                        return
                    }
                }
                if (isNewCallSession(System.currentTimeMillis())) {
                    PushChainLog.append(this, "c-show")
                    showCallNotification(match.accountId)
                } else {
                    PushChainLog.append(this, "c-skip-dup")
                }
            }
        }
    }

    // --- Уведомления (П2.3/П2.4) ---

    private fun createChannels() {
        val nm = getSystemService(NotificationManager::class.java)
        nm.deleteNotificationChannel(CHANNEL_MESSAGES_LEGACY)
        val messageChannel = NotificationChannel(CHANNEL_MESSAGES, "Сообщения", NotificationManager.IMPORTANCE_HIGH)
        val messageSound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
        if (messageSound != null) {
            messageChannel.setSound(
                messageSound,
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build(),
            )
        }
        messageChannel.enableVibration(true)
        messageChannel.lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        nm.createNotificationChannel(messageChannel)

        nm.deleteNotificationChannel("push_calls")
        nm.deleteNotificationChannel("push_calls_v2")
        val callChannel = NotificationChannel(CHANNEL_CALLS, "Звонки", NotificationManager.IMPORTANCE_HIGH)
        callChannel.setSound(
            android.provider.Settings.System.DEFAULT_RINGTONE_URI,
            AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build(),
        )
        callChannel.enableVibration(true)
        callChannel.lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        nm.createNotificationChannel(callChannel)

        // Служебный канал: IMPORTANCE_MIN (без звука, без значка в строке состояния,
        // свёрнуто в шторке), скрыт на экране блокировки, без бейджа на иконке.
        nm.deleteNotificationChannel(CHANNEL_BACKGROUND_LEGACY)
        val background = NotificationChannel(CHANNEL_BACKGROUND, "Фоновая связь", NotificationManager.IMPORTANCE_MIN).apply {
            lockscreenVisibility = Notification.VISIBILITY_SECRET
            setShowBadge(false)
            enableVibration(false)
            enableLights(false)
            setSound(null, null)
            description = "Нужна, чтобы приходили уведомления о сообщениях и звонках. Её можно отключить в настройках Android — приложение продолжит работать."
        }
        nm.createNotificationChannel(background)
    }

    private fun openAppIntent(route: String?, accountId: String? = null): PendingIntent {
        val intent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
            if (route != null) putExtra(UgolokPushPlugin.EXTRA_ROUTE, route)
            if (!accountId.isNullOrBlank()) putExtra(UgolokPushPlugin.EXTRA_ACCOUNT_ID, accountId)
        }
        val requestCode = (route ?: "app").hashCode() xor (accountId?.hashCode() ?: 0)
        return PendingIntent.getActivity(this, requestCode, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }

    // Статичное и тихое: один и тот же текст всегда (см. комментарий в startWorker), не
    // показывается на экране блокировки, без звука/времени. setOngoing — требование
    // foreground-службы; с Android 14 пользователь вправе смахнуть его, служба продолжит.
    private fun buildStatusNotification(): Notification =
        NotificationCompat.Builder(this, CHANNEL_BACKGROUND)
            .setContentTitle("Уголок на связи")
            .setContentText("Получаю уведомления в фоне")
            .setSmallIcon(android.R.drawable.stat_sys_download_done)
            .setOngoing(true)
            .setSilent(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setVisibility(NotificationCompat.VISIBILITY_SECRET)
            .setContentIntent(openAppIntent(null))
            .build()

    // П2.4 «m»: без текста переписки (В1, мост шлёт только букву «m») —
    // заменяет, не плодит (фикс. id). «Новое сообщение» было бы неточно:
    // та же буква приходит и на заявку в контакты. Тело всё равно нужно,
    // иначе в шторке пустая строка (NAY-75).
    private fun showMessageNotification() {
        val notif = NotificationCompat.Builder(this, CHANNEL_MESSAGES)
            .setContentTitle("Уголок")
            .setContentText("Есть новое. Текст переписки здесь не показывается.")
            .setStyle(NotificationCompat.BigTextStyle().bigText("Есть новое. Текст переписки здесь не показывается."))
            .setSmallIcon(android.R.drawable.stat_notify_chat)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setAutoCancel(true)
            // Текста переписки здесь нет. PRIVATE прятал строку на блокировке,
            // и человек видел пустое «Уголок: Новое уведомление» (NAY-75).
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setContentIntent(openAppIntent(UgolokPushPlugin.ROUTE_MESSAGE))
            .build()
        getSystemService(NotificationManager::class.java).notify(MESSAGE_NOTIF_ID, notif)
    }

    private fun showCallNotification(accountId: String) {
        showIncomingCallBanner(this, accountId, fresh = true)
    }

    private fun parseTopics(json: String): List<PushTopic> {
        return try {
            val arr = JSONArray(json)
            (0 until arr.length()).mapNotNull { i ->
                val obj = arr.getJSONObject(i)
                val endpoint = obj.optString("endpoint")
                val accountId = obj.optString("accountId")
                val topic = Uri.parse(endpoint).lastPathSegment
                if (endpoint.isBlank() || accountId.isBlank() || topic.isNullOrBlank()) null
                else PushTopic(accountId, topic, endpoint)
            }
        } catch (e: Exception) {
            emptyList()
        }
    }
}
