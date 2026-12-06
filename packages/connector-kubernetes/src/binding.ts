import { type RoleBinding, rbacGroup } from "./http";

const managedByLabel = "app.kubernetes.io/managed-by";
const subjectLabel = "dopusk.dev/subject";
const levelLabel = "dopusk.dev/level";

export function subjectHash(subject: string): string {
  return new Bun.CryptoHasher("sha256").update(subject).digest("hex").slice(0, 16);
}

function bindingName(level: string, hash: string): string {
  return `dopusk-${level}-${hash}`;
}

export function userBinding(
  namespace: string | undefined,
  level: string,
  subject: string,
): RoleBinding {
  const hash = subjectHash(subject);
  return {
    metadata: {
      name: bindingName(level, hash),
      namespace,
      labels: { [managedByLabel]: "dopusk", [subjectLabel]: hash, [levelLabel]: level },
    },
    roleRef: { apiGroup: rbacGroup, kind: "ClusterRole", name: level },
    subjects: [{ apiGroup: rbacGroup, kind: "User", name: subject }],
  };
}

export function subjectSelector(hash: string): string {
  return `${managedByLabel}=dopusk,${subjectLabel}=${hash}`;
}

export function bindsClusterRole(binding: RoleBinding): boolean {
  return binding.roleRef.kind === "ClusterRole" && binding.roleRef.apiGroup === rbacGroup;
}

export function ownsBinding(binding: RoleBinding, subject: string, hash: string): boolean {
  const { labels, name } = binding.metadata;
  const level = binding.roleRef.name;
  const [principal] = binding.subjects;
  return (
    bindsClusterRole(binding) &&
    labels[managedByLabel] === "dopusk" &&
    labels[subjectLabel] === hash &&
    labels[levelLabel] === level &&
    name === bindingName(level, hash) &&
    binding.subjects.length === 1 &&
    principal?.apiGroup === rbacGroup &&
    principal.kind === "User" &&
    principal.name === subject
  );
}
