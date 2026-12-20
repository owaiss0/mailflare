import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// The outbound consumer claims a job ("sending") before delivering it. Anything
// that can fail and be retried has to happen before the claim, or the retry sees
// a non-queued job and skips it for good.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "node_modules", "mailflare-outbound-claim-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: { contents: `
		export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
		export { applyMigrations } from "./server/runtime/migrate.ts";
		export { processOutboundQueue } from "./src/lib/email/send.ts";
		export { connectorOutboundReceipts, rememberConnectorReceipt } from "./src/lib/mail-connectors/outbound-receipts.ts";
		export { clearMailProviderStates } from "./src/lib/domains/provider-state.ts";
	`, resolveDir: root, sourcefile: "entry.ts" },
	outfile: join(directory, "entry.mjs"), bundle: true, platform: "node", format: "esm", target: "node24",
	tsconfig: join(root, "tsconfig.json"), packages: "external", logLevel: "silent",
	alias: { "next/headers": "next/headers.js", "next/server": "next/server.js", "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	plugins: [{
		name: "fake-sent-copy",
		setup(builder) {
			builder.onResolve({ filter: /^\.\/sent-copy$/ }, () => ({ path: "sent-copy", namespace: "fixture" }));
			builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
				contents: "export const queueSentCopy = (env, from, id, loadMessage) => env.queueSentCopy(from, id, loadMessage);",
			}));
		},
	}],
});
const { SqliteDatabase, applyMigrations, processOutboundQueue, connectorOutboundReceipts, rememberConnectorReceipt, clearMailProviderStates } = await import(pathToFileURL(join(directory, "entry.mjs")).href);

test("a transient attachment read failure leaves the scheduled send for the retry", async (t) => {
	const database = new SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const due = Math.floor(Date.now() / 1000) - 60;
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES ('u', 'me@one.test', 'h', 'Me', 'admin', 1, 1);
		INSERT INTO messages (id, user_id, direction, from_addr, to_addr, subject, status, read, created_at)
			VALUES ('msg', 'u', 'outbound', 'me@one.test', 'you@ext.test', 's', 'queued', 1, 1);
		INSERT INTO message_attachments (id, message_id, filename, content_type, size, r2_key, created_at)
			VALUES ('att', 'msg', 'a.pdf', 'application/pdf', 3, 'attachments/att', 1);
		INSERT INTO outbound_jobs (id, user_id, message_id, status, payload, scheduled_at, created_at, updated_at)
			VALUES ('job', 'u', 'msg', 'queued', '{"from":"me@one.test","to":["you@ext.test"],"subject":"s","mailboxId":"box","userId":"u"}', ${due}, 1, 1);
	`);
	let failures = 1;
	const env = { DB: database, BUCKET: { get: async () => { if (failures-- > 0) throw new Error("R2 503"); return { arrayBuffer: async () => new ArrayBuffer(3) }; } } };
	const payload = { kind: "email.scheduled", jobId: "job", messageId: "msg", scheduledAt: new Date(due * 1000).toISOString() };
	await assert.rejects(processOutboundQueue(env, payload), /R2 503/); // queue will retry this
	await processOutboundQueue(env, payload).catch(() => {}); // the retry
	const job = database.db.prepare("SELECT status FROM outbound_jobs WHERE id = 'job'").get();
	const msg = database.db.prepare("SELECT status FROM messages WHERE id = 'msg'").get();
	assert.notEqual(job.status, "sending", `job stuck in "sending" with message ${msg.status}`);
});

