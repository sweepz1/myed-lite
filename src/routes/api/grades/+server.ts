import { json } from '@sveltejs/kit';
import { getClasses, getAssignments, withSelectedClass } from '$lib/server/myed';
import { getSession, relogin, persistSession } from '$lib/server/session';
import { getCached, setCache, sessionKey } from '$lib/server/cache';
import type { RequestHandler } from './$types';

// Every graded assignment across all classes, grouped by class, for the
// Overview "All grades" section. Classes are read one at a time because
// Aspen keeps the active class in the server-side session.
async function fetchAllGrades(session: any) {
	const classes = await getClasses(session);
	const groups = [];

	for (const cls of classes) {
		if (!cls.oid) continue;
		try {
			const assignments = await withSelectedClass(session, cls.oid, getAssignments);
			const graded = assignments.filter((a) => {
				const pct = (a.pct ?? '').trim();
				const score = (a.score ?? '').trim();
				return (pct && pct !== '--') || (score && score !== '--');
			});
			groups.push({
				oid: cls.oid,
				name: cls.name,
				teacher: cls.teacher,
				term: cls.term,
				grade: cls.grade,
				assignments: graded,
			});
		} catch {
			// One class failing shouldn't blank the whole section.
			groups.push({
				oid: cls.oid,
				name: cls.name,
				teacher: cls.teacher,
				term: cls.term,
				grade: cls.grade,
				assignments: [],
				error: true,
			});
		}
	}

	return groups;
}

export const GET: RequestHandler = async ({ cookies }) => {
	let session: any = await getSession(cookies);
	if (!session) return json({ error: 'Not logged in' }, { status: 401 });

	let key = sessionKey('grades', session.cookies);
	const cached = getCached(key);
	if (cached) return json(cached);

	session._formData = JSON.parse(cookies.get('myed_formdata') ?? '{}');

	try {
		const groups = await fetchAllGrades(session);
		persistSession(cookies, session);
		// Only cache when at least one class actually returned grades, so a
		// transient MyEd failure doesn't stick for the full TTL.
		if (groups.some((g) => g.assignments.length > 0)) setCache(key, groups, 60);
		return json(groups);
	} catch {
		const fresh: any = await relogin(cookies);
		if (!fresh) return json({ error: 'Session expired' }, { status: 401 });

		key = sessionKey('grades', fresh.cookies);
		fresh._formData = {};
		try {
			const groups = await fetchAllGrades(fresh);
			persistSession(cookies, fresh);
			if (groups.some((g) => g.assignments.length > 0)) setCache(key, groups, 60);
			return json(groups);
		} catch {
			return json({ error: 'Failed to load grades' }, { status: 500 });
		}
	}
};
