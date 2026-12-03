import { useState, useEffect } from "preact/hooks";
import { currentUser, dbKeySig } from "../signals/auth.js";
import { getOrDownloadMessageAttachment } from "../../domain/files/content-cache.js";
import { getMemoryCachedUrl, putMemoryCachedAttachment } from "../attachment-memory-cache.js";
import { uploadTarget } from "../../domain/files/servers.js";
import Avatar from "./avatar.jsx";


// Вынесено из channels.jsx (было локальным ChannelAvatarThumb) — тот же
// компонент нужен в панели сайдбара (nav-groups.jsx, разметка по макету,
// этап "область контента" — .ava--sm у каналов там тоже реальная картинка,
// не буква). channel.avatar — ЗАШИФРОВАННЫЙ дескриптор вложения (тот же
// {manifestDigest, fileKey, mime, ...}, что вложения в чате), не готовый
// URL — расшифровка/скачивание те же, что ImageAttachment. size — шаг
// шкалы аватара (avatar.jsx): xl в списке каналов, s в строке панели.
export default function ChannelAvatarThumb({ channel, size = "xl" }) {
	const ownerPubkey = currentUser.value.id;
	const dbKey = dbKeySig.value;
	const [url, setUrl] = useState(() => (channel.avatar ? (getMemoryCachedUrl(channel.avatar.manifestDigest) ?? null) : null));

	useEffect(() => {
		if (!channel.avatar) {
			setUrl(null);
			return;
		}
		const memUrl = getMemoryCachedUrl(channel.avatar.manifestDigest);
		if (memUrl) {
			setUrl(memUrl);
			return;
		}
		let cancelled = false;
		getOrDownloadMessageAttachment(ownerPubkey, dbKey, channel.avatar, { serverUrl: uploadTarget() })
			.then((bytes) => {
				if (!cancelled) setUrl(putMemoryCachedAttachment(channel.avatar.manifestDigest, bytes, channel.avatar.mime));
			})
			.catch(() => {}); // тихо — остаётся буква-заглушка, не мешаем списку ошибкой
		return () => {
			cancelled = true;
		};
	}, [channel.avatar?.manifestDigest]);

	return <Avatar src={url} name={channel.name} size={size} />;
}
