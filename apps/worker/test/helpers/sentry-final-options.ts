import type { CloudflareOptions } from "@sentry/cloudflare";

/**
 * The Cloudflare SDK's own merge of our options with the Worker env (internal, not exported
 * from the package entry). Tests run it to prove the merged result, not just our input.
 */
type GetFinalOptions = (options: CloudflareOptions, env: unknown) => CloudflareOptions;

const mod = (await import(
  // Internal path of @sentry/cloudflare 11.9.0; pinned in package.json.
  new URL("../../node_modules/@sentry/cloudflare/build/esm/prod/options.js", import.meta.url).href
)) as { getFinalOptions: GetFinalOptions };

export const getFinalOptions: GetFinalOptions = mod.getFinalOptions;
