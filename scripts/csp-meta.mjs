import { createHash } from "node:crypto";

// Политика для собранного index.html. Хеш считается по телу каждого инлайн-
// скрипта, поэтому 'unsafe-inline' для скриптов не нужен. Стили остаются
// с 'unsafe-inline': Preact пишет style-атрибуты, их хеш не покрывает.
export function contentSecurityPolicy(scriptBodies) {
	const hashes = scriptBodies.map((body) => `'sha256-${createHash("sha256").update(body).digest("base64")}'`);
	const scriptSrc = ["'self'", "'wasm-unsafe-eval'", ...hashes].join(" ");
	return [
		"default-src 'self'",
		"base-uri 'self'",
		"object-src 'none'",
		"frame-ancestors 'none'",
		"form-action 'self'",
		`script-src ${scriptSrc}`,
		"style-src 'self' 'unsafe-inline'",
		"img-src 'self' data: blob: https:",
		"media-src 'self' blob: https: data:",
		"font-src 'self' data:",
		"connect-src 'self' https: http: wss: ws:",
		"worker-src 'self' blob:",
		"manifest-src 'self'",
	].join("; ");
}

function inlineScriptBodies(html) {
	const bodies = [];
	const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
	let match;
	while ((match = re.exec(html))) {
		const attrs = match[1] || "";
		if (/\ssrc\s*=/i.test(attrs)) continue;
		bodies.push(match[2]);
	}
	return bodies;
}

export function injectCspMeta(html) {
	// frame-ancestors в <meta> браузер игнорирует и пишет предупреждение в консоль.
	// Его держит заголовок Caddy (и X-Frame-Options: DENY, уже на живом сайте).
	const policy = contentSecurityPolicy(inlineScriptBodies(html))
		.replace(/; frame-ancestors 'none'/, "")
		.replaceAll('"', "&quot;");
	const meta = `<meta http-equiv="Content-Security-Policy" content="${policy}" />`;
	if (/http-equiv="Content-Security-Policy"/i.test(html)) {
		return html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/i, meta);
	}
	return html.replace(/<head[^>]*>/i, (open) => `${open}\n\t\t${meta}`);
}
