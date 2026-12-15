import { Prisma, UserStatus } from '@prisma/client';
import type { AuthConfig } from '../config/auth';
import { type CaptchaService } from './captchaService';
import {
  ABSENT_USER_PASSWORD_HASH,
  LOGIN_LOCKOUT_MAX_ATTEMPTS,
  LOGIN_LOCKOUT_WINDOW_MS,
  EMAIL_VERIFICATION_TOKEN_TTL_SECONDS,
  PASSWORD_RESET_TOKEN_TTL_SECONDS,
} from '../constants/auth';
import { VALIDATION_LIMITS } from '../constants/validation/limits';
import type {
  AuthActor,
  AuthSessionDto,
  AuthUserRecord,
  AuthUserResponse,
  MessageResponse,
  SessionPresenceResponse,
} from '../model/auth';
import { type ImageDto } from '../model/image';
import { ApiError } from '../utils/apiError';
import {
  deriveRefreshToken,
  generateOpaqueToken,
  generatePublicRef,
  generateUserId,
  hashPassword,
  hashToken,
  normalizeEmail,
  normalizeName,
  normalizePassword,
  requireTokenValue,
  signAccessToken,
  verifyPassword,
} from '../utils/auth';
import { getErrorMessage } from '../utils/error';
import { getImageBaseUrl } from '../utils/image';
import { toImageDto } from '../mappers/imageMapper';
import {
  toAuthActor,
  toAuthSessionDto,
  toAuthUserResponse,
  toMessageResponse,
  toPasswordCheckResponse,
  toSessionPresenceResponse,
} from '../mappers/userMapper';
import { asRecord, requireTrimmedString } from '../utils/validation';
import { type AuthUserRepository } from '../repositories/authUserRepository';
import { type EmailVerificationTokenRepository } from '../repositories/emailVerificationTokenRepository';
import { type FailedLogRepository } from '../repositories/failedLogRepository';
import { type ImageRepository, type ImageRow } from '../repositories/imageRepository';
import { type AuthMailer } from './authMailer';
import { type PasswordResetTokenRepository } from '../repositories/passwordResetTokenRepository';
import { type RefreshTokenRepository } from '../repositories/refreshTokenRepository';
import { type ImageFileStorage } from '../storage/imageFileStorage';

/** Session plus the raw refresh token the HTTP layer turns into a cookie. */
export interface AuthSessionResult {
  session: AuthSessionDto;
  refreshToken: string;
  refreshTokenExpiresAt: Date;
}

/**
 * HTTP facts of one login attempt. They are observability data for the
 * failed-log table only and are never part of the authentication decision.
 */
export interface LoginContext {
  ip: string;
  userAgent: string;
}

const REFRESH_RECOVERY_WINDOW_MS = 30 * 1000;

interface LoginFailureBucket {
  windowStartedAt: number;
  attempts: number;
  blockedUntil: number | null;
}

/** Process-local legacy lockout state, keyed by normalized email. */
const loginFailures = new Map<string, LoginFailureBucket>();

export class AuthService {
  constructor(
    private readonly users: AuthUserRepository,
    private readonly verificationTokens: EmailVerificationTokenRepository,
    private readonly resetTokens: PasswordResetTokenRepository,
    private readonly refreshTokens: RefreshTokenRepository,
    private readonly mailer: AuthMailer,
    private readonly failedLogs: FailedLogRepository,
    private readonly images: ImageRepository,
    private readonly imageStorage: ImageFileStorage,
    private readonly captcha: CaptchaService,
    private readonly config: AuthConfig,
  ) {}

