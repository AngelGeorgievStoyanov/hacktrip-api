import {
  adminPaginationQuerySchema,
  adminUsersQuerySchema,
  type AdminUsersQuery,
} from '../validation/schemas/admin.schemas';
import { ApiError } from './apiError';

export interface AdminPagination {
  page: number;
  pageSize: number;
  skip: number;
}

export function parseAdminPagination(query: unknown): AdminPagination {
  const result = adminPaginationQuerySchema.safeParse(query);
  if (!result.success) {
    const issue = result.error.issues[0];
    if (issue === undefined) throw ApiError.validation('Invalid pagination.');

    const field = issue.path.map(String).join('.');
    const detail = issue.message;
    throw ApiError.validation(field ? `"${field}": ${detail}` : detail);
  }

  const { page, pageSize } = result.data;
  return { page, pageSize, skip: (page - 1) * pageSize };
}


export function parseAdminUsersQuery(query: unknown): AdminUsersQuery & AdminPagination {
  const result = adminUsersQuerySchema.safeParse(query);
  if (!result.success) {
    const issue = result.error.issues[0];
    if (issue === undefined) throw ApiError.validation('Invalid admin users query.');

    const field = issue.path.map(String).join('.');
    const detail = issue.message;
    throw ApiError.validation(field ? `"${field}": ${detail}` : detail);
  }

  const { page, pageSize } = result.data;
  return { ...result.data, skip: (page - 1) * pageSize };
}
