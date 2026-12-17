import * as cheerio from 'cheerio';

const BASE_URL = 'https://myeducation.gov.bc.ca/aspen';

/** Resolve an Aspen-relative path; actions often already include /aspen. */
function aspenUrl(path: string): string {
	if (path.startsWith('http')) return path;
	const clean = path.replace(/^\//, '').replace(/^aspen\//, '');
	return `${BASE_URL}/${clean}`;
}

export interface MyEdSession {
	cookies: string;
	token?: string;
}

export interface ClassInfo {
	oid: string;
	name: string;
	term: string;
	teacher: string;
	room: string;
	grade: string | null;
}

export interface Assignment {
	name: string;
	due: string;
	pct: string;
	score: string;
	feedback: string;
}

function extractCookies(response: Response, existing: string): string {
	const setCookies = response.headers.getSetCookie?.() ?? [];
	const cookieMap = new Map<string, string>();

	// Parse existing cookies
	for (const pair of existing.split(';')) {
		const trimmed = pair.trim();
		if (trimmed.includes('=')) {
			const [name, ...rest] = trimmed.split('=');
			cookieMap.set(name.trim(), rest.join('='));
		}
	}

	// Parse new set-cookie headers
	for (const sc of setCookies) {
		const parts = sc.split(';')[0];
		if (parts.includes('=')) {
			const [name, ...rest] = parts.split('=');
			cookieMap.set(name.trim(), rest.join('='));
		}
	}

	return Array.from(cookieMap.entries())
		.map(([k, v]) => `${k}=${v}`)
		.join('; ');
}

function extractFormData(html: string, formName: string): Record<string, string> {
	const $ = cheerio.load(html);
	const data: Record<string, string> = {};
	const form = $(`form[name="${formName}"]`);
	form.find('input[type="hidden"]').each((_, el) => {
		const name = $(el).attr('name');
		const value = $(el).attr('value') ?? '';
		if (name) data[name] = value;
	});
	return data;
}

function extractToken(html: string): string | undefined {
	const $ = cheerio.load(html);
	return $('input[name="org.apache.struts.taglib.html.TOKEN"]').attr('value');
}

const REST_URL = 'https://myeducation.gov.bc.ca/app/rest';
const UA =
	'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/** Every Aspen fetch gets a timeout so a hung request can't hold the
 *  class-selection lock (and every queued read) indefinitely. */
function aspFetch(url: string, init: RequestInit = {}): Promise<Response> {
	return fetch(url, { ...init, signal: AbortSignal.timeout(8_000) });
}

/** An expired Aspen session returns the login page with HTTP 200, which
 *  parsers read as "empty data". Throw instead so routes relogin. */
function assertLoggedIn(html: string, status: number) {
	if (status !== 200 || html.includes('Not Logged On')) {
		throw new Error('Aspen session expired');
	}
}

function isMyEdUrl(url: string): boolean {
	try {
		const u = new URL(url);
		return u.protocol === 'https:' && u.hostname === 'myeducation.gov.bc.ca';
	} catch {
		return false;
	}
}

/**
 * Fetch a URL and follow same-origin redirects manually so we can capture
 * every Set-Cookie along the chain.
 */
async function resolveRedirectChain(
	startUrl: string,
	cookies: string,
	maxRedirects = 10
): Promise<{ cookies: string; status: number; body: string }> {
	let url = startUrl;
	let out = cookies;
	let r = await aspFetch(url, { headers: { cookie: out }, redirect: 'manual' });
	out = extractCookies(r, out);

	let redirects = 0;
	while (
		(r.status === 301 || r.status === 302 || r.status === 303 || r.status === 307 || r.status === 308) &&
		redirects < maxRedirects
	) {
		const location = r.headers.get('location');
		if (!location) break;
		const next = new URL(location, url).toString();
		// Only follow redirects to the expected domain
		if (!isMyEdUrl(next)) break;
		url = next;
		r = await aspFetch(url, { headers: { cookie: out }, redirect: 'manual' });
		out = extractCookies(r, out);
		redirects++;
	}

	const body = await r.text().catch(() => '');
	return { cookies: out, status: r.status, body };
}

/** Quick check that the cookies actually hold a logged-in Aspen session. */
async function isLoggedIn(cookies: string): Promise<boolean> {
	try {
		const r = await aspFetch(`${BASE_URL}/home.do`, {
			headers: { cookie: cookies },
			redirect: 'follow',
		});
		const html = await r.text();
		return r.status === 200 && !html.toLowerCase().includes('not logged on');
	} catch {
		return false;
	}
}

/** Login failed because MyEd rejected the credentials themselves. */
export class InvalidCredentialsError extends Error {}
/** Login failed because MyEd hiccuped (5xx, timeout, SSO exchange) —
 *  the password may be perfectly fine; retrying is safe. */
export class MyEdUpstreamError extends Error {}

export async function login(
	username: string,
	password: string
): Promise<MyEdSession> {
	try {
		return await loginOnce(username, password);
	} catch (err) {
		// One retry for upstream hiccups only. A rejected password is
		// never retried (lockout risk).
		if (err instanceof MyEdUpstreamError) {
			return loginOnce(username, password);
		}
		throw err;
	}
}

async function loginOnce(
	username: string,
	password: string
): Promise<MyEdSession> {
	// Step 1: Invalidate existing SSO
	const r1 = await aspFetch(`${BASE_URL}/rest/vithar/ssoVerify/invalidate`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ withCredentials: true }),
		redirect: 'manual',
	});
	let cookies = extractCookies(r1, '');

	// Step 2: Auth via REST API -> authToken + aspenSessionId
	const r2 = await aspFetch(`${REST_URL}/auth`, {
		method: 'POST',
		headers: {
			'content-type': 'application/x-www-form-urlencoded',
			accept: 'application/json',
			deploymentId: 'aspen',
			origin: 'https://myeducation.gov.bc.ca',
			referer: 'https://myeducation.gov.bc.ca/aspen-login/?deploymentId=aspen',
			'user-agent': UA,
			cookie: cookies,
		},
		body: `username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}`,
		redirect: 'manual',
	});
	cookies = extractCookies(r2, cookies);

	if (r2.status === 401 || r2.status === 403) {
		throw new InvalidCredentialsError('MyEd rejected the login');
	}
	if (r2.status !== 200) {
		throw new MyEdUpstreamError(`MyEd auth returned ${r2.status}`);
	}

	const authData = (await r2.json().catch(() => null)) as Record<string, unknown> | null;
	if (!authData) {
		throw new MyEdUpstreamError('MyEd auth returned no data');
	}
	const token = (authData.authToken ?? authData.token) as string | undefined;
	const sessionId = (authData.aspenSessionId ?? authData.sessionId) as string | undefined;

	// Step 3: Exchange the auth token for an Aspen session. MyEd changed this
	// flow — the old GET with an authToken query param no longer works. Try the
	// current exchange patterns in order and verify each before accepting it.
	const attempts: Array<() => Promise<string | null>> = [];

	// Current desktop-portal flow: GET, auth state held server-side in the
	// JSESSIONID that /app/rest/auth set.
	attempts.push(async () => {
		const res = await resolveRedirectChain(
			`${REST_URL}/aspen/sso?deploymentId=aspen`,
			cookies
		);
		return res.cookies;
	});

	// Current Aspen Go flow: POST authToken + deploymentId + aspenSessionId.
	if (token) {
		attempts.push(async () => {
			const body = new URLSearchParams({ authToken: token, deploymentId: 'aspen' });
			if (sessionId) body.set('aspenSessionId', sessionId);
			const r = await aspFetch(`${REST_URL}/aspen/sso`, {
				method: 'POST',
				headers: {
					'content-type': 'application/x-www-form-urlencoded',
					accept: 'application/json',
					origin: 'https://myeducation.gov.bc.ca',
					referer: 'https://myeducation.gov.bc.ca/aspen-go/landing',
					'user-agent': UA,
					cookie: cookies,
				},
				body: body.toString(),
				redirect: 'manual',
			});
			let c = extractCookies(r, cookies);
			// Browsers turn a 301/302/303 into a GET after the POST
			if (r.status === 301 || r.status === 302 || r.status === 303) {
				const loc = r.headers.get('location');
				if (loc) {
					const next = new URL(loc, `${REST_URL}/aspen/sso`).toString();
					if (isMyEdUrl(next)) {
						const res = await resolveRedirectChain(next, c);
						c = res.cookies;
					}
				}
			}
			return c;
		});
	}

	// Legacy flow: GET with authToken query param (pre-change behavior).
	if (token) {
		attempts.push(async () => {
			const res = await resolveRedirectChain(
				`${REST_URL}/aspen/sso?authToken=${encodeURIComponent(token)}&deploymentId=aspen`,
				cookies
			);
			return res.cookies;
		});
	}

	for (const attempt of attempts) {
		try {
			const candidate = await attempt();
			if (candidate && (await isLoggedIn(candidate))) {
				return { cookies: candidate };
			}
		} catch {
			// Try the next exchange pattern.
		}
	}

	// Auth succeeded but no SSO exchange produced a session: that's a
	// MyEd-side hiccup, not a wrong password.
	throw new MyEdUpstreamError('MyEd SSO exchange failed');
}

