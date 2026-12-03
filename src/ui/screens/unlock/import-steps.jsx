// Стартовый экран, «У меня уже есть аккаунт»: 12 слов (или ключ nsec) → логин и пароль для этого
// устройства → сразу в приложение. Индикатор «12 слов / Логин и пароль».
import { validateMnemonic, mnemonicToPrivateKey } from "../../../core/crypto/mnemonic.js";
import { t, errorMessage } from "../../signals/i18n.js";
import { decode as nip19Decode } from "nostr-tools/nip19";
import { hexToBytes } from "@noble/hashes/utils.js";
import { MIN_PASSWORD_LENGTH } from "./password-rules.js";
import { StepFrame, ErrorLine } from "./start-parts.jsx";

export function ImportMnemonicStep({ header, error, importInput, setError, setImportInput, setMnemonic, setPrivKey, setStep }) {
	async function submit(e) {
		e.preventDefault();
		const trimmed = importInput.trim().toLowerCase().split(/\s+/).join(" ");
		if (!validateMnemonic(trimmed)) {
			setError(t("unlock.importMnemonic.invalidError"));
			return;
		}
		setError("");
		const key = await mnemonicToPrivateKey(trimmed);
		setPrivKey(key);
		setMnemonic(trimmed);
		setStep("advanced-password");
	}
	return (
		<StepFrame header={header} steps={["words", "login"]} current={0} onBack={() => setStep("main")} title={t("unlock.start.restore.title")} lead={t("unlock.start.restore.text")}>
			<form class="stack" style={{ "--gap": "var(--space-m)" }} onSubmit={submit}>
				<div class="form-group">
					<label for="import-mnemonic">{t("unlock.start.restore.label")}</label>
					<textarea
						id="import-mnemonic"
						rows="3"
						autocomplete="off"
						autocapitalize="none"
						autocorrect="off"
						spellcheck={false}
						placeholder={t("unlock.start.restore.placeholder")}
						value={importInput}
						onInput={(e) => setImportInput(e.currentTarget.value)}
					/>
				</div>
				<ErrorLine error={error} />
				<button type="submit" class="btn btn--primary btn--lg btn-block">
					{t("common.continue")}
				</button>
				<button
					type="button"
					class="start-quiet-link"
					onClick={() => {
						setError("");
						setImportInput("");
						setStep("import-key");
					}}
				>
					{t("unlock.start.restore.keyLink")}
				</button>
			</form>
			<p class="callout t-hint">{t("unlock.start.restore.help")}</p>
		</StepFrame>
	);
}

export function ImportKeyStep({ header, error, importInput, setError, setImportInput, setPrivKey, setStep }) {
	function submit(e) {
		e.preventDefault();
		const trimmed = importInput.trim();
		try {
			if (/^[0-9a-f]{64}$/i.test(trimmed)) {
				setPrivKey(hexToBytes(trimmed));
			} else {
				const decoded = nip19Decode(trimmed);
				if (decoded.type !== "nsec") {
					setError(t("unlock.importKey.wrongTypeError", { type: decoded.type }));
					return;
				}
				setPrivKey(decoded.data);
			}
			setError("");
			setStep("advanced-password");
		} catch (err) {
			setError(t("unlock.importKey.parseError", { message: errorMessage(err) }));
		}
	}
	return (
		<StepFrame
			header={header}
			steps={["key", "login"]}
			current={0}
			onBack={() => {
				setError("");
				setImportInput("");
				setStep("import-mnemonic");
			}}
			title={t("unlock.importKey.title")}
			lead={t("unlock.importKey.instructions")}
		>
			<form class="stack" style={{ "--gap": "var(--space-m)" }} onSubmit={submit}>
				<p class="t-hint">{t("unlock.importKey.explanation")}</p>
				<p class="start-nsec-example">
					<code>nsec1example...</code>
					<small class="t-hint">{t("unlock.importKey.exampleNote")}</small>
				</p>
				<div class="form-group">
					<label for="import-key">{t("unlock.importKey.label")}</label>
					<input id="import-key" type="password" autocomplete="off" autocapitalize="none" spellcheck={false} value={importInput} onInput={(e) => setImportInput(e.currentTarget.value)} />
				</div>
				<ErrorLine error={error} />
				<button type="submit" class="btn btn--primary btn--lg btn-block">
					{t("common.continue")}
				</button>
			</form>
		</StepFrame>
	);
}

// Логин и пароль этого устройства — после 12 слов или ключа.
export function AdvancedPasswordStep({ header, advLogin, error, handleAdvancedPasswordSubmit, keyPath, password, passwordConfirm, setAdvLogin, setPassword, setPasswordConfirm, onBack }) {
	return (
		<StepFrame header={header} steps={[keyPath ? "key" : "words", "login"]} current={1} onBack={onBack} title={t("unlock.start.device.title")} lead={t("unlock.start.device.text")}>
			<form class="stack" style={{ "--gap": "var(--space-s)" }} onSubmit={handleAdvancedPasswordSubmit}>
				<div class="form-group">
					<label for="adv-login">{t("unlock.advancedPassword.loginLabel")}</label>
					<input id="adv-login" type="text" autocomplete="username" autocapitalize="none" spellcheck={false} value={advLogin} onInput={(e) => setAdvLogin(e.currentTarget.value)} />
				</div>
				<div class="form-group">
					<label for="adv-password">{t("unlock.main.registerBox.passwordLabel")}</label>
					<input id="adv-password" type="password" autocomplete="new-password" aria-describedby="adv-password-hint" value={password} onInput={(e) => setPassword(e.currentTarget.value)} />
					<small id="adv-password-hint" class="t-hint">
						{t("unlock.start.passwordHint", { min: MIN_PASSWORD_LENGTH })}
					</small>
				</div>
				<div class="form-group">
					<label for="adv-password-confirm">{t("unlock.advancedPassword.passwordConfirmLabel")}</label>
					<input id="adv-password-confirm" type="password" autocomplete="new-password" value={passwordConfirm} onInput={(e) => setPasswordConfirm(e.currentTarget.value)} />
				</div>
				<ErrorLine error={error} />
				<button type="submit" class="btn btn--primary btn--lg btn-block">
					{t("unlock.start.device.submit")}
				</button>
			</form>
		</StepFrame>
	);
}
