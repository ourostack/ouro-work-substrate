// Encrypts with @ouro.bot/work-protocol inside workerd, so check.mts can decrypt it in Node. Cloudflare's node:crypto
// differs from Node's in defaults (publicEncrypt pads with PKCS#1 v1.5 unless told otherwise), and mail encrypted in
// the Worker must open in the harness.
import { encryptForMailKey, generateMailKeyPair } from "@ouro.bot/work-protocol"

export default {
  async fetch(): Promise<Response> {
    const key = generateMailKeyPair("workerd-check")
    const payload = encryptForMailKey(Buffer.from("sealed in workerd"), key.publicKeyPem, key.keyId)
    return Response.json({ privateKeyPem: key.privateKeyPem, payload })
  },
}
