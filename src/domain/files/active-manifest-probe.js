// NAY-159 / NAY-161 / NAY-165. Ролик в ленте не качается, пока его не откроют.
// После NAY-159 лента прятала его сразу, если активного blossom нет в
// дескрипторе, и в сеть не ходила. Картинка до NAY-165 делала то же самое.
// Плеер и чтение картинки используют тот же список, что resolveReadServers:
// сначала серверы из дескриптора, поэтому ролик из пачки играл, а картинка нет.
// Превью при этом нет, если в дескрипторе нет previewDigest: плитка вкладки
// показывает только размер.
//
// Здесь маленький манифест по тому же списку. Успех или уже расшифрованная
// копия — файл можно открыть и в ленте. Голый NetworkError со всех адресов —
// нельзя: и лента, и вкладка показывают фразу, а не плеер. На активный
// blossom файл не переносим. Ответ HTTP своего сервера сюда не попадает:
// плеер и «Повторить» остаются.
import { downloadBlob } from "./blob.js";
import {
	foreignBlobError,
	isFileOnAnotherServer,
	isRememberedForeignDigest,
	isRememberedLocalDigest,
	rememberForeignDigest,
	rememberLocalDigest,
} from "./foreign-blob.js";
import { getPlaintextBytes } from "../media/plaintext-cache.js";
import { resolveReadServers, uploadTarget } from "./servers.js";

export async function activeManifestIsForeign(digest, servers, options = {}) {
	const active = options.activeUrl ?? uploadTarget();
	if (!digest) return false;
	if (isRememberedForeignDigest(digest)) return true;
	if (isRememberedLocalDigest(digest)) return false;
	if (getPlaintextBytes(digest)) {
		rememberLocalDigest(digest);
		return false;
	}
	const candidates = resolveReadServers(servers, active);
	if (candidates.length === 0) return false;
	try {
		await downloadBlob(candidates, digest, {
			retries: 0,
			backoffMs: 0,
			timeoutMs: options.timeoutMs ?? 8_000,
			fetchImpl: options.fetchImpl,
			signal: options.signal,
		});
		rememberLocalDigest(digest);
		return false;
	} catch (err) {
		const mapped = foreignBlobError(err, servers, active);
		if (!isFileOnAnotherServer(mapped)) return false;
		rememberForeignDigest(digest);
		return true;
	}
}
