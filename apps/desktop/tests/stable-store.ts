// Stands for the Microsoft Store in the release tests.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const productId = "9NBLGGH4R315";

/** What a zip holds under one name. */
const fromZip = (file: string, name: string) =>
  process.platform === "win32"
    ? execFileSync(join(process.env.SystemRoot!, "System32", "tar.exe"), ["-xOf", file, name])
    : execFileSync("unzip", ["-p", file, name]);
export const storeSignIn = {
  CANDIDATE: "7001",
  STORE_TENANT_ID: "11111111-2222-3333-4444-555555555555",
  STORE_CLIENT_ID: "66666666-7777-8888-9999-000000000000",
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.example.invalid/id?v=1",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request",
};

export type Submission = {
  id: string;
  status: string;
  targetPublishMode: string;
  pricing: { priceId: string; marketSpecificPricings: Record<string, string> };
  listings: Record<string, { baseListing: { releaseNotes: string } }>;
  applicationPackages: { fileName: string; fileStatus: string }[];
  fileUploadUrl?: string;
};
export const onStore = (): Submission => ({
  id: "100",
  status: "Published",
  targetPublishMode: "Manual",
  pricing: { priceId: "Free", marketSpecificPricings: { PH: "NotAvailable", US: "NotAvailable" } },
  listings: { "en-us": { baseListing: { releaseNotes: "Earlier." } } },
  applicationPackages: [{ fileName: "Talaris_0.9.0.0_x64.msixupload", fileStatus: "Uploaded" }],
});
/** A draft somebody else opened in Partner Center. */
export const theirs = (): Submission => ({ ...onStore(), id: "77", status: "PendingCommit" });

export type Behaviour = {
  pending?: Submission;
  /** Submissions published or dropped before the one the Store serves. */
  older?: Submission[];
  /** Runs before a Store call, named as in `calls`. */
  before?: (call: string, state: { pending: Submission | null; calls: string[] }) => void;
  created?: (submission: Submission) => void;
  updated?: (stored: Submission) => void;
  commitFails?: boolean;
  /** What a commit answers instead of starting. */
  commitAnswers?: () => Response;
};

/** Stands for Microsoft's sign-in, submission API and upload storage, over HTTP. */
export function partnerCenter(behaviour: Behaviour = {}) {
  const state = {
    published: onStore(), pending: behaviour.pending ?? null, calls: [] as string[],
    signIn: {} as Record<string, string>,
  };
  let next = 200;
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  const http = async (address: string | URL, init: RequestInit = {}) => {
    const url = new URL(address);
    const headers = (init.headers ?? {}) as Record<string, string>;
    if (url.host === "token.example.invalid") {
      assert.equal(url.searchParams.get("audience"), "api://AzureADTokenExchange");
      return json({ value: "github-token" });
    }
    if (url.host === "login.microsoftonline.com") {
      state.calls.push("token");
      assert.equal(url.pathname, `/${storeSignIn.STORE_TENANT_ID}/oauth2/v2.0/token`);
      state.signIn = Object.fromEntries(init.body as URLSearchParams);
      return json({ access_token: "store-token" });
    }
    if (url.host === "upload.example.invalid") {
      state.calls.push("upload");
      assert.equal(url.search, "?sig=a%2Bb", "a bare + would be read as a space");
      assert.equal(headers.authorization, undefined);
      assert.equal(headers["x-ms-blob-type"], "BlockBlob");
      const folder = mkdtempSync(join(tmpdir(), "talaris-uploaded-"));
      const outer = join(folder, "upload.zip");
      writeFileSync(outer, init.body as Buffer);
      const inner = join(folder, "Talaris_1.0.0.0_x64.msixupload");
      writeFileSync(inner, fromZip(outer, "Talaris_1.0.0.0_x64.msixupload"));
      assert.equal(String(fromZip(inner, "Talaris_1.0.0.0_x64.msix")), "the package the Store was given");
      assert.equal(String(fromZip(inner, "Talaris_1.0.0.0_x64.appxsym")), "line tables");
      rmSync(folder, { recursive: true, force: true });
      return new Response(null, { status: 201 });
    }
    assert.equal(url.host, "manage.devcenter.microsoft.com");
    assert.equal(headers.authorization, "Bearer store-token");
    const application = `/v1.0/my/applications/${productId}`;
    assert.ok(url.pathname.startsWith(application), url.pathname);
    const [, id, action] = url.pathname.slice(application.length).split("/").filter(Boolean);
    const verb = init.method === "GET" ? "get" : init.method === "PUT" ? "update" : init.method === "DELETE" ? "delete"
      : action ?? "create";
    const call = url.pathname === application ? "app" : [verb, id].filter(Boolean).join(" ");
    behaviour.before?.(call, state);
    state.calls.push(call);
    if (call === "app") {
      return json({
        id: productId,
        lastPublishedApplicationSubmission: { id: state.published.id },
        ...(state.pending && { pendingApplicationSubmission: { id: state.pending.id } }),
      });
    }
    if (verb === "create") {
      if (state.pending) return json({ code: "InvalidState" }, 409);
      state.pending = {
        ...structuredClone(state.published), id: String(next++), status: "PendingCommit",
        fileUploadUrl: "https://upload.example.invalid/blob?sig=a+b",
      };
      behaviour.created?.(state.pending);
      return json(state.pending, 201);
    }
    const found = [state.pending, state.published, ...(behaviour.older ?? [])].find((each) => each?.id === id);
    if (!found) return json({ code: "ResourceNotFound" }, 404);
    if (verb === "get") return json(found);
    assert.equal(found, state.pending, "a published submission is never written");
    if (verb === "delete") state.pending = null;
    if (verb === "update") {
      state.pending = JSON.parse(String(init.body));
      behaviour.updated?.(state.pending!);
      return json(state.pending);
    }
    if (verb === "commit") {
      if (behaviour.commitFails) return json({ code: "InvalidState" }, 409);
      if (behaviour.commitAnswers) return behaviour.commitAnswers();
      found.status = "CommitStarted";
      return json({ status: "CommitStarted" }, 202);
    }
    return new Response(null, { status: 204 });
  };
  return { state, http: http as typeof fetch };
}
