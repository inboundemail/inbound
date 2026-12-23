/** inbound.new sends and receives through 11:59 PM Eastern on January 6, 2027. Stored mail stays readable after that. */
export const SERVICE_ENDS_AT = new Date("2027-01-07T00:00:00-05:00");

export const SERVICE_ENDED_ERROR =
	"inbound.new closed on January 6, 2027 and no longer sends email. Move to Nightmail: https://nightmail.dev/docs/migrate-from-inbound";

export function isServiceEnded(at: Date = new Date()): boolean {
	return at.getTime() >= SERVICE_ENDS_AT.getTime();
}
