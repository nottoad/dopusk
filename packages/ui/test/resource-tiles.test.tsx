import { describe, expect, it } from "bun:test";
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ExternalLinkIcon, HomeIcon, PinIcon } from "../src/components/Icons";
import { ResourceTile, ResourceTiles } from "../src/components/ResourceTiles";

describe("ResourceTile", () => {
  it("renders a built-in glyph, visible name and host, link attributes, and optional metadata", () => {
    const html = renderToStaticMarkup(
      <ResourceTile
        name="Grafana"
        host="grafana.example.com"
        href="https://grafana.example.com"
        openLabel="Open “Grafana” in a new tab"
        glyph={7}
        expiringLabel="3 d"
        expiringTitle="Expires in 3 days"
        rolesLabel="2 roles"
        pinned
        pinLabel="Unpin “Grafana”"
        pinTitle="Unpin"
        onTogglePin={() => {}}
      />,
    );

    expect(html).toContain('href="https://grafana.example.com/"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('aria-label="Open “Grafana” in a new tab"');
    expect(html).toContain('<span class="sys"><svg');
    expect(html).not.toContain("<img");
    expect(html).toMatch(/<span class="lt-name" title="Grafana">Grafana<\/span>/);
    expect(html).toMatch(
      /<span class="lt-host mono mu" title="grafana\.example\.com">grafana\.example\.com<\/span>/,
    );
    expect(html).toMatch(/<span class="lt-warn"[^>]*>.*<span>3 d<\/span><\/span>/);
    expect(html).toMatch(/<div class="lt-meta">.*2 roles.*<\/div>/);
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('aria-label="Unpin “Grafana”"');
    expect(html).toContain('title="Unpin"');
    expect(html).toContain("lt-pin pinned");
    expect(html).toContain("lt-ext");
  });

  it("omits pin button and metadata when optional props are absent or pinLabel is blank", () => {
    const withoutPin = renderToStaticMarkup(
      <ResourceTile
        name="Airflow"
        host="airflow.example.com"
        href="http://localhost:8080/home"
        openLabel="Open “Airflow” in a new tab"
        glyph={4}
      />,
    );

    expect(withoutPin).toContain('href="http://localhost:8080/home"');
    expect(withoutPin).not.toContain("lt-meta");
    expect(withoutPin).not.toContain("lt-pin");
    expect(withoutPin).not.toContain("<button");

    const blankPinLabel = renderToStaticMarkup(
      <ResourceTile
        name="Airflow"
        host="airflow.example.com"
        href="https://airflow.example.com"
        openLabel="Open “Airflow” in a new tab"
        onTogglePin={() => {}}
        pinLabel="   "
      />,
    );

    expect(blankPinLabel).not.toContain("lt-pin");
    expect(blankPinLabel).not.toContain("<button");
  });

  it("strips unsafe, relative-authority, and credential-bearing URLs and canonicalizes accepted links", () => {
    const unsafe = [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "https:docs.example.com",
      "http:example.com/path",
      "https://user:pass@example.com/grafana",
      "ftp://files.example.com",
      "not-a-url",
    ];
    for (const href of unsafe) {
      const html = renderToStaticMarkup(
        <ResourceTile
          name="Unsafe"
          host="unsafe.example.com"
          href={href}
          openLabel="Open “Unsafe” in a new tab"
        />,
      );
      expect(html).not.toContain("href=");
      expect(html).not.toContain('target="_blank"');
    }

    for (const href of [
      "https://grafana.example.com",
      "http://localhost:8080/home",
      "https://grafana",
    ]) {
      const html = renderToStaticMarkup(
        <ResourceTile
          name="Safe"
          host="grafana.example.com"
          href={href}
          openLabel="Open “Safe” in a new tab"
        />,
      );
      const renderedHref = html.match(/href="([^"]+)"/)?.[1];
      expect(renderedHref).toBeDefined();
      if (renderedHref) {
        expect(new URL(renderedHref, "https://portal.example.com/__kit").href).toBe(
          new URL(renderedHref).href,
        );
      }
    }
  });
});

describe("ResourceTiles", () => {
  it("renders skeleton tiles when loading", () => {
    const html = renderToStaticMarkup(<ResourceTiles loading skeletonCount={4} />);

    expect(html).toContain('aria-busy="true"');
    expect(html.match(/lt-sk-mark/g)?.length).toBe(4);
  });

  it("renders empty fallback when children have no visible items, including empty fragments", () => {
    const emptyCases = [
      <ResourceTiles key="nulls" empty={<div data-empty="yes" />}>
        {null}
        {false}
      </ResourceTiles>,
      <ResourceTiles key="array" empty={<div data-empty="yes" />}>
        {[]}
      </ResourceTiles>,
      <ResourceTiles key="empty-fragment" empty={<div data-empty="yes" />}>
        {createElement(Fragment, null, null)}
      </ResourceTiles>,
      <ResourceTiles key="nested-fragment" empty={<div data-empty="yes" />}>
        {createElement(Fragment, null, createElement(Fragment, null, [false, undefined]))}
      </ResourceTiles>,
    ];

    for (const tree of emptyCases) {
      const html = renderToStaticMarkup(tree);
      expect(html).toContain('data-empty="yes"');
      expect(html).not.toContain("ltiles");
    }

    const fragmentWithTile = renderToStaticMarkup(
      <ResourceTiles empty={<div data-empty="yes" />}>
        {createElement(
          Fragment,
          null,
          <ResourceTile
            name="Grafana"
            host="grafana.example.com"
            href="https://grafana.example.com"
            openLabel="Open “Grafana” in a new tab"
          />,
        )}
      </ResourceTiles>,
    );
    expect(fragmentWithTile).toContain("ltiles");
    expect(fragmentWithTile).not.toContain('data-empty="yes"');
  });
});

describe("Launcher icons", () => {
  it("renders HomeIcon, ExternalLinkIcon, and both PinIcon states as decorative 16px SVGs", () => {
    const icons = [
      renderToStaticMarkup(<HomeIcon />),
      renderToStaticMarkup(<ExternalLinkIcon />),
      renderToStaticMarkup(<PinIcon />),
      renderToStaticMarkup(<PinIcon filled />),
    ];

    for (const markup of icons) {
      expect(markup).toContain('aria-hidden="true"');
      expect(markup).toContain('width="16"');
      expect(markup).toContain('height="16"');
      expect(markup).toContain('viewBox="0 0 16 16"');
    }
    expect(icons[2]).not.toContain('fill="currentColor"');
    expect(icons[3]).toContain('fill="currentColor"');
  });
});
