package tech.ugolok.app;

import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.TextView;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.WebViewListener;
import tech.ugolok.app.push.CallAcceptGate;
import tech.ugolok.app.push.UgolokPushPlugin;

// Единственный источник правды для системных отступов и клавиатуры:
// SystemBars.insetsHandling="disable" (capacitor.config.json) — плагин
// сам ничего с insets не делает, WebView остаётся full-screen всегда и
// никогда не ресайзится Android'ом (ресайз на каждое появление IME —
// задокументированный баг Chromium на WebView <144, issues.chromium.org/
// issues/457682720: теряется позиция курсора при вводе). Вместо этого
// слушатель ниже сам считает top/right/bottom/left safe-area и высоту
// клавиатуры из WindowInsetsCompat и инжектит их в CSS-переменные
// --safe-area-inset-* / --keyboard-inset, которые читает custom.css
// (var(--safe-area-inset-*, env(safe-area-inset-*)) и .shell's calc()).
public class MainActivity extends BridgeActivity {
	private static volatile MainActivity live;
	private static int disarmToken;
	private View callCover;
	private boolean yieldCallScreen;
	private boolean pageBroughtFront;
	private final CallAcceptGate.CoverListener coverListener = this::onJsCallPhase;

	// Процесс уже тёплый: флаг «поверх блокировки» в onCreate не ставится,
	// система успевает показать пароль экрана по нажатию на уведомление.
	// Служба пуша зовёт это в момент показа звонка, до нажатия (NAY-76).
	public static boolean hasLive() {
		return live != null;
	}

	public static void armIncomingCall() {
		final MainActivity act = live;
		if (act == null) return;
		final java.util.concurrent.CountDownLatch armed = new java.util.concurrent.CountDownLatch(1);
		act.runOnUiThread(() -> {
			try {
				tech.ugolok.app.vault.CallWindow.apply(act, true);
				final int token = ++disarmToken;
				new Handler(Looper.getMainLooper()).postDelayed(() -> {
					if (token != disarmToken) return;
					if (tech.ugolok.app.vault.CallWindow.isHeldByCall()) return;
					if (live != act) return;
					tech.ugolok.app.vault.CallWindow.apply(act, false);
				}, 70_000);
			} finally {
				armed.countDown();
			}
		});
		try {
			armed.await(500, java.util.concurrent.TimeUnit.MILLISECONDS);
		} catch (InterruptedException e) {
			Thread.currentThread().interrupt();
		}
	}

	@Override
	public void onCreate(Bundle savedInstanceState) {
		live = this;
		// Э4.10/Э-PUSH — registerPlugin ОБЯЗАН быть ДО super.onCreate(): Bridge
		// загружает уже зарегистрированные плагины внутри super.onCreate().
		registerPlugin(SecureScreenPlugin.class);
		registerPlugin(UgolokPushPlugin.class);
		registerPlugin(tech.ugolok.app.vault.CallVaultPlugin.class);
		// H1b: холодный принятый звонок поднимает ЭТУ страницу поверх блокировки
		// до setContentView. Прятать её назад нельзя — ColorOS останавливает
		// невидимое окно, и WebRTC не резолвит ugolok.tech. Атрибут
		// showWhenLocked в манифест не ставится. Поздний вызов из JS по-прежнему
		// не включает флаг: это уже показывало системный пароль.
		final boolean acceptedCold = isAcceptedColdCall(getIntent());
		final boolean bury = shouldBuryBehindKeyguard();
		if (acceptedCold || (isIncomingCallIntent(getIntent()) && !bury)) {
			tech.ugolok.app.vault.CallWindow.apply(this, true);
		} else if (bury) {
			tech.ugolok.app.vault.CallWindow.apply(this, false);
		}
		super.onCreate(savedInstanceState);
		if (bury) {
			moveTaskToBack(true);
			overridePendingTransition(0, 0);
		} else if (acceptedCold) {
			armColdCallPage();
		} else {
			tech.ugolok.app.vault.CallWindow.apply(this, UgolokPushPlugin.getOpenedForCall());
		}
		final android.webkit.WebView webView = getBridge().getWebView();
		final float density = getResources().getDisplayMetrics().density;
		ViewCompat.setOnApplyWindowInsetsListener(getWindow().getDecorView(), (view, insets) -> {
			Insets sb = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
			int imeBottom = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom;
			// IME-инсет меряется от низа экрана, поэтому уже включает в себя
			// зону нижней системной панели под клавиатурой — без вычитания
			// sb.bottom .shell учёл бы эту зону дважды (и своим padding, и
			// через --keyboard-inset).
			int keyboardOverlapPx = Math.max(0, imeBottom - sb.bottom);
			String script =
				"document.documentElement.style.setProperty('--safe-area-inset-top','" + (int) (sb.top / density) + "px');" +
				"document.documentElement.style.setProperty('--safe-area-inset-right','" + (int) (sb.right / density) + "px');" +
				"document.documentElement.style.setProperty('--safe-area-inset-bottom','" + (int) (sb.bottom / density) + "px');" +
				"document.documentElement.style.setProperty('--safe-area-inset-left','" + (int) (sb.left / density) + "px');" +
				"document.documentElement.style.setProperty('--keyboard-inset','" + (int) (keyboardOverlapPx / density) + "px');";
			webView.evaluateJavascript(script, null);
			return insets;
		});
		// Первый вызов слушателя (сразу после onCreate) ловит decorView ДО
		// того, как окно реально измерено системой — insets там нулевые.
		// SystemBars.java решает это тем же путём: ждёт onPageCommitVisible
		// и дёргает requestApplyInsets() ещё раз, когда реальные размеры уже
		// известны. Раньше (insetsHandling=css/native) этот путь был у
		// SystemBars; теперь, когда insets считаем сами (insetsHandling=
		// disable), нужно повторить тот же трюк самостоятельно.
		getBridge().addWebViewListener(new WebViewListener() {
			@Override
			public void onPageCommitVisible(android.webkit.WebView view, String url) {
				super.onPageCommitVisible(view, url);
				getWindow().getDecorView().requestApplyInsets();
			}
		});
	}

