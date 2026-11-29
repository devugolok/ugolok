package tech.ugolok.app.push

import android.content.Context
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

// Кольцо решений пуша и звонка для обычной Диагностики (NAY-76).
// Живой тест на проде нечем было проверить: в релизе нет выгрузки,
// а диаг-сборка — другой пакет. Сюда пишутся только имена событий.
// Топик, адрес, текст и секреты не пишутся.
object PushChainLog {
    private const val NAME = "push-chain.log"
    private const val MAX_CHARS = 48_000

    private val lock = Any()

    fun append(context: Context, event: String) {
        val safe = event.replace('\n', ' ').replace('\r', ' ').take(180)
        val line = stamp() + " " + safe
        synchronized(lock) {
            try {
                val file = File(context.filesDir, NAME)
                file.appendText(line + "\n")
                if (file.length() > MAX_CHARS) {
                    val tail = file.readText().takeLast(MAX_CHARS / 2)
                    val nl = tail.indexOf('\n')
                    file.writeText(if (nl >= 0) tail.substring(nl + 1) else tail)
                }
            } catch (_: Exception) {
                // журнал не должен ронять приём пуша
            }
        }
    }

    fun read(context: Context): String {
        synchronized(lock) {
            return try {
                File(context.filesDir, NAME).readText()
            } catch (_: Exception) {
                ""
            }
        }
    }

    private fun stamp(): String {
        val fmt = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
        fmt.timeZone = TimeZone.getTimeZone("UTC")
        return fmt.format(Date())
    }
}
