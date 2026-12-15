/**
 * Input shape patterns. They describe the *format* of an identifier, while the
 * numeric boundaries live in `./limits.ts`.
 */

/** Path segment of an `INT AUTO_INCREMENT` id (nothing but digits). */
export const POSITIVE_INT_PATTERN = /^\d+$/;

/** Opaque public user reference: `usr_` plus 16 random bytes encoded as lowercase hex. */
export const PUBLIC_REF_PATTERN = /^usr_[0-9a-f]{32}$/;

/** Single email address; the only identity input of the auth slice. */
export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
