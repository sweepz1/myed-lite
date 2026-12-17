/// <reference types="@sveltejs/kit" />
/// <reference no-default-lib="true"/>
/// <reference lib="esnext" />
/// <reference lib="webworker" />

import { build, files, version } from '$service-worker';

const sw = self as unknown as ServiceWorkerGlobalScope;

const CACHE = `cache-${version}`;
// Static assets only. Authenticated API responses are never cached here:
// they are per-student, and a URL-keyed cache would serve one student's
// grades to whoever opens the app next on a shared device. The app's own
// grades cache (cleared on sign out) handles instant render.
const ASSETS = [...build, ...files].filter((path) => !path.endsWith('og.png'));

// Install: cache static assets (one failure must not kill the whole SW)
sw.addEventListener('install', (event) => {
	event.waitUntil(
		caches
			.open(CACHE)
			.then((cache) =>
				Promise.allSettled(ASSETS.map((asset) => cache.add(asset)))
			)
			.then(() => sw.skipWaiting())
	);
});

// Activate: clean old caches (including the old API cache)
sw.addEventListener('activate', (event) => {
	event.waitUntil(
		caches
			.keys()
			.then((keys) => {
				const old = keys.filter((key) => key !== CACHE);
				// Keep the most recent old cache so pages opened before
				// this deploy can still load their hashed assets.
				return Promise.all(
					old.slice(0, -1).map((key) => caches.delete(key))
				);
			})
			.then(() => sw.clients.claim())
	);
});

sw.addEventListener('fetch', (event) => {
	if (event.request.method !== 'GET') return;

	const url = new URL(event.request.url);

	// API: always network. No caching of personal data.
	if (url.pathname.startsWith('/api/')) return;

	event.respondWith(
		(async () => {
			const cache = await caches.open(CACHE);

			// Static assets: cache-first (match by pathname so ?v=3
			// cache-busted icon URLs still hit the precache)
			if (ASSETS.includes(url.pathname)) {
				const cached = await cache.match(url.pathname);
				if (cached) return cached;
			}
			// A page opened before a deploy references the previous
			// build's hashed CSS/JS. Serve those from any older cache
			// instead of 404ing into an unstyled page.
			if (url.pathname.startsWith('/_app/')) {
				const stale = await caches.match(url.pathname);
				if (stale) return stale;
			}

			// Pages: network-first, and only the login shell is cached.
			// Authenticated page HTML (/dashboard, /class/*) is never stored.
			try {
				const response = await fetch(event.request);
				if (response.ok && response.type === 'basic' && url.pathname === '/') {
					await cache.put('/', response.clone());
				}
				return response;
			} catch {
				if (event.request.mode === 'navigate') {
					const rootCached = await cache.match('/');
					if (rootCached) return rootCached;
				}
				return new Response('Offline', { status: 503 });
			}
		})()
	);
});
