/**
 * How long before its creation a self-signed certificate is valid, in milliseconds.
 *
 * The clock of the other application is never exactly the same as this clock.
 * A certificate that is valid from the moment of its creation can be too new
 * for an application with a clock a little behind. So a self-signed certificate
 * that an application makes for itself is valid from 5 minutes before.
 */
export const selfSignedCertificateBackdateMs = 5 * 60 * 1000;

/**
 * The start of the validity of a self-signed certificate that an application makes for itself.
 * It is 5 minutes before `now`.
 */
export function selfSignedCertificateStartDate(now: Date = new Date()): Date {
    return new Date(now.getTime() - selfSignedCertificateBackdateMs);
}