export async function getClasses(session: MyEdSession): Promise<ClassInfo[]> {
	const r = await aspFetch(
		`${BASE_URL}/portalClassList.do?navkey=academics.classes.list`,
		{ headers: { cookie: session.cookies }, redirect: 'follow' }
	);
	const html = await r.text();

	if (html.includes('Not Logged On')) {
		throw new Error('Session expired');
	}

	session.token = extractToken(html);

	const $ = cheerio.load(html);
	const classes: ClassInfo[] = [];

	// Store form data for later class selection
	const formData = extractFormData(html, 'classListForm');
	(session as any)._formData = formData;

	$('tr')
		.filter((_, el) => {
			const cls = $(el).attr('class') ?? '';
			return cls.includes('listCell');
		})
		.each((_, row) => {
			const cells = $(row).find('td');
			if (cells.length < 6) return;
			const text = cells.map((__, cell) => $(cell).text().trim()).get();
			const checkbox = $(row).find('input[type="checkbox"][name="selectedOids"]');
			const oid = checkbox.attr('value') ?? '';
			classes.push({
				oid,
				name: text[1],
				term: text[2],
				teacher: text[3],
				room: text[4],
				grade: text[5] || null,
			});
		});

	return classes;
}

export async function selectClass(
	session: MyEdSession,
	classOid: string
): Promise<void> {
	const formData = (session as any)._formData ?? {};
	const body = new URLSearchParams({
		...formData,
		userEvent: '2100',
		userParam: classOid,
	});

	const r = await aspFetch(`${BASE_URL}/portalClassList.do`, {
		method: 'POST',
		headers: {
			cookie: session.cookies,
			'content-type': 'application/x-www-form-urlencoded',
		},
		body: body.toString(),
		redirect: 'follow',
	});
	const html = await r.text();

	if (html.includes('Not Logged On')) {
		throw new Error('Session expired');
	}

	session.token = extractToken(html);
	session.cookies = extractCookies(r, session.cookies);
	// Refresh form data so the next selectClass call has a fresh Struts token
	const freshFormData = extractFormData(html, 'classListForm');
	if (Object.keys(freshFormData).length > 0) {
		(session as any)._formData = freshFormData;
	}
}

