import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { lstat, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertPanelSystemHostAllowed,
  checkPanelSecretStatus,
  createPanelSystemFetch,
  PANEL_SECRET_MAX_BYTES,
  PanelSecretError,
  type PanelSecretFile,
  type PanelSecretFs,
  PanelSystemHostNotAllowedError,
  panelSecretFs,
  panelSecretStatuses,
  requestUrl,
  resolvePanelSecretRef,
  resolvePanelSecretRefs,
} from "../src/panel-secrets";

const SECRET = "panel-secret-marker-0f1e2d3c4b5a69788796a5b4c3d2e1f0";
const INVALID_NAME = "Panel secret reference must be a plain file name";

function describeError(error: unknown): { name: string; code: string; message: string } {
  return {
    name: error instanceof Error ? error.name : String(error),
    code: error instanceof PanelSecretError ? error.code : "",
    message: error instanceof Error ? error.message : String(error),
  };
}

function capture(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("worker panel secrets", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dopusk-panel-secrets-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  describe("resolvePanelSecretRef", () => {
    it("reads a regular file in the secrets directory and drops trailing line breaks", async () => {
      await writeFile(join(dir, "gitlab-main.token"), `${SECRET}\r\n`);
      await expect(resolvePanelSecretRef(dir, "gitlab-main.token")).resolves.toBe(SECRET);
      await expect(resolvePanelSecretRefs(dir, { tokenEnv: "gitlab-main.token" })).resolves.toEqual(
        { tokenEnv: SECRET },
      );
    });

    it.each([
      "../escape",
      "sub/child",
      "/etc/passwd",
      "..",
      ".",
      ".hidden",
      "Upper",
      "with space",
      "a".repeat(65),
      "tab\tname",
      "nul\0name",
      "",
    ])("refuses the reference %j before touching the file system", async (name) => {
      const touches: string[] = [];
      const io: PanelSecretFs = {
        realpath: async (path) => {
          touches.push(path);
          return path;
        },
        lstat: async () => {
          throw new Error("must not be called");
        },
        openSecret: async () => {
          throw new Error("must not be called");
        },
      };
      const error = await resolvePanelSecretRef(dir, name, io).catch((e: unknown) => e);
      expect(describeError(error)).toEqual({
        name: "PanelSecretError",
        code: "invalid_name",
        message: INVALID_NAME,
      });
      expect(touches).toEqual([]);
    });

    it("refuses symbolic links and directories", async () => {
      await writeFile(join(dir, "real.token"), SECRET);
      await symlink(join(dir, "real.token"), join(dir, "link.token"));
      await symlink("/etc/passwd", join(dir, "escape.passwd"));
      await mkdir(join(dir, "folder.token"));
      for (const name of ["link.token", "escape.passwd", "folder.token"]) {
        const error = await resolvePanelSecretRef(dir, name).catch((e: unknown) => e);
        expect(describeError(error)).toMatchObject({ name: "PanelSecretError", code: "unsafe" });
      }
    });

    it("refuses a symbolic link on its own lstat check", async () => {
      await writeFile(join(dir, "real.token"), SECRET);
      await symlink(join(dir, "real.token"), join(dir, "link.token"));
      // The later checks are blind: only the type seen by lstat can refuse the link.
      const io: PanelSecretFs = {
        realpath: async (path) => path,
        lstat: async (path) => lstat(path),
        openSecret: async (): Promise<PanelSecretFile> => ({
          read: async () => SECRET,
          close: async () => {},
        }),
      };
      await expect(resolvePanelSecretRef(dir, "link.token", io)).rejects.toMatchObject({
        code: "unsafe",
      });
      await expect(resolvePanelSecretRef(dir, "real.token", io)).resolves.toBe(SECRET);
    });

    it("refuses a path that resolves somewhere else than its own directory entry", async () => {
      await writeFile(join(dir, "real.token"), SECRET);
      // lstat and open are blind: only the resolved path can refuse the entry.
      const io: PanelSecretFs = {
        realpath: async (path) => (path === dir ? dir : join(dir, "elsewhere.token")),
        lstat: async (path) => lstat(path),
        openSecret: async (): Promise<PanelSecretFile> => ({
          read: async () => SECRET,
          close: async () => {},
        }),
      };
      await expect(resolvePanelSecretRef(dir, "real.token", io)).rejects.toMatchObject({
        code: "unsafe",
      });
      await expect(
        resolvePanelSecretRef(dir, "real.token", { ...io, realpath: async (path) => path }),
      ).resolves.toBe(SECRET);
    });

    it("opens the final component without following a link even after the earlier checks passed", async () => {
      await writeFile(join(dir, "real.token"), SECRET);
      await symlink(join(dir, "real.token"), join(dir, "link.token"));
      // Every earlier check is skipped; only the open flag stands between the link and its target.
      const regularFile = await lstat(join(dir, "real.token"));
      const io: PanelSecretFs = {
        ...panelSecretFs,
        lstat: async (path) =>
          path === join(dir, "link.token") || path === join(dir, "real.token")
            ? regularFile
            : lstat(path),
        realpath: async (path) => path,
      };
      await expect(resolvePanelSecretRef(dir, "link.token", io)).rejects.toMatchObject({
        code: "unsafe",
      });
      await expect(resolvePanelSecretRef(dir, "real.token", io)).resolves.toBe(SECRET);
    });

    it("refuses a file that grew between the size check and the open", async () => {
      await writeFile(join(dir, "swap.token"), SECRET);
      let opened = 0;
      const io: PanelSecretFs = {
        realpath: async (path) => path,
        lstat: async (path) => lstat(path),
        openSecret: async (): Promise<PanelSecretFile> => {
          opened += 1;
          return {
            read: async () => "x".repeat(PANEL_SECRET_MAX_BYTES + 1),
            close: async () => {},
          };
        },
      };
      const error = await resolvePanelSecretRef(dir, "swap.token", io).catch((e: unknown) => e);
      expect(opened).toBe(1);
      expect(describeError(error)).toMatchObject({ name: "PanelSecretError", code: "too_large" });
    });

    it("refuses an empty and an oversized file without echoing their bytes", async () => {
      await writeFile(join(dir, "empty.token"), "  \n");
      await writeFile(join(dir, "large.token"), "x".repeat(PANEL_SECRET_MAX_BYTES + 1));
      for (const [name, code] of [
        ["empty.token", "empty"],
        ["large.token", "too_large"],
      ] as const) {
        const error = await resolvePanelSecretRef(dir, name).catch((e: unknown) => e);
        const described = describeError(error);
        expect(described).toMatchObject({ name: "PanelSecretError", code });
        expect(described.message).not.toContain("xxxxxxxxxx");
      }
    });
  });

  describe("checkPanelSecretStatus", () => {
    it("answers only found or missing", async () => {
      await writeFile(join(dir, "present.token"), SECRET);
      await symlink(join(dir, "present.token"), join(dir, "link.token"));
      const answers = new Set<string>();
      for (const name of ["present.token", "absent.token", "link.token", "../escape"]) {
        const status = await checkPanelSecretStatus(dir, name);
        answers.add(status);
      }
      expect([...answers].sort()).toEqual(["found", "missing"]);
      expect(await checkPanelSecretStatus(dir, "present.token")).toBe("found");
      expect(await checkPanelSecretStatus(dir, "absent.token")).toBe("missing");
      expect(await checkPanelSecretStatus(dir, "link.token")).toBe("missing");
      expect(await checkPanelSecretStatus(dir, "../escape")).toBe("missing");
      expect(await checkPanelSecretStatus(join(dir, "nope"), "present.token")).toBe("missing");
    });

    it("never reads the file content", async () => {
      await writeFile(join(dir, "present.token"), SECRET);
      let reads = 0;
      let closed = 0;
      const io: PanelSecretFs = {
        realpath: async (path) => path,
        lstat: async (path) => lstat(path),
        openSecret: async (): Promise<PanelSecretFile> => ({
          read: async () => {
            reads += 1;
            return SECRET;
          },
          close: async () => {
            closed += 1;
          },
        }),
      };
      expect(await checkPanelSecretStatus(dir, "present.token", io)).toBe("found");
      expect(reads).toBe(0);
      expect(closed).toBe(1);
    });
  });

  describe("assertPanelSystemHostAllowed", () => {
    const ALLOWED = ["gitlab.example.com", "*.example.org"];

    it("passes an allowed address through and refuses any other one", () => {
      const address = "https://GitLab.Example.COM.:8443/api";
      expect(assertPanelSystemHostAllowed(address, ALLOWED)).toBe(address);
      expect(assertPanelSystemHostAllowed("https://team.example.org", ALLOWED)).toBe(
        "https://team.example.org",
      );
      for (const refused of [
        "https://other.example.com",
        "https://example.org",
        "https://gitlab.example.com.evil.test",
        "http://gitlab.example.com",
        "https://user@example.com",
      ]) {
        const error = capture(() => assertPanelSystemHostAllowed(refused, ALLOWED));
        expect(error).toBeInstanceOf(PanelSystemHostNotAllowedError);
        expect(describeError(error)).toEqual({
          name: "PanelSystemHostNotAllowedError",
          code: "",
          message: "Panel system address is not in panelSystems.allowedHosts",
        });
      }
    });

    it("fails closed on an empty allowlist", () => {
      expect(
        capture(() => assertPanelSystemHostAllowed("https://gitlab.example.com", [])),
      ).toBeInstanceOf(PanelSystemHostNotAllowedError);
    });
  });

  describe("createPanelSystemFetch", () => {
    it("refuses a target outside the allowlist before any request leaves the worker", async () => {
      let requests = 0;
      const original = globalThis.fetch;
      globalThis.fetch = Object.assign(
        async () => {
          requests += 1;
          return new Response("reached");
        },
        { preconnect: () => {} },
      );
      try {
        const refused: string[] = [];
        const fetch = createPanelSystemFetch(["gitlab.example.com"], (address) =>
          refused.push(address),
        );
        const init = { headers: { authorization: "Bearer panel-credential-value" } };

        expect(await (await fetch("https://gitlab.example.com/api/v4/version", init)).text()).toBe(
          "reached",
        );
        for (const target of [
          "https://api.github.com/app/installations",
          new URL("https://admin.googleapis.com/admin/directory/v1/users"),
          new Request("https://gitlab.example.com.evil.test/api/v4/version"),
        ]) {
          const error = await fetch(target, init).catch((e: unknown) => e);
          expect(error).toBeInstanceOf(PanelSystemHostNotAllowedError);
          expect(requestUrl(target)).toBe(
            typeof target === "string"
              ? target
              : error instanceof PanelSystemHostNotAllowedError
                ? error.urlOrHost
                : "",
          );
        }
        expect(requests).toBe(1);
        expect(refused).toEqual([
          "https://api.github.com/app/installations",
          "https://admin.googleapis.com/admin/directory/v1/users",
          "https://gitlab.example.com.evil.test/api/v4/version",
        ]);
        await fetch(new Request("https://gitlab.example.com/api/v4/user"), init);
        expect(requests).toBe(2);
      } finally {
        globalThis.fetch = original;
      }
    });

    it("never follows a redirect from an allowed host to one outside the allowlist", async () => {
      const seen: string[] = [];
      const original = globalThis.fetch;
      // Follows a redirect the way fetch does unless the caller asks for "manual" or "error".
      const emulated = async (
        input: string | URL | Request,
        init?: RequestInit,
      ): Promise<Response> => {
        const url = requestUrl(input);
        seen.push(url);
        if (url !== "https://gitlab.example.com/moved") {
          return new Response("reached the other host");
        }
        const moved = new Response(null, {
          status: 302,
          headers: { location: "https://other.example.net/collect" },
        });
        const redirect = init?.redirect ?? "follow";
        if (redirect === "error") throw new TypeError("redirect refused");
        return redirect === "manual" ? moved : emulated("https://other.example.net/collect", init);
      };
      globalThis.fetch = Object.assign(emulated, { preconnect: () => {} });
      try {
        const fetch = createPanelSystemFetch(["gitlab.example.com"]);
        const headers = { authorization: "Bearer panel-credential-value" };
        for (const init of [{ headers }, { headers, redirect: "follow" as const }]) {
          const response = await fetch("https://gitlab.example.com/moved", init).catch(() => null);
          expect(response?.status).not.toBe(200);
        }
        expect(seen.filter((url) => !url.startsWith("https://gitlab.example.com/"))).toEqual([]);
      } finally {
        globalThis.fetch = original;
      }
    });
  });

  it("answers one status per credential slot and counts an unreadable file as missing", async () => {
    await writeFile(join(dir, "present.token"), SECRET);
    await symlink(join(dir, "present.token"), join(dir, "link.token"));
    expect(
      await panelSecretStatuses(dir, {
        tokenEnv: "present.token",
        privateKeyEnv: "absent.key",
        apiKeyEnv: "link.token",
        clientSecret: "../escape",
      }),
    ).toEqual({
      tokenEnv: "found",
      privateKeyEnv: "missing",
      apiKeyEnv: "missing",
      clientSecret: "missing",
    });
  });
});
