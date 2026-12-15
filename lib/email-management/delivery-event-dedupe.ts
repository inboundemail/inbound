import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db";
import type { NewEmailDeliveryEvent } from "@/lib/db/schema";
import { emailDeliveryEvents } from "@/lib/db/schema";

interface DeliveryEventIdentity {
	eventType: string;
	bounceType?: string | null;
	originalMessageId: string | null | undefined;
	dsnEmailId?: string | null;
	failedRecipient: string;
	metadata?: string | null;
}

export function normalizeDeliveryEventRecipient(recipient: string): string {
	const formattedAddress = recipient.match(/<([^<>]+@[^<>]+)>/)?.[1];
	return (formattedAddress || recipient.replace(/^rfc822;\s*/i, ""))
		.trim()
		.toLowerCase();
}

export function normalizeDeliveryEventMessageId(
	messageId: string | null | undefined,
): string | null {
	if (!messageId) {
		return null;
	}

	const normalized = messageId
		.trim()
		.toLowerCase()
		.replace(/^<+|>+$/g, "");
	return normalized || null;
}

export function buildDeliveryEventIdentityKey(
	event: DeliveryEventIdentity,
): string | null {
	const messageId = normalizeDeliveryEventMessageId(event.originalMessageId);
	const dsnEmailId = event.dsnEmailId?.trim() || null;
	if (!messageId && !dsnEmailId) {
		return null;
	}

	return JSON.stringify([
		event.eventType,
		messageId ? "message" : "dsn",
		messageId || dsnEmailId,
		normalizeDeliveryEventRecipient(event.failedRecipient),
	]);
}

export function buildDeliveryEventId(
	event: DeliveryEventIdentity,
): string | null {
	const identityKey = buildDeliveryEventIdentityKey(event);
	if (!identityKey) {
		return null;
	}

	return hashEventId(identityKey);
}

function hashEventId(identityKey: string): string {
	const hash = createHash("sha256")
		.update(identityKey)
		.digest("hex")
		.slice(0, 32);
	return `evt_${hash}`;
}

export function buildSesComplaintReport(params: {
	configurationSetName: string;
	feedbackId: string;
	recipients: string[];
}) {
	const candidates = [
		...new Set(
			params.recipients.map(normalizeDeliveryEventRecipient).filter(Boolean),
		),
	];
	const domains = new Set(candidates.map((address) => address.split("@")[1]));
	return {
		id: hashEventId(
			JSON.stringify([
				"ses-complaint",
				params.configurationSetName,
				params.feedbackId,
			]),
		),
		failedRecipient: candidates.length === 1 ? candidates[0] : "",
		failedRecipientDomain: domains.size === 1 ? [...domains][0] : null,
		metadata: JSON.stringify({
			feedbackId: params.feedbackId,
			complainedRecipients: candidates,
		}),
	};
}

export function getDeliveryEventDedupeKey(
	event: DeliveryEventIdentity & { id: string },
): string {
	return buildDeliveryEventIdentityKey(event) || `id:${event.id}`;
}

function complaintCandidates(metadata?: string | null): string[] | null {
	if (!metadata) return null;
	try {
		const candidates: unknown = JSON.parse(metadata)?.complainedRecipients;
		return Array.isArray(candidates) &&
			candidates.every((c) => typeof c === "string")
			? candidates
			: null;
	} catch {
		return null;
	}
}

export function countUniqueDeliveryEvents(
	events: Array<DeliveryEventIdentity & { id: string }>,
) {
	const hardBounces = new Set<string>();
	const reports = new Map<string, Set<string>>();
	const legacy = new Map<string, Set<string>>();
	const reportedRecipients = new Map<string, Set<string>>();
	for (const event of events) {
		if (event.eventType === "bounce" && event.bounceType === "hard") {
			hardBounces.add(getDeliveryEventDedupeKey(event));
		}
		if (event.eventType !== "complaint") continue;

		const message = normalizeDeliveryEventMessageId(event.originalMessageId);
		const legacyGroup = (address: string) =>
			message
				? JSON.stringify([message, address.split("@")[1]])
				: JSON.stringify([event.dsnEmailId || event.id]);
		const candidates = complaintCandidates(event.metadata);
		if (candidates) {
			reports.set(event.id, new Set(candidates));
			for (const candidate of candidates) {
				const key = legacyGroup(candidate);
				const known = reportedRecipients.get(key) ?? new Set<string>();
				known.add(candidate);
				reportedRecipients.set(key, known);
			}
		} else {
			const address = normalizeDeliveryEventRecipient(event.failedRecipient);
			const key = legacyGroup(address);
			const recipients = legacy.get(key) ?? new Set<string>();
			if (address) recipients.add(address);
			legacy.set(key, recipients);
		}
	}
	for (const [key, recipients] of legacy) {
		const known = reportedRecipients.get(key);
		if (!known || ![...recipients].every((recipient) => known.has(recipient))) {
			reports.set(key, recipients);
		}
	}

	const confirmed = new Set<string>();
	let possibleSingleComplainant: Set<string> | undefined;
	for (const recipients of reports.values()) {
		if (!recipients.size) continue;
		if (recipients.size === 1) confirmed.add([...recipients][0]);
		if (!possibleSingleComplainant) {
			possibleSingleComplainant = new Set(recipients);
		} else {
			for (const recipient of possibleSingleComplainant) {
				if (!recipients.has(recipient))
					possibleSingleComplainant.delete(recipient);
			}
		}
	}
	const minimumDistinct = possibleSingleComplainant?.size === 0 ? 2 : 1;
	return {
		bounces: hardBounces.size,
		complaints: reports.size,
		uniqueComplaintRecipients: possibleSingleComplainant
			? Math.max(confirmed.size, minimumDistinct)
			: 0,
	};
}

