import {
  type ErrorCode,
  type ErrorEnvelope,
  errorEnvelopeSchema,
  validationIssueSchema,
} from "@dopusk/contract";
import {
  formatTemplate,
  type Locale,
  type ReasonGroup,
  type TranslationKey,
  type TranslationParams,
} from "@dopusk/i18n";
import { getCatalog, translate } from "@dopusk/i18n/client";

export interface ValidationFieldIssue {
  path: string;
  message: string;
}

export interface ApiErrorInit {
  status: number;
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

const DEFAULT_REASON_GROUPS: readonly ReasonGroup[] = ["auth", "cancel", "connector"];
const UNRESOLVED_PLACEHOLDER_RE = /\{[A-Za-z0-9_]+\}/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractIssues(details?: Record<string, unknown>): ValidationFieldIssue[] {
  if (!details) return [];
  const issues: ValidationFieldIssue[] = [];

  if (Array.isArray(details.issues)) {
    for (const item of details.issues) {
      const parsed = validationIssueSchema.safeParse(item);
      if (parsed.success) {
        issues.push(parsed.data);
      }
    }
  }

  if (isRecord(details.fields)) {
    for (const [path, message] of Object.entries(details.fields)) {
      if (typeof message === "string" && message.length > 0) {
        issues.push({ path, message });
      }
    }
  }

  if (typeof details.field === "string" && typeof details.reason === "string") {
    issues.push({ path: details.field, message: details.reason });
  }

  return issues;
}

function inferCodeFromStatus(status: number): ErrorCode {
  if (status === 401) return "unauthenticated";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 400 || status === 422) return "validation";
  return "internal";
}

function extractTemplateParams(details?: Record<string, unknown>): TranslationParams | undefined {
  if (!details) return undefined;
  const params: TranslationParams = {};
  for (const [key, value] of Object.entries(details)) {
    if (key === "reason" || key === "field") continue;
    if (typeof value === "string" && value.length > 0) {
      params[key] = value;
    } else if (typeof value === "number" && Number.isFinite(value)) {
      params[key] = value;
    }
  }
  return Object.keys(params).length > 0 ? params : undefined;
}

function resolveReasonText(
  locale: Locale,
  code: string,
  params?: TranslationParams,
  groups: readonly ReasonGroup[] = DEFAULT_REASON_GROUPS,
): string | null {
  const catalog = getCatalog(locale);
  for (const group of groups) {
    const key = `reason.${group}.${code}`;
    const template = catalog[key as TranslationKey];
    if (template !== undefined) {
      const formatted = formatTemplate(template, params);
      if (UNRESOLVED_PLACEHOLDER_RE.test(formatted)) {
        return null;
      }
      return formatted;
    }
  }
  return null;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;
  readonly reason?: string;
  readonly issues: readonly ValidationFieldIssue[];
  readonly fieldErrors: Readonly<Record<string, string>>;

  constructor(init: ApiErrorInit) {
    super(init.message);
    this.name = "ApiError";
    this.status = init.status;
    this.code = init.code;
    this.details = init.details;
    this.reason = typeof init.details?.reason === "string" ? init.details.reason : undefined;
    this.issues = extractIssues(init.details);

    const map: Record<string, string> = {};
    for (const issue of this.issues) {
      if (!(issue.path in map)) {
        map[issue.path] = issue.message;
      }
    }
    this.fieldErrors = map;
  }

  is(code: ErrorCode): boolean {
    return this.code === code;
  }

  fieldError(path: string): string | undefined {
    return this.fieldErrors[path];
  }
}

export function parseApiError(value: unknown, status = 500): ApiError {
  if (value instanceof ApiError) {
    return value;
  }

  const parsed: { success: true; data: ErrorEnvelope } | { success: false } =
    errorEnvelopeSchema.safeParse(value);
  if (parsed.success) {
    return new ApiError({
      status,
      code: parsed.data.code,
      message: parsed.data.message,
      details: parsed.data.details,
    });
  }

  if (value instanceof Error) {
    return new ApiError({
      status,
      code: inferCodeFromStatus(status),
      message: value.message,
    });
  }

  return new ApiError({
    status,
    code: inferCodeFromStatus(status),
    message: typeof value === "string" && value.length > 0 ? value : "Request failed",
  });
}

