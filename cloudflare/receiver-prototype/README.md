# Independent Aru cloud mailbox candidate

Continues the isolated prototype on `codex/aru-cloud-receiver`. See [production cutover checklist](../../docs/ARU-CLOUD-RECEIVER-CUTOVER.md), [deployment and acceptance](../../docs/ARU-CLOUD-RECEIVER-ACCEPTANCE.md) and [the original investigation](../../docs/ARU-CLOUD-RECEIVER-STUDY.md).

From `cloudflare/`:

```sh
npm run test:receiver
npx wrangler deploy --dry-run --config receiver-prototype/wrangler.example.jsonc
```

The example is disabled by default. `fixture.js` is test-only; never deploy it. A dedicated staging config must have a new Worker and SQLite namespace. Do not switch production sender credentials until real phone and Mac-power-off acceptance succeeds and the user authorizes that switch.

Implemented: minimal Host discovery and genuine one-time pairing, one-shot bounded enrollment, source expiry propagation, legacy quarantine, durable retries and repair, consistent paged backup, authenticated encrypted backup files, empty-only transactional restore, and staging-only layered acceptance proofs. Original mind algorithms and OAuth are unchanged.

`transfer.mjs` takes `MAILBOX_ORIGIN`, `MAILBOX_OPERATIONS_TOKEN` and `MAILBOX_BACKUP_KEY_FILE` via private environment. Backups are `.snapshot.enc` files, mode 0600 under a 0700 directory. Restore requires an empty destination, `RESTORE_ENABLED=true`, `DELIVERY_PAUSED=true`, and an exact `--confirm-origin` argument. It does not automatically resume notifications.

A relay 2xx is not a phone ACK or model receipt. Real native-client discovery and iOS background behavior must be tested on the phone. The independent staging MCP receipt uses its own Bearer and does not change production OAuth or the original four tools.
