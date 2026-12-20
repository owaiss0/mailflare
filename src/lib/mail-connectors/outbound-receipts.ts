import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { getDb } from "@/db";
import { conversationNotes, messages, outboundJobs, pluginRecords } from "@/db/schema";
import type { MailHost, OutboundProviderAttachment, OutboundProviderMessage } from "@mailflare/plugin-sdk/mail";
import { getEmailAddress, splitEmailAddressList } from "@/lib/email/address";
import { loadMessageAttachmentRefs } from "@/lib/email/attachments";
import { emitAfterDeliver } from "@/lib/plugins/host";
import { createConnectorLeases, createPluginStorage } from "@/lib/plugins/storage";
import { queueSentCopy } from "./sent-copy";

const COLLECTION = "outbound-receipts";
const BATCH = 10;
type Receipt = {
	jobId: string;
	messageId: string;
	sender: string;
	recipients: string[];
	wireMessageId?: string | null;
	requiresFeedback?: boolean;
	threadId?: string;
	mailboxId?: string;
	copy?: {
		from: string;
		to: string[];
		cc: string[];
		bcc: string[];
		headers?: Record<string, string>;
		attachmentIds: string[];
	};
};
type Tracking = NonNullable<MailHost["outbound"]>;
const journalPrefix = (provider: string) => `plugins/email-${provider}/outbound-acceptance/`;
const receiptKey = (provider: string, id: string) => `email-${provider}/${COLLECTION}/${id}`;

async function persistAcceptance(env: CloudflareEnv, provider: string, id: string, receipt: Receipt): Promise<void> {
	const db = getDb(env);
	const pending = !receipt.requiresFeedback;
	const job = db.update(outboundJobs).set({ status: "sent", updatedAt: new Date() })
		.where(and(eq(outboundJobs.id, receipt.jobId), inArray(outboundJobs.status, ["queued", "sending"])));
	const record = db.insert(pluginRecords).values({
		id: receiptKey(provider, id), pluginId: `email-${provider}`, collection: COLLECTION, recordId: id,
		data: JSON.stringify(receipt), indexKey: pending ? "pending" : "feedback", updatedAt: new Date(),
	}).onConflictDoNothing();
	const message = db.update(messages).set({ status: pending ? "queued" : "sent", ...(receipt.threadId ? { threadId: receipt.threadId } : {}) })
		.where(and(eq(messages.id, receipt.messageId), eq(messages.status, "queued")));
	if (receipt.mailboxId && receipt.threadId && receipt.threadId !== receipt.messageId) {
		const notes = db.update(conversationNotes).set({ threadKey: receipt.threadId })
			.where(and(eq(conversationNotes.mailboxId, receipt.mailboxId), eq(conversationNotes.threadKey, receipt.messageId)));
		await db.batch([record, message, job, notes]);
	} else {
		await db.batch([record, message, job]);
	}
}

async function clearJournal(env: CloudflareEnv, key: string): Promise<void> {
	await env.BUCKET.delete(key).catch((error) => console.warn("Could not clear connector acceptance journal", error));
}

export async function rememberConnectorReceipt(env: CloudflareEnv, provider: string, id: string, receipt: Receipt): Promise<void> {
	const normalized = {
		...receipt,
		sender: getEmailAddress(receipt.sender).toLowerCase(),
		recipients: [...new Set(receipt.recipients.map((value) => getEmailAddress(value).toLowerCase()).filter(Boolean))],
	};
	const key = journalPrefix(provider) + id;
	// The provider has already accepted this send. Keep a copy outside the database until the local transaction commits.
	await env.BUCKET.put(key, JSON.stringify(normalized)).catch((error) => console.warn("Could not journal connector acceptance", error));
	await persistAcceptance(env, provider, id, normalized);
	await clearJournal(env, key);
}

async function recoverAcceptance(env: CloudflareEnv, provider: string, id: string): Promise<void> {
	const key = journalPrefix(provider) + id;
	const entry = await env.BUCKET.get(key);
	if (!entry) return;
	await persistAcceptance(env, provider, id, await entry.json<Receipt>());
	await clearJournal(env, key);
}

async function finishSentCopy(env: CloudflareEnv, receipt: Receipt, message: typeof messages.$inferSelect, prepared?: OutboundProviderMessage): Promise<void> {
	if (!message.providerMessageId) return;
	await queueSentCopy(env, message.fromAddr, message.providerMessageId, async () => {
		if (prepared) return prepared;
		const refs = await loadMessageAttachmentRefs(env, message.id);
		const ids = receipt.copy ? new Set(receipt.copy.attachmentIds) : null;
		const attachments: OutboundProviderAttachment[] = [];
		for (const ref of refs) {
			if (!ref.r2Key || (ids && !ids.has(ref.storageId ?? ""))) continue;
			const object = await env.BUCKET.get(ref.r2Key);
			if (!object) continue;
			attachments.push({
				filename: ref.filename, type: ref.type, content: await object.arrayBuffer(),
				disposition: ref.disposition === "inline" && ref.contentId ? "inline" : "attachment", contentId: ref.contentId,
			});
		}
		return {
			from: receipt.copy?.from ?? message.fromAddr,
			to: receipt.copy?.to ?? splitEmailAddressList(message.toAddr),
			cc: receipt.copy?.cc ?? splitEmailAddressList(message.ccAddr ?? ""),
			bcc: receipt.copy?.bcc ?? splitEmailAddressList(message.bccAddr ?? ""),
			subject: message.subject ?? "",
			html: message.htmlBody ?? undefined,
			text: message.textBody ?? undefined,
			headers: receipt.copy?.headers ?? {
				...(message.inReplyTo ? { "In-Reply-To": `<${message.inReplyTo}>` } : {}),
				...(message.references ? { References: message.references.split(/\s+/).map((ref) => `<${ref}>`).join(" ") } : {}),
			},
			attachments,
		};
	});
}

