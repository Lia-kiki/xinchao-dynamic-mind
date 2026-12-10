# Isolated Aru cloud mailbox prototype

Research only. No production deployment, credentials, Aru Host state or real push calls.
See [the full study](../../docs/ARU-CLOUD-RECEIVER-STUDY.md) for evidence, limitations, costs and migration gates.

From `cloudflare/`, with the locked development dependencies installed:

```sh
npm run test:receiver
npx wrangler deploy --dry-run --config receiver-prototype/wrangler.local.jsonc
```

The local build configuration disables the entrypoint and all public routes. Do not deploy it as a production service. `fixture.js` is test-only and exposes synthetic provisioning, storage fault injection and snapshots; it must never be bundled as the public entrypoint.

The real mailbox implements Aru v2 submit/fetch/ACK framing, token separation, SQLite persistence, stable relay HMAC identity and Alarm retries. Tests use the unmodified public Host implementation as an oracle. They include a separate unmodified mind Worker, simulated phone decryption and OAuth receipt. No test proves actual iOS background execution or a real Cloudflare deployment.

Unlike the reference Host, unknown endpoint enrollment is closed by default. Optional one-shot enrollment requires an exact private invitation origin and a start/end interval no longer than 15 minutes, with a persistent consumed flag. Production operators must generate a high-entropy invitation origin, verify native-client discovery and remove invitation configuration after enrollment. Test fixtures use synthetic origins only.

Before any deployment, implement source-delivery expiry propagation, discovery if required by the real client, scheduled repair and production backup tooling. The sealed-event protocol currently carries no original mind TTL, so retained ciphertext must not be mistaken for a still-valid drive signal. These are explicit gates, not implemented production features.
