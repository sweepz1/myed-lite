import { createHash } from 'crypto';

const cache = new Map<string, { data: unknown; expires: number }>();

/**
 * Cache key from the stable part of the session. The full cookie string
 * mutates whenever Aspen sets a cookie (e.g. selectClass), which used to
 * change the key after every grades load so the cache never hit.
 */
export function sessionKey(prefix: string, sessionCookies: string, ...parts: string[]): string {
	const jsession = sessionCookies.match(/JSESSIONID=([^;]+)/)?.[1];
	const hash = createHash('sha256')
		.update(jsession ?? sessionCookies)
		.digest('hex')
		.slice(0, 16);
	return [prefix, hash, ...parts].join(':');
}

export function getCached<T>(key: string): T | null {
	const entry = cache.get(key);
	if (!entry) return null;
	if (Date.now() > entry.expires) {
		cache.delete(key);
		return null;
	}
	return entry.data as T;
}

export function setCache(key: string, data: unknown, ttlSeconds: number) {
	// Never cache empty results: an expired Aspen session parses as
	// empty data, and caching it blanks the UI for the whole TTL.
	if (Array.isArray(data) && data.length === 0) return;
	if (
		data &&
		typeof data === 'object' &&
		!Array.isArray(data) &&
		Object.keys(data).length === 0
	) {
		return;
	}
	// Bound growth on long-lived instances.
	if (cache.size > 500) {
		const now = Date.now();
		for (const [k, v] of cache) if (v.expires < now) cache.delete(k);
		if (cache.size > 500) cache.clear();
	}
	cache.set(key, { data, expires: Date.now() + ttlSeconds * 1000 });
}
