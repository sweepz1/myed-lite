import { json } from '@sveltejs/kit';
import * as cheerio from 'cheerio';
import { getSession } from '$lib/server/session';
import type { RequestHandler } from './$types';

// Structure-only diagnostics for parent-mode parsing. Returns page
// shapes (form/select/link patterns), never names or grades, so a
// parent can screenshot it safely.
const CANDIDATES = [
	'/portalStudentList.do?navkey=family.student.list',
	'/studentList.do?navkey=family.list',
	'/portalFamilyStudentList.do?navkey=family.student.list',
	'/familyStudentList.do?navkey=family.student.list',
	'/home.do',
	'/portalClassList.do?navkey=academics.classes.list',
];
const BASE = 'https://myeducation.gov.bc.ca/aspen';

export const GET: RequestHandler = async ({ cookies }) => {
	const session: any = await getSession(cookies);
	if (!session) return json({ error: 'Not logged in' }, { status: 401 });
	const out: any[] = [];
	for (const path of CANDIDATES) {
		try {
			const r = await fetch(`${BASE}${path}`, {
				headers: { cookie: session.cookies },
				redirect: 'follow',
				signal: AbortSignal.timeout(8000),
			});
			const html = await r.text();
			const $ = cheerio.load(html);
			const redact = (v: string) =>
				v.replace(/oid=[A-Za-z0-9]+/g, 'oid=OID').slice(0, 120);
			out.push({
				path,
				status: r.status,
				finalUrl: redact(r.url),
				bytes: html.length,
				notLoggedOn: html.includes('Not Logged On'),
				checkboxes: $('input[name="selectedOids"]').length,
				forms: $('form').map((_, f) => redact($(f).attr('action') ?? '')).get().slice(0, 5),
				selects: $('select').map((_, s) => `${$(s).attr('name') ?? ''}#${$(s).attr('id') ?? ''}(${$(s).find('option').length})`).get().slice(0, 8),
				studentLinks: $('a[href*="oid="]').map((_, a) => redact($(a).attr('href') ?? '')).get()
					.filter((h: string) => /student|family/i.test(h)).slice(0, 5),
				navkeys: [...new Set((html.match(/navkey=[a-z.]+/g) ?? []))].slice(0, 25),
			});
		} catch (e) {
			out.push({ path, error: String(e).slice(0, 100) });
		}
	}
	return json({ role: cookies.get('myed_role') ?? null, pages: out });
};
