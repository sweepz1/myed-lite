import { json } from '@sveltejs/kit';
import { dev } from '$app/environment';
import { getFamilyChildren, selectFamilyChild } from '$lib/server/myed';
import { getSession, relogin, persistSession } from '$lib/server/session';
import type { RequestHandler } from './$types';

// Parent mode: who is logged in, and which children can they view?
export const GET: RequestHandler = async ({ cookies }) => {
	const role = cookies.get('myed_role') === 'parent' ? 'parent' : 'student';
	if (role !== 'parent') return json({ role, children: [] });

	let session: any = await getSession(cookies);
	if (!session) return json({ error: 'Not logged in' }, { status: 401 });
	try {
		const children = await getFamilyChildren(session);
		persistSession(cookies, session);
		return json({
			role,
			children,
			selectedOid: cookies.get('myed_child') ?? children[0]?.oid ?? null,
		});
	} catch {
		const fresh: any = await relogin(cookies);
		if (!fresh) return json({ error: 'Session expired' }, { status: 401 });
		try {
			const children = await getFamilyChildren(fresh);
			persistSession(cookies, fresh);
			return json({
				role,
				children,
				selectedOid: cookies.get('myed_child') ?? children[0]?.oid ?? null,
			});
		} catch {
			return json({ role, children: [], selectedOid: null });
		}
	}
};

export const POST: RequestHandler = async ({ cookies, request }) => {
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
		await selectFamilyChild(session, oid);
		persistSession(cookies, session);
	} catch {
		const fresh: any = await relogin(cookies);
		if (!fresh) return json({ error: 'Session expired' }, { status: 401 });
		await selectFamilyChild(fresh, oid);
		persistSession(cookies, fresh);
	}
	cookies.set('myed_child', oid, {
		path: '/',
		httpOnly: true,
		secure: !dev,
		sameSite: 'lax',
		maxAge: 60 * 60 * 24 * 7,
	});
	return json({ ok: true });
};
