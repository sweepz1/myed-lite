import { json } from '@sveltejs/kit';
import { getClasses, getTranscript } from '$lib/server/myed';
import { getSession, relogin, persistSession } from '$lib/server/session';
import { getCached, setCache, sessionKey } from '$lib/server/cache';
import type { RequestHandler } from './$types';

// Fast summary for the Overview "All grades" section: one class-list request
// plus one transcript request (final grades for every course at once).
// Assignment-level detail is lazy-loaded per class from /api/grades/[oid]
// only when Evan un-minimizes that class — Aspen keeps the active class in
// its server session, so reading every class up front is ~25 slow requests.
function normalize(name: string): string {
	return name.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
}

async function fetchSummary(session: any) {
	// Sequential on purpose: parallel requests on the same Aspen session
	// race and the class list comes back empty.
	const classes = await getClasses(session);
	if (!classes.length) throw new Error('Empty class list');
	let transcript: Awaited<ReturnType<typeof getTranscript>> = [];
	try {
		transcript = await getTranscript(session);
	} catch {
		// Final grades are a bonus; the class list still counts.
	}

	return classes
		.filter((cls) => cls.oid)
		.map((cls) => {
			const target = normalize(cls.name);
			const match = transcript.find((entry) => {
				const course = normalize(entry.course);
				return (
					entry.finalGrade &&
					entry.finalGrade !== '--' &&
					(course === target ||
						course.includes(target) ||
						target.includes(course))
				);
			});
			return {
				oid: cls.oid,
				name: cls.name,
				teacher: cls.teacher,
				term: cls.term,
				grade: cls.grade,
				assignments: [],
				termMarks: [],
				finalGrade: match?.finalGrade ?? null,
				lastPostedGrade: null,
				loaded: false,
			};
		});
}

export const GET: RequestHandler = async ({ cookies }) => {
	let session: any = await getSession(cookies);
	if (!session) return json({ error: 'Not logged in' }, { status: 401 });

	let key = sessionKey('grades-summary', session.cookies);
	const cached = getCached(key);
	if (cached) return json(cached);

	session._formData = JSON.parse(cookies.get('myed_formdata') ?? '{}');

	try {
		const groups = await fetchSummary(session);
		persistSession(cookies, session);
		if (groups.length) setCache(key, groups, 300);
		return json(groups);
	} catch {
		const fresh: any = await relogin(cookies);
		if (!fresh) return json({ error: 'Session expired' }, { status: 401 });

		key = sessionKey('grades-summary', fresh.cookies);
		fresh._formData = {};
		try {
			const groups = await fetchSummary(fresh);
			persistSession(cookies, fresh);
			if (groups.length) setCache(key, groups, 300);
			return json(groups);
		} catch {
			return json({ error: 'Failed to load grades' }, { status: 500 });
		}
	}
};
