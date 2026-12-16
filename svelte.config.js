import adapter from '@sveltejs/adapter-vercel';

/** @type {import('@sveltejs/kit').Config} */
const config = {
	kit: {
		// Deploy target is Vercel; import its adapter directly so a failed
		// environment detection can't silently produce no deployable output.
		adapter: adapter({
			runtime: 'nodejs24.x',
			// Users and MyEd are both in BC; default iad1 (Washington DC)
			// adds ~70ms to every one of the ~25 sequential MyEd requests.
			regions: ['pdx1'],
			// A full grades pull on a slow MyEd night can take a minute;
			// never let a platform default kill it mid-flight.
			maxDuration: 120
		})
	}
};

export default config;
