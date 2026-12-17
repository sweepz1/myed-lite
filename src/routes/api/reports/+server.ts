import { json } from '@sveltejs/kit';
import { getPublishedReports, getReportPdf } from '$lib/server/myed';
import { getSession, relogin, persistSession } from '$lib/server/session';
import { getCached, setCache, sessionKey } from '$lib/server/cache';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ cookies, url }) => {
	let session: any = await getSession(cookies);
	if (!session) return json({ error: 'Not logged in' }, { status: 401 });

	// Proxy a specific PDF download by report file OID — no caching
	const oid = url.searchParams.get('oid');
	if (oid) {
		if (!/^[A-Za-z0-9]{10,30}$/.test(oid)) {
			return json({ error: 'Invalid report ID' }, { status: 400 });
		}
		// Report cards never change: cache the PDF for an hour so
		// repeat views are instant instead of 3 MyEd fetches.
		const pdfKey = sessionKey('report-pdf', session.cookies, cookies.get('myed_child') ?? '', oid);
		const cachedPdf: any = getCached(pdfKey);
		if (cachedPdf) {
			return new Response(cachedPdf, {
				headers: {
					'content-type': 'application/pdf',
					'content-disposition': 'inline; filename="report.pdf"',
				},
			});
		}
		const fetchPdf = async (sess: any) => {
			const r = await getReportPdf(sess, oid);
			const buffer = await r.arrayBuffer();
			const magic = new TextDecoder().decode(buffer.slice(0, 4));
			if (magic !== '%PDF') throw new Error('Not a PDF');
			persistSession(cookies, sess);
			setCache(pdfKey, buffer, 3600);
			return buffer;
		};
		try {
			let buffer: ArrayBuffer;
			try {
				buffer = await fetchPdf(session);
			} catch {
				const fresh: any = await relogin(cookies);
				if (!fresh) return json({ error: 'Session expired' }, { status: 401 });
				buffer = await fetchPdf(fresh);
			}

			return new Response(buffer, {
				headers: {
					'content-type': 'application/pdf',
					'content-disposition': 'inline; filename="report.pdf"',
				},
			});
		} catch {
			return json({ error: 'Failed to download report' }, { status: 500 });
		}
	}

	let key = sessionKey('reports', session.cookies, cookies.get('myed_child') ?? '');
	const cached = getCached(key);
	if (cached) return json(cached);

	try {
		const reports = await getPublishedReports(session);
		persistSession(cookies, session);
		setCache(key, reports, 300);
		return json(reports);
	} catch {
		const fresh: any = await relogin(cookies);
		if (!fresh) return json({ error: 'Session expired' }, { status: 401 });

		key = sessionKey('reports', fresh.cookies, cookies.get('myed_child') ?? '');
		try {
			const reports = await getPublishedReports(fresh);
			persistSession(cookies, fresh);
			setCache(key, reports, 300);
			return json(reports);
		} catch {
			return json({ error: 'Failed to load reports' }, { status: 500 });
		}
	}
};
