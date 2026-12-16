import { useQuery } from "@tanstack/react-query";
import type { ReceivingStep } from "@/lib/aws/ses-receiving-types";
import { requestJson } from "./api";
import type { Domain, ProviderCheck, ReceivingStatusResponse, SendingStatusResponse } from "./types";

const STEP_LABELS: Record<string, string> = {
	key: "API key", mx: "MX", verified: "Verified", webhook: "Webhook",
	region: "Region", bucket: "S3", topic: "SNS", rule: "Rule",
};

// These ask the provider's API, so a result is reused until something invalidates it.
const options = { staleTime: 5 * 60_000, refetchOnWindowFocus: false, retry: 1 } as const;

/**
 * What Resend or SES still needs for a domain, for its row in the list. Cloudflare is covered by the DNS
 * records there. A check that has not loaded or cannot be read is left out rather than shown as failing.
 */
export function useProviderChecks(domain: Domain) {
	const builtinReceiving = domain.receivingProvider === "resend" || domain.receivingProvider === "ses" ? domain.receivingProvider : null;
	const builtinSending = domain.sendingProvider === "resend" || domain.sendingProvider === "ses" ? domain.sendingProvider : null;
	const pluginReceiving = !["none", "cloudflare", "resend", "ses", "imap"].includes(domain.receivingProvider) ? domain.receivingProvider : null;
	const pluginSending = !["none", "cloudflare", "smtp", "resend", "ses"].includes(domain.sendingProvider) ? domain.sendingProvider : null;

	const receiving = useQuery({
		queryKey: ["receiving-status", domain.id, builtinReceiving],
		queryFn: () => requestJson<ReceivingStatusResponse>(`/api/domains/${domain.id}/receiving/${builtinReceiving}`, "GET"),
		enabled: !!builtinReceiving,
		...options,
	});
	const sending = useQuery({
		queryKey: ["sending-status", domain.id, builtinSending],
		queryFn: () => requestJson<SendingStatusResponse>(`/api/domains/${domain.id}/sending`, "GET"),
		enabled: !!builtinSending,
		...options,
	});
	const pluginReceivingCheck = useQuery({
		queryKey: ["receiving-status", domain.id, pluginReceiving],
		queryFn: () => requestJson<{ ok: boolean }>(`/api/domains/${domain.id}/provider-check?provider=${encodeURIComponent(pluginReceiving!)}&direction=receiving`, "GET"),
		enabled: !!pluginReceiving,
		...options,
	});
	const pluginSendingCheck = useQuery({
		queryKey: ["sending-status", domain.id, pluginSending],
		queryFn: () => requestJson<{ ok: boolean; status?: "unknown" }>(`/api/domains/${domain.id}/provider-check?provider=${encodeURIComponent(pluginSending!)}&direction=sending`, "GET"),
		enabled: !!pluginSending,
		...options,
	});

	const data = builtinReceiving ? receiving.data : undefined;
	const steps: ReceivingStep[] = data?.credentials === false
		? [{ key: "key", label: "API key", ok: false }]
		: data?.view?.steps ?? [];
	const receivingReady = pluginReceiving
		? (pluginReceivingCheck.data ? pluginReceivingCheck.data.ok : null)
		: data?.credentials === false ? false : data?.view ? data.view.ready : null;

	const verified = pluginSending
		? (pluginSendingCheck.data ? (pluginSendingCheck.data.status === "unknown" ? null : pluginSendingCheck.data.ok) : null)
		: builtinSending === "resend"
			? sending.data?.resendStatus ? sending.data.resendStatus === "verified" : null
			: builtinSending === "ses" ? sending.data?.sesVerified ?? null : null;

	const checks: ProviderCheck[] = [
		// The API key row only matters while it is missing. Whether receiving and sending work at all is on the badges.
		...steps.filter((step) => step.key !== "domain" && (step.key !== "key" || !step.ok)).map((step) => ({ id: step.key, label: STEP_LABELS[step.key] ?? step.label, title: step.label, ok: step.ok })),
	];

	return { checks, receivingReady, sendingReady: verified };
}
