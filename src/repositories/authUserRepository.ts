import { type Prisma, type PrismaClient, type UserRole, UserStatus } from '@prisma/client';
import { type AdminAuthUserRecord, type AuthUserRecord } from '../model/auth';
import { resolveUserStatus } from '../utils/userStatus';

/** Fields an administrator may change on another account. */
export interface AdminUserUpdate {
  firstName?: string;
  lastName?: string;
  email?: string;
  role?: UserRole;
  status?: UserStatus;
  emailVerifiedAt?: Date | null;
  hashedPassword?: string;
}

/** Fields the owner of an account may change on their own profile. */
export interface ProfileUpdate {
  firstName: string;
  lastName: string;
}

export type AdminUserSortField =
  'lastLogin' | 'registrationDate' | 'lastProfileUpdate' | 'loginCount' | 'email' | 'name';

const authUserSelect = {
  id: true,
  publicRef: true,
  email: true,
  firstName: true,
  lastName: true,
  hashedPassword: true,
  role: true,
  status: true,
  emailVerifiedAt: true,
} satisfies Prisma.UserSelect;

const adminUserSelect = {
  ...authUserSelect,
  createdAt: true,
  updatedAt: true,
  countOfLogs: true,
  lastTimeLogin: true,
  images: {
    where: { tripId: null, pointId: null },
    orderBy: { id: 'desc' },
    take: 1,
    select: { id: true, filePath: true },
  },
} satisfies Prisma.UserSelect;

export class AuthUserRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async findByEmail(email: string): Promise<AuthUserRecord | null> {
    return this.prisma.user.findUnique({ where: { email }, select: authUserSelect });
  }

  async findById(userId: string): Promise<AuthUserRecord | null> {
    return this.prisma.user.findUnique({ where: { id: userId }, select: authUserSelect });
  }

  async findByPublicRef(publicRef: string): Promise<AuthUserRecord | null> {
    return this.prisma.user.findUnique({ where: { publicRef }, select: authUserSelect });
  }

  /** New accounts start unverified; nothing else is client-controlled. */
  async create(data: {
    id: string;
    publicRef: string;
    email: string;
    firstName: string;
    lastName: string;
    hashedPassword: string;
  }): Promise<AuthUserRecord> {
    return this.prisma.user.create({
      data: {
        id: data.id,
        publicRef: data.publicRef,
        email: data.email,
        firstName: data.firstName,
        lastName: data.lastName,
        hashedPassword: data.hashedPassword,
        status: UserStatus.PENDING_VERIFICATION,
        verifyEmail: 0,
        createdAt: new Date(),
      },
      select: authUserSelect,
    });
  }

  /**
   * Verification and account status are persisted together. Suspended and
   * deactivated accounts remain restricted even after their email is verified.
   */
  async markEmailVerified(userId: string, verifiedAt: Date): Promise<AuthUserRecord> {
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: { status: true },
      });
      const status = resolveUserStatus(existing.status, true);

      return tx.user.update({
        where: { id: userId },
        data: { emailVerifiedAt: verifiedAt, verifyEmail: 1, status },
        select: authUserSelect,
      });
    });
  }

  async updatePassword(userId: string, hashedPassword: string): Promise<AuthUserRecord> {
    return this.prisma.user.update({
      where: { id: userId },
      data: { hashedPassword },
      select: authUserSelect,
    });
  }

  /** Atomically records each successful login without losing concurrent increments. */
  async touchLogin(userId: string, at: Date): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE users
      SET countOfLogs = COALESCE(countOfLogs, 0) + 1,
          lastTimeLogin = ${at.toISOString()}
      WHERE id = ${userId}
    `;
  }

  /** Administrative account page, sorted in the database before pagination. */
  async listPage(
    skip: number,
    take: number,
    role?: UserRole,
    status?: UserStatus,
    sortBy: AdminUserSortField = 'email',
    sortOrder: Prisma.SortOrder = 'asc',
  ): Promise<AdminAuthUserRecord[]> {
    const sortField = {
      lastLogin: 'lastTimeLogin',
      registrationDate: 'createdAt',
      lastProfileUpdate: 'updatedAt',
      loginCount: 'countOfLogs',
      name: 'firstName',
      email: 'email',
    }[sortBy];

    const orderBy: Prisma.UserOrderByWithRelationInput[] = [
      { [sortField]: sortOrder },
      ...(sortBy === 'name' ? [{ lastName: sortOrder }] : []),
      { id: 'asc' },
    ];

    const rows = await this.prisma.user.findMany({
      where: {
        ...(role ? { role } : {}),
        ...(status ? { status } : {}),
      },
      orderBy,
      skip,
      take,
      select: adminUserSelect,
    });

    return rows.map((row) => ({
      ...row,
      profileImage: row.images[0] ?? null,
    }));
  }

  async countUsers(role?: UserRole, status?: UserStatus): Promise<number> {
    return this.prisma.user.count({
      where: {
        ...(role ? { role } : {}),
        ...(status ? { status } : {}),
      },
    });
  }

  async updateAdmin(userId: string, data: AdminUserUpdate): Promise<AdminAuthUserRecord> {
    const row = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: { email: true, status: true, emailVerifiedAt: true },
      });
      const emailChanged = data.email !== undefined && data.email !== existing.email;
      // Changing an account's email invalidates the previous verification.
      const emailVerifiedAt = emailChanged
        ? null
        : data.emailVerifiedAt !== undefined
          ? data.emailVerifiedAt
          : existing.emailVerifiedAt;
      const status = resolveUserStatus(existing.status, emailVerifiedAt !== null, data.status);

      return tx.user.update({
        where: { id: userId },
        data: {
          ...data,
          status,
          ...(emailChanged || data.emailVerifiedAt !== undefined
            ? { emailVerifiedAt, verifyEmail: emailVerifiedAt === null ? 0 : 1 }
            : {}),
        },
        select: adminUserSelect,
      });
    });

    return { ...row, profileImage: row.images[0] ?? null };
  }

  async updateProfile(userId: string, data: ProfileUpdate): Promise<AuthUserRecord> {
    return this.prisma.user.update({ where: { id: userId }, data, select: authUserSelect });
  }

  async remove(userId: string): Promise<void> {
    await this.prisma.user.delete({ where: { id: userId }, select: { id: true } });
  }
}
