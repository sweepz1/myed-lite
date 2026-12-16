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

// One class's graded assignments + term marks, fetched only when Evan
// un-minimizes that class in All grades (3 MyEd requests instead of ~25
// for every class up front).
function lastPostedGrade(termMarks: TermMark[]): { term: string; value: string } | null {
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

async function fetchDetail(session: any, oid: string) {
	if (!session._formData || Object.keys(session._formData).length === 0) {
		await getClasses(session);
	}
	const { assignments, detail, detailOk } = await withSelectedClass(session, oid, async (s) => {
		const assignments = await getAssignments(s);
		let detail = { termMarks: [] as TermMark[], finalGrade: '' };
		let detailOk = true;
		try {
			detail = await getClassDetail(s);
		} catch {
			// Term marks are a bonus; assignments still count.
			detailOk = false;
		}
		return { assignments, detail, detailOk };
	});

	return {
		oid,
		assignments: assignments.filter((a) => {
			const pct = (a.pct ?? '').trim();
			const score = (a.score ?? '').trim();
			return (pct && pct !== '--') || (score && score !== '--');
		}),
		termMarks: detail.termMarks,
		finalGrade: detail.finalGrade || null,
		lastPostedGrade: lastPostedGrade(detail.termMarks),
		loaded: true,
		complete: detailOk,
	};
}

const OID_PATTERN = /^[A-Za-z0-9]{10,20}$/;

export const GET: RequestHandler = async ({ params, cookies }) => {
	if (!OID_PATTERN.test(params.oid)) {
		return json({ error: 'Invalid class ID' }, { status: 400 });
	}

	let session: any = await getSession(cookies);
	if (!session) return json({ error: 'Not logged in' }, { status: 401 });

	let key = sessionKey('grades-detail', session.cookies, cookies.get('myed_child') ?? '', params.oid);
	const cached = getCached(key);
	if (cached) return json(cached);

	session._formData = parseFormData(cookies);

	try {
		const detail = await fetchDetail(session, params.oid);
		persistSession(cookies, session);
		if (detail.complete) setCache(key, detail, 300);
		return json(detail);
	} catch {
		const fresh: any = await relogin(cookies);
		if (!fresh) return json({ error: 'Session expired' }, { status: 401 });

		key = sessionKey('grades-detail', fresh.cookies, cookies.get('myed_child') ?? '', params.oid);
		fresh._formData = {};
		try {
			const detail = await fetchDetail(fresh, params.oid);
			persistSession(cookies, fresh);
			if (detail.complete) setCache(key, detail, 300);
			return json(detail);
		} catch {
			return json({ error: 'Failed to load grades' }, { status: 500 });
		}
	}
};
