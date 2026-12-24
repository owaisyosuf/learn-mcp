// Signs a test user in the same way Claude or ChatGPT does: register an app,
// sign up, ask for authorization, press Allow, swap the code for a token.
// Everything runs inside the test Worker against a local, empty D1.
import { exports } from "cloudflare:workers";

export const BASE = "http://localhost:5173";
const REDIRECT = "https://client.example/callback";

export interface TestUser {
	email: string;
	userId: string;
	orgId: string;
	token: string;
	// The browser's session on our own site, for the sign-in pages.
	cookie: string;
}

export const visit = (path: string, init: RequestInit = {}) =>
	exports.default.fetch(new Request(`${BASE}${path}`, init));

export const jsonHeaders = (cookie?: string): HeadersInit => ({
	"content-type": "application/json",
	accept: "application/json",
	origin: BASE,
	...(cookie && { cookie }),
});

// A random 43-character PKCE verifier and its S256 challenge.
async function pkce() {
	const verifier = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
	const digest = new Uint8Array(
		await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
	);
	const challenge = btoa(String.fromCharCode(...digest))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
	return { verifier, challenge };
}

// Keeps only the signed part of the /consent URL, as pages.ts does in the browser.
export function signedQuery(url: string): string {
	const params = new URL(url, BASE).searchParams;
	const names = new Set(params.getAll("ba_param"));
	const kept = new URLSearchParams();
	for (const [key, value] of params) {
		if (key === "sig" || key === "ba_param" || names.has(key)) kept.append(key, value);
	}
	return kept.toString();
}

const cookiesOf = (response: Response) =>
	response.headers
		.getSetCookie()
		.map((c) => c.split(";")[0])
		.join("; ");

export async function connectTestUser(email: string): Promise<TestUser> {
	const signUp = await visit("/api/auth/sign-up/email", {
		method: "POST",
		headers: jsonHeaders(),
		body: JSON.stringify({ name: email.split("@")[0], email, password: "password-123" }),
	});
	if (!signUp.ok) throw new Error(`sign-up failed: ${await signUp.text()}`);
	return connectApp(email, cookiesOf(signUp));
}

// Signs in again and connects an app, choosing a company if the server asks for one.
export async function reconnect(email: string, chooseOrgId?: string): Promise<TestUser> {
	const signIn = await visit("/api/auth/sign-in/email", {
		method: "POST",
		headers: jsonHeaders(),
		body: JSON.stringify({ email, password: "password-123" }),
	});
	if (!signIn.ok) throw new Error(`sign-in failed: ${await signIn.text()}`);
	return connectApp(email, cookiesOf(signIn), chooseOrgId);
}

export const post = (path: string, cookie: string, body: Record<string, unknown>) =>
	visit(`/api/auth${path}`, { method: "POST", headers: jsonHeaders(cookie), body: JSON.stringify(body) });

// Asks for a sign-in the way an app does, and says which page the browser is sent to first.
export async function startSignIn(cookie: string) {
	const client = (await (
		await visit("/api/auth/oauth2/register", {
			method: "POST",
			headers: jsonHeaders(),
			body: JSON.stringify({
				redirect_uris: [REDIRECT],
				token_endpoint_auth_method: "none",
				client_name: "Test client",
			}),
		})
	).json()) as { client_id: string };

	const { verifier, challenge } = await pkce();
	const query = new URLSearchParams({
		response_type: "code",
		client_id: client.client_id,
		redirect_uri: REDIRECT,
		scope: "openid offline_access",
		code_challenge: challenge,
		code_challenge_method: "S256",
		state: "test",
		resource: `${BASE}/mcp`,
	});
	const authorize = (await (
		await visit(`/api/auth/oauth2/authorize?${query}`, { headers: jsonHeaders(cookie) })
	).json()) as { url: string };
	return { clientId: client.client_id, verifier, url: authorize.url };
}

export const pageOf = (url: string) => new URL(url, BASE).pathname;

export async function connectApp(email: string, cookie: string, chooseOrgId?: string): Promise<TestUser> {
	const { clientId, verifier, url } = await startSignIn(cookie);
	let next = url;
	if (pageOf(next) === "/choose-company") {
		// What the page's button does.
		const chosen = await post("/organization/set-active", cookie, { organizationId: chooseOrgId });
		if (!chosen.ok) throw new Error(`can't choose ${chooseOrgId}: ${chosen.status}`);
		const resumed = await post("/oauth2/continue", cookie, { postLogin: true, oauth_query: signedQuery(next) });
		next = ((await resumed.json()) as { url: string }).url;
	}
	if (pageOf(next) !== "/consent") throw new Error(`expected the consent page, not ${pageOf(next)}`);

	const consent = (await (
		await visit("/api/auth/oauth2/consent", {
			method: "POST",
			headers: jsonHeaders(cookie),
			body: JSON.stringify({ accept: true, oauth_query: signedQuery(next) }),
		})
	).json()) as { url: string };
	const code = new URL(consent.url).searchParams.get("code");
	if (!code) throw new Error(`no code in ${consent.url}`);

	const tokenResponse = await visit("/api/auth/oauth2/token", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			code,
			redirect_uri: REDIRECT,
			client_id: clientId,
			code_verifier: verifier,
			resource: `${BASE}/mcp`,
		}),
	});
	const { access_token } = (await tokenResponse.json()) as { access_token: string };
	const claims = JSON.parse(atob(access_token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));
	return { email, userId: claims.sub, orgId: claims.org_id, token: access_token, cookie };
}
