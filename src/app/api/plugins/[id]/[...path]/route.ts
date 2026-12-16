import { getEnv } from "@/lib/cloudflare";
import { clearProviderStates } from "@/lib/domains/provider-state";
import { dispatchPluginRoute } from "@/lib/plugins/routes";

type Context = { params: Promise<{ id: string; path: string[] }> };

async function handle(request: Request, { params }: Context) {
	const { id, path } = await params;
	const env = getEnv();
	const response = await dispatchPluginRoute(env, request, id, path);
	if (request.method !== "GET" && response.ok && id.startsWith("email-") && path[0] === "credentials") {
		await clearProviderStates(env).catch(() => undefined);
	}
	return response;
}

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
