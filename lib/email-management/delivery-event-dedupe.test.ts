import { describe, expect, it } from "bun:test";
import {
	buildDeliveryEventId,
	buildDeliveryEventIdentityKey,
	buildSesComplaintReport,
	countUniqueDeliveryEvents,
	getDeliveryEventDedupeKey,
} from "@/lib/email-management/delivery-event-dedupe";

describe("delivery event deduplication", () => {
	it("uses the same identity for SNS and formatted DSN values", () => {
		const snsEvent = {
			eventType: "bounce",
			originalMessageId: "ses-message-id",
			failedRecipient: "person@example.com",
		};
		const dsnEvent = {
			eventType: "bounce",
			originalMessageId: "<SES-MESSAGE-ID>",
			failedRecipient: "Person <PERSON@example.com>",
		};

		expect(buildDeliveryEventIdentityKey(snsEvent)).toBe(
			buildDeliveryEventIdentityKey(dsnEvent),
		);
		expect(buildDeliveryEventId(snsEvent)).toBe(buildDeliveryEventId(dsnEvent));
	});

	it("keeps different event types distinct", () => {
		const event = {
			originalMessageId: "ses-message-id",
			failedRecipient: "person@example.com",
		};

		expect(buildDeliveryEventId({ ...event, eventType: "bounce" })).not.toBe(
			buildDeliveryEventId({ ...event, eventType: "complaint" }),
		);
	});

	it("counts duplicate SNS and DSN rows once", () => {
		const counts = countUniqueDeliveryEvents([
			{
				id: "evt_sns",
				eventType: "bounce",
				bounceType: "hard",
				originalMessageId: "ses-message-id",
				failedRecipient: "person@example.com",
			},
			{
				id: "evt_dsn",
				eventType: "bounce",
				bounceType: "hard",
				originalMessageId: "<SES-MESSAGE-ID>",
				failedRecipient: "Person <PERSON@example.com>",
			},
			{
				id: "evt_complaint",
				eventType: "complaint",
				originalMessageId: "another-message-id",
				failedRecipient: "person@example.com",
			},
		]);

		expect(counts).toEqual({
			bounces: 1,
			complaints: 1,
			uniqueComplaintRecipients: 1,
		});
	});

	it("keeps legacy candidates together across domains and retries after upgrade", () => {
		const candidates = Array.from(
			{ length: 6 },
			(_, i) => `user${i}@${i === 0 ? "example.org" : "example.com"}`,
		);
		const legacy = candidates.map((failedRecipient, i) => ({
			id: `evt_${i}`,
			eventType: "complaint",
			originalMessageId: "<SES-MESSAGE>",
			failedRecipient,
		}));
		const report = {
			eventType: "complaint",
			originalMessageId: "ses-message",
			...buildSesComplaintReport({
				configurationSetName: "test",
				feedbackId: "feedback",
				recipients: candidates,
			}),
		};
		expect(report.failedRecipient).toBe("");
		expect(report.failedRecipientDomain).toBeNull();
		for (const rows of [legacy, [report], [...legacy, report]]) {
			expect(countUniqueDeliveryEvents(rows)).toEqual({
				bounces: 0,
				complaints: 1,
				uniqueComplaintRecipients: 1,
			});
		}
	});

	it("counts separate feedback on one message, without inventing distinct complainants", () => {
		const report = {
			eventType: "complaint",
			originalMessageId: "message",
			...buildSesComplaintReport({
				configurationSetName: "test",
				feedbackId: "first",
				recipients: ["a@example.com", "b@example.com"],
			}),
		};
		const retry = {
			...report,
			...buildSesComplaintReport({
				configurationSetName: "test",
				feedbackId: "first",
				recipients: ["B@example.com", "a@example.com"],
			}),
		};
		const next = {
			...report,
			...buildSesComplaintReport({
				configurationSetName: "test",
				feedbackId: "second",
				recipients: ["b@example.com"],
			}),
		};
		expect(countUniqueDeliveryEvents([report, retry, next])).toEqual({
			bounces: 0,
			complaints: 2,
			uniqueComplaintRecipients: 1,
		});
		const distinct = {
			...report,
			...buildSesComplaintReport({
				configurationSetName: "test",
				feedbackId: "third",
				recipients: ["c@example.com", "d@example.com"],
			}),
		};
		expect(countUniqueDeliveryEvents([report, next, distinct])).toEqual({
			bounces: 0,
			complaints: 3,
			uniqueComplaintRecipients: 2,
		});
	});

	it("deduplicates DSN retries without an original message id", () => {
		const first = {
			id: "evt_first",
			eventType: "bounce",
			bounceType: "hard",
			originalMessageId: null,
			dsnEmailId: "inbound_dsn_123",
			failedRecipient: "person@example.com",
		};
		const retry = { ...first, id: "evt_retry" };

		expect(buildDeliveryEventId(first)).toBe(buildDeliveryEventId(retry));
		expect(countUniqueDeliveryEvents([first, retry])).toEqual({
			bounces: 1,
			complaints: 0,
			uniqueComplaintRecipients: 0,
		});
	});

	it("does not count transient bounces toward reputation", () => {
		expect(
			countUniqueDeliveryEvents([
				{
					id: "evt_transient",
					eventType: "bounce",
					bounceType: "transient",
					originalMessageId: "ses-message-id",
					failedRecipient: "person@example.com",
				},
			]),
		).toEqual({ bounces: 0, complaints: 0, uniqueComplaintRecipients: 0 });
	});

	it("prefers a hard-bounce classification across duplicate sources", () => {
		expect(
			countUniqueDeliveryEvents([
				{
					id: "evt_transient",
					eventType: "bounce",
					bounceType: "transient",
					originalMessageId: "ses-message-id",
					failedRecipient: "person@example.com",
				},
				{
					id: "evt_hard",
					eventType: "bounce",
					bounceType: "hard",
					originalMessageId: "<SES-MESSAGE-ID>",
					failedRecipient: "Person <PERSON@example.com>",
				},
			]),
		).toEqual({ bounces: 1, complaints: 0, uniqueComplaintRecipients: 0 });
	});

	it("falls back to the row id without a message id", () => {
		expect(
			getDeliveryEventDedupeKey({
				id: "evt_existing",
				eventType: "bounce",
				originalMessageId: null,
				failedRecipient: "person@example.com",
			}),
		).toBe("id:evt_existing");
	});
});
