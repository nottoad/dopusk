import {
  type IssueVpnProfilePayload,
  positiveIdSchema,
  type TaskResponse,
  type VpnDevice,
} from "@dopusk/contract";
import { formatDate, formatDateTime } from "@dopusk/i18n";
import { getReasonText } from "@dopusk/i18n/client";
import { Button, FormDialog, StatusBadge, Tag, TextField, useToast } from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { ApiError, getErrorDisplay, parseApiError } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  createVpnDownloadKeys,
  openVpnDownload,
  supportsVpnDownload,
  type VpnDownloadKeys,
  type VpnProfileProtocol,
} from "../../lib/vpn/keys";
import { downloadVpnProfile, vpnProfileQrSource } from "../../lib/vpn/output";
import {
  orderVpnProfileMutationOptions,
  pickupVpnProfile,
  revokeVpnDeviceMutationOptions,
  vpnGrantDevicesQueryOptions,
  vpnKeys,
} from "../../services/vpn";
import { useJobPoll } from "../tasks/useJobPoll";
import { getVpnOriginLabelKey, getVpnProtocolLabelKey, shortVpnKey } from "../vpn/vpnDeviceLabels";

type Delivery = IssueVpnProfilePayload["delivery"];

interface ProfileOrder {
  controller: AbortController;
  keys?: VpnDownloadKeys;
}

interface VpnProfileDialogProps {
  grantId: number;
  personId: number;
  onClose: () => void;
}

