import { json } from '@sveltejs/kit';
import { dev } from '$app/environment';
import { getFamilyChildren, selectFamilyChild } from '$lib/server/myed';
import { getSession, relogin, persistSession } from '$lib/server/session';
import { getCached, setCache, sessionKey } from '$lib/server/cache';
import type { RequestHandler } from './$types';

const CHILD_COOKIE = {
	path: '/',
	httpOnly: true,
	secure: !dev,
	sameSite: 'lax' as const,
	maxAge: 60 * 60 * 24 * 7,
};

// Parent mode: who is logged in, and which children can they view?
export const GET: RequestHandler = async ({ cookies }) => {
	const role = cookies.get('myed_role') === 'parent' ? 'parent' : 'student';
	if (role !== 'parent') return json({ role, children: [] });

	let session: any = await getSession(cookies);
	if (!session) return json({ error: 'Not logged in' }, { status: 401 });

	const load = async (sess: any) => {
		// Children never change; discovery is several MyEd fetches.
		const key = sessionKey('family-children', sess.cookies);
		let children: any = getCached(key);
		if (!children) {
			children = await getFamilyChildren(sess);
			if (children.length) setCache(key, children, 3600);
		}
		// A stale child cookie from another account must not stick.
		let selectedOid = cookies.get('myed_child') ?? null;
		if (!children.some((c: any) => c.oid === selectedOid)) {
			selectedOid = children[0]?.oid ?? null;
			// First load: actually select that child in Aspen, or the
			// dashboard reads the un-selected (mixed kids) context.
			if (selectedOid) {
				try {
					await selectFamilyChild(sess, selectedOid);
					cookies.set('myed_child', selectedOid, CHILD_COOKIE);
				} catch {
					// Kid tabs still render; tapping one retries loudly.
				}
			}
		}
		persistSession(cookies, sess);
		return { role, children, selectedOid };
	};

	try {
		return json(await load(session));
	} catch {
		const fresh: any = await relogin(cookies);
		if (!fresh) return json({ error: 'Session expired' }, { status: 401 });
		try {
			return json(await load(fresh));
		} catch {
			return json({ role, children: [], selectedOid: null });
		}
	}
};

export const POST: RequestHandler = async ({ cookies, request }) => {
	if (cookies.get('myed_role') !== 'parent') {
		return json({ error: 'Not a parent account' }, { status: 403 });
	}
	let session: any = await getSession(cookies);
	if (!session) return json({ error: 'Not logged in' }, { status: 401 });
	let oid: unknown;
	try {
		({ oid } = await request.json());
	} catch {
		return json({ error: 'Invalid request' }, { status: 400 });
	}
	if (typeof oid !== 'string' || !/^[A-Za-z0-9]{10,30}$/.test(oid)) {
		return json({ error: 'Invalid student ID' }, { status: 400 });
	}
	try {
		// Only allow switching to a child on this parent's account.
		const children = await getFamilyChildren(session);
		if (children.length && !children.some((c: any) => c.oid === oid)) {
			return json({ error: 'That student is not on this account' }, { status: 403 });
		}
		await selectFamilyChild(session, oid);
		persistSession(cookies, session);
	} catch (err) {
		const fresh: any = await relogin(cookies);
		if (!fresh) return json({ error: 'Session expired' }, { status: 401 });
		try {
			await selectFamilyChild(fresh, oid);
			persistSession(cookies, fresh);
		} catch {
			return json(
				{ error: 'Could not switch student in MyEducation BC' },
				{ status: 502 }
			);
		}
	}
	cookies.set('myed_child', oid, CHILD_COOKIE);
	return json({ ok: true });
};
