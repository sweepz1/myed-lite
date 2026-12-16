import type { Cookies } from '@sveltejs/kit';
import { dev } from '$app/environment';
import { login, selectFamilyChild, InvalidCredentialsError, type MyEdSession } from './myed';
import { decryptCreds } from './creds';

const COOKIE_OPTS = {
	path: '/',
	httpOnly: true,
	secure: !dev,
	sameSite: 'lax' as const,
};

/**
 * Get a valid session, auto-re-logging in if needed.
 * Returns null if no session and no saved creds.
 */
export async function getSession(cookies: Cookies): Promise<MyEdSession | null> {
	const sessionCookies = cookies.get('myed_session');
	if (sessionCookies) {
		return { cookies: sessionCookies, token: cookies.get('myed_token') };
	}

	// Try auto-re-login with saved creds
	return relogin(cookies);
}

/**
 * Re-login using saved encrypted credentials.
 */
// Single-flight: concurrent relogins invalidate each other (login starts
// by invalidating SSO), so parallel API calls share one login attempt.
const reloginInFlight = new Map<string, Promise<MyEdSession | null>>();

export async function relogin(cookies: Cookies): Promise<MyEdSession | null> {
	const encCreds = cookies.get('myed_creds');
	if (!encCreds) return null;

	let attempt = reloginInFlight.get(encCreds);
	if (!attempt) {
		attempt = (async () => {
			const creds = decryptCreds(encCreds);
			if (!creds) return null;
			try {
				return await login(creds.username, creds.password);
			} catch (err) {
				if (err instanceof InvalidCredentialsError) {
					// Saved password is dead: signal caller to drop it.
					throw err;
				}
				// MyEd unreachable etc. — no session this time, but the
				// saved creds may still be fine; keep them.
				return null;
			}
		})();
		reloginInFlight.set(encCreds, attempt);
		attempt.finally(() => {
			if (reloginInFlight.get(encCreds) === attempt) {
				reloginInFlight.delete(encCreds);
			}
		});
	}

	let session: MyEdSession | null;
	try {
		session = await attempt;
	} catch {
		// Saved password no longer works. Drop it instead of making a
		// fresh bad-password attempt on every API call (lockout risk).
		cookies.delete('myed_creds', { path: '/' });
		return null;
	}
	if (!session) return null;

	// A fresh Aspen session has no student context selected, so a
	// parent would silently get the default/mixed kid. Re-apply the
	// selected child before anyone reads data from this session.
	const childOid = cookies.get('myed_child');
	if (cookies.get('myed_role') === 'parent' && childOid) {
		try {
			await selectFamilyChild(session, childOid);
		} catch {
			// Selection is best-effort here; the family endpoint
			// surfaces hard failures when the user taps a kid tab.
		}
	}

	cookies.set('myed_session', session.cookies, {
		...COOKIE_OPTS,
		maxAge: 60 * 60,
	});

	return session;
}

/** Safe-parse the Struts form-data cookie; malformed = empty, not a 500. */
export function parseFormData(cookies: Cookies): Record<string, string> {
	try {
		const parsed = JSON.parse(cookies.get('myed_formdata') ?? '{}');
		return parsed && typeof parsed === 'object' ? parsed : {};
	} catch {
		return {};
	}
}

/**
 * Persist session cookies/token/formdata after API calls.
 */
export function persistSession(cookies: Cookies, session: MyEdSession & { _formData?: Record<string, string> }) {
	cookies.set('myed_session', session.cookies, {
		...COOKIE_OPTS,
		maxAge: 60 * 60,
	});
	if (session._formData) {
		cookies.set('myed_formdata', JSON.stringify(session._formData), {
			...COOKIE_OPTS,
			maxAge: 60 * 60,
		});
	}
	if (session.token) {
		cookies.set('myed_token', session.token, {
			...COOKIE_OPTS,
			maxAge: 60 * 60,
		});
	}
}