// Aspen stores the active class in the server-side session. Requests for the
// same student must select and read a class as one operation, otherwise a
// concurrent request can switch the active class between those two steps.
const classSelectionLocks = new Map<string, Promise<void>>();

function classSelectionLockKey(cookies: string): string {
	return cookies.match(/(?:^|;\s*)JSESSIONID=([^;]+)/)?.[1] ?? cookies;
}

export async function withSelectedClass<T>(
	session: MyEdSession,
	classOid: string,
	read: (session: MyEdSession) => Promise<T>
): Promise<T> {
	const key = classSelectionLockKey(session.cookies);
	const previous = classSelectionLocks.get(key) ?? Promise.resolve();
	let release!: () => void;
	const current = new Promise<void>((resolve) => {
		release = resolve;
	});
	const queued = previous.then(() => current);
	classSelectionLocks.set(key, queued);

	await previous;
	try {
		await selectClass(session, classOid);
		return await read(session);
	} finally {
		release();
		if (classSelectionLocks.get(key) === queued) {
			classSelectionLocks.delete(key);
		}
	}
}

export interface TermMark {
	category: string;
	terms: Record<string, string>;
}

export interface ClassDetail {
	termMarks: TermMark[];
	finalGrade: string;
}

export async function getClassDetail(session: MyEdSession): Promise<ClassDetail> {
	const r = await aspFetch(
		`${BASE_URL}/portalClassDetail.do?navkey=academics.classes.list.detail`,
		{ headers: { cookie: session.cookies }, redirect: 'follow' }
	);
	const html = await r.text();
	assertLoggedIn(html, r.status);
	const $ = cheerio.load(html);

	// Parse Average Summary grid (#dataGridRight)
	const termMarks: TermMark[] = [];
	const rightGrid = $('#dataGridRight table');
	if (rightGrid.length) {
		// Get column headers (term names)
		const headers: string[] = [];
		rightGrid.find('tr.listHeader th').each((_, th) => {
			const text = $(th).text().trim();
			if (text && text !== 'Category') headers.push(text);
		});

		// Rows alternate: category name (with weights) → "Avg" (with actual grades)
		// Pair them: use category name + Avg values. Keep "Last posted grade" as-is.
		let pendingCategory = '';
		rightGrid.find('tr.listCell').each((_, row) => {
			const cells = $(row).find('td');
			const category = cells.first().text().trim();
			const terms: Record<string, string> = {};
			const dataCells = cells.slice(cells.length - headers.length);
			dataCells.each((i, cell) => {
				const val = $(cell).text().trim();
				if (headers[i] && val) terms[headers[i]] = val;
			});

			if (category === 'Avg') {
				// This is the grade row — use the pending category name
				const label = pendingCategory || 'Average';
				if (Object.keys(terms).length) termMarks.push({ category: label, terms });
				pendingCategory = '';
			} else if (category === 'Last posted grade') {
				if (Object.keys(terms).length) termMarks.push({ category, terms });
			} else {
				// Category name row (weights) — remember name, skip the weight values
				pendingCategory = category;
			}
		});
	}

	// Parse Final grade
	const finalGrade = $('td.detailProperty:contains("Final")').next('td.detailValue').text().trim();

	return { termMarks, finalGrade };
}

