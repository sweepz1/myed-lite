import { createHash } from 'crypto';
import type { Handle } from '@sveltejs/kit';

// Aspen keeps per-session state (active class, planner month, Struts form
// data) on its server. Two API requests hitting the same Aspen session at
// once can interleave and return empty or wrong-class data — that exact
// bug emptied All grades once. So API requests from one browser session
// run one at a time here. (Per-process only: separate Vercel instances
// can't see each other's queue, but this covers the normal single-tab /
// background-prefetch traffic that caused the bug.)
const queues = new Map<string, Promise<unknown>>();

function serialize<T>(key: string, run: () => Promise<T>): Promise<T> {
	const previous = queues.get(key) ?? Promise.resolve();
	const current = previous.then(run, run);
	queues.set(key, current);
	current.finally(() => {
		if (queues.get(key) === current) queues.delete(key);
	});
	return current;
}

export const handle: Handle = async ({ event, resolve }) => {
	const { pathname } = event.url;
	const isApi = pathname.startsWith('/api/');
	const isAuth = pathname.startsWith('/api/login') || pathname.startsWith('/api/logout');

	const run = async () => resolve(event);

	let response: Response;
	if (isApi && !isAuth) {
		const sessionCookie =
			event.cookies.get('myed_session') ?? event.cookies.get('myed_creds') ?? '';
		const key = createHash('sha256').update(sessionCookie).digest('hex');
		response = await serialize(key, run);
	} else {
		response = await run();
	}

	// Security headers. This app asks students for school credentials, so
	// the login page must not be framable by another site.
	response.headers.set('X-Frame-Options', 'DENY');
	response.headers.set('X-Content-Type-Options', 'nosniff');
	response.headers.set('Referrer-Policy', 'same-origin');
	response.headers.set(
		'Permissions-Policy',
		'camera=(), microphone=(), geolocation=()'
	);
	if (isApi) {
		// Personal grades/profile data must not sit in HTTP caches.
		response.headers.set('Cache-Control', 'no-store');
	}

	return response;
};
