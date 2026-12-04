// Mime и размер файлов списка — из манифестов (в узле дерева их нет). Кэш IndexedDB → сеть, не больше
// трёх запросов одновременно; уже известные не запрашиваются. Возвращает { [nodeId]: { mime, size, name } }.
import { useState, useEffect } from "preact/hooks";
import { getManifest } from "../../domain/files/content.js";
import { getCachedManifest, putCachedManifest } from "../../domain/files/store.js";
import { isBlobGone } from "../signals/i18n.js";

const CONCURRENCY = 3;

function serverListKey(url) {
	if (Array.isArray(url)) return url.join("\n");
	return typeof url === "string" ? url : "";
}

function readUrl(node, serverUrl) {
	return node.serverUrl ?? serverUrl;
}

export function useManifestInfo(ownerPubkey, files, serverUrl) {
	const [info, setInfo] = useState({});
	// Адрес в ключе: у доли он приходит следом за метой. 404 по короткому списку
	// не должен навсегда оставлять строку «без размера», когда список серверов вырос.
	const key = files.map((f) => `${f.id}\0${serverListKey(readUrl(f, serverUrl))}`).join("|");
	useEffect(() => {
		let cancelled = false;
		const todo = files.filter((f) => {
			if (!f.blob) return false;
			const prev = info[f.id];
			if (!prev) return true;
			return prev.gone && prev.tried !== serverListKey(readUrl(f, serverUrl));
		});
		if (todo.length === 0) return;
		let next = 0;
		async function worker() {
			while (!cancelled && next < todo.length) {
				const node = todo[next++];
				const url = readUrl(node, serverUrl);
				try {
					let manifest = await getCachedManifest(ownerPubkey, node.blob);
					if (!manifest) {
						manifest = await getManifest(node.blob, { serverUrl: url });
						await putCachedManifest(ownerPubkey, node.blob, manifest);
					}
					if (!cancelled) setInfo((prev) => ({ ...prev, [node.id]: { mime: manifest.mime, size: manifest.size, name: manifest.name } }));
				} catch (err) {
					// 404 со всех адресов — файла на blossom нет. Сеть/5xx строку не помечают:
					// сервер мог просто не ответить, размер появится при следующей попытке.
					if (!cancelled && isBlobGone(err)) {
						setInfo((prev) => ({ ...prev, [node.id]: { gone: true, tried: serverListKey(url) } }));
					}
				}
			}
		}
		for (let i = 0; i < CONCURRENCY; i++) worker();
		return () => {
			cancelled = true;
		};
		// info намеренно не в зависимостях: иначе каждая загрузка перезапускала бы эффект
		// eslint-disable-next-line
	}, [ownerPubkey, key]);
	return info;
}