	@Override
	public void onDestroy() {
		CallAcceptGate.clearCoverListener(coverListener);
		if (live == this) live = null;
		super.onDestroy();
	}

	@Override
	public void onResume() {
		super.onResume();
		if (callCover != null) callCover.bringToFront();
		if (!yieldCallScreen) return;
		tech.ugolok.app.push.IncomingCallActivity.yieldToPage();
		if (pageBroughtFront) return;
		pageBroughtFront = true;
		tech.ugolok.app.push.PushChainLog.INSTANCE.append(this, "call-page front");
	}

	@Override
	public void onPause() {
		super.onPause();
		keepCallEngineAwake();
	}

	@Override
	public void onStop() {
		super.onStop();
		keepCallEngineAwake();
	}

	@Override
	protected void onNewIntent(android.content.Intent intent) {
		final boolean acceptedCold = isAcceptedColdCall(intent);
		final boolean bury = shouldBuryBehindKeyguard();
		if (acceptedCold || (isIncomingCallIntent(intent) && !bury)) {
			tech.ugolok.app.vault.CallWindow.apply(this, true);
		} else if (bury) {
			tech.ugolok.app.vault.CallWindow.apply(this, false);
		}
		super.onNewIntent(intent);
		setIntent(intent);
		if (bury) {
			moveTaskToBack(true);
			overridePendingTransition(0, 0);
		} else if (acceptedCold) {
			armColdCallPage();
			if (getLifecycle().getCurrentState().isAtLeast(androidx.lifecycle.Lifecycle.State.RESUMED)) {
				tech.ugolok.app.push.IncomingCallActivity.yieldToPage();
				if (!pageBroughtFront) {
					pageBroughtFront = true;
					tech.ugolok.app.push.PushChainLog.INSTANCE.append(this, "call-page front");
				}
			}
		} else {
			tech.ugolok.app.vault.CallWindow.apply(this, UgolokPushPlugin.getOpenedForCall());
		}
	}

	// Пока экран звонка держит движок, WebView не засыпает вместе с активностью.
	private void keepCallEngineAwake() {
		if (!CallAcceptGate.isEngineHeld()) return;
		try {
			if (getBridge() == null) return;
			final android.webkit.WebView webView = getBridge().getWebView();
			if (webView == null) return;
			webView.onResume();
			webView.resumeTimers();
		} catch (RuntimeException ignored) {
			// мост ещё не поднят — следующий onPause повторит
		}
	}

	private boolean keyguardLocked() {
		final android.app.KeyguardManager km = (android.app.KeyguardManager) getSystemService(KEYGUARD_SERVICE);
		return km != null && km.isKeyguardLocked();
	}

