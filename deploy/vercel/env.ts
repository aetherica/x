// Environment normalization for the Vercel function adapter. Vercel supplies the deployment and
// branch host names; PUBLIC_ORIGIN remains the authority for OAuth metadata and redirect URIs.
export function vercelEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...source };
	// The function filesystem is read-only except /tmp. PostgreSQL storage only keeps a disposable
	// cache here, and SQLite is not durable on Vercel in any case.
	env.DATA_DIR ||= "/tmp/rigorx";
	env.NODE_ENV ||= "production";
	if (!env.PUBLIC_ORIGIN) {
		// VERCEL_BRANCH_URL is stable for a branch; VERCEL_URL changes on every deployment.
		const host = env.VERCEL_BRANCH_URL || env.VERCEL_URL;
		if (host) env.PUBLIC_ORIGIN = host.startsWith("http://") || host.startsWith("https://") ? host : `https://${host}`;
	}
	if (!env.RIGORX_VERSION_TAG && env.VERCEL_GIT_COMMIT_SHA) env.RIGORX_VERSION_TAG = env.VERCEL_GIT_COMMIT_SHA;
	// Each function instance holds its own pool. Keep the default small so many preview instances
	// do not exhaust the database connection limit.
	if (env.DATABASE_POOL_MAX === undefined || env.DATABASE_POOL_MAX === "") env.DATABASE_POOL_MAX = "2";
	return env;
}
