// Fetches a Client ID Metadata Document, e.g. https://chatgpt.com/oauth/client.json.
//
// Better Auth's own fetcher (@better-auth/cimd/node) uses Node's DNS and HTTPS
// modules, which the Workers runtime doesn't offer, so we use this one instead.
// The client_id URL comes from whoever starts a sign-in, so treat it as hostile:
// - only https, and only to a public host name (no localhost, 10.x, 169.254.x ...);
// - never follow a redirect, which could point somewhere private;
// - but let 304 Not Modified through: the plugin revalidates a cached document
//   with If-None-Match, and 304 is the "still the same" answer, not a redirect.
// Workers can't open connections to private networks anyway, which covers the
// DNS cases a name check alone can't (a public name that resolves to 10.0.0.1).
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { isPublicRoutableHost } from "@better-auth/core/utils/host";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const TIMEOUT_MS = 5_000;

export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
	const url = new URL(input instanceof Request ? input.url : input);
	if (url.protocol !== "https:") {
		throw new TypeError("Client metadata must be fetched over https.");
	}
	if (!isPublicRoutableHost(url.hostname)) {
		throw new TypeError("Client metadata host is not a public address.");
	}

	const signal = init?.signal
		? AbortSignal.any([init.signal, AbortSignal.timeout(TIMEOUT_MS)])
		: AbortSignal.timeout(TIMEOUT_MS);
	const response = await fetch(url, { ...init, redirect: "manual", signal });

	if (REDIRECT_STATUSES.has(response.status)) {
		// Drain the body so the connection can be reused, then refuse.
		await response.body?.cancel();
		throw new TypeError(`Client metadata request was redirected (HTTP ${response.status}).`);
	}
	return response;
};
