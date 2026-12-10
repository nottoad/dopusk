import { describe, expect, it } from "bun:test";
import {
  type Actor,
  AppError,
  isUserBanned,
  pickLocaleFromAcceptLanguage,
  requireAdmin,
  requireAuth,
} from "../src/index";

describe("core auth helpers", () => {
  it("picks supported locale from Accept-Language by weight and falls back to app language", () => {
    expect(pickLocaleFromAcceptLanguage("en-US,en;q=0.9,ru;q=0.8", "ru")).toBe("en");
    expect(pickLocaleFromAcceptLanguage("fr-FR,fr;q=0.9,ru;q=0.8,en;q=0.7", "en")).toBe("ru");
    expect(pickLocaleFromAcceptLanguage("en;q=0,ru;q=0.5", "en")).toBe("ru");
    expect(pickLocaleFromAcceptLanguage("de-DE,fr;q=0.9", "ru")).toBe("ru");
    expect(pickLocaleFromAcceptLanguage("de-DE,fr;q=0.9", "en")).toBe("en");
    expect(pickLocaleFromAcceptLanguage(null, "ru")).toBe("ru");
    expect(pickLocaleFromAcceptLanguage("en;q=0.8,ru;q=0.8", "ru")).toBe("en");
    expect(pickLocaleFromAcceptLanguage("zh-CN,zh;q=0.9,en;q=0.8", "en")).toBe("zh");
    expect(pickLocaleFromAcceptLanguage("ja-JP,ja;q=0.9,zh;q=0.8", "ru")).toBe("ja");
    expect(pickLocaleFromAcceptLanguage("fr-FR,de;q=0.9", "ja")).toBe("ja");
    expect(pickLocaleFromAcceptLanguage("zh;q=0,en;q=0.5", "zh")).toBe("en");
  });

  it("evaluates ban status with optional expiry", () => {
    const now = new Date("2026-06-01T12:00:00.000Z");
    expect(isUserBanned(false, null, now)).toBe(false);
    expect(isUserBanned(true, null, now)).toBe(true);
    expect(isUserBanned(true, new Date("2026-06-01T13:00:00.000Z"), now)).toBe(true);
    expect(isUserBanned(true, new Date("2026-06-01T11:00:00.000Z"), now)).toBe(false);
  });

  it("enforces requireAuth and requireAdmin guards", () => {
    expect(() => requireAuth(null)).toThrow(AppError);
    try {
      requireAuth(null);
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).code).toBe("unauthenticated");
    }

    const userActor: Actor = {
      kind: "user",
      userId: "u1",
      personId: 1,
      login: "alice",
      role: "user",
      locale: "ru",
    };
    expect(requireAuth(userActor)).toEqual(userActor);
    try {
      requireAdmin(userActor);
      throw new Error("Expected requireAdmin to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).code).toBe("forbidden");
    }

    const adminActor: Actor = { ...userActor, role: "admin" };
    expect(requireAdmin(adminActor)).toEqual(adminActor);
  });
});
