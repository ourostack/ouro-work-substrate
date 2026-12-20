import { describe, expect, it, vi } from "vitest"
import { PreconditionFailedError, azureBlobContainer, clientSecretTokenSource, jsonBlob, readJsonBlob } from "../azure"

function tokenResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

describe("clientSecretTokenSource", () => {
  it("signs in with client credentials and caches each scope until five minutes before expiry", async () => {
    let now = 0
    const fetch = vi.fn(async () => tokenResponse({ access_token: `t${fetch.mock.calls.length}`, expires_in: 3600 }))
    const tokens = clientSecretTokenSource({ tenantId: "tenant", clientId: "client", clientSecret: "secret", fetch, now: () => now })
    expect(await tokens.token("https://storage.azure.com/.default")).toBe("t1")
    expect(await tokens.token("https://storage.azure.com/.default")).toBe("t1")
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe("https://login.microsoftonline.com/tenant/oauth2/v2.0/token")
    const form = new URLSearchParams(String(init.body))
    expect(Object.fromEntries(form)).toEqual({ grant_type: "client_credentials", client_id: "client", client_secret: "secret", scope: "https://storage.azure.com/.default" })
    now = 3300 * 1000 + 1
    expect(await tokens.token("https://storage.azure.com/.default")).toBe("t2")
    expect(await tokens.token("https://management.azure.com/.default")).toBe("t3")
  })

  it("assumes an hour when Entra leaves out expires_in", async () => {
    const fetch = vi.fn(async () => tokenResponse({ access_token: "t" }))
    const tokens = clientSecretTokenSource({ tenantId: "t", clientId: "c", clientSecret: "s", fetch, now: () => 0 })
    await tokens.token("scope")
    await tokens.token("scope")
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it("names the Entra error, or the HTTP status when the body is not JSON", async () => {
    const failing = clientSecretTokenSource({ tenantId: "t", clientId: "c", clientSecret: "s", fetch: async () => tokenResponse({ error: "invalid_client" }, 401) })
    await expect(failing.token("scope")).rejects.toThrow("Azure sign-in for scope failed: invalid_client")
    const broken = clientSecretTokenSource({ tenantId: "t", clientId: "c", clientSecret: "s", fetch: async () => new Response("<html>", { status: 502 }) })
    await expect(broken.token("scope")).rejects.toThrow("failed: HTTP 502")
  })

  it("uses the global fetch and clock by default", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(tokenResponse({ access_token: "global" }))
    expect(await clientSecretTokenSource({ tenantId: "t", clientId: "c", clientSecret: "s" }).token("scope")).toBe("global")
    spy.mockRestore()
  })
})

describe("azureBlobContainer", () => {
  const tokens = { token: async () => "tok" }

  it("reads a blob with its ETag, and returns null for a missing one", async () => {
    const fetch = vi.fn(async (url: string) => url.endsWith("missing.json")
      ? new Response(null, { status: 404 })
      : new Response("{\"a\":1}", { headers: { etag: "\"e1\"" } }))
    const blobs = azureBlobContainer({ accountUrl: "https://acct.blob.core.windows.net/", container: "mail room", tokens, fetch: fetch as unknown as typeof globalThis.fetch })
    expect(await readJsonBlob(blobs, "registry/mail room.json")).toEqual({ value: { a: 1 }, etag: "\"e1\"" })
    expect(await blobs.get("missing.json")).toBeNull()
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe("https://acct.blob.core.windows.net/mail%20room/registry/mail%20room.json")
    expect(init.headers).toMatchObject({ authorization: "Bearer tok", "x-ms-version": "2023-11-03" })
  })

  it("fails a read on any other status", async () => {
    const blobs = azureBlobContainer({ accountUrl: "https://a", container: "c", tokens, fetch: async () => new Response(null, { status: 403 }) })
    await expect(blobs.get("x")).rejects.toThrow("Blob read x failed: HTTP 403")
  })

  it("writes block blobs with the conditions it is given", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 201 }))
    const blobs = azureBlobContainer({ accountUrl: "https://a", container: "c", tokens, fetch: fetch as unknown as typeof globalThis.fetch })
    await blobs.put("x.json", jsonBlob({ a: 1 }), { ifMatch: "\"e1\"" })
    await blobs.put("y.json", "{}", { ifNoneMatch: "*" })
    await blobs.put("z.json", "{}")
    const calls = fetch.mock.calls as unknown as Array<[string, RequestInit]>
    expect(calls[0]![1]).toMatchObject({ method: "PUT", body: "{\n  \"a\": 1\n}\n", headers: { "x-ms-blob-type": "BlockBlob", "if-match": "\"e1\"" } })
    expect(calls[1]![1].headers).toMatchObject({ "if-none-match": "*" })
    expect(calls[2]![1].headers).not.toHaveProperty("if-match")
  })

  it("reports a lost race as PreconditionFailedError and other failures as errors", async () => {
    const status = { value: 412 }
    const blobs = azureBlobContainer({ accountUrl: "https://a", container: "c", tokens, fetch: async () => new Response(null, { status: status.value }) })
    await expect(blobs.put("x", "{}")).rejects.toBeInstanceOf(PreconditionFailedError)
    status.value = 409
    await expect(blobs.put("x", "{}")).rejects.toBeInstanceOf(PreconditionFailedError)
    status.value = 500
    await expect(blobs.put("x", "{}")).rejects.toThrow("Blob write x failed: HTTP 500")
  })

  it("lists blob names under a prefix across pages", async () => {
    const pages = [
      "<EnumerationResults><Blobs><Blob><Name>outbound/a&amp;b.json</Name></Blob></Blobs><NextMarker>m2</NextMarker></EnumerationResults>",
      "<EnumerationResults><Blobs><Blob><Name>outbound/&lt;c&gt;&quot;&apos;.json</Name></Blob></Blobs><NextMarker/></EnumerationResults>",
    ]
    const fetch = vi.fn(async () => new Response(pages.shift()))
    const blobs = azureBlobContainer({ accountUrl: "https://a", container: "c", tokens, fetch: fetch as unknown as typeof globalThis.fetch })
    expect(await blobs.list("outbound/")).toEqual(["outbound/a&b.json", "outbound/<c>\"'.json"])
    const urls = (fetch.mock.calls as unknown as Array<[string]>).map(([url]) => url)
    expect(urls).toEqual([
      "https://a/c?restype=container&comp=list&prefix=outbound%2F",
      "https://a/c?restype=container&comp=list&prefix=outbound%2F&marker=m2",
    ])
  })

  it("stops listing once it has the names it was asked for", async () => {
    const fetch = vi.fn(async () => new Response("<Blobs><Name>p/1</Name><Name>p/2</Name><NextMarker>m2</NextMarker></Blobs>"))
    const blobs = azureBlobContainer({ accountUrl: "https://a", container: "c", tokens, fetch: fetch as unknown as typeof globalThis.fetch })
    expect(await blobs.list("p/", 1)).toEqual(["p/1"])
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it("fails a list on a bad status", async () => {
    const blobs = azureBlobContainer({ accountUrl: "https://a", container: "c", tokens, fetch: async () => new Response(null, { status: 403 }) })
    await expect(blobs.list("p/")).rejects.toThrow("Blob list p/ failed: HTTP 403")
  })

  it("uses the global fetch by default", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 404 }))
    expect(await azureBlobContainer({ accountUrl: "https://a", container: "c", tokens }).get("x")).toBeNull()
    spy.mockRestore()
  })
})
