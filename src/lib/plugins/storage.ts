import { and, desc, eq, lt } from "drizzle-orm";
import type { PluginRecord, PluginStorage } from "@mailflare/plugin-sdk";
import type { MailHost } from "@mailflare/plugin-sdk/mail";
import { getDb } from "@/db";
import { pluginRecords } from "@/db/schema";

const MAX_LIST = 500;
const MAX_DATA_BYTES = 256 * 1024;
const NAME = /^[\w$.-]{1,40}$/;
const RECORD_ID = /^[\w$.@:+-]{1,100}$/;
const COMPLETED = "completed";

function recordKey(pluginId: string, collection: string, id: string): string {
	if (!NAME.test(collection)) throw new Error(`Invalid collection name "${collection}"`);
	if (!RECORD_ID.test(id)) throw new Error(`Invalid record id "${id}"`);
	return `${pluginId}/${collection}/${id}`;
}

const toRecord = <T,>(row: typeof pluginRecords.$inferSelect): PluginRecord<T> => ({
	id: row.recordId,
	data: JSON.parse(row.data) as T,
	key: row.indexKey,
	sort: row.sortValue,
});

export function createConnectorLeases(env: CloudflareEnv, pluginId: string): Required<Pick<NonNullable<MailHost["pluginStorage"]>, "lease" | "pruneCompleted" | "pruneRecords">> {
	return {
		async lease(collection, id, durationMs) {
			const db = getDb(env);
			const key = eq(pluginRecords.id, recordKey(pluginId, collection, id));
			const token = crypto.randomUUID();
			const now = new Date();
			const expires = new Date(now.getTime() + durationMs);
			const fields = { data: "{}", indexKey: token, sortValue: null, updatedAt: expires };
			await db.insert(pluginRecords).values({ id: recordKey(pluginId, collection, id), pluginId, collection, recordId: id, ...fields }).onConflictDoNothing();
			await db.update(pluginRecords).set(fields).where(and(key, lt(pluginRecords.updatedAt, now), eq(pluginRecords.data, "{}")));
			const [row] = await db.select({ token: pluginRecords.indexKey }).from(pluginRecords).where(key).limit(1);
			if (row?.token === COMPLETED) return "completed";
			if (row?.token !== token) return "busy";
			const owned = and(key, eq(pluginRecords.indexKey, token));
			return {
				async complete() {
					await db.update(pluginRecords).set({ data: "true", indexKey: COMPLETED, updatedAt: new Date() }).where(owned);
					const [current] = await db.select({ token: pluginRecords.indexKey }).from(pluginRecords).where(key).limit(1);
					return current?.token === COMPLETED;
				},
				async release() {
					await db.delete(pluginRecords).where(owned);
				},
			};
		},
		async pruneCompleted(collection, before) {
			await getDb(env).delete(pluginRecords).where(and(eq(pluginRecords.pluginId, pluginId), eq(pluginRecords.collection, collection), eq(pluginRecords.indexKey, COMPLETED), lt(pluginRecords.updatedAt, before)));
		},
		async pruneRecords(collection, before) {
			await getDb(env).delete(pluginRecords).where(and(eq(pluginRecords.pluginId, pluginId), eq(pluginRecords.collection, collection), lt(pluginRecords.updatedAt, before)));
		},
	};
}

/** Generic storage scoped to one plugin: every query carries the plugin id. */
export function createPluginStorage(env: CloudflareEnv, pluginId: string): PluginStorage {
	return {
		async get<T>(collection: string, id: string) {
			const [row] = await getDb(env).select().from(pluginRecords).where(eq(pluginRecords.id, recordKey(pluginId, collection, id))).limit(1);
			return row ? toRecord<T>(row) : null;
		},
		async put(collection, id, data, index) {
			const json = JSON.stringify(data);
			if (json === undefined || new TextEncoder().encode(json).length > MAX_DATA_BYTES) throw new Error("A plugin record must be JSON of at most 256 KiB");
			const set = { data: json, indexKey: index?.key ?? null, sortValue: index?.sort ?? null, updatedAt: new Date() };
			await getDb(env)
				.insert(pluginRecords)
				.values({ id: recordKey(pluginId, collection, id), pluginId, collection, recordId: id, ...set })
				.onConflictDoUpdate({ target: pluginRecords.id, set });
		},
		async claim(collection, id, data = {}) {
			const json = JSON.stringify(data);
			if (json === undefined || new TextEncoder().encode(json).length > MAX_DATA_BYTES) throw new Error("A plugin record must be JSON of at most 256 KiB");
			const key = recordKey(pluginId, collection, id);
			const token = crypto.randomUUID();
			await getDb(env)
				.insert(pluginRecords)
				.values({ id: key, pluginId, collection, recordId: id, data: json, indexKey: token, sortValue: null, updatedAt: new Date() })
				.onConflictDoNothing();
			const [row] = await getDb(env).select({ indexKey: pluginRecords.indexKey }).from(pluginRecords).where(eq(pluginRecords.id, key)).limit(1);
			return row?.indexKey === token;
		},
		async delete(collection, id) {
			await getDb(env).delete(pluginRecords).where(eq(pluginRecords.id, recordKey(pluginId, collection, id)));
		},
		async list<T>(collection: string, options?: { key?: string; limit?: number }) {
			const rows = await getDb(env)
				.select()
				.from(pluginRecords)
				.where(and(eq(pluginRecords.pluginId, pluginId), eq(pluginRecords.collection, collection), options?.key === undefined ? undefined : eq(pluginRecords.indexKey, options.key)))
				.orderBy(desc(pluginRecords.sortValue))
				.limit(Math.min(Math.max(options?.limit ?? MAX_LIST, 1), MAX_LIST));
			return rows.map((row) => toRecord<T>(row));
		},
	};
}
