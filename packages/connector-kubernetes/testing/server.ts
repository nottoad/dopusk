import { createKubernetesStub } from "./stub";

if (import.meta.main) {
  const stub = createKubernetesStub();
  const server = Bun.serve({ hostname: "0.0.0.0", port: 8094, fetch: stub.handle });
  console.log(`Kubernetes stub listening on ${server.url}`);
}
