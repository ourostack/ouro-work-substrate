// The mail-control door for agents: the commands declared in actions/mail-control.actions.mts, each built from the
// generated commands.json and run against apps/mail-control over HTTP. The service's bearer token is read from a file
// (--token-file), never from the environment; the base address comes from --url or MAIL_CONTROL_URL.
import { readFileSync } from "node:fs";
import { defineCli, defineCommand, type CommandDef } from "../../lib/ouro-ui/registry/ouro/ax/ax-command.ts";
import { defineExitCodes, BASE_EXIT_CODES } from "../../lib/ouro-ui/registry/ouro/ax/exit-codes.ts";
import { AxError } from "../../lib/ouro-ui/registry/ouro/ax/problem.ts";
import { fromCli } from "../../actions/generated/web.ts";

export const exits = defineExitCodes([
  ...BASE_EXIT_CODES,
  { code: 3, name: "unavailable", short: "unavailable", meaning: "the service didn't answer" },
]);

const generated = JSON.parse(readFileSync(new URL("../../actions/generated/commands.json", import.meta.url), "utf-8")) as {
  commands: Array<Omit<CommandDef, "run" | "text">>;
};

const CONNECTION_FLAGS = {
  "token-file": { type: "string" as const, description: "A file holding the service's admin token. The token is read from the file, never passed on the command line." },
  url: { type: "string" as const, description: "The mail-control base address, such as https://mail.example.test. Defaults to MAIL_CONTROL_URL." },
};

interface Connection {
  url: string;
  token: string;
}

function connectionOf(input: Record<string, unknown>): Connection {
  const url = typeof input["url"] === "string" ? input["url"] : process.env["MAIL_CONTROL_URL"];
  if (!url) {
    throw new AxError({ code: "no-url", exit: exits.code("usage"), thing: "mail-control", problem: "no service address is set", fix: "rerun with --url https://<mail-control> or set MAIL_CONTROL_URL" });
  }
  const tokenFile = input["token-file"];
  if (typeof tokenFile !== "string") {
    throw new AxError({ code: "no-token", exit: exits.code("usage"), thing: "mail-control", problem: "no token file was given", fix: "mail-control mailbox ensure <agentId> --token-file <file>" });
  }
  let token: string;
  try {
    token = readFileSync(tokenFile, "utf-8").trim();
  } catch {
    throw new AxError({ code: "token-file-unreadable", exit: exits.code("usage"), thing: "mail-control", problem: "the token file could not be read", fix: "pass --token-file with a readable file holding the service's admin token" });
  }
  return { url: url.replace(/\/+$/, ""), token };
}

/** Sends one call to the service and returns its JSON body, or throws what went wrong as the tool's own error. */
async function post(connection: Connection, path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetch(`${connection.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${connection.token}` },
      body: JSON.stringify(Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined))),
    });
  } catch (error) {
    throw new AxError({ code: "unavailable", exit: exits.code("unavailable"), thing: "mail-control", problem: `the service at ${connection.url} did not answer (${error instanceof Error ? error.message : String(error)})`, fix: "check the address, then run the same command again" });
  }
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (response.ok) return payload;
  const problem = typeof payload["error"] === "string" ? payload["error"] : `HTTP ${response.status}`;
  if (response.status >= 500) {
    throw new AxError({ code: "unavailable", exit: exits.code("unavailable"), thing: "mail-control", problem, fix: "run the same command again later" });
  }
  throw new AxError({
    code: response.status === 401 ? "unauthorized" : "rejected",
    exit: exits.code("error"),
    thing: "mail-control",
    problem,
    fix: response.status === 401 ? "use the admin token the service was deployed with" : "fix the input the message names, then run the command again",
  });
}

/** Reads the service's public health route, which needs no token. */
async function get(url: string, path: string): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetch(`${url}${path}`, { signal: AbortSignal.timeout(10_000) });
  } catch (error) {
    throw new AxError({ code: "unavailable", exit: exits.code("unavailable"), thing: "mail-control", problem: `the service at ${url} did not answer (${error instanceof Error ? error.message : String(error)})`, fix: "check the address, then run the same command again" });
  }
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    throw new AxError({ code: "unavailable", exit: exits.code("unavailable"), thing: "mail-control", problem: `the service answered HTTP ${response.status}`, fix: "run the same command again later" });
  }
  return payload;
}

/** The keys come back as one JSON string (the output field's shape); the service returns each one only here. */
function ensuredResult(payload: Record<string, unknown>): { mailboxAddress: string; sourceAlias?: string; generatedPrivateKeys: string } {
  return {
    mailboxAddress: String(payload["mailboxAddress"]),
    ...(typeof payload["sourceAlias"] === "string" ? { sourceAlias: payload["sourceAlias"] } : {}),
    generatedPrivateKeys: JSON.stringify(payload["generatedPrivateKeys"] ?? {}),
  };
}

function healthText(result: { domain: string; mailboxes: number; sourceGrants: number }): string {
  return `mail-control answers for ${result.domain}: ${result.mailboxes} mailboxes, ${result.sourceGrants} source grants.`;
}

