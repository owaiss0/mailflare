import { NextResponse } from "next/server";
import { z } from "zod";
import { getEnv } from "@/lib/cloudflare";
import { requireSessionUser } from "@/lib/api/auth";
import { canManageDomains, isPrimaryAdmin } from "@/lib/auth/admin";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import { isMissingColumnError } from "@/lib/database-errors";
import { connectorQuery, findMailConnector } from "@/lib/mail-connectors/registry";
import { listMailProviders } from "@/lib/mail-connectors/providers";
import { getSuppressionMode, setSuppressionMode } from "@/lib/deliverability/suppression";

const MIGRATION_REQUIRED = { error: "Apply pending database migrations first", code: "MIGRATION_REQUIRED" };
const schema = z.object({ suppressionMode: z.enum(["off", "record", "enforce"]) });

type PluginFeedStatus = { connected: boolean; registered?: boolean; manual?: boolean; detail?: string };
const originOf = (env: CloudflareEnv, request: Request) => env.APP_URL?.trim() || new URL(request.url).origin;

async function view(env: CloudflareEnv, canEdit: boolean, origin: string) {
	const feedConnectors = listMailProviders()
		.filter((provider) => !provider.builtin && !!findMailConnector(provider.id)?.routes["feed.setup"] && !!findMailConnector(provider.id)?.queries.eventsConfigured);
	const [mode, resend, ses, ...pluginStates] = await Promise.all([
		getSuppressionMode(env),
		connectorQuery(env, "resend", "eventsConfigured", false),
		connectorQuery<{ identities: string[] } | null>(env, "ses", "feed", null),
		...feedConnectors.map(async (provider): Promise<PluginFeedStatus> => {
			const connector = findMailConnector(provider.id);
			if (connector?.queries.eventsStatus) {
				const status = await connectorQuery<PluginFeedStatus | null>(env, provider.id, "eventsStatus", null, origin).catch(() => null);
				if (status) return status;
			}
			const connected = Boolean(await connectorQuery(env, provider.id, "eventsConfigured", false, origin).catch(() => false));
			return { connected };
		}),
	]);
	const pluginFeeds = feedConnectors.map((provider, index) => ({
		id: provider.id,
		name: provider.name,
		...pluginStates[index],
	}));
	return { suppressionMode: mode, canEdit, feeds: { resend, ses }, pluginFeeds };
}

export async function GET(request: Request) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return auth.error;
	if (!canManageDomains(auth.user)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
	return NextResponse.json(await view(env, isPrimaryAdmin(auth.user), originOf(env, request)));
}

/** The mode applies to every domain on the installation, so only the primary admin sets it. */
export async function PUT(request: Request) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return auth.error;
	if (!isPrimaryAdmin(auth.user)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
	if (!hasValidSessionMutationOrigin(request)) return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
	const parsed = schema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) return NextResponse.json({ error: "Invalid mode" }, { status: 400 });
	try {
		await setSuppressionMode(env, parsed.data.suppressionMode);
	} catch (error) {
		if (isMissingColumnError(error)) return NextResponse.json(MIGRATION_REQUIRED, { status: 409 });
		throw error;
	}
	return NextResponse.json(await view(env, true, originOf(env, request)));
}