  async register(body: unknown): Promise<MessageResponse> {
    const record = asRecord(body, 'Request body');
    await this.captcha.verifyToken(record['captchaToken']);

    const email = normalizeEmail(record['email']);
    const password = normalizePassword(record['password']);
    const firstName = normalizeName(record['firstName'], 'firstName');
    const lastName = normalizeName(record['lastName'], 'lastName');
    const hashedPassword = await hashPassword(password);

    if (await this.users.findByEmail(email)) {
      return registrationAccepted();
    }

    let user: AuthUserRecord;
    try {
      user = await this.users.create({
        id: generateUserId(),
        publicRef: generatePublicRef(),
        email,
        firstName,
        lastName,
        hashedPassword,
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        return registrationAccepted();
      }
      throw error;
    }

    await this.issueVerificationToken(user, true);
    return registrationAccepted();
  }

  async verifyEmail(body: unknown): Promise<AuthUserResponse> {
    const record = asRecord(body, 'Request body');
    const row = await this.verificationTokens.findActiveByHash(
      hashToken(requireTokenValue(record['token'])),
    );
    if (!row) throw ApiError.tokenInvalid('The verification token is unknown.');
    if (row.usedAt !== null)
      throw ApiError.tokenInvalid('The verification token was already used.');

    const now = new Date();
    if (row.expiresAt.getTime() <= now.getTime())
      throw ApiError.tokenExpired('The verification token has expired.');

    const user = await this.users.findById(row.userId);
    if (!user) throw ApiError.tokenInvalid('The verification token is unknown.');

    const verified =
      user.emailVerifiedAt === null ? await this.users.markEmailVerified(user.id, now) : user;
    await this.verificationTokens.markUsed(row.id, now);

    return toAuthUserResponse(verified);
  }

  /** Unknown and already verified accounts answer exactly like a real resend. */
  async resendVerification(body: unknown): Promise<MessageResponse> {
    const record = asRecord(body, 'Request body');
    await this.captcha.verifyToken(record['captchaToken']);
    const email = normalizeEmail(record['email']);
    const user = await this.users.findByEmail(email);
    if (user?.emailVerifiedAt === null) await this.issueVerificationToken(user);

    return toMessageResponse(
      'If the account exists and is not verified yet, a new verification email was sent.',
    );
  }

  async login(body: unknown, context: LoginContext): Promise<AuthSessionResult> {
    const record = asRecord(body, 'Request body');
    await this.captcha.verifyToken(record['captchaToken']);
    const email = normalizeEmail(record['email']);
    const password = requireTrimmedString(
      record['password'],
      'password',
      VALIDATION_LIMITS.auth.passwordInput.max,
    );

    const now = Date.now();
    pruneExpiredLoginFailures(now);

    const failureBucket = loginFailures.get(email);
    if (failureBucket?.blockedUntil !== null && failureBucket?.blockedUntil !== undefined) {
      if (failureBucket.blockedUntil > now) throw ApiError.invalidCredentials();
      loginFailures.delete(email);
    } else if (
      failureBucket !== undefined &&
      now - failureBucket.windowStartedAt >= LOGIN_LOCKOUT_WINDOW_MS
    ) {
      loginFailures.delete(email);
    }

    const user = await this.users.findByEmail(email);
    const passwordMatches = await verifyPassword(
      password,
      user?.hashedPassword ?? ABSENT_USER_PASSWORD_HASH,
    );
    if (!user || !passwordMatches) {
      await this.registerFailedLogin(email, context, now);
      throw ApiError.invalidCredentials();
    }

    // A successful credential check resets this email's consecutive failures.
    loginFailures.delete(email);
    this.assertAccountUsable(user);

    const session = await this.issueSession(user);
    await this.users.touchLogin(user.id, new Date());

    return session;
  }

  /**
   * Tracks failures per normalized email and writes one FailedLog row when the
   * fifth invalid credential is reached. Earlier failures are not persisted.
   */
  private async registerFailedLogin(
    email: string,
    context: LoginContext,
    now: number,
  ): Promise<void> {
    let bucket = loginFailures.get(email);
    if (bucket === undefined || now - bucket.windowStartedAt >= LOGIN_LOCKOUT_WINDOW_MS) {
      bucket = { windowStartedAt: now, attempts: 0, blockedUntil: null };
    }

    bucket.attempts += 1;
    if (bucket.attempts === LOGIN_LOCKOUT_MAX_ATTEMPTS) {
      bucket.blockedUntil = now + LOGIN_LOCKOUT_WINDOW_MS;
      // The lockout event is logged once, at the threshold—not on every failure.
      await this.recordFailedLogin(email, context);
    }

    loginFailures.set(email, bucket);
  }

  /** A failed lockout event is recorded best effort; logging never changes auth. */
  private async recordFailedLogin(email: string, context: LoginContext): Promise<void> {
    try {
      await this.failedLogs.create({
        date: new Date().toISOString(),
        email,
        ip: context.ip,
        userAgent: context.userAgent,
        countryCode: null,
        countryName: null,
        city: null,
        postal: null,
        latitude: null,
        longitude: null,
        state: null,
      });
    } catch (error) {
      console.log(`[auth] failed-login record failed: ${getErrorMessage(error)}`);
    }
  }

  async me(actorId: string): Promise<AuthUserResponse> {
    const user = await this.users.findById(actorId);
    if (!user) throw ApiError.accountGone();

    this.assertAccountUsable(user);
    return toAuthUserResponse(user);
  }

  /**
   * Actor of an access token for the shared v1 boundary: the database row is
   * the authority for existence and account state, and its role — never the
   * token claims — is what authorization sees.
   */
  async resolveActor(userRef: string): Promise<AuthActor> {
    const user = await this.users.findByPublicRef(userRef);
    if (!user) throw ApiError.accountGone();

    this.assertAccountUsable(user);
    return toAuthActor(user);
  }

  async refresh(rawRefreshToken: string | null): Promise<AuthSessionResult> {
    if (!rawRefreshToken) throw ApiError.refreshTokenInvalid('No refresh session was provided.');

    const row = await this.refreshTokens.findByHash(hashToken(rawRefreshToken));
    const now = new Date();
    if (!row) throw ApiError.refreshTokenInvalid();

    const nextRefreshToken = deriveRefreshToken(rawRefreshToken, this.config.accessTokenSecret);
    const nextTokenHash = hashToken(nextRefreshToken);

    if (row.revokedAt !== null) {
      // Recover the exact successor if the browser lost the Set-Cookie response.
      const withinRecoveryWindow =
        now.getTime() - row.revokedAt.getTime() <= REFRESH_RECOVERY_WINDOW_MS;
      if (withinRecoveryWindow) {
        const successor = await this.refreshTokens.findByHash(nextTokenHash);
        if (
          successor &&
          successor.userId === row.userId &&
          successor.revokedAt === null &&
          successor.expiresAt.getTime() > now.getTime()
        ) {
          const user = await this.users.findById(row.userId);
          if (!user) throw ApiError.refreshTokenInvalid();
          this.assertAccountUsable(user);
          return this.createSessionResult(user, nextRefreshToken, successor.expiresAt);
        }
      }

      // Outside the recovery window, a spent token remains a reuse signal.
      await this.refreshTokens.revokeAllForUser(row.userId, now);
      throw ApiError.refreshTokenReused();
    }
    if (row.expiresAt.getTime() <= now.getTime())
      throw ApiError.refreshTokenInvalid('The refresh session has expired.');

    const user = await this.users.findById(row.userId);
    if (!user) {
      await this.refreshTokens.revoke(row.id, now);
      throw ApiError.refreshTokenInvalid();
    }

    try {
      this.assertAccountUsable(user);
    } catch (error) {
      await this.refreshTokens.revoke(row.id, now);
      throw error;
    }

    const refreshTokenExpiresAt = new Date(
      now.getTime() + this.config.refreshTokenTtlSeconds * 1000,
    );
    const rotated = await this.refreshTokens.rotate(row.id, {
      userId: user.id,
      tokenHash: nextTokenHash,
      expiresAt: refreshTokenExpiresAt,
      rotatedAt: now,
    });

    if (!rotated) {
      // A concurrent request already rotated this token; return the same successor.
      const consumedRow = await this.refreshTokens.findByHash(hashToken(rawRefreshToken));
      const successor = await this.refreshTokens.findByHash(nextTokenHash);
      if (
        consumedRow?.revokedAt &&
        now.getTime() - consumedRow.revokedAt.getTime() <= REFRESH_RECOVERY_WINDOW_MS &&
        successor?.userId === user.id &&
        successor.revokedAt === null &&
        successor.expiresAt.getTime() > now.getTime()
      ) {
        return this.createSessionResult(user, nextRefreshToken, successor.expiresAt);
      }
      throw ApiError.refreshTokenInvalid();
    }

    return this.createSessionResult(user, nextRefreshToken, refreshTokenExpiresAt);
  }

  async sessionPresence(rawRefreshToken: string | null): Promise<SessionPresenceResponse> {
    if (!rawRefreshToken) return toSessionPresenceResponse(false);

    try {
      const now = new Date();
      const row = await this.refreshTokens.findByHash(hashToken(rawRefreshToken));
      if (!row) return toSessionPresenceResponse(false);

      if (row.revokedAt !== null) {
        const withinRecoveryWindow =
          now.getTime() - row.revokedAt.getTime() <= REFRESH_RECOVERY_WINDOW_MS;
        if (!withinRecoveryWindow) return toSessionPresenceResponse(false);

        const nextToken = deriveRefreshToken(rawRefreshToken, this.config.accessTokenSecret);
        const successor = await this.refreshTokens.findByHash(hashToken(nextToken));
        if (
          !successor ||
          successor.userId !== row.userId ||
          successor.revokedAt !== null ||
          successor.expiresAt.getTime() <= now.getTime()
        ) {
          return toSessionPresenceResponse(false);
        }
      } else if (row.expiresAt.getTime() <= now.getTime()) {
        return toSessionPresenceResponse(false);
      }

      const user = await this.users.findById(row.userId);
      if (!user) return toSessionPresenceResponse(false);

      this.assertAccountUsable(user);
      return toSessionPresenceResponse(true);
    } catch (error) {
      if (error instanceof ApiError) return toSessionPresenceResponse(false);
      throw error;
    }
  }

  /** Idempotent logout also closes a successor if refresh rotated concurrently. */
  async logout(rawRefreshToken: string | null): Promise<MessageResponse> {
    if (rawRefreshToken) {
      const now = new Date();
      const row = await this.refreshTokens.findByHash(hashToken(rawRefreshToken));
      if (row) {
        if (row.revokedAt === null) await this.refreshTokens.revoke(row.id, now);

        // A successor may have been created between the lookup and revocation.
        // Revoking its hash is harmless when no rotation took place.
        const successor = deriveRefreshToken(rawRefreshToken, this.config.accessTokenSecret);
        await this.refreshTokens.revokeByHash(hashToken(successor), now);
      }
    }

    return toMessageResponse('Logged out.');
  }

  async forgotPassword(body: unknown): Promise<MessageResponse> {
    const record = asRecord(body, 'Request body');
    await this.captcha.verifyToken(record['captchaToken']);
    const email = normalizeEmail(record['email']);
    const user = await this.users.findByEmail(email);

    if (user) {
      const now = new Date();
      const rawToken = generateOpaqueToken();
      await this.resetTokens.invalidateOutstanding(user.id, now);
      await this.resetTokens.create({
        userId: user.id,
        tokenHash: hashToken(rawToken),
        expiresAt: new Date(now.getTime() + PASSWORD_RESET_TOKEN_TTL_SECONDS * 1000),
      });
      await this.mailer.sendPasswordResetEmail(user.email, rawToken);
    }

    return toMessageResponse('If the account exists, a password reset email was sent.');
  }

  async resetPassword(body: unknown): Promise<MessageResponse> {
    const record = asRecord(body, 'Request body');
    const rawToken = requireTokenValue(record['token']);
    const password = normalizePassword(record['password']);

    const row = await this.resetTokens.findActiveByHash(hashToken(rawToken));
    if (!row) throw ApiError.tokenInvalid('The reset token is unknown.');
    if (row.usedAt !== null) throw ApiError.tokenInvalid('The reset token was already used.');

    const now = new Date();
    if (row.expiresAt.getTime() <= now.getTime())
      throw ApiError.tokenExpired('The reset token has expired.');

    const user = await this.users.findById(row.userId);
    if (!user) throw ApiError.tokenInvalid('The reset token is unknown.');

    await this.users.updatePassword(user.id, await hashPassword(password));
    await this.resetTokens.markUsed(row.id, now);
    // Long-lived sessions must not survive a password change.
    await this.refreshTokens.revokeAllForUser(user.id, now);

    return toMessageResponse('The password was changed. Please sign in with the new password.');
  }

  /** Re-authentication gate: only the account's own password is checked. */
  async confirmPassword(actorId: string, body: unknown): Promise<{ valid: boolean }> {
    const user = await this.users.findById(actorId);
    if (!user) throw ApiError.accountGone();

    const record = asRecord(body, 'Request body');
    const password = typeof record['password'] === 'string' ? record['password'] : '';

    return toPasswordCheckResponse(await verifyPassword(password, user.hashedPassword));
  }

  /** The owner updates the profile fields; a new password ends the other sessions. */
  async updateProfile(actorId: string, body: unknown): Promise<AuthUserResponse> {
    const user = await this.users.findById(actorId);
    if (!user) throw ApiError.accountGone();

    const record = asRecord(body, 'Request body');
    const firstName = normalizeName(record['firstName'], 'firstName');
    const lastName = normalizeName(record['lastName'], 'lastName');
    return toAuthUserResponse(await this.users.updateProfile(actorId, { firstName, lastName }));
  }

  async changePassword(actorId: string, body: unknown): Promise<void> {
    const user = await this.users.findById(actorId);
    if (!user) throw ApiError.accountGone();

    const record = asRecord(body, 'Request body');
    const currentPassword = record['currentPassword'];
    if (
      typeof currentPassword !== 'string' ||
      currentPassword.length === 0 ||
      currentPassword.length > VALIDATION_LIMITS.auth.passwordInput.max
    ) {
      throw ApiError.validation('"currentPassword" must be a valid password string.');
    }
    const newPassword = normalizePassword(record['newPassword']);

    if (!(await verifyPassword(currentPassword, user.hashedPassword))) {
      throw ApiError.invalidCredentials('Current password is incorrect.');
    }

    if (await verifyPassword(newPassword, user.hashedPassword)) {
      throw ApiError.validation('New password must be different from your current password.');
    }

    await this.users.updatePassword(actorId, await hashPassword(newPassword));
    await this.refreshTokens.revokeAllForUser(actorId, new Date());
  }

  async getProfileImage(actorId: string): Promise<ImageDto | null> {
    const image = await this.images.findProfileImage(actorId);

    return image ? toImageDto(image, getImageBaseUrl()) : null;
  }

  /** The replaced file is removed only once the new row exists. */
  async setProfileImage(actorId: string, filePath: string): Promise<ImageDto> {
    const user = await this.users.findById(actorId);
    if (!user) throw ApiError.accountGone();

    const previous = await this.images.findProfileImage(actorId);
    let created: ImageRow;
    try {
      created = await this.images.createProfileImage(actorId, filePath);
    } catch (error) {
      try {
        await this.imageStorage.remove(filePath);
      } catch (cleanupError) {
        console.log(
          `[images] could not remove failed profile upload "${filePath}": ${getErrorMessage(cleanupError)}`,
        );
      }
      throw error;
    }

    if (previous) {
      await this.imageStorage.remove(previous.filePath);
      await this.images.delete(previous.id);
    }

    return toImageDto(created, getImageBaseUrl());
  }

  async removeProfileImage(actorId: string): Promise<void> {
    const current = await this.images.findProfileImage(actorId);
    if (!current) throw ApiError.notFound('This account has no profile image.');

    // Storage first: the row is only dropped once the file is gone.
    await this.imageStorage.remove(current.filePath);
    await this.images.delete(current.id);
  }

  private async issueVerificationToken(
    user: AuthUserRecord,
    deliverInBackground = false,
  ): Promise<void> {
    const now = new Date();
    const rawToken = generateOpaqueToken();
    await this.verificationTokens.invalidateOutstanding(user.id, now);
    await this.verificationTokens.create({
      userId: user.id,
      tokenHash: hashToken(rawToken),
      expiresAt: new Date(now.getTime() + EMAIL_VERIFICATION_TOKEN_TTL_SECONDS * 1000),
    });
    if (deliverInBackground) {
      // eslint-disable-next-line promise/prefer-await-to-then -- fire-and-forget background email delivery
      void this.mailer.sendVerificationEmail(user.email, rawToken).catch(() => {
        // AuthMailer already logs safe delivery metadata and a sanitized error code.
        console.log(
          '[auth] Background verification email delivery failed; see the mailer log above.',
        );
      });
      return;
    }

    await this.mailer.sendVerificationEmail(user.email, rawToken);
  }

  private async issueSession(user: AuthUserRecord): Promise<AuthSessionResult> {
    const rawRefreshToken = generateOpaqueToken();
    const refreshTokenExpiresAt = new Date(Date.now() + this.config.refreshTokenTtlSeconds * 1000);
    await this.refreshTokens.create({
      userId: user.id,
      tokenHash: hashToken(rawRefreshToken),
      expiresAt: refreshTokenExpiresAt,
    });

    return this.createSessionResult(user, rawRefreshToken, refreshTokenExpiresAt);
  }

  private createSessionResult(
    user: AuthUserRecord,
    refreshToken: string,
    refreshTokenExpiresAt: Date,
  ): AuthSessionResult {
    return {
      session: toAuthSessionDto(
        user,
        signAccessToken(user.publicRef, this.config.accessTokenSecret, this.config.accessTokenTtlSeconds),
        this.config.accessTokenTtlSeconds,
      ),
      refreshToken,
      refreshTokenExpiresAt,
    };
  }

  /** The database is the only authority on whether an account may be used. */
  private assertAccountUsable(user: AuthUserRecord): void {
    if (user.status === UserStatus.SUSPENDED) throw ApiError.accountSuspended();
    if (user.status === UserStatus.DEACTIVATED) throw ApiError.accountDeactivated();
    if (user.status !== UserStatus.ACTIVE || user.emailVerifiedAt === null)
      throw ApiError.emailNotVerified();
  }
}

function registrationAccepted(): MessageResponse {
  return toMessageResponse(
    'If the address can be registered, verification instructions will be sent.',
  );
}

/** Expired process-local lockout buckets are swept on each login request. */
function pruneExpiredLoginFailures(now: number): void {
  for (const [email, bucket] of loginFailures) {
    const expired =
      bucket.blockedUntil !== null
        ? bucket.blockedUntil <= now
        : now - bucket.windowStartedAt >= LOGIN_LOCKOUT_WINDOW_MS;
    if (expired) loginFailures.delete(email);
  }
}
