// ts-mls joinGroup (dist/src/welcome.js, decryptGroupSecrets) бросает
// ValidationError("No matching secret found"), когда в Welcome.secrets нет
// слота на ссылку НАШЕГО KeyPackage. Так бывает, если приглашение собрали
// на другой kind 443: свежая установка публикует новый пакет, а старые на
// реле остаются (kind 443 не replaceable), и чужой клиент мог взять не
// самый свежий. Приватной половины того пакета на этом устройстве нет —
// открыть приглашение нельзя, это не «битый байт» и не сеть.
const RETIRED_KEY_WELCOME = /no matching secret found/i;

export function isRetiredKeyWelcomeError(err) {
	return RETIRED_KEY_WELCOME.test(String(err?.message ?? ""));
}
