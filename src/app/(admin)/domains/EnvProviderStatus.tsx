"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { RefreshCw } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { Alert, Button, IconButton } from "@/design-system";
import { requestJson } from "./api";
import { StatusRow } from "./status-row";
import type { DnsTableRecord } from "./types";

export type ProviderCheckResult = { ok: boolean; error?: string; detail?: string; configured?: boolean; hasSetup?: boolean; hasTest?: boolean; records?: DnsTableRecord[] };

type Props = {
	/** Answers `{ ok, error?, detail?, configured? }`; `?recheck=true` makes it ask the server again. */
	url: string;
	hint?: string;
	/** Suppresses the unconfigured error box and uses a compact StatusRow matching built-in providers. */
	hasInlineSetup?: boolean;
	/** Row title and subtitle when rendering in inline StatusRow mode. */
	rowTitle?: string;
	rowHint?: string;
	/** Extra action buttons rendered beside the recheck icon. */
	actions?: ReactNode;
	/** Reports whether the connection works (null while unknown), plus the full check payload. */
	onStatus?: (ok: boolean | null, check?: ProviderCheckResult | null) => void;
};

/** Connection check for a provider configured via environment variables or connector plugins. */
export default function EnvProviderStatus({ url, hint, hasInlineSetup = false, rowTitle, rowHint, actions, onStatus }: Props) {
	const { t } = useLanguage();
	const [check, setCheck] = useState<ProviderCheckResult | null>(null);
	const [loading, setLoading] = useState(true);
	const [recheck, setRecheck] = useState({ count: 0, fresh: false });
	const [checkedUrl, setCheckedUrl] = useState(url);
	if (checkedUrl !== url) {
		setCheckedUrl(url);
		setLoading(true);
	}

	useEffect(() => {
		let active = true;
		requestJson<ProviderCheckResult>(recheck.fresh ? `${url}${url.includes("?") ? "&" : "?"}recheck=true` : url, "GET")
			.then((data) => { if (active) setCheck(data); })
			.catch((error) => { if (active) setCheck({ ok: false, error: error instanceof Error ? error.message : t("domains.providerUnreachable") }); })
			.finally(() => { if (active) setLoading(false); });
		return () => { active = false; };
	}, [url, recheck, t]);

	const onStatusRef = useRef(onStatus);
	useEffect(() => {
		onStatusRef.current = onStatus;
	}, [onStatus]);

	useEffect(() => { if (!loading) onStatusRef.current?.(check ? check.ok : null, check); }, [loading, check]);

	const run = useCallback(() => {
		setLoading(true);
		setRecheck((value) => ({ count: value.count + 1, fresh: true }));
	}, []);

	const unconfigured = check?.configured === false;
	if (unconfigured && hasInlineSetup) return null;

	if (hasInlineSetup) {
		if (!check && loading) return <p className="text-xs text-fg-muted">{t("domains.checking")}</p>;
		if (!check) return null;
		return (
			<ul className="space-y-2">
				<StatusRow
					ok={check.ok}
					title={rowTitle ?? t("domains.envCheck")}
					hint={rowHint ?? ""}
					action={(
						<>
							{actions}
							<IconButton aria-label={t("aws.recheck")} title={t("aws.recheck")} onClick={run} disabled={loading}>
								<RefreshCw className={loading ? "h-4 w-4 animate-spin" : "h-4 w-4"} />
							</IconButton>
						</>
					)}
				>
					{check.ok ? (check.detail || t("domains.envConnected")) : check.error}
				</StatusRow>
			</ul>
		);
	}

	return (
		<div className="space-y-3">
			{hint ? <p className="text-sm text-fg-muted">{hint}</p> : null}
			{check?.ok ? (
				<div className="flex items-center justify-between gap-2">
					<Alert tone="success" role="status" className="flex-1">{t("domains.envConnected")}{check.detail ? `: ${check.detail}` : ""}</Alert>
					<div className="flex items-center gap-1">
						{actions}
						<IconButton aria-label={t("aws.recheck")} title={t("aws.recheck")} onClick={run} disabled={loading}>
							<RefreshCw className={loading ? "h-4 w-4 animate-spin" : "h-4 w-4"} />
						</IconButton>
					</div>
				</div>
			) : null}
			{check && !check.ok ? <Alert tone="danger" role="alert">{check.error}</Alert> : null}
			{!check?.ok && !unconfigured ? (
				<Button variant="outline" size="sm" onClick={run} disabled={loading}>{loading ? t("domains.envChecking") : t("domains.envCheck")}</Button>
			) : null}
		</div>
	);
}
