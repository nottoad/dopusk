import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SUPPORTED_LOCALES, translate } from "@dopusk/i18n";
import {
  ConfirmDialog,
  EmptyState,
  Panel,
  PanelBody,
  StateArt,
  Summary,
  SystemMark,
  Table,
  ThemeProvider,
} from "@dopusk/ui";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runTokenLint } from "../scripts/lint-tokens";
import { I18nProvider, useI18n } from "../src/lib/i18n";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dopusk-web-lint-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  cleanup();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("@dopusk/web kit and lint", () => {
  it("renders favicon when iconAt is set and falls back to mark when absent or on error", () => {
    const { container, rerender } = render(
      <ThemeProvider>
        <SystemMark name="Grafana" code="grafana" mark={0} iconAt={null} size={32} />
      </ThemeProvider>,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("svg")).not.toBeNull();

    rerender(
      <ThemeProvider>
        <SystemMark
          name="Grafana"
          code="grafana"
          mark={0}
          iconAt="2026-11-27T12:00:00Z"
          iconUrl="/broken.png"
          size={32}
        />
      </ThemeProvider>,
    );
    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    if (img) {
      fireEvent.error(img);
    }
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("svg")).not.toBeNull();
  });

  it("renders direction B state art at 96 or 48 with aria-hidden", () => {
    const { container } = render(
      <ThemeProvider>
        <StateArt name="empty" size="l" />
        <StateArt name="notfound" size="s" />
      </ThemeProvider>,
    );
    const svgs = container.querySelectorAll("svg");
    expect(svgs.length).toBe(2);
    expect(svgs[0]?.getAttribute("width")).toBe("128");
    expect(svgs[0]?.getAttribute("height")).toBe("96");
    expect(svgs[0]?.getAttribute("aria-hidden")).toBe("true");
    expect(svgs[1]?.getAttribute("width")).toBe("64");
    expect(svgs[1]?.getAttribute("height")).toBe("48");
    expect(svgs[1]?.getAttribute("aria-hidden")).toBe("true");
  });

  it("renders group subheadings only when row count reaches threshold (7)", () => {
    const makeRows = (prefix: string, n: number) =>
      Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}`, name: `Access ${prefix}${i}` }));

    const columns = [{ key: "name", header: "Access", render: (r: { name: string }) => r.name }];
    const { container, rerender } = render(
      <ThemeProvider>
        <Table
          columns={columns}
          rows={makeRows("all", 6)}
          groups={[
            { id: "a", title: "Group A", rows: makeRows("a", 3) },
            { id: "b", title: "Group B", rows: makeRows("b", 3) },
          ]}
          getRowKey={(r) => r.id}
        />
      </ThemeProvider>,
    );
    expect(container.querySelectorAll(".grp").length).toBe(0);

    rerender(
      <ThemeProvider>
        <Table
          columns={columns}
          rows={makeRows("all", 7)}
          groups={[
            { id: "a", title: "Group A", rows: makeRows("a", 3) },
            { id: "b", title: "Group B", rows: makeRows("b", 4) },
          ]}
          getRowKey={(r) => r.id}
        />
      </ThemeProvider>,
    );
    expect(container.querySelectorAll(".grp").length).toBe(2);
  });

  it("opens ConfirmDialog and invokes confirm handler", () => {
    const onConfirm = vi.fn();
    render(
      <ThemeProvider>
        <ConfirmDialog
          open
          onOpenChange={() => {}}
          title="Revoke 3 access items?"
          description="Access will be removed now."
          confirmLabel="Revoke 3 access items"
          cancelLabel="Keep"
          intent="destructive"
          onConfirm={onConfirm}
        />
      </ThemeProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Revoke 3 access items" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("switches to every supported language through I18nProvider", () => {
    function Probe() {
      const { t, setLocale } = useI18n();
      return (
        <div>
          <span data-testid="msg">{t("common.dataAsOf", { time: "12:00" })}</span>
          {SUPPORTED_LOCALES.map((locale) => (
            <button key={locale} type="button" onClick={() => setLocale(locale)}>
              {locale}
            </button>
          ))}
        </div>
      );
    }

    render(
      <I18nProvider initialLocale="en">
        <Probe />
      </I18nProvider>,
    );
    const message = () => screen.getByTestId("msg").textContent;
    expect(message()).toBe("Data as of 12:00");
    const messages = new Set<string | null>([message()]);
    for (const locale of SUPPORTED_LOCALES) {
      fireEvent.click(screen.getByRole("button", { name: locale }));
      expect(message()).toBe(translate(locale, "common.dataAsOf", { time: "12:00" }));
      messages.add(message());
    }
    expect(messages.size).toBe(SUPPORTED_LOCALES.length);
  });

  it("renders EmptyState art classes without inline display override and without nested panel-b", () => {
    interface Row {
      id: string;
      name: string;
    }
    const columns = [{ key: "name", header: "Name", render: (r: Row) => r.name }];
    const { container, rerender } = render(
      <ThemeProvider>
        <Panel>
          <PanelBody>
            <Table
              columns={columns}
              rows={[] as Row[]}
              getRowKey={(r) => r.id}
              empty={<EmptyState art="empty" title="No items" description="Add one." />}
            />
          </PanelBody>
        </Panel>
      </ThemeProvider>,
    );
    const large = container.querySelector("svg.art-l");
    const small = container.querySelector("svg.art-s");
    expect(large).not.toBeNull();
    expect(small).not.toBeNull();
    expect((large as SVGElement | null)?.style.display).toBe("");
    expect((small as SVGElement | null)?.style.display).toBe("");
    expect(container.querySelectorAll(".panel-b").length).toBe(1);
    expect(container.querySelector(".panel-b .panel-b")).toBeNull();

    rerender(
      <ThemeProvider>
        <Panel>
          <PanelBody>
            <Table columns={columns} rows={[] as Row[]} getRowKey={(r) => r.id} loading />
          </PanelBody>
        </Panel>
      </ThemeProvider>,
    );
    expect(container.querySelectorAll(".panel-b").length).toBe(1);
    expect(container.querySelector(".panel-b .panel-b")).toBeNull();
    expect(container.querySelector(".sk-rows")).not.toBeNull();
  });

  it("renders Summary segment labels with their figure only once", () => {
    const { container } = render(
      <ThemeProvider>
        <Summary
          state="ready"
          label="Active"
          figure={9}
          unit="active"
          segments={[
            { tone: "ink", value: 6, label: "with no expiry" },
            { tone: "warn", value: 3, label: "with expiry" },
          ]}
        />
      </ThemeProvider>,
    );
    const legendItems = [...container.querySelectorAll(".sleg > span")].map((el) =>
      el.textContent?.trim(),
    );
    expect(legendItems).toEqual(["6 with no expiry", "3 with expiry"]);
  });

  it("passes token lint on repo and catches raw sizes, colors and arbitrary Tailwind on temp files", () => {
    expect(runTokenLint()).toEqual([]);

    const badRoot = makeTempDir();
    const badWebDir = join(badRoot, "apps", "web", "src");
    const badUiDir = join(badRoot, "packages", "ui", "src");
    mkdirSync(badWebDir, { recursive: true });
    mkdirSync(badUiDir, { recursive: true });

    const badCases: Array<{ name: string; file: string; code: string }> = [
      {
        name: "arbitrary grid-cols-[1fr_200px]",
        file: join(badWebDir, "Grid.tsx"),
        code: 'export const Grid = () => <div className="grid-cols-[1fr_200px]" />;',
      },
      {
        name: "arbitrary rounded-t-[10px]",
        file: join(badWebDir, "Rounded.tsx"),
        code: 'export const Rounded = () => <div className="rounded-t-[10px]" />;',
      },
      {
        name: "arbitrary border-t-[3px]",
        file: join(badWebDir, "Border.tsx"),
        code: 'export const Border = () => <div className="border-t-[3px]" />;',
      },
      {
        name: "arbitrary basis-[140px]",
        file: join(badWebDir, "Basis.tsx"),
        code: 'export const Basis = () => <div className="basis-[140px]" />;',
      },
      {
        name: "arbitrary bg-[#ff0000] p-[14px] and palette text-red-500",
        file: join(badWebDir, "Palette.tsx"),
        code: 'export const Palette = () => <div className="bg-[#ff0000] p-[14px] text-red-500" />;',
      },
      {
        name: "raw Tailwind bg-white and text-black",
        file: join(badWebDir, "WhiteBlack.tsx"),
        code: 'export const WhiteBlack = () => <div className="bg-white text-black" />;',
      },
      {
        name: "inline style string px",
        file: join(badWebDir, "InlineStr.tsx"),
        code: 'export const InlineStr = () => <div style={{ padding: "14px", fontSize: "17px" }} />;',
      },
      {
        name: "inline style off-scale and raw numeric sizes",
        file: join(badWebDir, "InlineNum.tsx"),
        code: "export const InlineNum = () => <div style={{ gap: 14, width: 123 }} />;",
      },
      {
        name: "inline style on-scale size and proportional width",
        file: join(badWebDir, "InlineScale.tsx"),
        code: 'export const InlineScale = () => <div style={{ gap: 16, width: "100%" }} />;',
      },
      {
        name: "inline style raw color",
        file: join(badWebDir, "InlineColor.tsx"),
        code: 'export const InlineColor = () => <div style={{ color: "#123456" }} />;',
      },
      {
        name: "CSS raw px outside tokens.css",
        file: join(badUiDir, "extra.css"),
        code: ".foo { padding: 14px; }\n",
      },
      {
        name: "component CSS fractional px",
        file: join(badUiDir, "styles", "components", "RawSize.css"),
        code: ".foo { padding: .5px; }",
      },
      {
        name: "component CSS literal hex",
        file: join(badUiDir, "styles", "components", "RawColor.css"),
        code: "* { color: #123456; }",
      },
    ];

    for (const c of badCases) {
      mkdirSync(dirname(c.file), { recursive: true });
      writeFileSync(c.file, `${c.code}\n`, "utf8");
    }

    const badErrors = runTokenLint(badRoot);
    for (const c of badCases) {
      const base = c.file.split("/").pop() ?? "";
      expect(
        badErrors.some((e) => e.includes(base)),
        `expected lint error for ${c.name}`,
      ).toBe(true);
    }

    const goodRoot = makeTempDir();
    const goodWebDir = join(goodRoot, "apps", "web", "src");
    const goodUiDir = join(goodRoot, "packages", "ui", "src", "styles");
    mkdirSync(goodWebDir, { recursive: true });
    mkdirSync(goodUiDir, { recursive: true });
    writeFileSync(
      join(goodWebDir, "Good.tsx"),
      [
        "export function Good() {",
        '  return <div className="bg-card text-ink border-line p-4 rounded-md" />;',
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(goodUiDir, "fonts.css"),
      '@font-face { font-family: "IBM Plex Sans"; font-weight: 400; }\n',
      "utf8",
    );
    mkdirSync(join(goodUiDir, "components"), { recursive: true });
    writeFileSync(
      join(goodUiDir, "components", "panel.css"),
      ".foo { padding: var(--spacing); }\n",
      "utf8",
    );
    expect(runTokenLint(goodRoot)).toEqual([]);
  });
});
