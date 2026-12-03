// Адрес ссылки из пользовательского текста (посты, сообщения, справка, вставка в редактор).
// Только абсолютные http(s) с хостом и mailto:. Относительные адреса (в том числе «//host» и
// варианты с «\», которые браузер читает как «//host» — уводили окно WebView на чужой сайт),
// javascript:, data:, file: и прочие схемы — null. Внутренние ссылки приложения в разметке
// пользователя не нужны (справка ссылается только на https/mailto) — их здесь и нет.
export function safeHref(url) {
    if (typeof url !== 'string') return null;
    url = url.replace(/[\x00-\x1F\x7F]/g, '').trim();
    if (!url) return null;
    const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(url);
    if (!match) return null;
    const protocol = match[1].toLowerCase() + ':';
    if (protocol === 'mailto:') return url.length > 'mailto:'.length ? url : null;
    if (protocol !== 'https:' && protocol !== 'http:') return null;
    // «https:evil.com», «https:/evil», «https:\\evil» — без «//» сразу после схемы не берём.
    if (!/^[a-zA-Z]+:\/\/[^/\\]/.test(url)) return null;
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        return null;
    }
    if (!parsed.hostname) return null;
    return url;
}

// Ссылка, которую можно открыть снаружи приложения (системный браузер, window.open):
// то же правило — абсолютные http(s) и mailto:.
export function safeExternalUrl(url) {
    return safeHref(url);
}
