import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as registry from "@/server/ai-service/nonce-registry";
import { validateTestBotScope } from "@/server/ai-service/test-bot-scope";
import { createTestBotTools } from "@/server/ai-service/test-bot-tools";
import { createSyntheticTools, validateSyntheticScope } from "@/server/ai-service/synthetic-scope";

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
describe("test bot tools", () => {
    it("matches the approved synthetic tool contract and expires", async () => {
        const id = () => randomBytes(16).toString("hex").replace(/\d/g, "a");
        const bot = id(), account = id(), block = id(), message = id(), run = id();
        const expiry = new Date(Date.now() + 10000).toISOString();
        vi.spyOn(registry, "approvedProgramList").mockReturnValue({ expectedBlock: block, expectedMessage: message });
        const env = { VERCEL_ENV: "preview", AI_SERVICE_TEST_BOT_ENABLED: "true", AI_SERVICE_TEST_BOT_RUN_ID: run, AI_SERVICE_TEST_BOT_STARTS_AT: new Date(Date.now() - 60000).toISOString(), AI_SERVICE_TEST_BOT_EXPIRES_AT: expiry, AI_SERVICE_TEST_BOT_ID: bot, AI_SERVICE_TEST_BOT_BLOCK_ID: block, AI_SERVICE_TEST_BOT_ACCOUNT_HASHES: createHash("sha256").update(account).digest("hex") };
        const body = { bot: { id: bot }, userRequest: { user: { id: account }, block: { id: block }, utterance: message }, action: { id: id(), name: id(), clientExtra: { nonce: randomBytes(32).toString("hex") } } };
        const scope = validateTestBotScope(JSON.stringify(body), env).scope;
        const synthetic = validateSyntheticScope(JSON.stringify({ bot: { id: "synthetic-bot" }, userRequest: { user: { id: `synthetic-${run}` }, block: { id: "synthetic-block" }, utterance: ["야호", "준비물을", "알려", "주세요"].join(" ") } }), { AI_SERVICE_SYNTHETIC_RUN_ID: run, AI_SERVICE_SYNTHETIC_EXPIRES_AT: expiry });
        const tools = createTestBotTools(scope), reference = createSyntheticTools(synthetic), signal = new AbortController().signal;
        for (const call of [{ name: "list_public_programs", args: {} }, { name: "list_public_classes", args: { programHandle: null } }, { name: "get_approved_guidance", args: { topic: "PREPARATION" } }, { name: "get_approved_guidance", args: { topic: "RAIN" } }] as const) expect(await tools.execute(call, signal)).toEqual(await reference.execute(call, signal));
        for (const call of [{ name: "list_public_classes", args: { programHandle: id() } }, { name: "get_class_availability", args: { classHandle: id() } }, { name: "get_approved_guidance", args: { topic: "POLICY" } }] as const) await expect(tools.execute(call, signal)).rejects.toThrow();
        vi.useFakeTimers(); vi.setSystemTime(new Date(Date.parse(expiry) + 1));
        await expect(tools.execute({ name: "list_public_programs", args: {} }, signal)).rejects.toThrow();
    });
});
