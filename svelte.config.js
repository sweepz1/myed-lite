import adapter from '@sveltejs/adapter-vercel';

/** @type {import('@sveltejs/kit').Config} */
const config = {
	kit: {
		// Deploy target is Vercel; import its adapter directly so a failed
		// environment detection can't silently produce no deployable output.
		adapter: adapter({ runtime: 'nodejs24.x' })
	}
};

export default config;
