import type { OwnerPerson } from "@dopusk/contract";
import { useI18n } from "../../lib/i18n";
import { type EntityLinkViewer, PersonLink, ResourceLink } from "../links";

export function OwnerNames({
  owners,
  resourceId,
  viewer,
}: {
  owners: readonly OwnerPerson[];
  resourceId: number;
  viewer: EntityLinkViewer;
}) {
  const { t } = useI18n();
  const [first, ...others] = owners;
  if (!first) return null;

  return (
    <span className="row gap-ui-8 min-w-0 flex-wrap">
      <PersonLink person={first} viewer={viewer} variant="cell" avatarSize={24} />
      {others.length > 0 ? (
        <ResourceLink
          resource={{ id: resourceId, name: t("common.morePeople", { count: others.length }) }}
          viewer={viewer}
          variant="inline"
          className="sm"
        />
      ) : null}
    </span>
  );
}
