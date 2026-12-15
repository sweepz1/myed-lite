import { json } from '@sveltejs/kit';
import {
	getClasses,
	getAssignments,
	getClassDetail,
	withSelectedClass,
	type TermMark,
} from '$lib/server/myed';
import { getSession, relogin, persistSession } from '$lib/server/session';
import { getCached, setCache, sessionKey } from '$lib/server/cache';
import type { RequestHandler } from './$types';

// MyEd shows a "Last posted grade" row in some classes' term marks. Pull the
// most recent term's value out so Overview can badge it without digging.
function lastPostedGrade(termMarks: TermMark[]): { term: string; value: string } | null {
	const row = termMarks.find(
		(m) => m.category.trim().toLowerCase() === 'last posted grade'
	);
	if (!row) return null;
	const entries = Object.entries(row.terms).filter(([, v]) => v && v.trim() && v.trim() !== '--');
	if (!entries.length) return null;
	const [term, value] = entries[entries.length - 1];
	return { term, value: value.trim() };
}

// Every graded assignment across all classes, grouped by class, for the
// Overview "All grades" section — plus each class's term marks, final grade,
// and last posted grade where MyEd has them. Classes are read one at a time
// because Aspen keeps the active class in the server-side session.
async function fetchAllGrades(session: any) {
	const classes = await getClasses(session);
	const groups = [];

	for (const cls of classes) {
		if (!cls.oid) continue;
		try {
			const { assignments, detail } = await withSelectedClass(
				session,
				cls.oid,
				async (s) => {
					const assignments = await getAssignments(s);
					let detail = { termMarks: [] as TermMark[], finalGrade: '' };
					try {
						detail = await getClassDetail(s);
					} catch {
						// Term marks are a bonus; assignments still count.
					}
					return { assignments, detail };
				}
			);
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
				termMarks: detail.termMarks,
				finalGrade: detail.finalGrade || null,
				lastPostedGrade: lastPostedGrade(detail.termMarks),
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
				termMarks: [],
				finalGrade: null,
				lastPostedGrade: null,
				error: true,
			});
		}
	}

	return groups;
}

function hasAnyGrade(groups: Awaited<ReturnType<typeof fetchAllGrades>>) {
	return groups.some(
		(g) => g.assignments.length > 0 || g.lastPostedGrade || g.finalGrade
	);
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
		if (hasAnyGrade(groups)) setCache(key, groups, 60);
		return json(groups);
	} catch {
		const fresh: any = await relogin(cookies);
		if (!fresh) return json({ error: 'Session expired' }, { status: 401 });

		key = sessionKey('grades', fresh.cookies);
		fresh._formData = {};
		try {
			const groups = await fetchAllGrades(fresh);
			persistSession(cookies, fresh);
			if (hasAnyGrade(groups)) setCache(key, groups, 60);
			return json(groups);
		} catch {
			return json({ error: 'Failed to load grades' }, { status: 500 });
		}
	}
};
