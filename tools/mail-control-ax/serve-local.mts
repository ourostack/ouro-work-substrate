// Mail control on loopback for the Ouro AX X-ray: the Worker's own control handler (apps/mail-worker), served by Node
// against a registry in a local file and a made-up domain, so the X-ray never reaches production.
// Usage: node tools/mail-control-ax/serve-local.mts --store <file> --admin-token-file <file> --domain <domain> --port <port>
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { parseArgs } from "node:util";
import control from "../../apps/mail-worker/dist/control.js";
import registry from "../../apps/mail-worker/dist/registry.js";
import azure from "../../apps/mail-worker/dist/azure.js";

const { values } = parseArgs({
  options: {
    store: { type: "string" },
    "admin-token-file": { type: "string" },
    domain: { type: "string" },
    port: { type: "string" },
  },
});
const { store, domain, port } = values;
const tokenFile = values["admin-token-file"];
if (!store || !tokenFile || !domain || !port) throw new Error("serve-local needs --store, --admin-token-file, --domain and --port");

// One blob, the registry, kept in a file; its ETag is its write count.
let writes = 0;
const blobs = {
  async get() {
    return existsSync(store) ? { body: readFileSync(store), etag: `"${writes}"` } : null;
  },
  async put(_name: string, body: string, conditions: { ifMatch?: string; ifNoneMatch?: string } = {}) {
    const current = existsSync(store) ? `"${writes}"` : null;
    if ((conditions.ifMatch && conditions.ifMatch !== current) || (conditions.ifNoneMatch === "*" && current)) {
      throw new azure.PreconditionFailedError("registry changed");
    }
    writeFileSync(store, body);
    writes += 1;
  },
};
const options = {
  registry: new registry.RegistryStore(blobs, "registry/mailroom.json", domain),
  adminToken: readFileSync(tokenFile, "utf-8").trim(),
  domain,
  storage: { azureAccountUrl: "http://127.0.0.1/local", container: "mailroom", registryBlob: "registry/mailroom.json" },
};

createServer(async (incoming, outgoing) => {
  const chunks: Buffer[] = [];
  for await (const chunk of incoming) chunks.push(chunk as Buffer);
  const request = new Request(`http://127.0.0.1:${port}${incoming.url}`, {
    method: incoming.method,
    headers: incoming.headers as Record<string, string>,
    ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
  });
  const response = await control.handleControlRequest(request, options);
  outgoing.writeHead(response.status, { "content-type": "application/json" });
  outgoing.end(await response.text());
}).listen(Number(port), "127.0.0.1", () => process.stdout.write(`mail control on http://127.0.0.1:${port} for ${domain}\n`));
