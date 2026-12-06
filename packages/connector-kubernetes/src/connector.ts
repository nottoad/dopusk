import {
  type Connector,
  type ConnectorContext,
  ConnectorError,
  type ExternalMember,
  type ExternalObject,
  type MutationResult,
} from "@dopusk/connector-kit";
import {
  bindsClusterRole,
  ownsBinding,
  subjectHash,
  subjectSelector,
  userBinding,
} from "./binding";
import { checkKubernetes } from "./check";
import { type KubernetesConnectorOptions, KubernetesHttp, type RoleBinding } from "./http";
import {
  createKubernetesConnectorSchema,
  type KubernetesExternalRef,
  kubernetesConnectionSchema,
  kubernetesObjectLevels,
  scopedNamespace,
} from "./schema";

interface BindingMemberships {
  readonly members: readonly ExternalMember[];
  readonly groupBindings: readonly { group: string; level: string }[];
  readonly unmanagedBindingCount: number;
}

export function createKubernetesConnector(
  context: ConnectorContext,
  options: KubernetesConnectorOptions = {},
): Connector<KubernetesExternalRef> {
  const parsed = kubernetesConnectionSchema.safeParse(context.connection);
  if (!parsed.success) {
    throw new ConnectorError("permanent", "system_denied", "Invalid Kubernetes connection");
  }
  const connection = parsed.data;
  const token = context.secrets.tokenEnv;
  if (!token?.trim()) {
    throw new ConnectorError(
      "permanent",
      "system_denied",
      "Missing Kubernetes service account token",
    );
  }
  const schema = createKubernetesConnectorSchema(context.connection);
  const http = new KubernetesHttp(connection, token, options);
  const { claim, prefix } = connection.subject;
  const protectedSubjects = new Set(connection.protectedSubjects);

  function subjectReason(subject: string): "protected_account" | "account_missing" | undefined {
    if (subject.startsWith("system:") || protectedSubjects.has(subject)) return "protected_account";
    if (!subject.startsWith(prefix) || subject.length <= prefix.length) return "account_missing";
  }

  function subjectError(reason: NonNullable<ReturnType<typeof subjectReason>>): ConnectorError {
    return new ConnectorError(
      "permanent",
      reason,
      reason === "protected_account"
        ? "Kubernetes subject is protected"
        : "Invalid Kubernetes subject",
    );
  }

  function requireScope(object: string) {
    const levels = kubernetesObjectLevels(object, connection);
    if (!levels) {
      throw new ConnectorError("permanent", "system_denied", "Kubernetes object is outside scope");
    }
    return { namespace: scopedNamespace(object, connection), levels };
  }

  function mutationScope(ref: KubernetesExternalRef, level = ref.level) {
    const scope = requireScope(ref.object);
    if (!scope.levels.includes(ref.level) || !scope.levels.includes(level)) {
      throw new ConnectorError(
        "permanent",
        "system_denied",
        "Kubernetes role is outside the ladder",
      );
    }
    return scope;
  }

  async function ownedBindings(
    namespace: string | undefined,
    subject: string,
    hash: string,
    allowMissingNamespace = false,
  ): Promise<readonly RoleBinding[]> {
    const bindings = await http.bindings(namespace, {
      labelSelector: subjectSelector(hash),
      allowMissingNamespace,
    });
    return bindings.filter((binding) => ownsBinding(binding, subject, hash));
  }

  async function removeBindings(bindings: readonly RoleBinding[]): Promise<boolean> {
    let changed = false;
    for (const binding of bindings) {
      if (await http.deleteBinding(binding)) changed = true;
    }
    return changed;
  }

  function memberships(
    bindings: readonly RoleBinding[],
    levels: readonly string[],
  ): BindingMemberships {
    const users = new Map<string, { level: string; rank: number; unmanaged: boolean }>();
    const groups = new Map<string, Set<string>>();
    let unmanagedBindingCount = 0;
    for (const binding of bindings) {
      if (!bindsClusterRole(binding)) continue;
      const { name: level } = binding.roleRef;
      const principal = binding.subjects[0];
      const unmanaged =
        !principal || !ownsBinding(binding, principal.name, subjectHash(principal.name));
      const levelRank = levels.indexOf(level);
      if (levelRank === -1 && unmanaged) continue;
      // Surface a retired managed level even when the user has a current level too.
      const rank = levelRank === -1 ? levels.length : levelRank;
      if (unmanaged) unmanagedBindingCount += 1;
      for (const subject of binding.subjects) {
        const { name } = subject;
        if (subject.kind === "Group") {
          const levels = groups.get(name) ?? new Set<string>();
          levels.add(level);
          groups.set(name, levels);
          continue;
        }
        if (subject.kind !== "User" || subjectReason(name)) continue;
        const previous = users.get(name);
        const highest = previous && previous.rank > rank ? previous : { level, rank };
        users.set(name, { ...highest, unmanaged: unmanaged || previous?.unmanaged === true });
      }
    }
    return {
      members: Array.from(users, ([name, { level, unmanaged }]) => ({
        account: { externalId: name, login: name },
        attrs: { level, unmanaged },
      })),
      groupBindings: Array.from(groups, ([group, levels]) =>
        Array.from(levels, (level) => ({ group, level })),
      ).flat(),
      unmanagedBindingCount,
    };
  }

  return {
    describe: () => schema,
    check: () => checkKubernetes(http, connection, token, options.checkNamespaceFence === true),
    async listObjects(): Promise<readonly ExternalObject[]> {
      const objects: ExternalObject[] = [];
      const accounts = new Set<string>();
      async function addObject(
        externalId: string,
        name: string,
        namespace: string | undefined,
        levels: readonly string[],
      ) {
        const { members, groupBindings, unmanagedBindingCount } = memberships(
          await http.bindings(namespace),
          levels,
        );
        objects.push({
          kind: "group",
          externalId,
          name,
          attrs: { groupBindings, unmanagedBindingCount },
        });
        for (const { account } of members) accounts.add(account.externalId);
      }
      for (const namespace of new Set(connection.scope.namespaces)) {
        if (await http.namespaceExists(namespace)) {
          await addObject(`ns:${namespace}`, namespace, namespace, connection.levels);
        }
      }
      if (connection.scope.cluster === true) {
        await addObject("cluster", "cluster", undefined, connection.clusterLevels);
      }
      const roles =
        connection.scope.cluster === true
          ? new Set([...connection.levels, ...connection.clusterLevels])
          : connection.levels;
      for (const level of roles) {
        if (await http.clusterRoleExists(level)) {
          objects.push({ kind: "role", externalId: level, name: level, attrs: {} });
        }
      }
      for (const name of accounts) {
        objects.push({
          kind: "account",
          externalId: name,
          name,
          attrs: { login: name, [claim]: name.slice(prefix.length) },
        });
      }
      return objects;
    },
    async listMembers(object: string): Promise<readonly ExternalMember[]> {
      const { namespace, levels } = requireScope(object);
      return memberships(await http.bindings(namespace), levels).members;
    },
    async ensureAccount(person) {
      const value = claim === "sub" ? person.externUid : person.email;
      if (!value) {
        throw new ConnectorError(
          "permanent",
          claim === "sub" ? "account_missing" : "email_missing",
          `Kubernetes account requires the ${claim} claim`,
        );
      }
      const externalId = `${prefix}${value}`;
      const reason = subjectReason(externalId);
      if (reason) throw subjectError(reason);
      return { result: "already", account: { externalId, login: externalId } };
    },
    async grant({ externalId }, ref, options): Promise<MutationResult> {
      const level = options?.level ?? ref.level;
      const { namespace } = mutationScope(ref, level);
      const reason = subjectReason(externalId);
      if (reason) throw subjectError(reason);

      if (!(await http.clusterRoleExists(level))) {
        throw new ConnectorError(
          "permanent",
          "role_missing",
          "Kubernetes ClusterRole was not found",
        );
      }
      const hash = subjectHash(externalId);
      const binding = userBinding(namespace, level, externalId);
      const { name } = binding.metadata;
      const bindings = await ownedBindings(namespace, externalId, hash);
      let desired = bindings.find((binding) => binding.metadata.name === name);
      let created = false;
      if (!desired) {
        const result = await http.createBinding(binding);
        desired = result.binding;
        created = result.created;
        if (!ownsBinding(desired, externalId, hash)) {
          throw new ConnectorError(
            "permanent",
            "system_denied",
            "Kubernetes binding does not match the grant",
          );
        }
      }
      if (desired.metadata.deletionTimestamp) {
        throw new ConnectorError(
          "retryable",
          "system_unavailable",
          "Kubernetes binding is being deleted",
        );
      }
      const removed = await removeBindings(
        bindings.filter((binding) => binding.metadata.name !== name),
      );
      return { result: created || removed ? "changed" : "already" };
    },
    async revoke({ externalId }, ref): Promise<MutationResult> {
      const { namespace, levels } = mutationScope(ref);
      const reason = subjectReason(externalId);
      if (reason === "account_missing") return { result: "already" };
      if (reason) throw subjectError(reason);

      const hash = subjectHash(externalId);
      const bindings = await ownedBindings(namespace, externalId, hash, true);
      const removed = await removeBindings(bindings);
      const remaining = await http.bindings(namespace, { allowMissingNamespace: true });
      const unmanaged = remaining.filter(
        (binding) =>
          bindsClusterRole(binding) &&
          levels.includes(binding.roleRef.name) &&
          binding.subjects.some(
            (subject) => subject.kind === "User" && subject.name === externalId,
          ) &&
          !ownsBinding(binding, externalId, hash),
      );
      if (unmanaged.length > 0) {
        throw new ConnectorError(
          "permanent",
          "unmanaged_access",
          `Kubernetes access remains through bindings: ${unmanaged.map(({ metadata }) => metadata.name).join(", ")}`,
        );
      }
      if (remaining.some((binding) => ownsBinding(binding, externalId, hash))) {
        throw new ConnectorError(
          "retryable",
          "system_unavailable",
          "Kubernetes binding remains after deletion",
        );
      }
      return { result: removed ? "changed" : "already" };
    },
  };
}
