import { expect, test } from "bun:test";
import { runConnectorContract } from "@dopusk/connector-kit/testing";
import { createGitHubConnector } from "../src";
import { GitHubHttp } from "../src/http";
import type { GitHubExternalRef } from "../src/schema";
import { createGitHubStub } from "../testing";

test("normalizes trailing slashes while retaining the GitHub API prefix", () => {
  const http = new GitHubHttp("https://gateway.example.com/proxy//api/v3///", {});
  expect(http.url("user").pathname).toBe("/proxy//api/v3/user");
  expect(http.graphqlUrl().pathname).toBe("/proxy//api/graphql");
});

test("handles long slash runs in base URL without backtracking", () => {
  const pathPrefix = `/${"/".repeat(80_000)}a`;
  const started = performance.now();
  const url = new GitHubHttp(`https://gateway.example.com${pathPrefix}`, {}).url("user");
  const elapsed = performance.now() - started;
  expect(url.pathname).toBe(`${pathPrefix}/user`);
  expect(elapsed).toBeLessThan(200);
}, 60_000);

runConnectorContract<GitHubExternalRef>(({ failOnPage } = {}) => {
  const now = () => Date.parse("2026-01-02T03:04:05Z");
  const stub = createGitHubStub(now, failOnPage);
  return {
    connector: createGitHubConnector(stub, { now, fetch: stub.fetch }),
    account: { externalId: "12", login: "bob" },
    ref: { object: "team:example/engineering", level: "maintainer" },
    missingAccount: { externalId: "404", login: "missing" },
    missingRef: { object: "team:example/missing", level: "member" },
  };
});
