import { type RouteNotFoundLogDto, type RouteNotFoundLogSummary } from '../model/admin';

const USER_UUID_PATTERN =
  /\\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\b/gi;

function redactUserUuid(value: string | null): string | null {
  return value?.replace(USER_UUID_PATTERN, '[REDACTED]') ?? null;
}

function toRouteNotFoundLogDto(row: RouteNotFoundLogSummary): RouteNotFoundLogDto {
  return {
    ...row,
    reqUrl: redactUserUuid(row.reqUrl),
    reqHeaders: redactUserUuid(row.reqHeaders),
    reqQuery: redactUserUuid(row.reqQuery),
    reqBody: redactUserUuid(row.reqBody),
    reqParams: redactUserUuid(row.reqParams),
  };
}

export function toRouteNotFoundLogDtoList(rows: RouteNotFoundLogSummary[]): RouteNotFoundLogDto[] {
  return rows.map(toRouteNotFoundLogDto);
}