export function VpnProfileDialog({ grantId, personId, onClose }: VpnProfileDialogProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const devices = useQuery(vpnGrantDevicesQueryOptions(grantId));
  const orderProfile = useMutation(orderVpnProfileMutationOptions());
  const revokeDevice = useMutation(revokeVpnDeviceMutationOptions());
  const order = useRef<ProfileOrder | null>(null);
  const [capable, setCapable] = useState(false);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const [nameError, setNameError] = useState(false);
  const [pending, setPending] = useState<Delivery | null>(null);
  const [profile, setProfile] = useState<{ content: string; protocol: VpnProfileProtocol } | null>(
    null,
  );
  const [qrSource, setQrSource] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<VpnDevice | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const protocol = devices.data?.endpoint?.protocol;
  const canDownload =
    capable && (protocol === "wireguard" || protocol === "amneziawg" || protocol === "openvpn");
  const deviceItems = devices.data?.items ?? [];

  const clearOrder = useCallback(() => {
    const current = order.current;
    order.current = null;
    if (current) {
      current.keys?.dispose();
      current.keys = undefined;
      current.controller.abort();
    }
  }, []);

  const close = useCallback(() => {
    clearOrder();
    onClose();
  }, [clearOrder, onClose]);

  useEffect(() => {
    let open = true;
    void supportsVpnDownload().then((supported) => {
      if (open) setCapable(supported);
    });

    window.addEventListener("pagehide", close);
    window.addEventListener("popstate", close);
    return () => {
      open = false;
      window.removeEventListener("pagehide", close);
      window.removeEventListener("popstate", close);
      clearOrder();
    };
  }, [clearOrder, close]);

  function finish() {
    clearOrder();
    poll.reset();
    setPending(null);
  }

  function fail(cause: unknown) {
    finish();
    setError(
      cause instanceof ApiError
        ? getErrorDisplay(cause, locale).description
        : t("myAccess.vpn.orderError"),
    );
  }

  async function invalidateVpnDevices(refetchType: "active" | "none" = "active") {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: vpnKeys.grantDevices(grantId), refetchType }),
      queryClient.invalidateQueries({ queryKey: vpnKeys.personDevices(personId), refetchType }),
    ]);
  }

  async function completeOrder(task: TaskResponse) {
    const current = order.current;
    if (!current) return;
    if (task.operation !== "issue_vpn_profile") {
      fail(undefined);
      return;
    }
    if (!current.keys) {
      void invalidateVpnDevices("none");
      close();
      toast.showSuccess(t("myAccess.vpn.emailSent"));
      return;
    }

    const { signal } = current.controller;
    try {
      const resultId = task.result?.deviceId;
      const deviceId = positiveIdSchema.parse(Number(resultId));
      if (String(deviceId) !== resultId) throw new Error("Invalid VPN device ID");
      const { sealed } = await pickupVpnProfile(deviceId, signal);
      signal.throwIfAborted();
      if (!current.keys) return;
      const opened = await openVpnDownload(
        sealed,
        current.keys,
        {
          grantId: String(grantId),
          deviceId: String(deviceId),
          taskId: String(task.id),
          personId: String(personId),
        },
        signal,
      );
      signal.throwIfAborted();
      setProfile({ content: opened, protocol: current.keys.protocol });
      setNaming(false);
      void invalidateVpnDevices("none");
      finish();
    } catch {
      if (signal.aborted) return;
      finish();
      setError(t("myAccess.vpn.pickupError"));
    }
  }

  const poll = useJobPoll({
    onSuccess: (task) => void completeOrder(task),
    onError: (task, cause) => {
      if (!order.current) return;
      fail(cause);
      if (task?.error) setError(getReasonText(locale, "connector", task.error));
    },
  });

  async function submit(delivery: Delivery, deviceName = "") {
    if (order.current) return;
    setError(null);
    const current: ProfileOrder = { controller: new AbortController() };
    order.current = current;
    const { signal } = current.controller;
    setPending(delivery);
    try {
      let body: IssueVpnProfilePayload = { delivery: "email" };
      if (delivery === "download") {
        if (!protocol) {
          finish();
          return;
        }
        const keys = await createVpnDownloadKeys(protocol);
        if (signal.aborted) keys.dispose();
        signal.throwIfAborted();
        current.keys = keys;
        const { devicePublicKey, recipientKey } = keys;
        body = { delivery, deviceName, devicePublicKey, recipientKey };
      }
      const { taskId } = await orderProfile.mutateAsync({ id: grantId, body, signal });
      if (!signal.aborted) poll.start(taskId);
    } catch (cause) {
      if (!signal.aborted) fail(cause);
    }
  }

  function submitDevice(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const deviceName = name.trim();
    if (!deviceName || deviceName.length > 64) {
      setNameError(true);
      event.currentTarget.querySelector("input")?.focus();
      return;
    }
    void submit("download", deviceName);
  }

  function showQr(profile: string) {
    try {
      setQrSource(vpnProfileQrSource(profile));
      setError(null);
    } catch {
      setError(t("myAccess.vpn.qrError"));
    }
  }

  async function confirmRevoke() {
    if (!revokeTarget) return;
    const target = revokeTarget;
    setRevokeError(null);
    try {
      await revokeDevice.mutateAsync(target.id);
      await invalidateVpnDevices("active");
      setRevokeTarget(null);
      toast.showSuccess(t("vpn.revoke.toast", { device: target.name }));
    } catch (cause) {
      setRevokeError(getErrorDisplay(cause, locale).description);
      if (parseApiError(cause).code === "not_found") {
        await invalidateVpnDevices("active");
      }
    }
  }

  return (
    <FormDialog
      open
      onOpenChange={(open) => {
        if (!open && !revokeDevice.isPending) close();
      }}
      title={
        revokeTarget
          ? t("vpn.revoke.title", { device: revokeTarget.name })
          : t("myAccess.vpn.title")
      }
    >
      {revokeTarget ? (
        <>
          <p className="dialog-desc">{t("vpn.revoke.description")}</p>
          {revokeError ? (
            <p className="hint err-tx" role="alert">
              {revokeError}
            </p>
          ) : null}
          <div className="dialog-actions">
            <Button
              variant="secondary"
              disabled={revokeDevice.isPending}
              onClick={() => {
                setRevokeTarget(null);
                setRevokeError(null);
              }}
            >
              {t("common.keep")}
            </Button>
            <Button
              variant="dangerFilled"
              busy={revokeDevice.isPending}
              busyLabel={t("vpn.revoke.busy")}
              onClick={() => void confirmRevoke()}
            >
              {t("vpn.revoke.confirm")}
            </Button>
          </div>
        </>
      ) : (
        <>
          {profile !== null ? (
            <div className="vpn-delivery">
              <p role="status">
                {profile.protocol === "openvpn"
                  ? t("myAccess.vpn.onceFile")
                  : t("myAccess.vpn.once")}
              </p>
              {profile.protocol !== "openvpn" && qrSource ? (
                <img className="dk vpn-delivery-qr" alt={t("myAccess.vpn.qrAlt")} src={qrSource} />
              ) : null}
              {error ? (
                <p className="hint err-tx" role="alert">
                  {error}
                </p>
              ) : null}
              <div className="vpn-delivery-actions">
                <Button
                  variant="primary"
                  onClick={() => downloadVpnProfile(profile.content, profile.protocol)}
                >
                  {profile.protocol === "openvpn"
                    ? t("myAccess.vpn.fileOvpn")
                    : t("myAccess.vpn.file")}
                </Button>
                {profile.protocol !== "openvpn" && !qrSource ? (
                  <Button variant="secondary" onClick={() => showQr(profile.content)}>
                    {t("myAccess.vpn.showQr")}
                  </Button>
                ) : null}
              </div>
            </div>
          ) : naming ? (
            <form className="vpn-delivery" onSubmit={submitDevice} noValidate>
              <TextField
                id="vpn-device-name"
                label={t("myAccess.vpn.deviceName")}
                value={name}
                maxLength={64}
                autoComplete="off"
                disabled={pending !== null}
                onChange={(event) => {
                  setName(event.target.value);
                  setNameError(false);
                }}
                error={nameError ? t("myAccess.vpn.deviceNameError") : undefined}
              />
              {error ? (
                <p className="hint err-tx" role="alert">
                  {error}
                </p>
              ) : null}
              <Button
                variant="primary"
                type="submit"
                busy={pending === "download"}
                busyLabel={t("myAccess.vpn.preparing")}
              >
                {t("myAccess.vpn.prepare")}
              </Button>
            </form>
          ) : (
            <div className="vpn-delivery">
              {devices.isPending ? (
                <p role="status">{t("myAccess.vpn.loading")}</p>
              ) : devices.isError ? (
                <p className="hint err-tx" role="alert">
                  {getErrorDisplay(devices.error, locale).description}
                </p>
              ) : null}
              {error ? (
                <p className="hint err-tx" role="alert">
                  {error}
                </p>
              ) : null}
              {canDownload ? (
                <Button
                  variant="primary"
                  className="vpn-delivery-choice"
                  disabled={pending !== null}
                  onClick={() => {
                    setError(null);
                    setNaming(true);
                  }}
                >
                  {protocol === "openvpn"
                    ? t("myAccess.vpn.downloadFile")
                    : t("myAccess.vpn.download")}
                </Button>
              ) : null}
              <Button
                variant="secondary"
                busy={pending === "email"}
                busyLabel={t("myAccess.vpn.sending")}
                onClick={() => void submit("email")}
              >
                {t("myAccess.vpn.email")}
              </Button>
              {devices.isSuccess ? (
                <section className="vpn-devices-section">
                  <h3 className="vpn-devices-heading">{t("vpn.devices.section")}</h3>
                  {deviceItems.length === 0 ? (
                    <p className="sm mu">{t("vpn.devices.empty")}</p>
                  ) : (
                    <ul className="vpn-device-list">
                      {deviceItems.map((device) => (
                        <li key={device.id} className="vpn-device-item">
                          <div className="vpn-device-info">
                            <div className="vpn-device-head">
                              <span className="b cut" title={device.name}>
                                {device.name}
                              </span>
                              <StatusBadge
                                label={t("status.active")}
                                tone="default"
                                shape="check"
                              />
                              {device.origin === "imported" ? (
                                <Tag>{t(getVpnOriginLabelKey(device.origin))}</Tag>
                              ) : null}
                            </div>
                            <div className="vpn-device-meta sm mu">
                              <span>{t(getVpnProtocolLabelKey(device.protocol))}</span>
                              {device.origin !== "imported" ? (
                                <span>{t(getVpnOriginLabelKey(device.origin))}</span>
                              ) : null}
                              {device.address ? (
                                <span className="mono">{device.address}</span>
                              ) : null}
                              {device.publicKey ? (
                                <span className="mono" title={device.publicKey}>
                                  {shortVpnKey(device.publicKey)}
                                </span>
                              ) : null}
                            </div>
                            <div className="vpn-device-meta sm mu">
                              <span>
                                {t("vpn.devices.created", {
                                  date: formatDateTime(device.createdAt, locale),
                                })}
                              </span>
                              {device.lastSeenAt ? (
                                <span>
                                  {t("vpn.devices.lastSeen", {
                                    date: formatDateTime(device.lastSeenAt, locale),
                                  })}
                                </span>
                              ) : null}
                              {device.certNotAfter ? (
                                <span>
                                  {t("vpn.devices.certUntil", {
                                    date: formatDate(device.certNotAfter, locale, "short"),
                                  })}
                                </span>
                              ) : null}
                            </div>
                          </div>
                          <Button
                            variant="danger"
                            size="sm"
                            disabled={pending !== null}
                            onClick={() => {
                              setRevokeError(null);
                              setRevokeTarget(device);
                            }}
                          >
                            {t("common.revoke")}
                          </Button>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              ) : null}
            </div>
          )}
          <div className="dialog-actions">
            <Button variant="tertiary" onClick={close}>
              {t("common.close")}
            </Button>
          </div>
        </>
      )}
    </FormDialog>
  );
}
