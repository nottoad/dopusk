import type { SshCertificateListResponse } from "@dopusk/contract";
import { formatDateTime } from "@dopusk/i18n";
import {
  EmptyState,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  Table,
  type TableColumn,
} from "@dopusk/ui";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { sshCertificatesQueryOptions } from "../../services/ssh";
import { ShowMoreButton } from "../lists/ShowMoreButton";
import { useInfiniteList } from "../lists/useInfiniteList";
import { BlockErrorState } from "../shell/StateScreens";

type Certificate = SshCertificateListResponse["items"][number];
const getSerial = (certificate: Certificate) => certificate.serial;

interface SshCertificatesPanelProps {
  personId: number;
  viewerId: number;
  isAdmin: boolean;
}

export function SshCertificatesPanel({ personId, viewerId, isAdmin }: SshCertificatesPanelProps) {
  const { t, locale } = useI18n();
  const { query, items, canLoadMore } = useInfiniteList({
    getOptions: (cursor) =>
      sshCertificatesQueryOptions(viewerId, {
        ...(isAdmin ? { person: personId } : {}),
        ...(cursor ? { cursor } : {}),
      }),
    getItemKey: getSerial,
  });
  const columns: TableColumn<Certificate>[] = [
    {
      key: "serial",
      header: t("ssh.serial"),
      render: (row) => <span className="mono">{row.serial}</span>,
    },
    {
      key: "system",
      header: t("ssh.system"),
      render: (row) => <span className="mono break-all">{row.system}</span>,
    },
    {
      key: "principals",
      header: t("ssh.principals"),
      render: (row) => <span className="mono break-all">{row.principals.join(", ")}</span>,
    },
    {
      key: "validAfter",
      header: t("ssh.validAfter"),
      render: (row) => formatDateTime(row.validAfter, locale),
    },
    {
      key: "validBefore",
      header: t("ssh.validBefore"),
      render: (row) => formatDateTime(row.validBefore, locale),
    },
    {
      key: "key",
      header: t("ssh.keyFingerprint"),
      render: (row) => <span className="mono break-all">{row.keyFingerprint}</span>,
    },
  ];

  return (
    <Panel>
      <PanelHeader title={t("ssh.history")} />
      <PanelBody>
        {query.isError && !query.isFetchNextPageError ? (
          <BlockErrorState
            title={t("ssh.historyError")}
            description={getErrorDisplay(query.error, locale).description}
            onRetry={() => void query.refetch()}
          />
        ) : (
          <div className="tbl-scroll">
            <Table
              columns={columns}
              rows={items}
              getRowKey={getSerial}
              loading={query.isPending}
              empty={<EmptyState variant="inline" title={t("ssh.historyEmpty")} />}
            />
          </div>
        )}
      </PanelBody>
      {canLoadMore ? (
        <PanelFooter
          actions={
            <ShowMoreButton
              hasMore={canLoadMore}
              isFetchingNextPage={query.isFetchingNextPage}
              isFetchNextPageError={query.isFetchNextPageError}
              onLoadMore={() => void query.fetchNextPage()}
            />
          }
        />
      ) : null}
    </Panel>
  );
}
