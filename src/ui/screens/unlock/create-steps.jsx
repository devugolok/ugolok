// Стартовый экран, «Я здесь впервые»: логин и пароль → 12 слов на сохранение → проверка трёх слов →
// сразу в приложение. Шаги связаны индикатором «Аккаунт / Фраза / Проверка».
import { mnemonicToPrivateKey } from "../../../core/crypto/mnemonic.js";
import { getPublicKey } from "../../../core/crypto/keys.js";
import { encryptAndStore } from "../../../core/crypto/keystore.js";
import { t, errorMessage } from "../../signals/i18n.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import MnemonicDisplay from "../../components/mnemonic-display.jsx";
import IconWarning from "../../icons/warning.jsx";
import { MIN_PASSWORD_LENGTH } from "./password-rules.js";
import { checkWordsMatch } from "./check-words.js";
import { StepFrame, ErrorLine } from "./start-parts.jsx";

const STEPS = ["account", "phrase", "check"];

export function CreateAccountStep({ header, error, regLogin, regPassword, regPasswordConfirm, setRegLogin, setRegPassword, setRegPasswordConfirm, onSubmit, onBack }) {
	return (
		<StepFrame header={header} steps={STEPS} current={0} onBack={onBack} title={t("unlock.start.create.title")} lead={t("unlock.start.create.text")}>
			<form class="auth-form stack" style={{ "--gap": "var(--space-s)" }} onSubmit={onSubmit}>
				<div class="form-group">
					<label for="reg-login">{t("unlock.main.registerBox.loginLabel")}</label>
					<input id="reg-login" type="text" autocomplete="username" autocapitalize="none" spellcheck={false} value={regLogin} onInput={(e) => setRegLogin(e.currentTarget.value)} />
				</div>
				<div class="form-group">
					<label for="reg-password">{t("unlock.main.registerBox.passwordLabel")}</label>
					<input id="reg-password" type="password" autocomplete="new-password" aria-describedby="reg-password-hint" value={regPassword} onInput={(e) => setRegPassword(e.currentTarget.value)} />
					<small id="reg-password-hint" class="t-hint">
						{t("unlock.start.passwordHint", { min: MIN_PASSWORD_LENGTH })}
					</small>
				</div>
				<div class="form-group">
					<label for="reg-password-confirm">{t("unlock.advancedPassword.passwordConfirmLabel")}</label>
					<input id="reg-password-confirm" type="password" autocomplete="new-password" value={regPasswordConfirm} onInput={(e) => setRegPasswordConfirm(e.currentTarget.value)} />
				</div>
				<ErrorLine error={error} />
				<button type="submit" class="btn btn--primary btn--lg btn-block">
					{t("unlock.main.create.continue")}
				</button>
			</form>
		</StepFrame>
	);
}

export function CreateGenerateStep({ header, mnemonic, onBack, onNext }) {
	return (
		<StepFrame header={header} steps={STEPS} current={1} onBack={onBack} title={t("unlock.start.phrase.title")} lead={t("unlock.start.phrase.text")}>
			<MnemonicDisplay words={mnemonic.split(" ")} />
			<p class="callout callout--warn row" style={{ "--gap": "var(--space-s)", "--align": "center" }}>
				<IconWarning aria-hidden="true" />
				<span>{t("unlock.start.phrase.warn")}</span>
			</p>
			<button type="button" class="btn btn--primary btn--lg btn-block" onClick={onNext}>
				{t("unlock.start.phrase.saved")}
			</button>
		</StepFrame>
	);
}

export function CreateConfirmStep({ header, answers, error, indices, mnemonic, pendingLogin, regPassword, enterApp, setAnswers, setError, setPrivKey, onBack, onShowPhrase }) {
	async function submit(e) {
		e.preventDefault();
		if (!checkWordsMatch(mnemonic, indices, answers)) {
			setError(t("unlock.start.check.mismatch"));
			return;
		}
		setError("");
		try {
			const key = await mnemonicToPrivateKey(mnemonic);
			setPrivKey(key);
			const id = bytesToHex(getPublicKey(key));
			await encryptAndStore(key, regPassword, id, { login: pendingLogin }, mnemonic);
			await enterApp(id, pendingLogin, key);
		} catch (err) {
			setError(errorMessage(err));
		}
	}
	return (
		<StepFrame header={header} steps={STEPS} current={2} onBack={onBack} title={t("unlock.start.check.title")} lead={t("unlock.start.check.text")}>
			<form class="stack" style={{ "--gap": "var(--space-m)" }} onSubmit={submit}>
				<div class="start-three">
					{indices.map((idx, i) => (
						<div class="form-group" key={idx}>
							<label for={`check-word-${i}`}>{t("unlock.start.check.wordLabel", { n: idx + 1 })}</label>
							<input
								id={`check-word-${i}`}
								type="text"
								autocomplete="off"
								autocapitalize="none"
								autocorrect="off"
								spellcheck={false}
								value={answers[i] ?? ""}
								onInput={(e) => setAnswers(answers.map((a, j) => (j === i ? e.currentTarget.value : a)))}
							/>
						</div>
					))}
				</div>
				<ErrorLine error={error} />
				<button type="submit" class="btn btn--primary btn--lg btn-block">
					{t("unlock.start.check.done")}
				</button>
				<button type="button" class="start-quiet-link" onClick={onShowPhrase}>
					{t("unlock.start.check.again")}
				</button>
			</form>
		</StepFrame>
	);
}
