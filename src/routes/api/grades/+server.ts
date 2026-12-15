import { json } from '@sveltejs/kit';
import { getClasses, getTranscript } from '$lib/server/myed';
import { getSession, relogin, persistSession, parseFormData } from '$lib/server/session';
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
	let transcriptOk = true;
	try {
		transcript = await getTranscript(session);
	} catch {
		// Final grades are a bonus; the class list still counts.
		transcriptOk = false;
	}

	const groups = classes
		.filter((cls) => cls.oid)
		.map((cls) => {
			const target = normalize(cls.name);
			const usable = transcript.filter(
				(entry) => entry.finalGrade && entry.finalGrade !== '--'
			);
			// Exact course-name match first so e.g. MATHEMATICS 8 doesn't
			// steal the final grade of MATHEMATICS 8 HONOURS.
			const match =
				usable.find((entry) => normalize(entry.course) === target) ??
				(target
					? usable.find((entry) => {
							const course = normalize(entry.course);
							return (
								course.length > 0 &&
								(course.includes(target) || target.includes(course))
							);
						})
					: undefined);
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
	return { groups, complete: transcriptOk };
}

export const GET: RequestHandler = async ({ cookies }) => {
	let session: any = await getSession(cookies);
	if (!session) return json({ error: 'Not logged in' }, { status: 401 });

	let key = sessionKey('grades-summary', session.cookies);
	const cached = getCached(key);
	if (cached) return json(cached);

	session._formData = parseFormData(cookies);

	try {
		const { groups, complete } = await fetchSummary(session);
		persistSession(cookies, session);
		if (groups.length && complete) setCache(key, groups, 300);
		return json(groups);
	} catch {
		const fresh: any = await relogin(cookies);
		if (!fresh) return json({ error: 'Session expired' }, { status: 401 });

		key = sessionKey('grades-summary', fresh.cookies);
		fresh._formData = {};
		try {
			const { groups, complete } = await fetchSummary(fresh);
			persistSession(cookies, fresh);
			if (groups.length && complete) setCache(key, groups, 300);
			return json(groups);
		} catch {
			return json({ error: 'Failed to load grades' }, { status: 500 });
		}
	}
};