const runners: Record<string, (input: Record<string, unknown>) => Promise<unknown>> = {
  health: async (input) => {
    const url = typeof input["url"] === "string" ? input["url"] : process.env["MAIL_CONTROL_URL"];
    if (!url) throw new AxError({ code: "no-url", exit: exits.code("usage"), thing: "mail-control", problem: "no service address is set", fix: "mail-control health --url https://<mail-control>" });
    const payload = await get(url.replace(/\/+$/, ""), "/health");
    return { domain: String(payload["domain"]), mailboxes: Number(payload["mailboxes"]), sourceGrants: Number(payload["sourceGrants"]) };
  },
  "mailbox ensure": async (input) => {
    if (!input["ownerEmail"] && (input["source"] || input["sourceTag"])) {
      throw new AxError({ code: "no-owner-email", exit: exits.code("usage"), thing: "mailbox ensure", problem: "a source needs an owner email", fix: "rerun with --owner-email <email>" });
    }
    const payload = await post(connectionOf(input), "/v1/mailboxes/ensure", {
      agentId: input["agentId"],
      ownerEmail: input["ownerEmail"],
      source: input["source"],
      sourceTag: input["sourceTag"],
    });
    return ensuredResult(payload);
  },
  "mailbox rotate-keys": async (input) => {
    if (!input["rotateMailbox"] && !input["rotateSourceGrant"]) {
      throw new AxError({ code: "no-rotation-target", exit: exits.code("usage"), thing: "mailbox rotate-keys", problem: "no key rotation target was chosen", fix: "rerun with --rotate-mailbox or --rotate-source-grant (and --owner-email for a source grant)" });
    }
    if (!input["ownerEmail"] && (input["source"] || input["sourceTag"] || input["rotateSourceGrant"])) {
      throw new AxError({ code: "no-owner-email", exit: exits.code("usage"), thing: "mailbox rotate-keys", problem: "a source needs an owner email", fix: "rerun with --owner-email <email>" });
    }
    const payload = await post(connectionOf(input), "/v1/mailboxes/rotate-keys", {
      agentId: input["agentId"],
      ownerEmail: input["ownerEmail"],
      source: input["source"],
      sourceTag: input["sourceTag"],
      rotateMailbox: input["rotateMailbox"],
      rotateSourceGrant: input["rotateSourceGrant"],
      reason: input["reason"],
    });
    return {
      ...ensuredResult(payload),
      rotatedMailbox: payload["rotatedMailbox"] === true,
      rotatedSourceGrant: payload["rotatedSourceGrant"] === true,
      keyRetention: "Old keys stop working for new mail. Keep previous private keys in the vault for mail already received.",
    };
  },
};

const twinNames: Record<string, string> = {
  health: "service-health",
  "mailbox ensure": "ensure-mailbox",
  "mailbox rotate-keys": "rotate-mailbox-keys",
};

const commands = generated.commands.map((def) => {
  const run = runners[def.name];
  const twin = twinNames[def.name];
  if (!run || !twin) throw new Error(`mail-control: no runner for "${def.name}". Fix: add one beside the others in cli.mts.`);
  const flags = def.name === "health" ? { url: CONNECTION_FLAGS.url } : { ...def.flags, ...CONNECTION_FLAGS };
  return defineCommand<unknown>({
    ...def,
    summary: def.name === "health" ? def.summary : `${def.summary} Requires --json; keep output private and store new keys in the owning vault.`,
    flags,
    examples: def.name === "health"
      ? ["mail-control health --url <address> --json"]
      : def.name === "mailbox rotate-keys"
        ? [
            "mail-control mailbox rotate-keys <agentId> --rotate-mailbox --token-file <file> --url <address> --json",
            "mail-control mailbox rotate-keys <agentId> --owner-email <email> --rotate-source-grant --token-file <file> --url <address> --json",
          ]
        : [
            "mail-control mailbox ensure <agentId> --token-file <file> --url <address> --json",
            "mail-control mailbox ensure <agentId> --owner-email <email> --token-file <file> --json",
          ],
    run: (input, context) => {
      if (def.name !== "health" && !context.json) {
        throw new AxError({
          code: "keys-require-json",
          exit: exits.code("usage"),
          thing: def.name,
          problem: "nothing was done; private keys require --json and earlier keys are not shown again",
          fix: "rerun with --json, keep the output private and store new keys in the owning vault; if a key is lost, see mail-control mailbox rotate-keys --help. Rotation cannot recover mail encrypted to a lost key",
        });
      }
      return run(fromCli(twin as never, input));
    },
    ...(def.name === "health" ? { text: (result: unknown) => healthText(result as Parameters<typeof healthText>[0]) } : {}),
  });
});

export const mailControlCli = defineCli({
  name: "mail-control",
  about: [
    "mail-control sets up mailboxes and rotates keys; it does not read or send mail.",
    "Set MAIL_CONTROL_URL or pass --url with each command.",
    "For reading mail, sender decisions and sending, see:",
    "https://github.com/ourostack/ouro-work-substrate/blob/main/docs/operations.md",
  ],
  exits,
  // Edit, delete and remove are not what this door does; each answer names the command that is.
  ambiguous: Object.fromEntries(
    ["edit", "delete", "remove"].map((word) => [word, [
      { means: "replace the mailbox's keys", use: "mailbox rotate-keys {args}" },
      { means: "set the mailbox up again, which changes nothing once it exists", use: "mailbox ensure {args}" },
    ]]),
  ),
  commands,
});
