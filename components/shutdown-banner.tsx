"use client";

import { useSelectedLayoutSegment } from "next/navigation";
import { isServiceEnded } from "@/lib/shutdown";
import { cn } from "@/lib/utils";

const MIGRATION_GUIDE_URL = "https://nightmail.dev/docs/migrate-from-inbound";
const DASHBOARD_SEGMENT = "(main)";

export function ShutdownBanner({ className }: { className?: string }) {
	return (
		<aside
			aria-label="Shutdown notice"
			className={cn(
				"flex flex-wrap items-center justify-center gap-x-3 gap-y-1 bg-[#6b4fd9] px-4 py-2.5 text-center text-sm text-white",
				className,
			)}
		>
			<strong className="font-semibold">
				{isServiceEnded()
					? "Inbound closed on January 6. You can read and export your mail until February 5."
					: "Inbound is shutting down on January 6, 2027."}
			</strong>
			<a
				href={MIGRATION_GUIDE_URL}
				target="_blank"
				rel="noopener"
				data-track="shutdown: migrate to nightmail"
				className="underline underline-offset-4 transition-opacity hover:opacity-80"
			>
				Migrate to nightmail.dev
			</a>
		</aside>
	);
}

export function SiteShutdownBanner() {
	const segment = useSelectedLayoutSegment();
	if (segment === DASHBOARD_SEGMENT) return null;
	return <ShutdownBanner />;
}
