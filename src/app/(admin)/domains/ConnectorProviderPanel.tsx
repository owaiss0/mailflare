"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { useLanguage } from "@/components/language-provider";
import { Alert, Button } from "@/design-system";
import { PluginSlot } from "@/plugins/plugin-slot";
import { pluginUis } from "@/plugins/generated-ui";
import { useEnabledPlugins } from "@/plugins/use-enabled-plugins";
import { runReceivingSetup, runReceivingTest, runSendingSetup, sendConnectorTest } from "./api";
import DnsRecordTable from "./DnsRecordTable";
import EnvProviderStatus, { type ProviderCheckResult } from "./EnvProviderStatus";
import type { Domain } from "./types";

type Props = {
	domain: Domain;
	provider: string;
	direction: "sending" | "receiving";
	/** The connector's own one-line description. */
	hint: string;
	onStatus?: (ok: boolean | null) => void;
};

/**
 * Status and setup for a mail provider that comes from a connector plugin.
 * Connectors with a `domains.provider` UI slot render inline credentials and StatusRow just like built-in providers.
 */
export default function ConnectorProviderPanel({ domain, provider, direction, hint, onStatus }: Props) {
	const { t } = useLanguage();
	const queryClient = useQueryClient();
	const [round, setRound] = useState(0);
	const [busy, setBusy] = useState(false);
	const [testing, setTesting] = useState(false);
	const [error, setError] = useState("");
	const [done, setDone] = useState(false);
	const [notice, setNotice] = useState("");
	const [check, setCheck] = useState<ProviderCheckResult | null>(null);

	const onStatusRef = useRef(onStatus);
	useEffect(() => {
		onStatusRef.current = onStatus;
	}, [onStatus]);

	const providerSlotCandidates = pluginUis.filter((ui) => ui.slots["domains.provider"]);
	const enabled = useEnabledPlugins(providerSlotCandidates.length > 0);
	const hasInlineSetup = providerSlotCandidates.some((ui) => enabled.has(ui.id) && (ui.id === provider || ui.id === `email-${provider}`));

	const handleStatus = useCallback((ok: boolean | null, nextCheck?: ProviderCheckResult | null) => {
		setCheck(nextCheck ?? null);
		onStatusRef.current?.(ok);
		if (nextCheck) {
			queryClient.setQueryData([direction === "receiving" ? "receiving-status" : "sending-status", domain.id, provider], nextCheck);
		}
	}, [direction, domain.id, provider, queryClient]);

	const refresh = useCallback(() => {
		setRound((value) => value + 1);
	}, []);

	async function setUp() {
		setBusy(true);
		setError("");
		setDone(false);
		setNotice("");
		try {
			const ran = direction === "receiving"
				? await runReceivingSetup(domain.id, provider)
				: await runSendingSetup(domain.id, provider);
			if (ran) {
				setDone(true);
				refresh();
			}
		} catch (err) {
			setError(err instanceof Error ? err.message : t("domains.setupFailed"));
		} finally { setBusy(false); }
	}

	async function sendTest() {
		setTesting(true);
		setError("");
		setNotice("");
		try {
			if (direction === "receiving") {
				const result = await runReceivingTest(domain.id, provider);
				if (result.ok) setNotice(result.detail || t("domains.envConnected"));
				else setError(result.error || t("domains.requestFailed"));
				refresh();
				return;
			}
			const result = await sendConnectorTest(domain.id, provider);
			setNotice(t("resend.testSent", { to: result.to }));
		} catch (err) {
			setError(err instanceof Error ? err.message : t("domains.requestFailed"));
		} finally { setTesting(false); }
	}

	const configured = check?.configured ?? null;
	const unknown = check?.status === "unknown";
	const showSetUp = configured !== false && check !== null && !check.ok && !unknown && (direction === "receiving" || check.hasSetup === true);
	const showTest = configured !== false && check !== null && ((direction === "sending" && (check.ok || unknown)) || (direction === "receiving" && check.ok && check.hasTest === true));
	const inlineAction = (showSetUp || showTest) ? (
		<>
			{showSetUp ? (
				<Button size="sm" variant="outline" disabled={busy} onClick={() => void setUp()}>
					{busy ? t("domains.working") : t("domains.setup")}
				</Button>
			) : null}
			{showTest ? (
				<Button size="sm" variant="outline" disabled={busy || testing} onClick={() => void sendTest()}>
					{testing ? t("resend.sending") : t("resend.sendTest")}
				</Button>
			) : null}
		</>
	) : undefined;

	return (
		<div className="space-y-3">
			<PluginSlot
				name="domains.provider"
				domain={domain}
				provider={provider}
				direction={direction}
				configured={configured}
				onConfigured={refresh}
			/>
			<EnvProviderStatus
				url={`/api/domains/${domain.id}/provider-check?provider=${encodeURIComponent(provider)}&direction=${direction}&round=${round}${round > 0 ? "&recheck=true" : ""}`}
				hint={hasInlineSetup ? undefined : hint}
				hasInlineSetup={hasInlineSetup}
				rowTitle={direction === "receiving" ? t("domains.receivingEmail") : t("resend.domain")}
				rowHint={direction === "receiving" ? t("domains.setupReceivingDescription") : t("domains.emailSendingHint")}
				actions={inlineAction}
				onStatus={handleStatus}
			/>
			{!check?.ok && check?.records?.length ? <DnsRecordTable hostname={domain.hostname} records={check.records} /> : null}
			{!hasInlineSetup && showSetUp ? <Button size="sm" onClick={() => void setUp()} disabled={busy}>{t("domains.setUp")}</Button> : null}
			{notice ? <Alert tone="success" role="status">{notice}</Alert> : null}
			{done ? <Alert tone="success" role="status">{t("domains.setupFinished")}</Alert> : null}
			{error ? <Alert tone="danger" role="alert">{error}</Alert> : null}
		</div>
	);
}