export function connectorOutboundReceipts(env: CloudflareEnv, provider: string) {
	const pluginId = `email-${provider}`;
	const storage = createPluginStorage(env, pluginId);
	const leases = createConnectorLeases(env, pluginId);
	const rowKey = (id: string) => eq(pluginRecords.id, receiptKey(provider, id));
	const load = async (id: string) => {
		const saved = await storage.get<Receipt>(COLLECTION, id);
		if (saved) return saved;
		await recoverAcceptance(env, provider, id);
		return storage.get<Receipt>(COLLECTION, id);
	};
	const reconcile = async (id: string, outcome: Parameters<Tracking["reconcile"]>[1], prepared?: OutboundProviderMessage): Promise<void> => {
		if (outcome.status === "unknown" || (outcome.status === "sent" && !outcome.messageId)) return;
		const lease = await leases.lease("outbound-finalization", id, 2 * 60_000);
		if (lease === "busy") throw new Error("Connector send reconciliation is already in progress");
		if (lease === "completed") return;
		try {
			const record = await load(id);
			if (!record?.key) return;
			const receipt = record.data;
			const db = getDb(env);
			const key = rowKey(id);
			const [message] = await db.select().from(messages)
				.where(and(eq(messages.id, receipt.messageId), eq(messages.direction, "outbound"))).limit(1);
			if (!message) {
				await db.update(pluginRecords).set({ indexKey: null }).where(key);
				return;
			}
			if (record.key !== "finalizing" && (message.providerMessageId || !["queued", "sent"].includes(message.status))) {
				await db.update(pluginRecords).set({ indexKey: null }).where(key);
				return;
			}
			const eligible = and(eq(messages.id, message.id), isNull(messages.providerMessageId), inArray(messages.status, ["queued", "sent"]));
			if (record.key !== "finalizing") {
				if (outcome.status === "accepted") {
					if (record.key !== "pending") return;
					await db.batch([
						db.update(messages).set({ status: "sent" }).where(eligible),
						db.update(pluginRecords).set({ indexKey: "feedback" }).where(key),
					]);
					return;
				}
				if (outcome.status === "failed") {
					await db.batch([
						db.update(messages).set({ status: "failed" }).where(eligible),
						db.update(outboundJobs).set({ status: "failed", error: "The mail provider declined the queued message", updatedAt: new Date() }).where(eq(outboundJobs.id, receipt.jobId)),
						db.update(pluginRecords).set({ indexKey: null }).where(key),
					]);
					return;
				}
				await db.batch([
					db.update(messages).set({ status: "sent", providerMessageId: outcome.messageId }).where(eligible),
					db.update(pluginRecords).set({ indexKey: "finalizing" }).where(key),
				]);
			}
			const wireMessageId = record.key === "finalizing" ? message.providerMessageId : outcome.messageId ?? null;
			await finishSentCopy(env, receipt, { ...message, providerMessageId: wireMessageId }, prepared);
			await db.update(pluginRecords).set({ indexKey: null }).where(key);
			await emitAfterDeliver(env, { messageId: message.id, from: message.fromAddr, to: message.toAddr });
		} finally {
			await lease.release().catch(() => undefined);
		}
	};
	return {
		get: async (id: string) => (await load(id))?.data ?? null,
		async pending() {
			const prefix = journalPrefix(provider);
			const accepted = await env.BUCKET.list({ prefix, limit: BATCH }).catch((error) => {
				console.warn("Could not list connector acceptances", error);
				return null;
			});
			for (const { key } of accepted?.objects ?? []) {
				await recoverAcceptance(env, provider, key.slice(prefix.length))
					.catch((error) => console.warn("Could not recover connector acceptance", error));
			}
			const rows = await getDb(env).select({ id: pluginRecords.recordId, data: pluginRecords.data, stage: pluginRecords.indexKey })
				.from(pluginRecords).where(and(eq(pluginRecords.pluginId, pluginId), eq(pluginRecords.collection, COLLECTION), inArray(pluginRecords.indexKey, ["pending", "finalizing"])))
				.orderBy(asc(pluginRecords.updatedAt)).limit(BATCH);
			const ids: string[] = [];
			for (const row of rows) {
				try {
					const receipt = JSON.parse(row.data) as Receipt;
					if (row.stage === "finalizing") await reconcile(row.id, { status: "accepted" });
					else if (receipt.wireMessageId) await reconcile(row.id, { status: "sent", messageId: receipt.wireMessageId });
					else ids.push(row.id);
				} catch (error) {
					console.warn("Could not finalize connector outbound receipt", error);
					await getDb(env).update(pluginRecords).set({ updatedAt: new Date() }).where(rowKey(row.id));
				}
			}
			return ids;
		},
		async defer(id: string) {
			await getDb(env).update(pluginRecords).set({ updatedAt: new Date() }).where(and(rowKey(id), eq(pluginRecords.indexKey, "pending")));
		},
		reconcile,
	};
}
