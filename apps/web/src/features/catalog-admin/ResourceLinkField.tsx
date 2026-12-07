import {
  type AdminEntitlementDetail,
  type LinkMode,
  linkModeSchema,
  parseResourceLink,
} from "@dopusk/contract";
import { Button, PillGroup, TextField } from "@dopusk/ui";
import { z } from "zod";
import { useI18n } from "../../lib/i18n";

export const resourceLinkDraftSchema = z.object({
  linkMode: linkModeSchema,
  link: z.string(),
});
export type ResourceLinkDraft = z.infer<typeof resourceLinkDraftSchema>;

export function resourceLinkDraftError({ linkMode, link }: ResourceLinkDraft) {
  if (linkMode !== "manual") return undefined;
  if (!link) return "reason.auth.link_required";
  return parseResourceLink(link) ? undefined : "reason.auth.invalid_link";
}

interface ResourceLinkFieldProps {
  id: string;
  value: ResourceLinkDraft;
  preview?: Pick<AdminEntitlementDetail, "autoLink" | "autoLinkMissing" | "linkCandidates">;
  systemName: string;
  error?: string;
  onChange: (value: ResourceLinkDraft) => void;
  onBlur: () => void;
}

export function ResourceLinkField({
  id,
  value,
  preview,
  systemName,
  error,
  onChange,
  onBlur,
}: ResourceLinkFieldProps) {
  const { t } = useI18n();
  const automatic = preview?.autoLink ? parseResourceLink(preview.autoLink.url) : undefined;
  const from = preview?.autoLink?.from;
  const missing = preview
    ? t(`catalogAdmin.link.missing.${preview.autoLinkMissing ?? "no_url"}`)
    : t("catalogAdmin.link.afterSave");

  return (
    <div className="col gap-ui-8 min-w-0">
      <span className="lab">{t("catalogAdmin.link.label")}</span>
      <PillGroup<LinkMode>
        label={t("catalogAdmin.link.label")}
        value={value.linkMode}
        options={[
          { value: "auto", label: t("catalogAdmin.link.auto") },
          { value: "manual", label: t("catalogAdmin.link.manual") },
          { value: "none", label: t("catalogAdmin.link.none") },
        ]}
        onValueChange={(linkMode) => onChange({ ...value, linkMode })}
      />
      {value.linkMode === "manual" ? (
        <TextField
          id={id}
          label={t("catalogAdmin.link.address")}
          inputMode="url"
          value={value.link}
          error={error}
          onBlur={onBlur}
          onChange={(event) => onChange({ ...value, link: event.target.value })}
        />
      ) : null}
      {value.linkMode === "none" ? (
        <span className="hint">{t("catalogAdmin.link.hiddenHint")}</span>
      ) : (
        <div className="col gap-ui-4 min-w-0" aria-live="polite">
          {value.linkMode === "manual" ? (
            <span className="lab">{t("catalogAdmin.link.automaticPreview")}</span>
          ) : null}
          {automatic ? (
            <>
              <a
                className="mono underline wrap-anywhere"
                href={automatic.href}
                title={automatic.href}
                target="_blank"
                rel="noopener noreferrer"
              >
                {automatic.host}
              </a>
              <span className="hint wrap-anywhere">
                {from
                  ? t(`catalogAdmin.link.source.${from.field}`, { client: from.client })
                  : t("catalogAdmin.link.source.system", { system: systemName })}
              </span>
            </>
          ) : (
            <span className="hint">{missing}</span>
          )}
          {value.linkMode === "auto" && !automatic && preview?.linkCandidates?.length ? (
            <div className="acts">
              {preview.linkCandidates.map(({ url, client }) => {
                const candidate = parseResourceLink(url);
                if (!candidate) return null;
                const label = t("catalogAdmin.link.useCandidate", { client, host: candidate.host });
                return (
                  <Button
                    key={`${client}:${candidate.href}`}
                    type="button"
                    variant="secondary"
                    size="sm"
                    className="min-w-0 max-w-full"
                    title={candidate.href}
                    onClick={() => {
                      onChange({ linkMode: "manual", link: candidate.href });
                      requestAnimationFrame(() => document.getElementById(id)?.focus());
                    }}
                  >
                    <span className="cut">{label}</span>
                  </Button>
                );
              })}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
