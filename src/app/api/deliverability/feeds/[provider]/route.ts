import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { requireSessionUser } from "@/lib/api/auth";
import { isPrimaryAdmin } from "@/lib/auth/admin";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import { connectorRoute, findMailConnector } from "@/lib/mail-connectors/registry";
import { isMailProvider } from "@/lib/mail-connectors/providers";

type Params = { params: Promise<{ provider: string }> };

const originOf = (env: CloudflareEnv, request: Request) => env.APP_URL?.trim() || new URL(request.url).origin;

async function authorize(request: Request, rawProvider: string) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return { error: auth.error };
	if (!isPrimaryAdmin(auth.user)) return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };
	if (!hasValidSessionMutationOrigin(request)) return { error: NextResponse.json({ error: "Invalid origin" }, { status: 403 }) };
	const valid = rawProvider !== "none" && (isMailProvider(rawProvider, "sending") || isMailProvider(rawProvider, "receiving"));
	const connector = valid ? findMailConnector(rawProvider) : undefined;
	if (!connector?.routes["feed.setup"]) return { error: NextResponse.json({ error: "Unknown provider feed" }, { status: 404 }) };
	return { env, provider: connector.provider };
}

export async function POST(request: Request, { params }: Params) {
	const { provider } = await params;
	const { env, provider: id, error } = await authorize(request, provider);
	if (error || !id) return error;
	try {
		return await connectorRoute(env, id, "feed.setup", { request, origin: originOf(env, request) });
	} catch (cause) {
		return NextResponse.json({ error: cause instanceof Error ? cause.message : "Feed setup failed" }, { status: 502 });
	}
}

export async function DELETE(request: Request, { params }: Params) {
	const { provider } = await params;
	const { env, provider: id, error } = await authorize(request, provider);
	if (error || !id) return error;
	try {
		return await connectorRoute(env, id, "feed.delete");
	} catch (cause) {
		return NextResponse.json({ error: cause instanceof Error ? cause.message : "Feed removal failed" }, { status: 502 });
	}
}