export async function getAssignments(session: MyEdSession): Promise<Assignment[]> {
	const r = await aspFetch(
		`${BASE_URL}/portalAssignmentList.do?navkey=academics.classes.list.gcd`,
		{ headers: { cookie: session.cookies }, redirect: 'follow' }
	);
	const html = await r.text();

	if (html.includes('Not Logged On')) {
		throw new Error('Session expired');
	}

	session.token = extractToken(html);

	const $ = cheerio.load(html);
	const assignments: Assignment[] = [];

	$('tr')
		.filter((_, el) => ($(el).attr('class') ?? '').includes('listCell'))
		.each((_, row) => {
			const cells = $(row).find('td');
			const text = cells.map((__, cell) => $(cell).text().trim()).get();
			if (text.length >= 8) {
				const rawPct = text[6];
				let score = text[7];
				let pct = rawPct;
				// text[6] may contain a fraction like "16.5 / 18.0" — parse and compute %
				const fracMatch = rawPct?.match(/(\d+(?:\.\d+)?)\s*[\/⁄∕]\s*(\d+(?:\.\d+)?)/);
				if (fracMatch) {
					const num = parseFloat(fracMatch[1]);
					const den = parseFloat(fracMatch[2]);
					if (den > 0 && !isNaN(num) && !isNaN(den)) {
						pct = String(Math.round((num / den) * 100));
						score = `${num} / ${den}`;
					}
				}
				assignments.push({
					name: text[1],
					due: text[3],
					pct,
					score,
					feedback: text.length > 9 ? text[9] : '',
				});
			}
		});

	return assignments;
}

export interface AttendanceRecord {
	date: string;
	code: string;
	reason: string;
}

export async function getAttendance(session: MyEdSession): Promise<AttendanceRecord[]> {
	const r = await aspFetch(
		`${BASE_URL}/studentAttendanceList.do?navkey=myInfo.att.list`,
		{ headers: { cookie: session.cookies }, redirect: 'follow' }
	);
	const html = await r.text();
	assertLoggedIn(html, r.status);

	// Verify we got the attendance page, not a redirect/login
	if (!html.includes('studentAttendanceList') && !html.includes('attCodeView')) {
		throw new Error('Did not receive attendance page');
	}

	const $ = cheerio.load(html);
	const records: AttendanceRecord[] = [];

	$('tr.listCell, tr[class*="listCell"]').each((_, row) => {
		const cells = $(row).find('td');
		const text = cells.map((__, cell) => $(cell).text().trim()).get();
		// [0]=checkbox, [1]=date, [2]=code, [3..]=reason/other
		if (text.length >= 3) {
			records.push({
				date: text[1] || '',
				code: text[2] || '',
				reason: text.slice(3).filter(Boolean).join(' '),
			});
		}
	});

	return records;
}

export async function getStudentInfo(
	session: MyEdSession
): Promise<Record<string, string>> {
	const r = await aspFetch(
		`${BASE_URL}/portalStudentDetail.do?navkey=myInfo.details.detail`,
		{ headers: { cookie: session.cookies }, redirect: 'follow' }
	);
	const html = await r.text();
	assertLoggedIn(html, r.status);
	const $ = cheerio.load(html);
	const info: Record<string, string> = {};

	$('tr').each((_, row) => {
		const tds = $(row).find('td');
		const labelTd = tds.filter((__, td) =>
			($(td).attr('class') ?? '').toLowerCase().includes('label')
		);
		const valueTd = tds.filter((__, td) =>
			($(td).attr('class') ?? '').toLowerCase().includes('value')
		);

		let label = labelTd.first();
		let value = valueTd.first();

		if (!label.length && !value.length && tds.length === 2) {
			label = tds.eq(0);
			value = tds.eq(1);
		}

		const key = label.text().trim().replace(/:$/, '');
		const val = value.text().trim();
		if (key && val) info[key] = val;
	});

	return info;
}

export async function getGroups(session: MyEdSession): Promise<string[][]> {
	const r = await aspFetch(
		`${BASE_URL}/portalGroupList.do?navkey=extras.groups.list`,
		{ headers: { cookie: session.cookies }, redirect: 'follow' }
	);
	const html = await r.text();
	assertLoggedIn(html, r.status);
	const $ = cheerio.load(html);
	const groups: string[][] = [];

	$('tr')
		.filter((_, el) => ($(el).attr('class') ?? '').includes('listCell'))
		.each((_, row) => {
			const cells = $(row).find('td');
			const text = cells.map((__, cell) => $(cell).text().trim()).get();
			if (text.length >= 2) groups.push(text);
		});

	return groups;
}

export interface CalendarEvent {
	name: string;
	section: string;
	date: string;
	type: 'assignment' | 'event';
}

export interface CalendarData {
	month: string;
	events: CalendarEvent[];
}

export async function getCalendar(session: MyEdSession): Promise<CalendarData> {
	// Load planner page to establish session context
	const initR = await aspFetch(`${BASE_URL}/planner.do?navkey=plannerCalendar.plannerView.planner`, {
		headers: { cookie: session.cookies }, redirect: 'follow',
	});
	const initHtml = await initR.text();
	assertLoggedIn(initHtml, initR.status);
	session.token = extractToken(initHtml);

	// Try parsing the full planner page first
	const result = parseCalendarHtml(initHtml);
	if (result.month) return result;

	// If month title missing (full page vs AJAX fragment), navigate prev+next to get AJAX format
	await aspFetch(`${BASE_URL}/plannerCalendar.do?userEvent=70`, {
		headers: { cookie: session.cookies }, redirect: 'follow',
	});
	const r = await aspFetch(`${BASE_URL}/plannerCalendar.do?userEvent=60`, {
		headers: { cookie: session.cookies }, redirect: 'follow',
	});
	return parseCalendarHtml(await r.text());
}

