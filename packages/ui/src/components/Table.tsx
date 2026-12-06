import { Fragment, type ReactNode } from "react";
import { GroupHeader, SkeletonRows } from "./Surface";

export interface TableColumn<T> {
  key: string;
  header: string;
  align?: "left" | "right";
  isActions?: boolean;
  render: (row: T) => ReactNode;
}

export interface TableGroup<T> {
  id: string;
  title: string;
  note?: string;
  rows: readonly T[];
}

export interface TableProps<T> {
  columns: readonly TableColumn<T>[];
  rows: readonly T[];
  groups?: readonly TableGroup<T>[];
  groupThreshold?: number;
  getRowKey: (row: T) => string;
  renderAnchor?: (row: T) => ReactNode;
  loading?: boolean;
  empty?: ReactNode;
}

export function Table<T>({
  columns,
  rows,
  groups,
  groupThreshold = 7,
  getRowKey,
  renderAnchor,
  loading = false,
  empty,
}: TableProps<T>) {
  if (loading) {
    return <SkeletonRows rows={4} />;
  }

  const totalRows = groups ? groups.reduce((acc, g) => acc + g.rows.length, 0) : rows.length;
  if (totalRows === 0 && empty) {
    return <>{empty}</>;
  }

  const showGroupHeaders = Boolean(groups && groups.length > 0 && totalRows >= groupThreshold);
  const effectiveColCount = columns.length + (renderAnchor ? 1 : 0);

  const renderDataRow = (row: T) => (
    <tr key={getRowKey(row)}>
      {renderAnchor ? <td className="tbl-anchor">{renderAnchor(row)}</td> : null}
      {columns.map((col, index) => {
        const cls = [col.align === "right" ? "num" : "", col.isActions ? "act" : ""]
          .filter(Boolean)
          .join(" ");
        return (
          <td
            key={col.key}
            className={cls || undefined}
            data-label={col.isActions || index === 0 ? undefined : col.header}
          >
            {col.isActions ? <span>{col.render(row)}</span> : col.render(row)}
          </td>
        );
      })}
    </tr>
  );

  return (
    <table className="tbl">
      <thead>
        <tr>
          {renderAnchor ? <th className="tbl-anchor" /> : null}
          {columns.map((col) => (
            <th
              key={col.key}
              className={col.isActions ? "act" : col.align === "right" ? "num" : undefined}
            >
              {col.header}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {showGroupHeaders && groups
          ? groups
              .filter((g) => g.rows.length > 0)
              .map((group, gIdx) => (
                <Fragment key={group.id}>
                  <tr className="grp-row">
                    <td colSpan={effectiveColCount}>
                      <GroupHeader
                        title={group.title}
                        count={group.rows.length}
                        note={group.note}
                        first={gIdx === 0}
                      />
                    </td>
                  </tr>
                  {group.rows.map(renderDataRow)}
                </Fragment>
              ))
          : (groups ? groups.flatMap((g) => g.rows) : rows).map(renderDataRow)}
      </tbody>
    </table>
  );
}
