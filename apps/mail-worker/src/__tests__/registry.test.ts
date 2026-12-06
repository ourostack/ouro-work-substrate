import { describe, expect, it } from "vitest"
import { ensurePublicMailboxRegistry } from "@ouro.bot/work-protocol"
import { RegistryStore, emptyRegistry, registryRevision } from "../registry"
import { MemoryBlobs } from "./fakes"

describe("RegistryStore", () => {
  it("reads an empty registry for the domain before anything is written", async () => {
    const store = new RegistryStore(new MemoryBlobs(), "registry/mailroom.json", "ouro.example.test")
    const snapshot = await store.read()
    expect(snapshot.registry).toEqual(emptyRegistry("ouro.example.test"))
    expect(snapshot.revision).toBe(registryRevision(snapshot.registry))
  })

  it("creates the registry once, then updates it against its ETag", async () => {
    const blobs = new MemoryBlobs()
    const store = new RegistryStore(blobs, "registry/mailroom.json", "ouro.example.test")
    const first = await store.update((registry) => ensurePublicMailboxRegistry({ agentId: "ada", domain: "ouro.example.test", registry }))
    expect(first.addedMailbox).toBe(true)
    const second = await store.update((registry) => ensurePublicMailboxRegistry({ agentId: "ada", domain: "ouro.example.test", registry }))
    expect(second.addedMailbox).toBe(false)
    expect((await store.read()).registry.mailboxes).toHaveLength(1)
    expect(blobs.blobs.get("registry/mailroom.json")!.etag).toBe("\"2\"")
  })

  it("retries a write that lost a race, and gives up after three tries", async () => {
    const blobs = new MemoryBlobs()
    const store = new RegistryStore(blobs, "r.json", "ouro.example.test")
    blobs.conflictsLeft = 2
    await expect(store.update((registry) => ({ registry }))).resolves.toMatchObject({ revision: expect.any(String) })
    blobs.conflictsLeft = 3
    await expect(store.update((registry) => ({ registry }))).rejects.toThrow("raced")
  })

  it("does not retry other write failures", async () => {
    const blobs = new MemoryBlobs()
    blobs.failPutsMatching = /r\.json/
    await expect(new RegistryStore(blobs, "r.json", "d").update((registry) => ({ registry }))).rejects.toThrow("write to r.json failed")
  })
})
