import type { VpnDevice } from "@dopusk/contract";
import { formatDate, formatDateTime } from "@dopusk/i18n";
import {
  Button,
  ConfirmDialog,
  EmptyState,
  Panel,
  PanelBody,
  PanelHeader,
  StatusBadge,
  Table,
  type TableColumn,
  Tag,
  useToast,
} from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { getErrorDisplay, parseApiError } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  personVpnDevicesQueryOptions,
  revokeVpnDeviceMutationOptions,
  vpnKeys,
} from "../../services/vpn";
import { BlockErrorState } from "../shell/StateScreens";
import { getVpnOriginLabelKey, getVpnProtocolLabelKey, shortVpnKey } from "../vpn/vpnDeviceLabels";

interface VpnDevicesPanelProps {
  personId: number;
  readOnly?: boolean;
}

const getDeviceId = (device: VpnDevice) => String(device.id);

export function VpnDevicesPanel({ personId, readOnly = false }: VpnDevicesPanelProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const query = useQuery(personVpnDevicesQueryOptions(personId));
  const revokeMutation = useMutation(revokeVpnDeviceMutationOptions());
  const [revokeTarget, setRevokeTarget] = useState<VpnDevice | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  const items = query.data?.items ?? [];

  async function handleConfirmRevoke() {
    if (!revokeTarget) return;
    const target = revokeTarget;
    setRevokeError(null);
    try {
      await revokeMutation.mutateAsync(target.id);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: vpnKeys.personDevices(personId) }),
        queryClient.invalidateQueries({ queryKey: vpnKeys.grantDevices(target.grantId) }),
      ]);
      setRevokeTarget(null);
      toast.showSuccess(t("vpn.revoke.toast", { device: target.name }));
    } catch (cause) {
      setRevokeError(getErrorDisplay(cause, locale).description);
      if (parseApiError(cause).code === "not_found") {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: vpnKeys.personDevices(personId) }),
          queryClient.invalidateQueries({ queryKey: vpnKeys.grantDevices(target.grantId) }),
        ]);
      }
    }
  }

  const columns: TableColumn<VpnDevice>[] = [
    {
      key: "device",
      header: t("vpn.devices.colDevice"),
      render: (row) => {
        const endpointLabel = `${row.systemCode} · ${row.endpoint}`;
        const details = [
          row.address,
          row.publicKey ? shortVpnKey(row.publicKey) : undefined,
          row.hasPsk ? t("vpn.devices.psk") : undefined,
        ].filter((part): part is string => Boolean(part));
        return (
          <div className="col gap-ui-4 min-w-0">
            <span className="b cut" title={row.name}>
              {row.name}
            </span>
            <span className="sm mu mono cut" title={endpointLabel}>
              {row.systemCode}
              {"\u00a0· "}
              {row.endpoint}
            </span>
            {details.length > 0 ? (
              <span className="sm mu mono break-all" title={row.publicKey ?? details.join(" · ")}>
                {details.join("\u00a0· ")}
              </span>
            ) : null}
            {row.hasPsk === false ? (
              <span>
                <Tag tone="warn">{t("vpn.devices.noPsk")}</Tag>
              </span>
            ) : null}
          </div>
        );
      },
    },
    {
      key: "protocol",
      header: t("vpn.devices.colProtocol"),
      render: (row) => (
        <div className="col gap-ui-4">
          <span>{t(getVpnProtocolLabelKey(row.protocol))}</span>
          {row.certNotAfter ? (
            <span className="sm mu">
              {t("vpn.devices.certUntil", {
                date: formatDate(row.certNotAfter, locale, "short"),
              })}
            </span>
          ) : null}
        </div>
      ),
    },
    {
      key: "origin",
      header: t("vpn.devices.colOrigin"),
      render: (row) =>
        row.origin === "imported" ? (
          <Tag>{t(getVpnOriginLabelKey(row.origin))}</Tag>
        ) : (
          <span>{t(getVpnOriginLabelKey(row.origin))}</span>
        ),
    },
    {
      key: "created",
      header: t("vpn.devices.colCreated"),
      render: (row) => (
        <div className="col gap-ui-4">
          <span className="mono">{formatDateTime(row.createdAt, locale)}</span>
          {row.lastSeenAt ? (
            <span className="sm mu">
              {t("vpn.devices.lastSeen", { date: formatDateTime(row.lastSeenAt, locale) })}
            </span>
          ) : null}
        </div>
      ),
    },
    {
      key: "status",
      header: t("vpn.devices.colStatus"),
      render: () => <StatusBadge label={t("status.active")} tone="default" shape="check" />,
    },
    ...(!readOnly
      ? [
          {
            key: "actions",
            header: t("people.colActions"),
            isActions: true,
            render: (row: VpnDevice) => (
              <Button
                variant="danger"
                size="sm"
                onClick={() => {
                  setRevokeError(null);
                  setRevokeTarget(row);
                }}
              >
                {t("common.revoke")}
              </Button>
            ),
          } satisfies TableColumn<VpnDevice>,
        ]
      : []),
  ];

  return (
    <Panel>
      <PanelHeader title={t("vpn.devices.title")} />
      <PanelBody>
        {query.isError ? (
          <BlockErrorState
            title={t("vpn.devices.error")}
            description={getErrorDisplay(query.error, locale).description}
            onRetry={() => void query.refetch()}
          />
        ) : (
          <div className="tbl-scroll">
            <Table
              columns={columns}
              rows={items}
              getRowKey={getDeviceId}
              loading={query.isPending}
              empty={<EmptyState variant="inline" title={t("vpn.devices.empty")} />}
            />
          </div>
        )}
      </PanelBody>
      <ConfirmDialog
        open={revokeTarget !== null}
        onOpenChange={(open) => {
          if (!open && !revokeMutation.isPending) {
            setRevokeTarget(null);
            setRevokeError(null);
          }
        }}
        title={t("vpn.revoke.title", { device: revokeTarget?.name ?? "" })}
        description={t("vpn.revoke.description")}
        confirmLabel={t("vpn.revoke.confirm")}
        cancelLabel={t("common.keep")}
        intent="destructive"
        busy={revokeMutation.isPending}
        busyLabel={t("vpn.revoke.busy")}
        error={revokeError ?? undefined}
        onConfirm={() => void handleConfirmRevoke()}
      />
    </Panel>
  );
}
