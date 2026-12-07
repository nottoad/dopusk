import { AppError } from "@dopusk/core";
import { getAppLogger } from "@dopusk/observability";

export function logMcpFailure(
  stage: "authentication" | "HTTP request" | "tool execution",
  error: unknown,
): void {
  let code = "internal";
  if (error instanceof AppError) {
    code = error.code;
  } else if (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string" &&
    /^[0-9A-Z]{5}$/.test(error.code)
  ) {
    code = error.code;
  }
  getAppLogger("mcp").error(`MCP ${stage} failed`, { code });
}