export async function navigateCalendarMonth(session: MyEdSession, direction: 'prev' | 'next'): Promise<CalendarData> {
	const userEvent = direction === 'next' ? '60' : '70';
	const r = await aspFetch(`${BASE_URL}/plannerCalendar.do?userEvent=${userEvent}`, {
		headers: { cookie: session.cookies }, redirect: 'follow',
	});
	const html = await r.text();
	assertLoggedIn(html, r.status);
	return parseCalendarHtml(html);
}

function parseCalendarHtml(html: string): CalendarData {
	const $ = cheerio.load(html);
	const events: CalendarEvent[] = [];

	const monthTitle = $('.plannerNavigatorTitle').text().trim() || '';

	$('td.plannerDateCell').each((_, cell) => {
		const dateId = $(cell).attr('id') || '';
		const isNonSession = ($(cell).attr('class') || '').includes('plannerNonsession');

		$(cell).find('.plannerAssignment, .compactPlannerEvent').each((__, eventEl) => {
			const name = $(eventEl).find('.plannerEventName').text().trim();
			const section = $(eventEl).find('.plannerEventSection').text().trim();
			const isAssignment = ($(eventEl).attr('class') || '').includes('plannerAssignment');

			if (name) {
				events.push({
					name,
					section,
					date: dateId,
					type: isAssignment ? 'assignment' : 'event',
				});
			}
		});
	});

	return { month: monthTitle, events };
}

export interface PublishedReport {
	name: string;
	size: string;
	date: string;
	creator: string;
	description: string;
	oid: string;
}

