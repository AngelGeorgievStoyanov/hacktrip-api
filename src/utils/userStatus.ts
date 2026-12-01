import { UserStatus } from '@prisma/client';
import { ApiError } from './apiError';

/**
 * Resolves the account state from its verification state and an optional
 * administrator-requested status.
 *
 * A verified pending account becomes active. An unverified account cannot be
 * active. Suspended and deactivated states are preserved unless an admin
 * explicitly requests a different status.
 */
export function resolveUserStatus(
  currentStatus: UserStatus,
  emailVerified: boolean,
  requestedStatus?: UserStatus,
): UserStatus {
  const targetStatus = requestedStatus ?? currentStatus;

  if (targetStatus === UserStatus.SUSPENDED || targetStatus === UserStatus.DEACTIVATED) {
    return targetStatus;
  }

  if (!emailVerified) {
    // Admin forms submit the current status together with other changed fields.
    // Treat an unchanged ACTIVE value as implicit, so un-verifying an active
    // account downgrades it; reject only an actual transition to ACTIVE.
    const explicitlyActivating =
      requestedStatus === UserStatus.ACTIVE && requestedStatus !== currentStatus;
    if (explicitlyActivating) {
      throw ApiError.validation('An account cannot be ACTIVE until its email is verified.');
    }

    return UserStatus.PENDING_VERIFICATION;
  }

  return targetStatus === UserStatus.PENDING_VERIFICATION ? UserStatus.ACTIVE : targetStatus;
}
