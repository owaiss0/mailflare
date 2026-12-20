import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-connector-parity-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

const state = {
	dnsAnswers: [],
	presenceResult: null,
};

const mocks = {
	"@/db": "export function getDb(env) { return env.db; }",
	"@/db/schema": `
		import { sqliteTable, text, integer } from 'drizzle-orm/sqlite-core';
		export const pluginRecords = sqliteTable('plugin_records', {
			id: text('id').primaryKey(), pluginId: text('plugin_id'), collection: text('collection'),
			recordId: text('record_id'), data: text('data'), indexKey: text('index_key'), sortValue: integer('sort_value'),
			updatedAt: integer('updated_at', { mode: 'timestamp_ms' }),
		});`,
	"@/lib/dns-query": "export async function queryDns(){return globalThis.__parityState.dnsAnswers;}",
	"@/lib/cloudflare-dns": "export async function createDnsRecord(){}export async function deleteDnsRecord(){}export async function listMxRecords(){return [];}",
	"@/lib/domains/mx-targets": "export const isInboundSmtpMx=()=>false;export const isResendInboundMx=()=>false;",
	"@/lib/domains/provision": "export const isManualZone=(z)=>z==='manual';",
	"@/plugins/generated-mail": `export const mailConnectors=[
		{
			provider:'nightmail',
			env:['NIGHTMAIL_API_KEY'],
			settings:[],
			systemMail:{variable:'NIGHTMAIL_SYSTEM_EMAIL_FROM'},
			receiving:{matchesMx:(t)=>/\\.nightmail\\.dev\\.?$/i.test(t.trim()), async presence(){return globalThis.__parityState.presenceResult;}},
			sending:{async presence(){return globalThis.__parityState.presenceResult;}},
		},
		{provider:'basic', env:[], settings:[], receiving:{}, sending:{}},
		{provider:'exact', env:[], settings:[], receiving:{async expectedMx() { return ['inbound-smtp.us-east-1.amazonaws.com']; }}, sending:{}},
	];`,
	"@/lib/mail-connectors/host": "export function createMailHost(){return {};}",
	"@/app/(admin)/domains/api": "export async function requestJson(){return {};}",
	"@/lib/dns-status": "export function summariseDns(){return {};}",
	"@/lib/domains/dns-audit": "export async function auditDomainDns(){return {};}",
	"@/lib/domains/service": "export async function getDomainDns(){return {};}",
};

