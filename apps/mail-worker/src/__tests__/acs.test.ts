import { describe, expect, it, vi } from "vitest"
import { acsSenderUsernames } from "../acs"

const target = { subscriptionId: "sub", resourceGroup: "rg", emailService: "svc", domain: "Ouro.Example.Test", tokens: { token: async () => "arm" } }

describe("acsSenderUsernames", () => {
  it("puts the agent's sender username with a readable display name", async () => {
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }))
    await acsSenderUsernames({ ...target, fetch: fetch as unknown as typeof globalThis.fetch }).ensure("ada_lovelace")
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe("https://management.azure.com/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Communication/emailServices/svc/domains/ouro.example.test/senderUsernames/ada-lovelace?api-version=2026-03-18")
    expect(init).toMatchObject({ method: "PUT", headers: { authorization: "Bearer arm" } })
    expect(JSON.parse(String(init.body))).toEqual({ properties: { displayName: "Ada Lovelace", username: "ada-lovelace" } })
  })

  it("refuses an agent id it cannot turn into a username", async () => {
    await expect(acsSenderUsernames(target).ensure("_-_")).rejects.toThrow("cannot derive an ACS sender username")
  })

  it("names ARM's error, or the HTTP status", async () => {
    const withMessage = acsSenderUsernames({ ...target, fetch: async () => Response.json({ error: { message: " Forbidden by policy " } }, { status: 403 }) })
    await expect(withMessage.ensure("ada")).rejects.toThrow("ACS sender username ensure failed for ada@ouro.example.test: Forbidden by policy")
    const bare = acsSenderUsernames({ ...target, fetch: async () => new Response("nope", { status: 500 }) })
    await expect(bare.ensure("ada")).rejects.toThrow(": HTTP 500")
  })

  it("uses the global fetch by default", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"))
    await acsSenderUsernames(target).ensure("ada")
    expect(spy).toHaveBeenCalledOnce()
    spy.mockRestore()
  })
})
