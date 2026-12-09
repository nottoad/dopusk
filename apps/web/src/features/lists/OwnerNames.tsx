import type { OwnerPerson } from "@dopusk/contract";
import { PreviewCard, Tag } from "@dopusk/ui";
import { useI18n } from "../../lib/i18n";
import { isInheritedOnlyOwner } from "../catalog/owners";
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
        <PreviewCard
          trigger={
            <ResourceLink
              resource={{ id: resourceId, name: t("common.morePeople", { count: others.length }) }}
              viewer={viewer}
              variant="inline"
              className="sm"
              hideTitle
            />
          }
        >
          <div className="preview-card-head sm">{t("catalog.colOwners")}</div>
          <ul className="preview-card-list">
            {owners.map((owner) => (
              <li key={owner.id} className="preview-card-item">
                <PersonLink
                  person={owner}
                  viewer={viewer}
                  variant="cell"
                  avatarSize={24}
                  showLogin
                />
                {isInheritedOnlyOwner(owner) ? (
                  <Tag>{t("catalogAdmin.form.inheritedFromSystem")}</Tag>
                ) : null}
              </li>
            ))}
          </ul>
        </PreviewCard>
      ) : null}
    </span>
  );
}
