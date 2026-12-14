import { describe, expect, it } from "bun:test";
import { Select as BaseSelect } from "@base-ui/react/select";
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  FilterSelect,
  type FilterSelectGroup,
  type FilterSelectOption,
  FiltersButton,
  FiltersDrawer,
  GroupIcon,
} from "../src/index";

function findPositionerElement(node: ReactNode): ReactElement | null {
  if (!isValidElement<{ className?: string; children?: ReactNode }>(node)) {
    return null;
  }
  if (
    typeof node.props.className === "string" &&
    node.props.className.includes("select-positioner")
  ) {
    return node;
  }
  for (const child of Children.toArray(node.props.children)) {
    const found = findPositionerElement(child);
    if (found) return found;
  }
  return null;
}

// Reads the raw element tree: Children.toArray would rewrite the keys under test.
function sectionKeys(node: ReactNode): (string | null)[] {
  if (Array.isArray(node)) return node.flatMap(sectionKeys);
  if (!isValidElement<{ className?: string; children?: ReactNode }>(node)) return [];
  if (node.props.className === "fsel-g") return [node.key];
  return sectionKeys(node.props.children);
}

describe("FilterSelect", () => {
  it("renders muted label inside the trigger and marks non-default state with .on", () => {
    const options: FilterSelectOption[] = [
      { value: "all", label: "All" },
      { value: "no-owners", label: "No owners" },
    ];

    const idleHtml = renderToStaticMarkup(
      <FilterSelect
        label="Status"
        options={options}
        value="all"
        onValueChange={() => {}}
        className="tb-wide"
      />,
    );
    expect(idleHtml).toContain('class="fld c fsel tb-wide"');
    expect(idleHtml).not.toContain("fsel on");
    expect(idleHtml).toContain('title="Status: All"');
    expect(idleHtml).toContain('aria-label="Status"');
    expect(idleHtml).toContain('<span class="fsel-l">Status</span>');
    expect(idleHtml).toContain('<span class="fsel-v">All</span>');

    const activeHtml = renderToStaticMarkup(
      <FilterSelect
        label="Status"
        options={options}
        value="no-owners"
        onValueChange={() => {}}
        active
        className="tb-wide"
      />,
    );
    expect(activeHtml).toContain('class="fld c fsel on tb-wide"');
    expect(activeHtml).toContain('title="Status: No owners"');
    expect(activeHtml).toContain('<span class="fsel-v">No owners</span>');
  });

  it("supports custom renderValue, option title, icon trigger, and legacy calls without label", () => {
    const groups: FilterSelectGroup[] = [
      {
        label: "Sign-in and applications",
        options: [
          { value: "keycloak", label: "Keycloak", caption: "all applications" },
          {
            value: "keycloak:grafana",
            label: "Grafana",
            indented: true,
            title: "System: Keycloak › Grafana",
          },
        ],
      },
    ];

    const customHtml = renderToStaticMarkup(
      <FilterSelect
        label="System"
        options={[{ value: "all", label: "All systems" }]}
        groups={groups}
        value="all"
        onValueChange={() => {}}
        renderValue={(opt, val) => (val === "all" ? "All" : (opt?.label ?? val))}
        title="System: All"
      />,
    );
    expect(customHtml).toContain('<span class="fsel-v">All</span>');
    expect(customHtml).toContain('title="System: All"');

    const nestedHtml = renderToStaticMarkup(
      <FilterSelect
        label="System"
        options={[{ value: "all", label: "All systems" }]}
        groups={groups}
        value="keycloak:grafana"
        onValueChange={() => {}}
        active
      />,
    );
    expect(nestedHtml).toContain('class="fld c fsel on"');
    expect(nestedHtml).toContain('title="System: Keycloak › Grafana"');
    expect(nestedHtml).toContain('<span class="fsel-v">Grafana</span>');

    const iconHtml = renderToStaticMarkup(
      <FilterSelect
        ariaLabel="Group by"
        icon={<GroupIcon />}
        options={[
          { value: "app", label: "Application" },
          { value: "system", label: "System" },
        ]}
        value="app"
        onValueChange={() => {}}
      />,
    );
    expect(iconHtml).toContain('aria-label="Group by"');
    expect(iconHtml).toContain('title="Group by: Application"');
    expect(iconHtml).toContain('<span class="fsel-l fsel-icon"><svg');

    const legacyHtml = renderToStaticMarkup(
      <FilterSelect
        id="legacy-filter"
        ariaLabel="Archive"
        options={[
          { value: "active", label: "Active requests" },
          { value: "archived", label: "Archived requests" },
        ]}
        value="active"
        onValueChange={() => {}}
      />,
    );
    expect(legacyHtml).toContain('id="legacy-filter"');
    expect(legacyHtml).toContain('aria-label="Archive"');
    expect(legacyHtml).toContain('title="Active requests"');
    expect(legacyHtml).not.toContain("fsel-l");
    expect(legacyHtml).not.toContain("fsel on");
  });

  it("renders Base UI Select.Group sections, group labels, captions, indented rows, and omits empty groups", () => {
    const groups: FilterSelectGroup[] = [
      {
        label: "Sign-in and applications",
        options: [
          { value: "keycloak", label: "Keycloak", caption: "all applications" },
          { value: "keycloak:grafana", label: "Grafana", indented: true },
        ],
      },
      {
        label: "Empty section",
        options: [],
      },
      {
        label: "Databases",
        options: [{ value: "analytics-db", label: "analytics-db", caption: "PostgreSQL" }],
      },
    ];

    const element = FilterSelect({
      label: "System",
      options: [{ value: "all", label: "All systems" }],
      groups,
      value: "keycloak:grafana",
      onValueChange: () => {},
      active: true,
    });
    const positioner = findPositionerElement(element);
    expect(positioner).not.toBeNull();

    const popupHtml = renderToStaticMarkup(
      <BaseSelect.Root value="keycloak:grafana">{positioner}</BaseSelect.Root>,
    );

    expect(popupHtml).toContain("select-popup fsel-pop");
    expect(popupHtml).toContain('role="group"');
    expect(popupHtml).toContain('class="fsel-gl">Sign-in and applications</div>');
    expect(popupHtml).toContain('class="fsel-gl">Databases</div>');
    expect(popupHtml).not.toContain("Empty section");
    expect(popupHtml).toContain('<span class="fsel-c">all applications</span>');
    expect(popupHtml).toContain('<span class="fsel-c">PostgreSQL</span>');
    expect(popupHtml).toContain('aria-selected="true"');
    expect(popupHtml).toContain("select-item fsel-sub");
    expect(popupHtml).toContain("All systems");
  });

  it("renders unlabelled groups without a GroupLabel header", () => {
    const element = FilterSelect({
      label: "System",
      groups: [
        {
          options: [
            { value: "gitlab", label: "GitLab" },
            { value: "github", label: "GitHub" },
          ],
        },
      ],
      value: "gitlab",
      onValueChange: () => {},
    });
    const positioner = findPositionerElement(element);
    expect(positioner).not.toBeNull();

    const popupHtml = renderToStaticMarkup(
      <BaseSelect.Root value="gitlab">{positioner}</BaseSelect.Root>,
    );
    expect(popupHtml).toContain('class="fsel-g"');
    expect(popupHtml).not.toContain("fsel-gl");
    expect(popupHtml).not.toContain('role="group"');
  });

  it("gives every section its own key when labels are empty", () => {
    const element = FilterSelect({
      label: "System",
      groups: [
        { label: "", options: [{ value: "gitlab", label: "GitLab" }] },
        { label: "", options: [{ value: "github", label: "GitHub" }] },
      ],
      value: "gitlab",
      onValueChange: () => {},
    });
    const keys = sectionKeys(findPositionerElement(element));
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
  });
});