export type EdenResult<TData> =
  | { data: TData; error: null; status: number }
  | { data: null; error: { status: unknown; value: unknown }; status: number };

export function unwrapEden<TData>(result: EdenResult<TData>): NonNullable<TData> {
  if (result.error) {
    const errStatus =
      typeof result.error.status === "number" ? result.error.status : result.status || 500;
    throw parseApiError(result.error.value, errStatus);
  }

  if (result.data === null || result.data === undefined) {
    throw new ApiError({
      status: result.status || 500,
      code: inferCodeFromStatus(result.status || 500),
      message: "Empty response",
    });
  }

  return result.data;
}

export interface ErrorDisplay {
  code: ErrorCode;
  title: string;
  description: string;
  fieldErrors: Readonly<Record<string, string>>;
}

export function getErrorDisplay(error: unknown, locale: Locale): ErrorDisplay {
  const apiError = parseApiError(error);
  const reason = apiError.reason;
  const templateParams = extractTemplateParams(apiError.details);

  const detailField = typeof apiError.details?.field === "string" ? apiError.details.field : null;
  const resolvedFieldErrors: Record<string, string> = {};
  let firstResolvedIssue: string | undefined;

  for (const issue of apiError.issues) {
    const isFieldReasonPair = detailField === issue.path && reason === issue.message;
    const fromCatalog = resolveReasonText(locale, issue.message, templateParams, [
      "cancel",
      "auth",
      "connector",
    ]);
    const text =
      fromCatalog ??
      (isFieldReasonPair ? translate(locale, "reason.connector.unknown") : issue.message);
    if (!(issue.path in resolvedFieldErrors)) {
      resolvedFieldErrors[issue.path] = text;
    }
    if (firstResolvedIssue === undefined) {
      firstResolvedIssue = text;
    }
  }

  switch (apiError.code) {
    case "forbidden": {
      const description =
        (reason ? resolveReasonText(locale, reason, templateParams) : null) ??
        translate(locale, "reason.auth.visibility");
      return {
        code: "forbidden",
        title: translate(locale, "kit.state.forbiddenTitle"),
        description,
        fieldErrors: resolvedFieldErrors,
      };
    }
    case "conflict": {
      const description =
        (reason ? resolveReasonText(locale, reason, templateParams) : null) ??
        translate(locale, "reason.auth.stale_revision");
      return {
        code: "conflict",
        title: description,
        description,
        fieldErrors: resolvedFieldErrors,
      };
    }
    case "validation": {
      const reasonText = reason
        ? (resolveReasonText(locale, reason, templateParams, ["cancel", "auth", "connector"]) ??
          translate(locale, "reason.connector.unknown"))
        : undefined;
      const title = firstResolvedIssue ?? reasonText ?? translate(locale, "status.notGranted");
      return {
        code: "validation",
        title,
        description: title,
        fieldErrors: resolvedFieldErrors,
      };
    }
    case "unauthenticated": {
      if (reason) {
        const description =
          resolveReasonText(locale, reason, templateParams) ??
          translate(locale, "auth.sessionExpiredBody");
        return {
          code: "unauthenticated",
          title: translate(locale, "auth.deniedTitle"),
          description,
          fieldErrors: resolvedFieldErrors,
        };
      }
      return {
        code: "unauthenticated",
        title: translate(locale, "auth.sessionExpiredTitle"),
        description: translate(locale, "auth.sessionExpiredBody"),
        fieldErrors: resolvedFieldErrors,
      };
    }
    case "not_found": {
      const description =
        (reason ? resolveReasonText(locale, reason, templateParams) : null) ??
        translate(locale, "state.notFoundBody");
      return {
        code: "not_found",
        title: translate(locale, "kit.state.notfoundTitle"),
        description,
        fieldErrors: resolvedFieldErrors,
      };
    }
    default: {
      const description =
        (reason
          ? resolveReasonText(locale, reason, templateParams, ["connector", "cancel", "auth"])
          : null) ?? translate(locale, "reason.connector.unknown");
      return {
        code: apiError.code,
        title: translate(locale, "status.notGranted"),
        description,
        fieldErrors: resolvedFieldErrors,
      };
    }
  }
}
