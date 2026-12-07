import { afterEach } from "bun:test";
import {
  type ConnectorFixture,
  type ConnectorFixtureOptions,
  runConnectorContract,
} from "@dopusk/connector-kit/testing";
import { createGitLabConnector, type GitLabExternalRef } from "../src/index";
import { createGitLabStub, type GitLabStub } from "../testing/index";

const activeStubs: GitLabStub[] = [];

afterEach(() => {
  while (activeStubs.length > 0) {
    activeStubs.pop()?.stop();
  }
});

function createGitLabContractFixture(
  options: ConnectorFixtureOptions = {},
): ConnectorFixture<GitLabExternalRef> {
  const stub = createGitLabStub({
    failOnPage: options.failOnPage,
    groupMembers: {
      "platform/core": [
        { userId: 102, level: 30, expiresAt: null },
        { userId: 103, level: 40, expiresAt: null },
      ],
    },
  });
  activeStubs.push(stub);

  const connector = createGitLabConnector(
    {
      connection: { baseUrl: stub.url },
      secrets: { tokenEnv: stub.state.token },
    },
    { perPage: 1 },
  );

  return {
    connector,
    ref: { object: "group:platform/core", level: "developer" },
    account: { externalId: "101", login: "alice" },
    missingRef: { object: "group:platform/missing", level: "developer" },
    missingAccount: { externalId: "999999", login: "missing" },
  };
}

runConnectorContract(createGitLabContractFixture);
