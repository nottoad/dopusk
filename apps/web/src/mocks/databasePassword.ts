import { sealForRecipient } from "@dopusk/connector-kit";
import { databasePasswordOrderBodySchema, ROUTES } from "@dopusk/contract";
import { createErrorEnvelope } from "@dopusk/contract/testing";
import { HttpResponse, http } from "msw";
import { decodeBase64Url, encodeBase64Url } from "../lib/recipientKeys";
import { getMockScenario } from "./controller";
import { getMockActor } from "./sessionHandlers";

let lastDeliveredAt: string | undefined;

export function getMockDatabasePasswordLastDeliveredAt() {
  return lastDeliveredAt;
}

export function createDatabasePasswordMockHandlers() {
  let nextId = 87000;
  const tasks = new Map<
    number,
    { credentialId: number; personId: number; sealed: string; createdAt: string }
  >();
  return [
    http.post(`*${ROUTES["databasePassword.order"].path}`, async ({ request, params }) => {
      if (getMockScenario() !== "default" || Number(params.id) !== 120) return undefined;
      const body = databasePasswordOrderBodySchema.safeParse(await request.json());
      if (!body.success)
        return HttpResponse.json(createErrorEnvelope("validation"), { status: 422 });
      const taskId = nextId++;
      const credentialId = nextId++;
      const personId = getMockActor().person.id;
      const sealed = await sealForRecipient(
        "demo-password",
        decodeBase64Url(body.data.recipientKey),
        "dopusk/database-password/v1",
        [String(credentialId), String(params.id), String(taskId), String(personId)],
      );
      tasks.set(taskId, {
        credentialId,
        personId,
        sealed: encodeBase64Url(sealed),
        createdAt: new Date().toISOString(),
      });
      return HttpResponse.json({ taskId }, { status: 202 });
    }),
    http.get(`*${ROUTES["tasks.get"].path}`, ({ params }) => {
      const task = tasks.get(Number(params.id));
      if (!task || task.personId !== getMockActor().person.id) return undefined;
      return HttpResponse.json({
        id: Number(params.id),
        operation: "issue_database_password",
        status: "done",
        attempts: 1,
        createdAt: task.createdAt,
        finishedAt: task.createdAt,
        result: { credentialId: task.credentialId },
      });
    }),
    http.post(`*${ROUTES["databasePassword.pickup"].path}`, ({ params }) => {
      const entry = [...tasks.entries()].find(
        ([, task]) =>
          task.credentialId === Number(params.id) && task.personId === getMockActor().person.id,
      );
      if (!entry) return undefined;
      tasks.delete(entry[0]);
      lastDeliveredAt = new Date().toISOString();
      return HttpResponse.json(
        { sealed: entry[1].sealed },
        { headers: { "Cache-Control": "no-store" } },
      );
    }),
  ];
}