	private boolean isAcceptedColdCall(android.content.Intent intent) {
		return isIncomingCallIntent(intent) && CallAcceptGate.isEngineHeld() && keyguardLocked();
	}

	// Сообщение, лаунчер и служебное уведомление при закрытом ключе не
	// показывают чат. Идущий звонок (движок уже удержан) назад не уводим.
	private boolean shouldBuryBehindKeyguard() {
		return keyguardLocked() && !CallAcceptGate.isEngineHeld();
	}

	private static boolean isIncomingCallIntent(android.content.Intent intent) {
		return intent != null && UgolokPushPlugin.ROUTE_CALL.equals(intent.getStringExtra(UgolokPushPlugin.EXTRA_ROUTE));
	}

	private void armColdCallPage() {
		yieldCallScreen = true;
		CallAcceptGate.setCoverListener(coverListener);
		final String already = CallAcceptGate.jsMediaPhase();
		if ("connecting".equals(already) || "in-call".equals(already)) return;
		if ("ended".equals(already)) {
			yieldCallScreen = false;
			pageBroughtFront = false;
			CallAcceptGate.clearCoverListener(coverListener);
			leaveLockIfNeeded();
			return;
		}
		installCallCover();
	}

	private void installCallCover() {
		if (callCover != null) return;
		final android.view.ViewGroup root = findViewById(android.R.id.content);
		if (root == null) return;
		final View cover = getLayoutInflater().inflate(R.layout.call_engine_cover, root, false);
		final TextView detail = cover.findViewById(R.id.cover_detail);
		detail.setText(CallAcceptGate.coverTitle());
		final Button hangup = cover.findViewById(R.id.cover_hangup);
		hangup.setOnClickListener(v -> hangupFromCover());
		cover.setOnClickListener(v -> { });
		final float density = getResources().getDisplayMetrics().density;
		cover.setElevation(24f * density);
		root.addView(cover, new FrameLayout.LayoutParams(
			FrameLayout.LayoutParams.MATCH_PARENT,
			FrameLayout.LayoutParams.MATCH_PARENT));
		callCover = cover;
		tech.ugolok.app.push.PushChainLog.INSTANCE.append(this, "call-cover show");
	}

	private void hangupFromCover() {
		if (!CallAcceptGate.isJsUnlocked()) {
			CallAcceptGate.INSTANCE.decline(this);
			tech.ugolok.app.push.UgolokPushService.cancelIncomingCallNotification(this);
			return;
		}
		// Команда уходит, пока окно ещё resumed. Назад страницу уводит только
		// JS-фаза ended: раньше stop обрывал и DNS, и саму отправку.
		CallAcceptGate.INSTANCE.queueCommand("hangup");
		removeCover();
		tech.ugolok.app.push.PushChainLog.INSTANCE.append(this, "call-cover hide hangup");
	}

	private void onJsCallPhase(String phase) {
		if (isFinishing() || isDestroyed()) return;
		if ("connecting".equals(phase) || "in-call".equals(phase)) {
			if (callCover == null) return;
			removeCover();
			tech.ugolok.app.push.PushChainLog.INSTANCE.append(this, "call-cover hide " + phase);
			return;
		}
		if (!"ended".equals(phase)) return;
		removeCover();
		yieldCallScreen = false;
		pageBroughtFront = false;
		tech.ugolok.app.push.IncomingCallActivity.finishIfIdle();
		leaveLockIfNeeded();
		CallAcceptGate.clearCoverListener(coverListener);
		tech.ugolok.app.push.PushChainLog.INSTANCE.append(this, "call-cover hide ended");
	}

	private void removeCover() {
		final View cover = callCover;
		if (cover == null) return;
		callCover = null;
		final android.view.ViewParent parent = cover.getParent();
		if (parent instanceof android.view.ViewGroup) {
			((android.view.ViewGroup) parent).removeView(cover);
		}
		try {
			if (getBridge() != null && getBridge().getWebView() != null) {
				getBridge().getWebView().requestFocus();
			}
		} catch (RuntimeException ignored) {
			// мост ещё не поднят
		}
	}

	private void leaveLockIfNeeded() {
		// fromApp=true снимает и heldByCall. Иначе флаг, поставленный службой
		// пуша на тёплом процессе, пережил бы отказ до JS.
		tech.ugolok.app.vault.CallWindow.apply(this, false, true);
		if (!keyguardLocked()) return;
		moveTaskToBack(true);
		overridePendingTransition(0, 0);
	}
}
