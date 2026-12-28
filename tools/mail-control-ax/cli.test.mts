import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runCli } from "../../lib/ouro-ui/registry/ouro/ax/cli.ts";
import { mailControlCli } from "./cli.mts";

const TOKEN = "test-admin-token-not-a-secret";

interface Seen {
  path: string;
  auth: string | undefined;
  body: Record<string, unknown>;
}

/** A loopback stand-in for mail-control's two agent routes; it records each call and answers with the reply the test sets. */
async function serve(reply: (seen: Seen) => { status: number; body: unknown }): Promise<{ url: string; calls: Seen[]; close(): Promise<void> }> {
  const calls: Seen[] = [];
  const server: Server = createServer(async (request: IncomingMessage, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const seen: Seen = {
      path: request.url ?? "",
      auth: request.headers.authorization,
      body: JSON.parse(Buffer.concat(chunks).toString("utf-8") || "{}") as Record<string, unknown>,
    };
    calls.push(seen);
    const { status, body } = reply(seen);
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, calls, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, stdio: { stdout: { write: (s: string) => out.push(s) }, stderr: { write: (s: string) => err.push(s) } } };
}

const ensuredBody = {
  ok: true,
  mailboxAddress: "inbox-agent@ouro.example.test",
  generatedPrivateKeys: { "mail-key-1": "made-up-private-key" },
};

function tokenFile(dir: string): string {
  const path = join(dir, "admin-token");
  writeFileSync(path, `${TOKEN}\n`);
  return path;
}

test("mailbox ensure posts the agent's id and owner to the service with the token from its file, and prints the new keys under --json", async () => {
  const keys = { "mail-key-1": "made-up-private-key", "source-key-1": "made-up-source-private-key" };
  const service = await serve(() => ({ status: 200, body: { ...ensuredBody, sourceAlias: "test.example.owner.inbox-agent@ouro.example.test", generatedPrivateKeys: keys } }));
  const dir = mkdtempSync(join(tmpdir(), "mail-door-"));
  try {
    const { out, err, stdio } = io();
    const code = await runCli(mailControlCli, ["mailbox", "ensure", "inbox-agent", "--owner-email", "owner@example.test", "--token-file", tokenFile(dir), "--url", service.url, "--json"], stdio);
    assert.equal(code, 0, err.join(""));
    assert.equal(service.calls[0]?.path, "/v1/mailboxes/ensure");
    assert.equal(service.calls[0]?.auth, `Bearer ${TOKEN}`);
    assert.deepEqual(service.calls[0]?.body, { agentId: "inbox-agent", ownerEmail: "owner@example.test" });
    const result = JSON.parse(out.join("")) as { mailboxAddress: string; generatedPrivateKeys: string };
    assert.equal(result.mailboxAddress, "inbox-agent@ouro.example.test");
    assert.equal((result as { sourceAlias?: string }).sourceAlias, "test.example.owner.inbox-agent@ouro.example.test");
    assert.deepEqual(JSON.parse(result.generatedPrivateKeys), keys);
  } finally {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mailbox commands refuse without --json before contacting the service", async () => {
  const service = await serve(() => ({ status: 200, body: ensuredBody }));
  const dir = mkdtempSync(join(tmpdir(), "mail-door-"));
  try {
    for (const command of ["ensure", "rotate-keys"]) {
      const { out, err, stdio } = io();
      const code = await runCli(mailControlCli, ["mailbox", command, "inbox-agent", "--owner-email", "owner@example.test", "--token-file", tokenFile(dir), "--url", service.url], stdio);
      assert.equal(code, 2);
      assert.match(err.join(""), /--json/);
      assert.match(err.join(""), /not.*shown again/i);
      assert.match(err.join(""), /rotate-keys/);
      assert.match(err.join(""), /cannot recover/i);
      assert.equal(out.join(""), "");
    }
    assert.equal(service.calls.length, 0);
  } finally {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mailbox command help explains the one-time private key handoff", async () => {
  for (const command of ["ensure", "rotate-keys"]) {
    const { out, stdio } = io();
    assert.equal(await runCli(mailControlCli, ["mailbox", command, "--help"], stdio), 0);
    assert.match(out.join(""), /requires\s+--json/i);
    assert.match(out.join(""), /keep.*private/i);
    assert.match(out.join(""), /vault/i);
    if (command === "rotate-keys") {
      assert.match(out.join(""), /rotate-keys <agentId> --rotate-mailbox/);
      assert.match(out.join(""), /rotate-keys <agentId> --owner-email <email>\s+--rotate-source-grant/);
    } else {
      assert.ok(out.join("").split("\n").every((line) => line.length <= 100));
    }
  }
});

test("repeated ensure returns no keys under --json without claiming they are in the vault", async () => {
  let first = true;
  const service = await serve(() => {
    const body = first ? ensuredBody : { ...ensuredBody, generatedPrivateKeys: {} };
    first = false;
    return { status: 200, body };
  });
  const dir = mkdtempSync(join(tmpdir(), "mail-door-"));
  try {
    const args = ["mailbox", "ensure", "inbox-agent", "--token-file", tokenFile(dir), "--url", service.url, "--json"];
    const initial = io();
    assert.equal(await runCli(mailControlCli, args, initial.stdio), 0);
    assert.deepEqual(JSON.parse(JSON.parse(initial.out.join("")).generatedPrivateKeys), { "mail-key-1": "made-up-private-key" });
    const repeat = io();
    assert.equal(await runCli(mailControlCli, args, repeat.stdio), 0);
    assert.deepEqual(JSON.parse(JSON.parse(repeat.out.join("")).generatedPrivateKeys), {});
    assert.equal(JSON.parse(repeat.out.join("")).sourceAlias, undefined);
    assert.doesNotMatch(repeat.out.join("") + repeat.err.join(""), /vault already holds/i);
  } finally {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mailbox rotate-keys sends only the flags it was given, as the service names them", async () => {
  const service = await serve(() => ({ status: 200, body: { ...ensuredBody, rotatedMailbox: true, rotatedSourceGrant: false } }));
  const dir = mkdtempSync(join(tmpdir(), "mail-door-"));
  try {
    const { out, stdio } = io();
    const code = await runCli(mailControlCli, ["mailbox", "rotate-keys", "inbox-agent", "--rotate-mailbox", "--reason", "lost laptop", "--token-file", tokenFile(dir), "--url", service.url, "--json"], stdio);
    assert.equal(code, 0);
    assert.equal(service.calls[0]?.path, "/v1/mailboxes/rotate-keys");
    assert.deepEqual(service.calls[0]?.body, { agentId: "inbox-agent", rotateMailbox: true, reason: "lost laptop" });
    assert.deepEqual(JSON.parse(JSON.parse(out.join("")).generatedPrivateKeys), { "mail-key-1": "made-up-private-key" });
    const result = JSON.parse(out.join(""));
    assert.equal(result.rotatedMailbox, true);
    assert.equal(result.rotatedSourceGrant, false);
    assert.match(result.keyRetention, /keep previous private keys.*vault.*already received/i);
  } finally {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mailbox rotate-keys hands over a delegated source key under --json", async () => {
  const keys = { "source-key-1": "made-up-source-private-key" };
  const service = await serve(() => ({ status: 200, body: { ...ensuredBody, generatedPrivateKeys: keys, rotatedMailbox: false, rotatedSourceGrant: true } }));
  const dir = mkdtempSync(join(tmpdir(), "mail-door-"));
  try {
    const { out, stdio } = io();
    const code = await runCli(mailControlCli, ["mailbox", "rotate-keys", "inbox-agent", "--owner-email", "owner@example.test", "--rotate-source-grant", "--token-file", tokenFile(dir), "--url", service.url, "--json"], stdio);
    assert.equal(code, 0);
    assert.deepEqual(service.calls[0]?.body, { agentId: "inbox-agent", ownerEmail: "owner@example.test", rotateSourceGrant: true });
    assert.deepEqual(JSON.parse(JSON.parse(out.join("")).generatedPrivateKeys), keys);
    assert.equal(JSON.parse(out.join("")).rotatedSourceGrant, true);
  } finally {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a refused token exits 1 with the service's message and the fix", async () => {
  const service = await serve(() => ({ status: 401, body: { ok: false, error: "unauthorized" } }));
  const dir = mkdtempSync(join(tmpdir(), "mail-door-"));
  try {
    const { err, stdio } = io();
    const code = await runCli(mailControlCli, ["mailbox", "ensure", "inbox-agent", "--token-file", tokenFile(dir), "--url", service.url, "--json"], stdio);
    assert.equal(code, 1);
    assert.match(err.join(""), /unauthorized/);
    assert.match(err.join(""), /admin token/);
  } finally {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a service that does not answer exits 3, and no token file is a usage error with its fix", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mail-door-"));
  try {
    const down = io();
    assert.equal(await runCli(mailControlCli, ["mailbox", "ensure", "inbox-agent", "--token-file", tokenFile(dir), "--url", "http://127.0.0.1:9", "--json"], down.stdio), 3);
    assert.match(down.err.join(""), /did not answer/);

    const missing = io();
    assert.equal(await runCli(mailControlCli, ["mailbox", "ensure", "inbox-agent", "--url", "http://127.0.0.1:9", "--json"], missing.stdio), 2);
    assert.match(missing.err.join(""), /--token-file/);

    const unreadable = io();
    assert.equal(await runCli(mailControlCli, ["mailbox", "ensure", "inbox-agent", "--token-file", join(dir, "missing"), "--url", "http://127.0.0.1:9", "--json"], unreadable.stdio), 2);
    assert.match(unreadable.err.join(""), /fix:.*--token-file.*readable/i);

    const noTarget = io();
    assert.equal(await runCli(mailControlCli, ["mailbox", "rotate-keys", "inbox-agent", "--json"], noTarget.stdio), 2);
    assert.match(noTarget.err.join(""), /--rotate-mailbox.*--rotate-source-grant/);

    for (const args of [
      ["mailbox", "ensure", "inbox-agent", "--source", "gmail", "--json"],
      ["mailbox", "rotate-keys", "inbox-agent", "--rotate-source-grant", "--json"],
    ]) {
      const noOwner = io();
      assert.equal(await runCli(mailControlCli, args, noOwner.stdio), 2);
      assert.match(noOwner.err.join(""), /fix:.*--owner-email/i);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("overview points to the existing mail APIs", async () => {
  const { out, stdio } = io();
  assert.equal(await runCli(mailControlCli, ["--help"], stdio), 0);
  assert.match(out.join(""), /does not read or send mail/);
  assert.match(out.join(""), /docs\/operations\.md/);
  assert.ok(out.join("").split("\n").every((line) => line.length <= 100));
});
