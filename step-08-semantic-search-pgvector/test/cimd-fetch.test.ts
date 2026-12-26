// Our fetcher for Client ID Metadata Documents: the client_id URL comes from whoever
// starts a sign-in, so it must never be followed somewhere we didn't check.
import { afterEach, expect, it, vi } from "vitest";
import { fetchClientMetadataResource } from "../src/cimd-fetch.ts";

const URL_OK = "https://chatgpt.com/oauth/client.json";

afterEach(() => vi.restoreAllMocks());

function fakeFetch(status: number) {
	const body = status === 304 ? null : "{}";
	return vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValue(new Response(body, { status, headers: { location: "https://10.0.0.1/" } }));
}

it.each([301, 302, 303, 307, 308])("refuses a %i redirect", async (status) => {
	fakeFetch(status);
	await expect(fetchClientMetadataResource(URL_OK)).rejects.toThrow("redirected");
});

it("lets 304 Not Modified through, so a cached document can be revalidated", async () => {
	fakeFetch(304);
	const response = await fetchClientMetadataResource(URL_OK, {
		headers: { "if-none-match": '"abc"' },
	});
	expect(response.status).toBe(304);
});

it("asks fetch not to follow redirects itself", async () => {
	const spy = fakeFetch(200);
	await fetchClientMetadataResource(URL_OK);
	expect(spy.mock.calls[0]![1]).toMatchObject({ redirect: "manual" });
});

it.each([
	"http://chatgpt.com/oauth/client.json",
	"https://localhost/client.json",
	"https://127.0.0.1/client.json",
	"https://10.0.0.1/client.json",
	"https://169.254.169.254/latest/meta-data",
])("refuses %s before sending anything", async (url) => {
	const spy = fakeFetch(200);
	await expect(fetchClientMetadataResource(url)).rejects.toThrow();
	expect(spy).not.toHaveBeenCalled();
});