await build({
	stdin: {
		contents: `
			export { isDomainDnsReady } from './src/lib/domains/dns-view';
			export { isInboundMxPublished } from './src/lib/domains/receiving-dns';
			export { connectorSendingPresence } from './src/lib/mail-connectors/registry';
			export { orderProviderOptions } from './src/app/(admin)/domains/use-mail-providers';
			export { createConnectorLeases } from './src/lib/plugins/storage';
		`,
		resolveDir: root,
		loader: "ts",
	},
	outfile: join(outDir, "bundle.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	packages: "external",
	alias: { "@": join(root, "src") },
	plugins: [{
		name: "mock-parity-deps",
		setup(builder) {
			const exact = new Set(Object.keys(mocks));
			builder.onResolve({ filter: /.*/ }, (args) => {
				if (exact.has(args.path)) return { path: args.path, namespace: "mock" };
				if (args.path === "./host" && args.importer.includes("mail-connectors")) {
					return { path: "@/lib/mail-connectors/host", namespace: "mock" };
				}
				if (args.path === "./api" && args.importer.includes("use-mail-providers")) {
					return { path: "@/app/(admin)/domains/api", namespace: "mock" };
				}
				return null;
			});
			builder.onLoad({ filter: /.*/, namespace: "mock" }, (args) => ({ contents: mocks[args.path], loader: "js", resolveDir: root }));
		},
	}],
});

const { isDomainDnsReady, isInboundMxPublished, connectorSendingPresence, orderProviderOptions, createConnectorLeases } = await import(pathToFileURL(join(outDir, "bundle.mjs")).href);

beforeEach(() => {
	globalThis.__parityState = state;
	state.dnsAnswers = [];
	state.presenceResult = null;
});

test("DNS readiness accepts only the MX expected for the connector's domain", async () => {
	const env = { BUCKET: { get: async () => null, put: async () => undefined } };
	const domain = { id: "d1", hostname: "acme.com", receivingProvider: "exact", sendingProvider: "none", zoneId: "manual" };
	state.dnsAnswers = ["10 inbound-smtp.eu-west-1.amazonaws.com."];
	assert.equal(await isDomainDnsReady(env, domain), false);
	state.dnsAnswers = ["10 inbound-smtp.us-east-1.amazonaws.com."];
	assert.equal(await isDomainDnsReady(env, domain), true);
});

test("expired connector leases cannot acknowledge or release another worker's delivery", async () => {
	const sqlite = new Database(":memory:");
	try {
		sqlite.exec("CREATE TABLE plugin_records (id TEXT PRIMARY KEY, plugin_id TEXT, collection TEXT, record_id TEXT, data TEXT, index_key TEXT, sort_value INTEGER, updated_at INTEGER)");
		const env = { db: drizzle(sqlite) };
		const firstWorker = createConnectorLeases(env, "email-nightmail");
		const secondWorker = createConnectorLeases(env, "email-nightmail");
		const first = await firstWorker.lease("delivery", "evt_1", 60_000);
		assert.equal(await secondWorker.lease("delivery", "evt_1", 60_000), "busy");
		sqlite.exec("UPDATE plugin_records SET updated_at = 0");
		const second = await secondWorker.lease("delivery", "evt_1", 60_000);
		assert.equal(await first.complete(), false);
		await first.release();
		assert.equal(await firstWorker.lease("delivery", "evt_1", 60_000), "busy");
		assert.equal(await second.complete(), true);
		await second.release();
		assert.equal(await firstWorker.lease("delivery", "evt_1", 60_000), "completed");
		await firstWorker.pruneCompleted("delivery", new Date(Date.now() + 1000));
		assert.equal(typeof await firstWorker.lease("delivery", "evt_1", 60_000), "object");
	} finally {
		sqlite.close();
	}
});

test("isDomainDnsReady and isInboundMxPublished delegate unknown providers to connector.receiving.matchesMx", async () => {
	const env = { BUCKET: { get: async () => null, put: async () => undefined } };
	state.dnsAnswers = ["10 inbound.mx.nightmail.dev"];
	assert.equal(await isDomainDnsReady(env, { id: "d1", hostname: "acme.com", receivingProvider: "nightmail", sendingProvider: "none", zoneId: "manual" }), true);

	state.dnsAnswers = ["10 mx.other.test"];
	assert.equal(await isDomainDnsReady(env, { id: "d1", hostname: "acme.com", receivingProvider: "nightmail", sendingProvider: "none", zoneId: "manual" }), false);

	assert.equal(await isInboundMxPublished({ hostname: "acme.com", receivingProvider: "basic", zoneId: "manual" }), null);
	assert.equal(await isInboundMxPublished({ hostname: "acme.com", receivingProvider: "unknown", zoneId: "manual" }), null);
});

test("connectorSendingPresence queries optional sending.presence hook", async () => {
	state.presenceResult = true;
	assert.equal(await connectorSendingPresence({}, "nightmail", { id: "d1", hostname: "acme.com", sendingProvider: "cloudflare" }), true);
	assert.equal(await connectorSendingPresence({}, "basic", { id: "d1", hostname: "acme.com", sendingProvider: "cloudflare" }), null);
});

test("orderProviderOptions places connector plugins directly after Resend", () => {
	const ordered = orderProviderOptions(
		[{ id: "cloudflare" }, { id: "resend" }, { id: "ses" }, { id: "smtp" }],
		[{ id: "nightmail" }],
	);
	assert.deepEqual(ordered.map((x) => x.id), ["cloudflare", "resend", "nightmail", "ses", "smtp"]);
});
