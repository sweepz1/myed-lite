import { createHash } from 'crypto';
import type { Handle } from '@sveltejs/kit';
import { getCached, sessionKey } from '$lib/server/cache';

// Aspen keeps per-session state (active class, planner month, Struts form
// data) on its server. Two API requests hitting the same Aspen session at
// once can interleave and return empty or wrong-class data — that exact
// bug emptied All grades once. So API requests from one browser session
// run one at a time here. (Per-process only: separate Vercel instances
// can't see each other's queue.)
//
// Two rules keep the queue from feeling like a hang:
// - Priority: the slow all-grades pull goes last. Classes, tabs and
//   class pages jump ahead of a queued grades request, so tapping
//   around never waits behind ~25 MyEd requests.
// - Cancellation: a queued request whose client already disconnected
//   (refresh, tab closed) is dropped instead of doing the full work
//   nobody is waiting for. Refreshing used to stack full grades pulls.
interface Job {
	priority: number;
	signal: AbortSignal;
	run: () => Promise<Response>;
	resolve: (r: Response) => void;
	reject: (e: unknown) => void;
}

const queues = new Map<string, { running: boolean; jobs: Job[] }>();

function enqueue(key: string, job: Job): Promise<Response> {
	let q = queues.get(key);
	if (!q) {
		q = { running: false, jobs: [] };
		queues.set(key, q);
	}
	const promise = new Promise<Response>((resolve, reject) => {
		job.resolve = resolve;
		job.reject = reject;
	});
	q.jobs.push(job);
	// Stable priority order: lower number first, FIFO within a priority.
	q.jobs.sort((a, b) => a.priority - b.priority);
	void pump(key, q);
	return promise;
}

async function pump(key: string, q: { running: boolean; jobs: Job[] }) {
	if (q.running) return;
	q.running = true;
	while (q.jobs.length) {
		const job = q.jobs.shift()!;
		if (job.signal.aborted) {
			job.reject(new Error('Client disconnected'));
			continue;
		}
		try {
			job.resolve(await job.run());
		} catch (e) {
			job.reject(e);
		}
	}
	q.running = false;
	queues.delete(key);
}

export const handle: Handle = async ({ event, resolve }) => {
	const { pathname } = event.url;
	const isApi = pathname.startsWith('/api/');
	const isAuth = pathname.startsWith('/api/login') || pathname.startsWith('/api/logout');

	let response: Response;
	// Cache hits skip the serial queue entirely: a cached tab used to
	// wait behind a running 25-request grades pull for no reason.
	const CACHEABLE: Record<string, string> = {
		'/api/attendance': 'attendance',
		'/api/calendar': 'calendar',
		'/api/classes': 'classes',
		'/api/graduation': 'graduation',
		'/api/groups': 'groups',
		'/api/locker': 'locker',
		'/api/reports': 'reports',
		'/api/student': 'student',
		'/api/transcript': 'transcript',
		'/api/grades': 'grades-all',
	};
	const cacheName =
		event.request.method === 'GET' && !event.url.searchParams.get('oid') && !event.url.searchParams.get('direction')
			? CACHEABLE[pathname]
			: undefined;
	const sessionForCache = event.cookies.get('myed_session') ?? '';
	const cached = cacheName && sessionForCache
		? getCached(sessionKey(cacheName, sessionForCache, event.cookies.get('myed_child') ?? ''))
		: null;
	if (cached) {
		response = new Response(JSON.stringify(cached), {
			headers: { 'content-type': 'application/json' },
		});
	} else if (isApi && !isAuth) {
		const sessionCookie =
			event.cookies.get('myed_session') ?? event.cookies.get('myed_creds') ?? '';
		// Key on the stable session id: the full cookie string mutates
		// when Aspen sets cookies, which used to fork the queue mid-flight.
		const stable =
			sessionCookie.match(/JSESSIONID=([^;]+)/)?.[1] ?? sessionCookie;
		const key = createHash('sha256').update(stable).digest('hex');
		const priority = pathname === '/api/grades' || pathname === '/api/family' ? 10 : 0;
		try {
			response = await enqueue(key, {
				priority,
				signal: event.request.signal,
				run: async () => resolve(event),
				resolve: () => {},
				reject: () => {},
			});
		} catch (err) {
			if (event.request.signal.aborted) {
				// Client disconnected while queued; nothing is listening.
				return new Response(null, { status: 499 });
			}
			console.error('API route error', pathname, err);
			response = new Response(JSON.stringify({ error: 'Server error' }), {
				status: 500,
				headers: { 'content-type': 'application/json' },
			});
		}
	} else {
		response = await resolve(event);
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
