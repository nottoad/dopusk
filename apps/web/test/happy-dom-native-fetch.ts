import { builtinEnvironments, type Environment } from "vitest/runtime";

const happyDom = builtinEnvironments["happy-dom"];

export default {
  name: "happy-dom-native-fetch",
  viteEnvironment: "client",
  async setup(global, options) {
    // happy-dom destroys the socket before reporting a fetch abort, which produces ECONNRESET.
    const fetchGlobals = { fetch, Headers, Request, Response, AbortController, AbortSignal };
    const environment = await happyDom.setup(global, options);
    Object.assign(global, fetchGlobals);
    return environment;
  },
} satisfies Environment;
