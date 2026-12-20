import { eq } from "drizzle-orm";
import type { MailConnector, MailHost } from "@mailflare/plugin-sdk/mail";
import { getDb } from "@/db";
import { appSettings, domains } from "@/db/schema";
import { createDnsRecord, deleteDnsRecord, listDnsRecords } from "@/lib/cloudflare-dns";
import { getSuppressionMode, recordSuppressionEvents } from "@/lib/deliverability/suppression";
import { clearProviderStates, readProviderState, readSavedProviderStates, saveProviderState } from "@/lib/domains/provider-state";
import { createConnectorLeases, createPluginStorage } from "@/lib/plugins/storage";
import { openMailSocket } from "@/lib/mail-connectors/socket";
import { isManualZone } from "@/lib/domains/provision";
import { hasMx, hasMxMatching, hasPublicMx, publishMx, removeMx } from "@/lib/domains/receiving-dns";
import type { ProviderStateKind } from "@/lib/domains/provider-state-types";

type SettingColumn = Exclude<keyof typeof appSettings.$inferInsert, "id">;

/** Everything a mail connector can reach, limited to the settings and variables it declares. */
export function createMailHost(env: CloudflareEnv, connector: Pick<MailConnector, "provider" | "env" | "settings" | "bindings">): MailHost {
	const column = (key: string) => {
		if (!connector.settings.includes(key)) throw new Error(`Connector ${connector.provider} did not declare the setting "${key}"`);
		return key as SettingColumn;
	};
	return {
		env: Object.freeze(Object.fromEntries(connector.env.map((name) => {
			const value = (env as unknown as Record<string, unknown>)[name];
			return [name, typeof value === "string" ? value : undefined];
		}))),
		bindings: Object.freeze(Object.fromEntries((connector.bindings ?? []).map((name) => [name, (env as unknown as Record<string, unknown>)[name]]))),
		connect: (options) => openMailSocket(env, options),
		get bucket() { return env.BUCKET; },
		settings: {
			get: async <K extends string>(...keys: K[]) => {
				const selection = Object.fromEntries(keys.map((key) => [key, appSettings[column(key)]]));
				const [row] = await getDb(env).select(selection).from(appSettings).where(eq(appSettings.id, "default")).limit(1);
				return Object.fromEntries(keys.map((key) => [key, (row?.[key] as string | null | undefined) ?? null])) as Record<K, string | null>;
			},
			set: async (patch) => {
				for (const key of Object.keys(patch)) column(key);
				const values = { ...patch, updatedAt: new Date() };
				await getDb(env).insert(appSettings).values({ id: "default", ...values }).onConflictDoUpdate({ target: appSettings.id, set: values });
			},
		},
		dns: {
			isManaged: (domain) => !isManualZone(domain.zoneId),
			list: (domain, query) => listDnsRecords(env, domain.zoneId, query),
			create: (domain, record) => createDnsRecord(env, domain.zoneId, record),
			delete: (domain, recordId) => deleteDnsRecord(env, domain.zoneId, recordId),
			publishMx: async (domain, content, options) => { await publishMx(env, domain, content, { replace: options.replace, priority: options.priority ?? undefined, comment: options.comment }); },
			removeMx: (domain, matches) => removeMx(env, domain, matches),
			hasMx: (domain, content) => hasMx(env, domain, content),
			hasPublishedMx: (domain, matches) => hasPublicMx(domain.hostname, matches),
			hasMxMatching: (domain, matches) => hasMxMatching(env, domain, matches),
		},
		states: {
			read: (domain, kind, load) => readProviderState(env, domain, kind as ProviderStateKind, load),
			save: (domain, kind, value) => saveProviderState(env, domain, kind as ProviderStateKind, value),
			clear: (domainId) => clearProviderStates(env, domainId),
			saved: (domain) => readSavedProviderStates(env, domain),
		},
		pluginStorage: {
			...createConnectorLeases(env, `email-${connector.provider}`),
			put: (collection, id, data) => createPluginStorage(env, `email-${connector.provider}`).put(collection, id, data),
			get: async <T,>(collection: string, id: string) => {
				const pluginStorage = createPluginStorage(env, `email-${connector.provider}`);
				return (await pluginStorage.get<T>(collection, id))?.data ?? null;
			},
			claim: (collection: string, id: string, data: unknown = {}) =>
				createPluginStorage(env, `email-${connector.provider}`).claim(collection, id, data),
			delete: async (collection: string, id: string) => {
				const pluginStorage = createPluginStorage(env, `email-${connector.provider}`);
				await pluginStorage.delete(collection, id);
			},
		},
		domainsSendingThrough: async () => (await getDb(env).select({ hostname: domains.hostname }).from(domains).where(eq(domains.sendingProvider, connector.provider))).map((row) => row.hostname),
		// Loaded on use: both reach back into sending, which reaches the connectors.
		intake: async (input) => (await import("@/lib/email/provider-intake")).intakeProviderMail(env, { ...input, provider: connector.provider }),
		importMessage: async (input) => (await import("./import-message")).importProviderMessage(env, connector.provider, input),
		suppressions: {
			mode: () => getSuppressionMode(env),
			record: (input) => recordSuppressionEvents(env, input),
		},
		outbound: {
			get: async (id) => (await import("./outbound-receipts")).connectorOutboundReceipts(env, connector.provider).get(id),
			pending: async () => (await import("./outbound-receipts")).connectorOutboundReceipts(env, connector.provider).pending(),
			defer: async (id) => (await import("./outbound-receipts")).connectorOutboundReceipts(env, connector.provider).defer(id),
			reconcile: async (id, outcome) => (await import("./outbound-receipts")).connectorOutboundReceipts(env, connector.provider).reconcile(id, outcome),
		},
		sendSystemEmail: async (input) => (await import("@/lib/email/system-mail")).sendSystemEmail(env, input),
	};
}