test("accepted connector sends recover after a database failure and retry the late Sent copy", async (t) => {
	const database = new SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES ('u', 'me@one.test', 'h', 'Me', 'admin', 1, 1);
		INSERT INTO messages (id, user_id, direction, from_addr, to_addr, subject, text_body, status, read, created_at)
			VALUES ('msg', 'u', 'outbound', 'me@one.test', 'you@ext.test', 'subject', 'body', 'queued', 1, 1);
		INSERT INTO outbound_jobs (id, user_id, message_id, status, payload, created_at, updated_at)
			VALUES ('job', 'u', 'msg', 'sending', '{}', 1, 1);
	`);
	const bucket = new Map();
	const copies = [];
	const env = {
		DB: database,
		BUCKET: {
			put: async (key, value) => bucket.set(key, value),
			get: async (key) => bucket.has(key) ? { json: async () => JSON.parse(bucket.get(key)) } : null,
			delete: async (key) => bucket.delete(key),
			list: async ({ prefix }) => ({ objects: [...bucket.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })) }),
		},
		queueSentCopy: async (_from, id, loadMessage) => {
			copies.push({ id, message: await loadMessage() });
			if (copies.length === 1) throw new Error("Sent copy queue unavailable");
		},
	};
	const readMessage = () => database.db.prepare("SELECT status, provider_message_id FROM messages WHERE id = 'msg'").get();
	const readJob = () => database.db.prepare("SELECT status FROM outbound_jobs WHERE id = 'job'").get().status;
	database.db.exec(`
		CREATE TRIGGER fail_acceptance BEFORE UPDATE ON outbound_jobs WHEN NEW.status = 'sent'
		BEGIN SELECT RAISE(ABORT, 'Database unavailable after provider acceptance'); END;
	`);
	await assert.rejects(rememberConnectorReceipt(env, "nightmail", "receipt_1", {
		jobId: "job", messageId: "msg", sender: "Me <me@one.test>", recipients: ["You <you@ext.test>"],
		copy: { from: "Me <me@one.test>", to: ["You <you@ext.test>"], cc: [], bcc: [], attachmentIds: [], headers: { "X-Test": "saved" } },
	}), /Database unavailable/);
	assert.equal(bucket.size, 1);
	assert.equal(readJob(), "sending");
	assert.equal(readMessage().status, "queued");
	assert.equal(database.db.prepare("SELECT COUNT(*) FROM plugin_records").pluck().get(), 0);

	database.db.exec("DROP TRIGGER fail_acceptance");
	const tracking = connectorOutboundReceipts(env, "nightmail");
	assert.deepEqual(await tracking.pending(), ["receipt_1"]);
	assert.equal(bucket.size, 0);
	assert.equal(readJob(), "sent");
	assert.deepEqual((await tracking.get("receipt_1")).recipients, ["you@ext.test"]);

	await tracking.reconcile("receipt_1", { status: "accepted" });
	assert.deepEqual(readMessage(), { status: "sent", provider_message_id: null });
	assert.deepEqual(await tracking.pending(), []);
	assert.equal(copies.length, 0);

	const wireId = "<wire@example.test>";
	await assert.rejects(tracking.reconcile("receipt_1", { status: "sent", messageId: wireId }), /Sent copy queue unavailable/);
	assert.deepEqual(readMessage(), { status: "sent", provider_message_id: wireId });
	assert.deepEqual(await tracking.pending(), []);
	assert.deepEqual(await tracking.pending(), []);
	assert.equal(copies.length, 2);
	assert.deepEqual(copies[1], copies[0]);
	assert.equal(copies[1].message.text, "body");
	assert.equal(copies[1].message.headers["X-Test"], "saved");
});

test("Nightmail credential invalidation only clears its saved checks, even with similarly named providers", async (t) => {
	const database = new SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	database.db.exec(`
		CREATE TABLE domain_provider_states (id TEXT PRIMARY KEY);
		INSERT INTO domain_provider_states (id) VALUES
			('one:nightmail-receiving-check'), ('two:nightmail-sending-check'),
			('one:nightmail-extra-receiving-check'), ('one:resend-sending-check');
	`);
	await clearMailProviderStates({ DB: database }, "nightmail");
	const rows = database.db.prepare("SELECT id FROM domain_provider_states ORDER BY id").pluck().all();
	assert.deepEqual(rows, ["one:nightmail-extra-receiving-check", "one:resend-sending-check"]);
});
