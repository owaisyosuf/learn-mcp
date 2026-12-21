// The two pages a person sees while connecting Claude or ChatGPT: sign in, then
// allow the app. Plain HTML and a few lines of script, no framework.
//
// Better Auth sends the browser here with a *signed* OAuth query in the URL.
// Each page passes that query back as `oauth_query`, so Better Auth can carry
// on with the same sign-in once the form is sent.

const STYLE = `
	body { font-family: system-ui, sans-serif; max-width: 22rem; margin: 3rem auto; padding: 0 1rem; color: #222; }
	h1 { font-size: 1.4rem; } label { display: block; margin-top: .8rem; }
	input { width: 100%; padding: .5rem; box-sizing: border-box; }
	button { margin-top: 1rem; padding: .6rem 1rem; cursor: pointer; }
	.error { color: #b00020; min-height: 1.2rem; } .muted { color: #666; font-size: .9rem; }
`;

// Keeps only the signed parameters (sig, ba_param and the names it lists),
// the same rule as Better Auth's own client helper.
const SIGNED_QUERY_SCRIPT = `
	function signedOAuthQuery() {
		const params = new URLSearchParams(location.search);
		if (!params.has("sig")) return undefined;
		const names = new Set(params.getAll("ba_param"));
		const kept = new URLSearchParams();
		for (const [key, value] of params) {
			if (key === "sig" || key === "ba_param" || names.has(key)) kept.append(key, value);
		}
		return kept.toString();
	}
	async function post(path, body) {
		const response = await fetch("/api/auth" + path, {
			method: "POST",
			headers: { "content-type": "application/json", accept: "application/json" },
			body: JSON.stringify({ ...body, oauth_query: signedOAuthQuery() }),
		});
		const data = await response.json().catch(() => ({}));
		if (!response.ok) throw new Error(data.message || data.error_description || "Something went wrong.");
		return data;
	}
	function go(data) {
		const url = data.url || data.redirect_uri || data.redirectURI;
		if (url) location.href = url;
		else document.getElementById("error").textContent = "Signed in. You can close this tab.";
	}
`;

function page(title: string, body: string, script: string): Response {
	const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><style>${STYLE}</style></head>
<body>${body}<script>${SIGNED_QUERY_SCRIPT}${script}</script></body></html>`;
	return new Response(html, {
		headers: {
			"content-type": "text/html; charset=utf-8",
			// Don't let another site put this page in a frame (clickjacking).
			"x-frame-options": "DENY",
			"content-security-policy": "frame-ancestors 'none'",
		},
	});
}

export function loginPage(): Response {
	return page(
		"Sign in to Stockroom",
		`<h1>Sign in to Stockroom</h1>
		<p class="muted">New here? Fill in your name too, and press <b>Create account</b>.</p>
		<form id="form">
			<label>Name (new accounts only)<input id="name" autocomplete="name"></label>
			<label>Email<input id="email" type="email" required autocomplete="email"></label>
			<label>Password<input id="password" type="password" required minlength="8" autocomplete="current-password"></label>
			<button type="submit" name="action" value="in">Sign in</button>
			<button type="submit" name="action" value="up">Create account</button>
			<p id="error" class="error"></p>
		</form>`,
		`
		document.getElementById("form").addEventListener("submit", async (event) => {
			event.preventDefault();
			const error = document.getElementById("error");
			error.textContent = "";
			const email = document.getElementById("email").value;
			const password = document.getElementById("password").value;
			const name = document.getElementById("name").value || email;
			try {
				const data = event.submitter.value === "up"
					? await post("/sign-up/email", { name, email, password })
					: await post("/sign-in/email", { email, password });
				go(data);
			} catch (e) { error.textContent = e.message; }
		});`,
	);
}

export function consentPage(): Response {
	return page(
		"Allow access",
		`<h1>Allow access?</h1>
		<p><b id="client">An app</b> wants to use your Stockroom notes for you.</p>
		<p class="muted">It asks for: <span id="scope"></span></p>
		<button id="allow">Allow</button> <button id="deny">Deny</button>
		<p id="error" class="error"></p>`,
		`
		const params = new URLSearchParams(location.search);
		document.getElementById("client").textContent = params.get("client_id") || "An app";
		document.getElementById("scope").textContent = params.get("scope") || "(none)";
		async function answer(accept) {
			try { go(await post("/oauth2/consent", { accept })); }
			catch (e) { document.getElementById("error").textContent = e.message; }
		}
		document.getElementById("allow").onclick = () => answer(true);
		document.getElementById("deny").onclick = () => answer(false);`,
	);
}
