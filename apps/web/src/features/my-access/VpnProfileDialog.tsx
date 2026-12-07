import { type IssueVpnProfilePayload, positiveIdSchema, type TaskResponse } from "@dopusk/contract";
import { getReasonText } from "@dopusk/i18n";
import { Button, FormDialog, TextField, useToast } from "@dopusk/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { ApiError, getErrorDisplay } from "../../lib/errors";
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
  vpnGrantDevicesQueryOptions,
} from "../../services/vpn";
import { useJobPoll } from "../tasks/useJobPoll";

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
  const devices = useQuery(vpnGrantDevicesQueryOptions(grantId));
  const orderProfile = useMutation(orderVpnProfileMutationOptions());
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
  const protocol = devices.data?.endpoint?.protocol;
  const canDownload =
    capable && (protocol === "wireguard" || protocol === "amneziawg" || protocol === "openvpn");

  const clearOrder = useCallback(() => {
    const current = order.current;
    order.current = null;
    if (current) {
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

  async function completeOrder(task: TaskResponse) {
    const current = order.current;
    if (!current) return;
    if (task.operation !== "issue_vpn_profile") {
      fail(undefined);
      return;
    }
    if (!current.keys) {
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

  return (
    <FormDialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
      title={t("myAccess.vpn.title")}
    >
      {profile !== null ? (
        <div className="vpn-delivery">
          <p role="status">
            {profile.protocol === "openvpn" ? t("myAccess.vpn.onceFile") : t("myAccess.vpn.once")}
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
              {profile.protocol === "openvpn" ? t("myAccess.vpn.fileOvpn") : t("myAccess.vpn.file")}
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
              {protocol === "openvpn" ? t("myAccess.vpn.downloadFile") : t("myAccess.vpn.download")}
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
        </div>
      )}
      <div className="dialog-actions">
        <Button variant="tertiary" onClick={close}>
          {t("common.close")}
        </Button>
      </div>
    </FormDialog>
  );
}
