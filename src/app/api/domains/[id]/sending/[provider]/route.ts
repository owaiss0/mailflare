import { NextResponse } from "next/server";
import { z } from "zod";
import { getEnv } from "@/lib/cloudflare";
import { requireUser } from "@/lib/auth/cookies";
import { canManageDomains } from "@/lib/auth/admin";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import { getDomainForUser } from "@/lib/domains/service";
import { clearProviderStates } from "@/lib/domains/provider-state";
import { mailConnector } from "@/lib/mail-connectors/registry";
import { isMailProvider } from "@/lib/mail-connectors/providers";

type Params = { params: Promise<{ id: string; provider: string }> };
const noStore = { "Cache-Control": "no-store" };
const providerSchema = z.string().refine((value) => value !== "none" && isMailProvider(value, "sending"));
const originOf = (env: CloudflareEnv, request: Request) => env.APP_URL?.trim() || new URL(request.url).origin;

/** Runs a sending connector plugin's explicit setup or sends a test message (`{ action: "setup" | "test" }`). */
export async function POST(request: Request, { params }: Params) {
	const { id, provider: rawProvider } = await params;
	const env = getEnv();
	const user = await requireUser(env, request);
	if (!canManageDomains(user)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
	if (!hasValidSessionMutationOrigin(request)) return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
	const domain = await getDomainForUser(env, user.id, id);
	if (!domain) return NextResponse.json({ error: "Not found" }, { status: 404 });
	const provider = providerSchema.safeParse(rawProvider);
	if (!provider.success) return NextResponse.json({ error: "Unknown provider" }, { status: 400 });
	const body = (await request.json().catch(() => ({}))) as { action?: string };
	if (body.action !== undefined && body.action !== "setup" && body.action !== "test") {
		return NextResponse.json({ error: "Unknown action" }, { status: 400 });
	}

	try {
		const { connector, host } = mailConnector(env, provider.data);
		if (body.action === "test") {
			if (domain.sendingProvider !== provider.data) {
				return NextResponse.json({ error: `${connector.name} is not active as this domain's sending provider.` }, { status: 409 });
			}
			const sent = await host.sendSystemEmail({
				to: user.email,
				subject: "Mailflare test email",
				text: `This message confirms ${domain.hostname} can send mail through ${connector.name}.`,
				hostname: domain.hostname,
			});
			if (!sent) return NextResponse.json({ error: `Create a mailbox on ${domain.hostname} to send the test from.` }, { status: 400 });
			return NextResponse.json({ ok: true, to: user.email }, { headers: noStore });
		}
		if (!connector.sending.setup) return NextResponse.json({ error: "Sending setup is not available for this provider" }, { status: 400 });
		await connector.sending.setup(host, domain, originOf(env, request));
		await clearProviderStates(env, domain.id);
		return NextResponse.json({ ok: true }, { headers: noStore });
	} catch (error) {
		return NextResponse.json({ error: error instanceof Error ? error.message : "Sending setup failed" }, { status: 502 });
	}
}
