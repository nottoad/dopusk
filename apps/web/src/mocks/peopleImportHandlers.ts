import { peopleImportApplyBodySchema, ROUTES } from "@dopusk/contract";
import { HttpResponse, http } from "msw";

export const peopleImportHandlers = [
  http.get(`*${ROUTES["peopleImport.preview"].path}`, ({ request }) =>
    HttpResponse.json({
      system: new URL(request.url).searchParams.get("system") ?? "keycloak",
      snapshotAt: "2026-01-01T12:00:00.000Z",
      snapshotMissing: false,
      candidates: [
        {
          externalId: "one",
          login: "alex",
          fullName: "Alex Morgan",
          email: "alex@example.com",
          kind: "employee",
          state: "create",
        },
        {
          externalId: "two",
          login: "service",
          fullName: "Service account",
          kind: "service",
          state: "create",
        },
        {
          externalId: "three",
          login: "sam",
          fullName: "Sam Lee",
          kind: "employee",
          state: "possible_duplicate",
        },
      ],
      skipped: [{ externalId: "disabled", login: "disabled", reason: "disabled" }],
    }),
  ),
  http.post(`*${ROUTES["peopleImport.apply"].path}`, async ({ request }) => {
    const body = peopleImportApplyBodySchema.parse(await request.json());
    const skipped =
      body.externalIds.includes("three") && !body.createPossibleDuplicates
        ? [{ externalId: "three", login: "sam", reason: "possible_duplicate" }]
        : [];
    return HttpResponse.json({
      created: body.externalIds.length - skipped.length,
      linked: 0,
      skipped,
    });
  }),
];
