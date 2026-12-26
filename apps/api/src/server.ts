import { checkDatabase, createDatabasePool } from "@jev/db";
import { assertNoSigningKey, loadSharedSecret } from "@jev/shared";
import { repositoryContextSource } from "@jev/execution-plan";
import { parseKey } from "@jev/model-gateway";
import { buildApi } from "./app.js";
import { channelOptions } from "./channels.js";
import { resendPasswordRecovery } from "./password-recovery.js";
import { readFile } from "node:fs/promises";
import { GitHubAppClient, GitHubInstallationFlow, GitHubOperations, type GitHubMergePolicy } from "@jev/control";

assertNoSigningKey(process.env);
const host = process.env.API_HOST ?? "0.0.0.0";
const port = Number(process.env.API_PORT ?? 3001);
const encryptionKey = process.env.JEV_SECRET_ENCRYPTION_KEY;
if (process.env.JEV_REQUIRE_SECRET_KEY === "1") {
  parseKey(encryptionKey);
}
const pool = createDatabasePool();
const githubVariables = ["JEV_GITHUB_APP_ID", "JEV_GITHUB_APP_PRIVATE_KEY_FILE", "JEV_GITHUB_APP_SLUG",
  "JEV_GITHUB_CLIENT_ID", "JEV_GITHUB_CLIENT_SECRET", "JEV_GITHUB_CALLBACK_URL"] as const;
let githubInstallation: GitHubInstallationFlow | undefined;
let githubOperations: GitHubOperations | undefined;
if (githubVariables.some((name) => process.env[name] !== undefined)) {
  if (githubVariables.some((name) => !process.env[name])) throw new Error("GITHUB_CONFIGURATION_INCOMPLETE");
  const github = new GitHubAppClient({
    appId: process.env.JEV_GITHUB_APP_ID!,
    privateKey: await readFile(process.env.JEV_GITHUB_APP_PRIVATE_KEY_FILE!, "utf8")
  });
  githubInstallation = new GitHubInstallationFlow({
    slug: process.env.JEV_GITHUB_APP_SLUG!, clientId: process.env.JEV_GITHUB_CLIENT_ID!,
    clientSecret: process.env.JEV_GITHUB_CLIENT_SECRET!, callbackUrl: process.env.JEV_GITHUB_CALLBACK_URL!
  }, github);
  let mergePolicy: GitHubMergePolicy | undefined;
  if (process.env.JEV_GITHUB_MERGE_POLICY) {
    try { mergePolicy = JSON.parse(process.env.JEV_GITHUB_MERGE_POLICY); }
    catch { throw new Error("GITHUB_MERGE_CONFIGURATION_INVALID"); }
  }
  let verificationKeys: unknown = [];
  if (process.env.JEV_GITHUB_VERIFICATION_KEYS) {
    try { verificationKeys = JSON.parse(process.env.JEV_GITHUB_VERIFICATION_KEYS); }
    catch { throw new Error("GITHUB_VERIFICATION_CONFIGURATION_INVALID"); }
  }
  githubOperations = new GitHubOperations(pool, github, mergePolicy, verificationKeys, process.env.JEV_SELF_DEVELOPMENT === "1");
}
const app = buildApi({
  channels: await channelOptions(process.env),
  runnerSecret: await loadSharedSecret(process.env, "JEV_RUNNER_SECRET"),
  pool, providerEncryptionKey: encryptionKey, githubInstallation, githubOperations, developerRunner: process.env.JEV_DEVELOPER_RUNNER === "1",
  verifierRunner: process.env.JEV_VERIFIER_RUNNER === "1",
  agentChaining: process.env.JEV_AGENT_CHAINING === "1",
  selfDevelopment: process.env.JEV_SELF_DEVELOPMENT === "1",
  stagingDeployer: process.env.JEV_STAGING_DEPLOYER === "1", passwordRecovery: resendPasswordRecovery(process.env),
  // Without a GitHub App the context is built from product records only.
  executionPlan: githubOperations && { contextSources: [repositoryContextSource(pool, githubOperations)] }
});

app.addHook("onClose", async () => {
  await pool.end();
});

try {
  await checkDatabase(pool);
  await app.listen({ host, port });
} catch (error) {
  app.log.error(error);
  await pool.end();
  process.exit(1);
}