describe("GroupIcon and FiltersButton", () => {
  it("renders GroupIcon as a decorative 16px SVG", () => {
    const html = renderToStaticMarkup(<GroupIcon />);
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('width="16"');
    expect(html).toContain('height="16"');
    expect(html).toContain('viewBox="0 0 16 16"');
  });

  it("renders FiltersButton with tier classes and plain-text active count", () => {
    const idle = renderToStaticMarkup(<FiltersButton label="Filters" onClick={() => {}} />);
    expect(idle).toContain("tb-filters at-compact at-mobile");
    expect(idle).toContain("<span>Filters</span>");
    expect(idle).toContain('title="Filters"');
    expect(idle).not.toContain("mono");

    const active = renderToStaticMarkup(
      <FiltersButton
        label="Filters"
        activeCount={2}
        tiers={["wide", "compact", "mobile"]}
        onClick={() => {}}
      />,
    );
    expect(active).toContain("tb-filters at-wide at-compact at-mobile");
    expect(active).toContain('Filters · <span class="mono">2</span>');
    expect(active).toContain('title="Filters · 2"');
  });

  it("wires FiltersDrawer body and footer actions into SlideDrawer", () => {
    const enabled = FiltersDrawer({
      open: true,
      onOpenChange: () => {},
      title: "Filters",
      closeLabel: "Close",
      applyLabel: "Show 4",
      resetLabel: "Reset filters",
      onReset: () => {},
      canReset: true,
      children: <span>Field</span>,
    });
    expect(isValidElement(enabled)).toBe(true);
    if (isValidElement<{ title: ReactNode; footer: ReactNode; children: ReactNode }>(enabled)) {
      expect(enabled.props.title).toBe("Filters");
      const bodyHtml = renderToStaticMarkup(enabled.props.children);
      expect(bodyHtml).toContain('class="filters-drawer-body"');
      expect(bodyHtml).toContain("Field");
      const footerHtml = renderToStaticMarkup(enabled.props.footer);
      expect(footerHtml).toContain('class="btn p l"');
      expect(footerHtml).toContain("Show 4");
      expect(footerHtml).toContain('class="btn t m"');
      expect(footerHtml).toContain("Reset filters");
      expect(footerHtml).not.toContain("disabled");
    }

    const disabled = FiltersDrawer({
      open: true,
      onOpenChange: () => {},
      title: "Filters",
      closeLabel: "Close",
      applyLabel: "Show 8",
      resetLabel: "Reset filters",
      onReset: () => {},
      canReset: false,
      children: <span>Field</span>,
    });
    if (isValidElement<{ footer: ReactNode }>(disabled)) {
      const footerHtml = renderToStaticMarkup(disabled.props.footer);
      expect(footerHtml).toContain("disabled");
    }
  });
});
