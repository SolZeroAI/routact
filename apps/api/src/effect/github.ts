import { HttpApiBuilder } from "effect/http-api";
import { githubRoutes } from "../routes/github.ts";
import { KinhinRelayApi } from "./api.ts";
import { fromRoute } from "./request.ts";

// GitHub App installations: connecting one (install, signup, setup redirects) and its API quota. The shared handlers in src/routes/github.ts hold the flow.

export const GitHubLive = HttpApiBuilder.group(KinhinRelayApi, "github", (handlers) =>
  handlers
    .handle("install", fromRoute("github.install", githubRoutes.install))
    .handle("signup", fromRoute("github.signup", githubRoutes.signup))
    .handle("setup", fromRoute("github.setup", githubRoutes.setup))
    .handle(
      "installationsRateLimit",
      fromRoute("github.installationsRateLimit", githubRoutes.installationsRateLimit),
    ),
);