export async function insertDeliveryEventOnce(
	event: Omit<NewEmailDeliveryEvent, "id">,
): Promise<{
	eventId: string;
	inserted: boolean;
	existingDsnEmailId: string | null;
}> {
	const failedRecipient = normalizeDeliveryEventRecipient(
		event.failedRecipient,
	);
	const originalMessageId = normalizeDeliveryEventMessageId(
		event.originalMessageId,
	);
	const dsnEmailId = event.dsnEmailId?.trim() || null;

	let existingCandidates: Array<{
		id: string;
		dsnEmailId: string | null;
		failedRecipient: string;
	}> = [];

	if (originalMessageId) {
		const messageIdCandidates = Array.from(
			new Set(
				[
					event.originalMessageId?.trim(),
					originalMessageId,
					`<${originalMessageId}>`,
				].filter((value): value is string => Boolean(value)),
			),
		);
		existingCandidates = await db
			.select({
				id: emailDeliveryEvents.id,
				dsnEmailId: emailDeliveryEvents.dsnEmailId,
				failedRecipient: emailDeliveryEvents.failedRecipient,
			})
			.from(emailDeliveryEvents)
			.where(
				and(
					eq(emailDeliveryEvents.eventType, event.eventType),
					inArray(emailDeliveryEvents.originalMessageId, messageIdCandidates),
				),
			);
	} else if (dsnEmailId) {
		existingCandidates = await db
			.select({
				id: emailDeliveryEvents.id,
				dsnEmailId: emailDeliveryEvents.dsnEmailId,
				failedRecipient: emailDeliveryEvents.failedRecipient,
			})
			.from(emailDeliveryEvents)
			.where(
				and(
					eq(emailDeliveryEvents.eventType, event.eventType),
					eq(emailDeliveryEvents.dsnEmailId, dsnEmailId),
				),
			);
	}

	const existingIdentity = existingCandidates.find(
		(candidate) =>
			normalizeDeliveryEventRecipient(candidate.failedRecipient) ===
			failedRecipient,
	);
	if (existingIdentity) {
		return {
			eventId: existingIdentity.id,
			inserted: false,
			existingDsnEmailId: existingIdentity.dsnEmailId,
		};
	}

	const eventId =
		buildDeliveryEventId({
			eventType: event.eventType,
			originalMessageId,
			dsnEmailId,
			failedRecipient,
		}) || `evt_${nanoid()}`;
	const [inserted] = await db
		.insert(emailDeliveryEvents)
		.values({
			...event,
			id: eventId,
			failedRecipient,
			failedRecipientDomain: failedRecipient.split("@")[1] || null,
			originalMessageId,
			dsnEmailId,
		})
		.onConflictDoNothing()
		.returning({
			id: emailDeliveryEvents.id,
			dsnEmailId: emailDeliveryEvents.dsnEmailId,
		});

	if (inserted) {
		return {
			eventId: inserted.id,
			inserted: true,
			existingDsnEmailId: inserted.dsnEmailId,
		};
	}

	const [existing] = await db
		.select({
			id: emailDeliveryEvents.id,
			dsnEmailId: emailDeliveryEvents.dsnEmailId,
		})
		.from(emailDeliveryEvents)
		.where(eq(emailDeliveryEvents.id, eventId))
		.limit(1);

	if (!existing) {
		throw new Error(`Delivery event conflict without existing row: ${eventId}`);
	}

	return {
		eventId: existing.id,
		inserted: false,
		existingDsnEmailId: existing.dsnEmailId,
	};
}
