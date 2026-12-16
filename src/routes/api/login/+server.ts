import { json } from '@sveltejs/kit';
import { dev } from '$app/environment';
import { login, InvalidCredentialsError, detectRole, hasFamilyTab } from '$lib/server/myed';
import { encryptCreds } from '$lib/server/creds';
import type { RequestHandler } from './$types';

// In-memory rate limiter: only failed attempts count, so legitimate users who
// mistype aren't locked out. Successful logins clear the failure counter.
const attempts = new Map<string, { count: number; resetAt: number }>();
const MAX_ATTEMPTS = 5;
const WINDOW_MS = 15 * 60 * 1000;

function isBlocked(ip: string): boolean {
	const entry = attempts.get(ip);
	return !!entry && Date.now() < entry.resetAt && entry.count >= MAX_ATTEMPTS;
}

function recordFailure(ip: string) {
	const now = Date.now();
	const entry = attempts.get(ip);
	if (!entry || now > entry.resetAt) {
		attempts.set(ip, { count: 1, resetAt: now + WINDOW_MS });
	} else {
		entry.count++;
	}
}

function clearFailures(ip: string) {
	attempts.delete(ip);
}

const COOKIE_OPTS = {
	path: '/',
	httpOnly: true,
	secure: !dev,
	sameSite: 'lax' as const,
};

export const POST: RequestHandler = async ({ request, cookies, getClientAddress }) => {
	const ip = getClientAddress();
	if (isBlocked(ip)) {
		return json(
			{ error: 'Too many failed attempts. Try again in 15 minutes.' },
			{ status: 429 }
		);
	}

	let username: unknown, password: unknown, remember: unknown;
	try {
		({ username, password, remember } = await request.json());
	} catch {
		return json({ error: 'Invalid request' }, { status: 400 });
	}

	if (!username || !password || typeof username !== 'string' || typeof password !== 'string') {
		return json({ error: 'Invalid request' }, { status: 400 });
	}

	let session;
	try {
		session = await login(username.trim(), password);
	} catch (err) {
		if (err instanceof InvalidCredentialsError) {
			recordFailure(ip);
			return json({ error: 'Invalid login ID or password.' }, { status: 401 });
		}
		// MyEd hiccup, not a wrong password: don't count it as a failed
		// attempt and don't tell the user their password is wrong.
		console.error('MyEd login failed:', err);
		return json(
			{ error: 'MyEducation BC is not responding properly right now. Wait a few seconds and try again.' },
			{ status: 502 }
		);
	}

	clearFailures(ip);

	// A previous account's Struts form data / token must not leak into
	// this login's first class selection.
	cookies.delete('myed_formdata', { path: '/' });
	cookies.delete('myed_token', { path: '/' });

	cookies.set('myed_session', session.cookies, {
		...COOKIE_OPTS,
		maxAge: 60 * 60,
	});
	// Parent login IDs aren't student numbers; remember the role so the
	// dashboard can show the parent interface with a child switcher.
	cookies.delete('myed_child', { path: '/' });
	// ID shape is a hint; a Family tab on the home page is proof.
	const role =
		detectRole(username) === 'parent' || (await hasFamilyTab(session))
			? 'parent'
			: 'student';
		cookies.set('myed_role', role, {
		...COOKIE_OPTS,
		maxAge: 60 * 60 * 24 * 7,
	});

	if (remember) {
		const encryptedCreds = encryptCreds(username.trim(), password);
		if (encryptedCreds) {
			cookies.set('myed_creds', encryptedCreds, {
				...COOKIE_OPTS,
				maxAge: 60 * 60 * 24 * 7, // 7 days (reduced from 30)
			});
		} else {
			cookies.delete('myed_creds', { path: '/' });
		}
	} else {
		cookies.delete('myed_creds', { path: '/' });
	}

	return json({ ok: true, role });
};
