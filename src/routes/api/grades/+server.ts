import { json } from '@sveltejs/kit';
import {
	getClasses,
	getAssignments,
	getClassDetail,
	withSelectedClass,
	type TermMark,
} from '$lib/server/myed';
import { getSession, relogin, persistSession, parseFormData } from '$lib/server/session';
import { getCached, setCache, sessionKey } from '$lib/server/cache';
import type { RequestHandler } from './$types';

// All grades, the straightforward way: read every class from MyEd in one
// request, one class at a time (Aspen keeps the active class in its
// server session, so classes must be read sequentially). Slower than the
// lazy shortcut, but simple and predictable — Evan asked to go back to
// this after the shortcut proved buggy.
function lastPostedGrade(
	termMarks: TermMark[]
): { term: string; value: string } | null {
	const row = termMarks.find(
		(m) => m.category.trim().toLowerCase() === 'last posted grade'
	);
	if (!row) return null;
	const entries = Object.entries(row.terms).filter(
		([, v]) => v && v.trim() && v.trim() !== '--'
	);
	if (!entries.length) return null;
	const [term, value] = entries[entries.length - 1];
	return { term, value: value.trim() };
}

async function fetchAllGrades(session: any, signal?: AbortSignal) {
	const classes = await getClasses(session);
	if (!classes.length) throw new Error('Empty class list');

	const groups = [];
	let complete = true;
	for (const cls of classes.filter((c) => c.oid)) {
		// User tapped another tab: stop so that tab isn't stuck behind us.
		if (signal?.aborted) throw new Error('Aborted');
		try {
			const { assignments, detail, detailOk } = await withSelectedClass(
				session,
				cls.oid,
				async (s) => {
					const assignments = await getAssignments(s);
					let detail = { termMarks: [] as TermMark[], finalGrade: '' };
					let detailOk = true;
					try {
						detail = await getClassDetail(s);
					} catch {
						detailOk = false;
					}
					return { assignments, detail, detailOk };
				}
			);
			if (!detailOk) complete = false;
			groups.push({
				oid: cls.oid,
				name: cls.name,
				teacher: cls.teacher,
				room: cls.room,
				term: cls.term,
				grade: cls.grade,
				assignments: assignments.filter((a) => {
					const pct = (a.pct ?? '').trim();
					const score = (a.score ?? '').trim();
					return (pct && pct !== '--') || (score && score !== '--');
				}),
				termMarks: detail.termMarks,
				finalGrade: detail.finalGrade || null,
				lastPostedGrade: lastPostedGrade(detail.termMarks),
				loaded: true,
			});
		} catch {
			// One class failing must not blank the rest.
			complete = false;
			groups.push({
				oid: cls.oid,
				name: cls.name,
				teacher: cls.teacher,
				room: cls.room,
				term: cls.term,
				grade: cls.grade,
				assignments: [],
				termMarks: [],
				finalGrade: null,
				lastPostedGrade: null,
				loaded: true,
				error: true,
			});
		}
	}
	return { groups, complete };
}

// The pull already fetched every class's assignments + detail; seed
// the class-page caches so opening a class doesn't re-select it 3x.
function seedClassCaches(session: any, child: string, groups: any[]) {
	for (const g of groups) {
		if (g.error) continue;
		setCache(
			sessionKey('detail', session.cookies, child, g.oid),
			{ termMarks: g.termMarks, finalGrade: g.finalGrade ?? '' },
			300
		);
	}
}

export const GET: RequestHandler = async ({ cookies, request }) => {
	let session: any = await getSession(cookies);
	if (!session) return json({ error: 'Not logged in' }, { status: 401 });

	let key = sessionKey('grades-all', session.cookies, cookies.get('myed_child') ?? '');
	const cached = getCached(key);
	if (cached) return json(cached);

	session._formData = parseFormData(cookies);

	try {
		const { groups, complete } = await fetchAllGrades(session, request.signal);
		persistSession(cookies, session);
		// Only cache a complete result; partial data must not stick.
		if (groups.length) setCache(key, groups, complete ? 300 : 30);
		seedClassCaches(session, cookies.get('myed_child') ?? '', groups);
		return json(groups);
	} catch (e) {
		if (request.signal.aborted) return json({ error: 'Aborted' }, { status: 499 });
		const fresh: any = await relogin(cookies);
		if (!fresh) return json({ error: 'Session expired' }, { status: 401 });

		key = sessionKey('grades-all', fresh.cookies, cookies.get('myed_child') ?? '');
		fresh._formData = {};
		try {
			const { groups, complete } = await fetchAllGrades(fresh, request.signal);
			persistSession(cookies, fresh);
			if (groups.length) setCache(key, groups, complete ? 300 : 30);
			seedClassCaches(fresh, cookies.get('myed_child') ?? '', groups);
			return json(groups);
		} catch {
			return json({ error: 'Failed to load grades' }, { status: 500 });
		}
	}
};
