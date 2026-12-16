"use client";

import { useQuery } from "@tanstack/react-query";
import { requestJson } from "./api";
import type { MailProviderInfo } from "./types";

/** The mail providers this build offers: the five that ship with Mailflare (when built) and every connector plugin. */
export function useMailProviders(): MailProviderInfo[] {
	const query = useQuery({
		queryKey: ["mail-providers"],
		queryFn: () => requestJson<{ providers: MailProviderInfo[] }>("/api/mail-providers", "GET"),
		staleTime: 5 * 60 * 1000,
	});
	return query.data?.providers ?? [];
}

/** The connector plugins beyond the five that ship with Mailflare, which have no screen of their own. */
export const pluginProviders = (providers: MailProviderInfo[], direction: "sending" | "receiving") =>
	providers.filter((provider) => !provider.builtin && (direction === "sending" ? provider.sends : provider.receives));

/** A provider's display name: its connector's own name, or the id while the list is loading. */
export const providerName = (providers: MailProviderInfo[], id: string, fallback?: string) =>
	providers.find((provider) => provider.id === id)?.name ?? fallback ?? id;

/** Inserts connector plugin options immediately after Resend in provider dropdowns. */
export function orderProviderOptions<T extends { id: string }>(builtIns: T[], plugins: T[]): T[] {
	const resendIndex = builtIns.findIndex((item) => item.id === "resend");
	if (resendIndex === -1) return [...builtIns, ...plugins];
	return [...builtIns.slice(0, resendIndex + 1), ...plugins, ...builtIns.slice(resendIndex + 1)];
}
