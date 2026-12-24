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
}

const call = (path: string, init: RequestInit = {}) =>
	exports.default.fetch(new Request(`${BASE}${path}`, init));

const jsonHeaders = (cookie?: string): HeadersInit => ({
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
function signedQuery(url: string): string {
	const params = new URL(url, BASE).searchParams;
	const names = new Set(params.getAll("ba_param"));
	const kept = new URLSearchParams();
	for (const [key, value] of params) {
		if (key === "sig" || key === "ba_param" || names.has(key)) kept.append(key, value);
	}
	return kept.toString();
}

export async function connectTestUser(email: string): Promise<TestUser> {
	const client = (await (
		await call("/api/auth/oauth2/register", {
			method: "POST",
			headers: jsonHeaders(),
			body: JSON.stringify({
				redirect_uris: [REDIRECT],
				token_endpoint_auth_method: "none",
				client_name: "Test client",
			}),
		})
	).json()) as { client_id: string };

	const signUp = await call("/api/auth/sign-up/email", {
		method: "POST",
		headers: jsonHeaders(),
		body: JSON.stringify({ name: email.split("@")[0], email, password: "password-123" }),
	});
	if (!signUp.ok) throw new Error(`sign-up failed: ${await signUp.text()}`);
	const { user } = (await signUp.json()) as { user: { id: string } };
	const cookie = signUp.headers
		.getSetCookie()
		.map((c) => c.split(";")[0])
		.join("; ");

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
		await call(`/api/auth/oauth2/authorize?${query}`, { headers: jsonHeaders(cookie) })
	).json()) as { url: string };

	const consent = (await (
		await call("/api/auth/oauth2/consent", {
			method: "POST",
			headers: jsonHeaders(cookie),
			body: JSON.stringify({ accept: true, oauth_query: signedQuery(authorize.url) }),
		})
	).json()) as { url: string };
	const code = new URL(consent.url).searchParams.get("code");
	if (!code) throw new Error(`no code in ${consent.url}`);

	const tokenResponse = await call("/api/auth/oauth2/token", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			code,
			redirect_uri: REDIRECT,
			client_id: client.client_id,
			code_verifier: verifier,
			resource: `${BASE}/mcp`,
		}),
	});
	const { access_token } = (await tokenResponse.json()) as { access_token: string };
	const claims = JSON.parse(atob(access_token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));
	return { email, userId: user.id, orgId: claims.org_id, token: access_token };
}
