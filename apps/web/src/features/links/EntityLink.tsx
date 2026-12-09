import type { PersonKind } from "@dopusk/contract";
import { Avatar, type AvatarSize } from "@dopusk/ui";
import { Link, useLocation } from "@tanstack/react-router";
import { type ReactNode, useId } from "react";
import { canLinkToEntity, type EntityLinkViewer, type EntityTarget } from "./canLinkToEntity";

interface EntityLinkPresentation {
  viewer: EntityLinkViewer;
  variant?: "who" | "inline" | "cell";
  className?: string;
  rowLink?: boolean;
  hideTitle?: boolean;
}

interface EntityLinkProps extends EntityLinkPresentation {
  target: EntityTarget;
  label: string;
  icon?: ReactNode;
  subtitle?: string;
}

export function EntityLink({
  target,
  label,
  icon,
  subtitle,
  viewer,
  variant,
  className,
  rowLink,
  hideTitle,
}: EntityLinkProps) {
  const currentPathname = useLocation({ select: (location) => location.pathname });
  const subtitleId = useId();
  const href = canLinkToEntity(target, { ...viewer, currentPathname });
  const variantClass = variant === "who" ? "who-link" : variant && `entity-link-${variant}`;
  const classes = ["entity-link", variantClass, className];
  if (rowLink && href) classes.push("row-link");

  const content = (
    <>
      {icon}
      <span className="entity-link-text">
        <span className="entity-link-label cut">{label}</span>
        {subtitle ? (
          <span id={subtitleId} className="sm mu mono cut" title={subtitle}>
            {subtitle}
          </span>
        ) : null}
      </span>
    </>
  );
  const rootClassName = classes.filter(Boolean).join(" ");
  return href ? (
    <Link
      to={href}
      className={rootClassName}
      title={hideTitle ? undefined : label}
      aria-label={subtitle ? label : undefined}
      aria-describedby={subtitle ? subtitleId : undefined}
    >
      {content}
    </Link>
  ) : (
    <span className={rootClassName} title={hideTitle ? undefined : label}>
      {content}
    </span>
  );
}

interface PersonLinkProps extends EntityLinkPresentation {
  person: {
    id?: number;
    fullName: string;
    login?: string;
    kind?: PersonKind;
    canOpenCard?: boolean;
  };
  avatarSize?: AvatarSize;
  showLogin?: boolean;
  subtitle?: string;
}

export function PersonLink({
  person,
  avatarSize,
  showLogin,
  subtitle,
  ...presentation
}: PersonLinkProps) {
  const avatarKind =
    person.kind === "service"
      ? "service"
      : person.kind === "guest" || person.kind === "legacy"
        ? "external"
        : "person";
  return (
    <EntityLink
      {...presentation}
      target={{ kind: "person", id: person.id, canOpenCard: person.canOpenCard }}
      label={person.fullName}
      subtitle={subtitle ?? (showLogin ? person.login : undefined)}
      icon={
        avatarSize ? (
          <Avatar seed={person.login ?? person.fullName} kind={avatarKind} size={avatarSize} />
        ) : undefined
      }
    />
  );
}

interface ResourceLinkProps extends EntityLinkPresentation {
  resource: { id?: number; name: string };
  admin?: boolean;
}

export function ResourceLink({ resource, admin, ...presentation }: ResourceLinkProps) {
  return (
    <EntityLink
      {...presentation}
      target={{ kind: "resource", id: resource.id, admin }}
      label={resource.name}
    />
  );
}

interface SystemLinkProps extends EntityLinkPresentation {
  system: { code?: string; name: string };
}

export function SystemLink({ system, ...presentation }: SystemLinkProps) {
  return (
    <EntityLink
      {...presentation}
      target={{ kind: "system", code: system.code }}
      label={system.name}
    />
  );
}

interface RequestLinkProps extends EntityLinkPresentation {
  id?: number;
  label: string;
  isParticipant?: boolean;
}

export function RequestLink({ id, label, isParticipant, ...presentation }: RequestLinkProps) {
  return (
    <EntityLink {...presentation} target={{ kind: "request", id, isParticipant }} label={label} />
  );
}