export async function getPublishedReports(session: MyEdSession): Promise<PublishedReport[]> {
	// First hit home.do to establish context
	await aspFetch(`${BASE_URL}/home.do`, {
		headers: { cookie: session.cookies },
		redirect: 'follow',
	});

	// Then fetch the published reports widget
	const r = await aspFetch(
		`${BASE_URL}/publishedReportsWidget.do?groupPageWidgetOid=GPW000000sgrwa&widgetId=publishedReports_8`,
		{ headers: { cookie: session.cookies }, redirect: 'follow' }
	);
	const html = await r.text();
	assertLoggedIn(html, r.status);
	const $ = cheerio.load(html);
	const reports: PublishedReport[] = [];

	// Each report is a <tr> inside #publishedList with .portletListCell cells
	// Structure: [filename cell (has nested table with onclick containing fileDownload.do URL)] [date] [creator] [description]
	$('#publishedList > tr:has(.portletListCell), #publishedList > tbody > tr:has(.portletListCell)').each((_, row) => {
		const cells = $(row).children('td.portletListCell');
		if (cells.length < 4) return;

		// Filename cell contains a nested table with onclick handler holding the download URL
		const filenameCell = cells.eq(0);
		const onclickEl = filenameCell.find('[onclick]').first();
		const onclick = onclickEl.attr('onclick') ?? '';
		const urlMatch = onclick.match(/['"]([^'"]*fileDownload\.do[^'"]*)['"]/);
		if (!urlMatch) return;

		const downloadPath = urlMatch[1];
		const oidMatch = downloadPath.match(/oid=([^&]+)/);
		if (!oidMatch) return;

		// Name is text content of the pointer cell (skip the image)
		const name = filenameCell.find('td.pointer').first().text().trim();
		const size = filenameCell.find('.fileDownloadInfo').text().trim();
		const date = cells.eq(1).text().trim();
		const creator = cells.eq(2).text().trim();
		const description = cells.eq(3).text().trim();

		if (name) {
			reports.push({ name, size, date, creator, description, oid: oidMatch[1] });
		}
	});

	return reports;
}

export async function getReportPdf(session: MyEdSession, reportOid: string): Promise<Response> {
	// Re-fetch the widget to get a fresh download URL with valid auth token
	await aspFetch(`${BASE_URL}/home.do`, {
		headers: { cookie: session.cookies },
		redirect: 'follow',
	});
	const widgetRes = await aspFetch(
		`${BASE_URL}/publishedReportsWidget.do?groupPageWidgetOid=GPW000000sgrwa&widgetId=publishedReports_8`,
		{ headers: { cookie: session.cookies }, redirect: 'follow' }
	);
	const html = await widgetRes.text();
	const $ = cheerio.load(html);

	// Find fresh download URL matching the OID
	let freshUrl = '';
	$('#publishedList > tr:has(.portletListCell), #publishedList > tbody > tr:has(.portletListCell)').each((_, row) => {
		if (freshUrl) return;
		const onclick = $(row).find('[onclick]').first().attr('onclick') ?? '';
		const urlMatch = onclick.match(/['"]([^'"]*fileDownload\.do[^'"]*)['"]/);
		if (urlMatch && new RegExp(`[?&]oid=${reportOid}(&|$)`).test(urlMatch[1])) {
			freshUrl = aspenUrl(urlMatch[1]);
		}
	});

	if (!freshUrl) {
		throw new Error('Could not find fresh download URL for report');
	}

	// First fetch returns HTML with a window.open(rewriteUrl('...temp/file.pdf'))
	const dlRes = await aspFetch(freshUrl, {
		headers: { cookie: session.cookies },
		redirect: 'follow',
	});
	const dlHtml = await dlRes.text();

	// Extract the actual PDF URL from the JavaScript
	const pdfMatch = dlHtml.match(/rewriteUrl\(['"]([^'"]+)['"]\)/);
	if (!pdfMatch) {
		throw new Error('Could not find PDF URL in download response');
	}

	// Resolve and validate the URL stays within the expected domain
	const pdfUrl = pdfMatch[1].startsWith('http')
		? pdfMatch[1]
		: aspenUrl(pdfMatch[1]);
	if (!isMyEdUrl(pdfUrl)) {
		throw new Error('Unexpected PDF URL domain');
	}

	return aspFetch(pdfUrl, {
		headers: { cookie: session.cookies },
		redirect: 'follow',
	});
}


export interface TranscriptEntry {
	year: string;
	grade: string;
	course: string;
	finalGrade: string;
	credit: string;
}

export async function getTranscript(session: MyEdSession): Promise<TranscriptEntry[]> {
	const r = await aspFetch(
		`${BASE_URL}/transcriptList.do?navkey=myInfo.trn.list`,
		{ headers: { cookie: session.cookies }, redirect: 'follow' }
	);
	const html = await r.text();
	assertLoggedIn(html, r.status);
	const $ = cheerio.load(html);
	const entries: TranscriptEntry[] = [];

	$('tr')
		.filter((_, el) => ($(el).attr('class') ?? '').includes('listCell'))
		.each((_, row) => {
			const cells = $(row).find('td');
			const text = cells.map((__, cell) => $(cell).text().trim()).get();
			// [0]=checkbox, [1]=year, [2]=grade level, [3]=course, [4]=final grade, [5]=credit
			if (text.length >= 6) {
				entries.push({
					year: text[1],
					grade: text[2],
					course: text[3],
					finalGrade: text[4],
					credit: text[5],
				});
			}
		});

	return entries;
}

export interface GradRequirement {
	code: string;
	description: string;
	required: string;
	completed: string;
	status: string;
}

export interface GradSummary {
	program: string;
	requiredTotal: string;
	completedTotal: string;
	requirements: GradRequirement[];
}

export async function getGraduationSummary(session: MyEdSession): Promise<GradSummary> {
	const r = await aspFetch(
		`${BASE_URL}/graduationSummary.do?includeProjection=false&navkey=myInfo.gradSummary.graduation`,
		{ headers: { cookie: session.cookies }, redirect: 'follow' }
	);
	const html = await r.text();
	assertLoggedIn(html, r.status);
	const $ = cheerio.load(html);

	// Program name from the select dropdown, cleaned up
	const rawProgram = $('#selectedProgramStudiesOid option[selected]').text().trim() || '';
	// "2023 - EN English Grad Program" → "English Graduation Program"
	const program = rawProgram
		.replace(/^\d{4}\s*-\s*/, '')       // remove year prefix
		.replace(/^[A-Z]{2}\s+/, '')        // remove 2-letter code prefix
		.replace(/\bGrad\b/gi, 'Graduation');

	// Totals from the header area
	const headerText = html.match(/Required unit[^:]*:\s*([\d.]+)/)?.[1] ?? '';
	const completedText = html.match(/Unit completed[^:]*:\s*([\d.]+)/)?.[1] ?? '';

	// Parse top-level requirement rows from the requirementSummaryTable
	const requirements: GradRequirement[] = [];
	$('table.requirementSummaryTable tr.listCell').each((_, row) => {
		const $row = $(row);
		// Skip totalRowBorder rows
		if (($row.attr('class') ?? '').includes('totalRowBorder')) return;

		const cells = $row.children('td, th');
		// First meaningful td after expand icon contains the code
		const codeTd = cells.filter((__, cell) => {
			const text = $(cell).text().trim();
			return !!(text && !$(cell).find('img').length && $(cell).attr('width') !== '15' && $(cell).attr('width') !== '1');
		});

		if (codeTd.length < 2) return;

		const codeText = codeTd.eq(0).text().trim().split('\n')[0].trim();
		// Description from anchor in the descriptionCell
		const descAnchor = $row.find('.descriptionCell a').first();
		const description = descAnchor.text().trim() || codeTd.eq(1).text().trim();

		// Required, completed, and status are in later tds
		const allTdTexts = cells.map((__, cell) => $(cell).text().trim()).get();
		// Find numeric values for required and completed
		let required = '';
		let completed = '';
		let status = '';

		// Look for the pattern: number cells followed by "X% completed"
		for (let i = 0; i < allTdTexts.length; i++) {
			const t = allTdTexts[i];
			if (/^\d+(\.\d+)?$/.test(t) && !required) {
				required = t;
			} else if (/^\d+(\.\d+)?$/.test(t) && required && !completed) {
				completed = t;
			}
			const pctMatch = t.match(/(\d+)\s*%\s*completed/);
			if (pctMatch) {
				status = pctMatch[1] + '%';
			}
		}

		if (codeText && description) {
			requirements.push({ code: codeText, description, required, completed, status });
		}
	});

	return {
		program,
		requiredTotal: headerText,
		completedTotal: completedText,
		requirements,
	};
}

export async function getLocker(session: MyEdSession): Promise<string[][]> {
	const r = await aspFetch(
		`${BASE_URL}/studentLockerList.do?navkey=locker.files.list`,
		{ headers: { cookie: session.cookies }, redirect: 'follow' }
	);
	const html = await r.text();
	assertLoggedIn(html, r.status);
	const $ = cheerio.load(html);
	const files: string[][] = [];

	$('tr')
		.filter((_, el) => ($(el).attr('class') ?? '').includes('listCell'))
		.each((_, row) => {
			const cells = $(row).find('td');
			const text = cells.map((__, cell) => $(cell).text().trim()).get();
			if (text.length >= 2) files.push(text);
		});

	return files;
}

// --- Parent (Family Portal) mode ---
// Parent login IDs are not student numbers (e.g. sd41-xxxxxxxx or
// firstinitiallastname), so role is detected from the login ID shape.
export function detectRole(username: string): 'parent' | 'student' {
	return /^\d+$/.test(username.trim()) ? 'student' : 'parent';
}

export interface FamilyChild {
	oid: string;
	name: string;
	detail: string;
}

// The Family tab lists the parent's children with a checkbox per child;
// selecting one sets Aspen's student context for Academics/Reports/etc.
// Exact list URL varies by Aspen version, so try the known candidates
// and parse whichever returns student rows. Unverified against a real
// parent account — first parent login is the test.
const FAMILY_LIST_URLS = [
	'/portalStudentList.do?navkey=family.student.list',
	'/studentList.do?navkey=family.list',
	'/portalFamilyStudentList.do?navkey=family.student.list',
	'/familyStudentList.do?navkey=family.student.list',
	// Home and Academics pages carry a student selector for parents
	// with more than one child; parse those too.
	'/home.do',
	'/portalClassList.do?navkey=academics.classes.list',
];

function parseChildren(html: string, allowCheckboxRows: boolean): FamilyChild[] {
	const $ = cheerio.load(html);
	const byOid = new Map<string, FamilyChild>();
	const add = (oid: string, name: string, detail = '') => {
		name = name.replace(/\s+/g, ' ').trim();
		if (!oid || !name || name.length > 60) return;
		// Accessibility label on every Aspen list checkbox, not a child.
		if (/select current record|all students|^select/i.test(name)) return;
		if (!byOid.has(oid)) byOid.set(oid, { oid, name, detail });
	};
	// Checkbox rows (Family tab list only — Academics/Home pages have
	// the same checkboxes on class rows, which are not children)
	if (allowCheckboxRows) $('tr').each((_, row) => {
		const oid =
			$(row)
				.find('input[type="checkbox"][name="selectedOids"]')
				.attr('value') ?? '';
		if (!oid) return;
		const cells = $(row)
			.find('td')
			.map((__, cell) => $(cell).text().trim())
			.get()
			.filter((c) => c && !/select current record/i.test(c));
		if (cells.length) add(oid, cells[0], cells.slice(1, 3).join(' · '));
	});
	// Student selector dropdowns
	$('select').each((_, sel) => {
		const name = ($(sel).attr('name') ?? '') + ($(sel).attr('id') ?? '');
		if (!/student/i.test(name)) return;
		$(sel)
			.find('option')
			.each((__, opt) => {
				add($(opt).attr('value') ?? '', $(opt).text());
			});
	});
	// Links carrying a student oid
	$('a[href*="oid="]').each((_, a) => {
		const href = $(a).attr('href') ?? '';
		if (!/student|family/i.test(href)) return;
		const oid = href.match(/oid=([A-Za-z0-9]+)/)?.[1] ?? '';
		add(oid, $(a).text());
	});
	return [...byOid.values()];
}

/** Family-tab URLs discovered from the home page nav, cached per session. */
async function discoverFamilyUrls(session: MyEdSession): Promise<string[]> {
	const r = await aspFetch(`${BASE_URL}/home.do`, {
		headers: { cookie: session.cookies },
		redirect: 'follow',
	});
	const html = await r.text();
	if (html.includes('Not Logged On')) throw new Error('Session expired');
	session.cookies = extractCookies(r, session.cookies);
	const $ = cheerio.load(html);
	const urls = new Set<string>();
	$('a[href*="navkey="]').each((_, a) => {
		const href = $(a).attr('href') ?? '';
		if (/navkey=family/i.test(href)) urls.add(aspenUrl(href));
	});
	// onclick navigation carries navkeys too
	for (const m of html.matchAll(/['"]([^'"]*navkey=family[^'"]*)['"]/gi)) {
		urls.add(aspenUrl(m[1]));
	}
	return [...urls];
}

/** True when the account has a Family tab (parent), whatever the ID shape. */
export async function hasFamilyTab(session: MyEdSession): Promise<boolean> {
	try {
		return (await discoverFamilyUrls(session)).length > 0;
	} catch {
		return false;
	}
}

export async function getFamilyChildren(
	session: MyEdSession
): Promise<FamilyChild[]> {
	// 1) Follow the actual Family tab links MyEd gives this account.
	try {
		for (const url of await discoverFamilyUrls(session)) {
			try {
				const r = await aspFetch(url, {
					headers: { cookie: session.cookies },
					redirect: 'follow',
				});
				const html = await r.text();
				if (html.includes('Not Logged On')) throw new Error('Session expired');
				session.cookies = extractCookies(r, session.cookies);
				const children = parseChildren(html, true);
				if (children.length) return children;
				// Family landing may link deeper to the student list.
				const $ = cheerio.load(html);
				const deeper = new Set<string>();
				$('a[href*="navkey="]').each((_, a) => {
					const href = $(a).attr('href') ?? '';
					if (/navkey=family/i.test(href)) deeper.add(aspenUrl(href));
				});
				for (const deep of deeper) {
					if (deep === url) continue;
					const r2 = await aspFetch(deep, {
						headers: { cookie: session.cookies },
						redirect: 'follow',
					});
					const html2 = await r2.text();
					session.cookies = extractCookies(r2, session.cookies);
					const found = parseChildren(html2, true);
					if (found.length) return found;
				}
			} catch (e) {
				if (e instanceof Error && e.message === 'Session expired') throw e;
			}
		}
	} catch (e) {
		if (e instanceof Error && e.message === 'Session expired') throw e;
	}
	// 2) Fallback: known candidate URLs.
	let best: FamilyChild[] = [];
	for (const [index, path] of FAMILY_LIST_URLS.entries()) {
		try {
			const r = await aspFetch(`${BASE_URL}${path}`, {
				headers: { cookie: session.cookies },
				redirect: 'follow',
			});
			const html = await r.text();
			if (html.includes('Not Logged On')) throw new Error('Session expired');
			const children = parseChildren(html, index < 4);
			if (children.length > best.length) best = children;
			if (best.length >= 2) return best;
		} catch (e) {
			if (e instanceof Error && e.message === 'Session expired') throw e;
		}
	}
	return best;
}

export async function selectFamilyChild(
	session: MyEdSession,
	oid: string
): Promise<void> {
	// 1) Mimic the Family tab: check the child's box and submit.
	const listUrls = [
		...(await discoverFamilyUrls(session).catch(() => [] as string[])),
		...FAMILY_LIST_URLS.slice(0, 4).map((path) => `${BASE_URL}${path}`),
	];
	for (const listUrl of listUrls) {
		try {
			const r = await aspFetch(listUrl, {
				headers: { cookie: session.cookies },
				redirect: 'follow',
			});
			const html = await r.text();
			if (html.includes('Not Logged On')) throw new Error('Session expired');
			if (!html.includes(oid)) continue;
			const $ = cheerio.load(html);
			const form = $('form').filter((_, f) =>
				$(f).html()?.includes('selectedOids') ?? false
			).first();
			const action = form.attr('action');
			if (!action) continue;
			const body = new URLSearchParams();
			form.find('input[type="hidden"]').each((_, el) => {
				const name = $(el).attr('name');
				if (name) body.set(name, $(el).attr('value') ?? '');
			});
			body.set('selectedOids', oid);
			const postUrl = aspenUrl(action);
			if (!isMyEdUrl(postUrl)) continue;
			const postRes = await aspFetch(postUrl, {
				method: 'POST',
				headers: {
					cookie: session.cookies,
					'content-type': 'application/x-www-form-urlencoded',
				},
				body: body.toString(),
				redirect: 'follow',
			});
			session.cookies = extractCookies(postRes, session.cookies);
			// Fall through to the detail-open, which sets context too.
			break;
		} catch (e) {
			if (e instanceof Error && e.message === 'Session expired') throw e;
		}
	}
	// 2) Opening the child's detail record sets Aspen's student context.
	const candidates = [
		`/portalStudentDetail.do?navkey=family.student.detail&oid=${encodeURIComponent(oid)}`,
		`/studentDetail.do?navkey=family.student.detail&oid=${encodeURIComponent(oid)}`,
	];
	for (const path of candidates) {
		try {
			const r = await aspFetch(`${BASE_URL}${path}`, {
				headers: { cookie: session.cookies },
				redirect: 'follow',
			});
			const html = await r.text();
			if (html.includes('Not Logged On')) throw new Error('Session expired');
			session.cookies = extractCookies(r, session.cookies);
			if (r.ok && html.length > 500 && !html.includes('Not Logged On'))
				return;
		} catch (e) {
			if (e instanceof Error && e.message === 'Session expired') throw e;
		}
	}
	throw new Error('Could not select that student in MyEducation BC');
}
