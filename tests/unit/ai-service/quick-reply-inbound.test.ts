import { afterEach, describe, expect, it, vi } from "vitest";
import { ServiceDenied } from "@/server/ai-service/contracts";
import * as registry from "@/server/ai-service/nonce-registry";
import { checkQuickReplyInbound } from "@/server/ai-service/quick-reply-inbound";

const nonce = "a1".repeat(32);
const approved = { expectedBlock: "synthetic-approved-block", expectedMessage: "합성 승인 발화" };
function payload(clientExtra: unknown) {
    return {
        action: { clientExtra },
        userRequest: { block: { id: approved.expectedBlock }, utterance: approved.expectedMessage },
    };
}

afterEach(() => vi.restoreAllMocks());

describe("QuickReply inbound evidence", () => {
    it.each([{}, { action: {} }, { action: { clientExtra: null } }])("passes absent or null evidence without a registry lookup %#", body => {
        const lookup = vi.spyOn(registry, "approvedProgramList");
        expect(checkQuickReplyInbound(body, "PREVIEW")).toBe(false);
        expect(lookup).not.toHaveBeenCalled();
    });

    it.each(["PREVIEW", "PRODUCTION"] as const)("rejects well-formed evidence because the registry has no approval for %s", environment => {
        const lookup = vi.spyOn(registry, "approvedProgramList").mockReturnValue(undefined);
        expect(() => checkQuickReplyInbound(payload({ nonce }), environment)).toThrow(new ServiceDenied());
        expect(lookup).toHaveBeenCalledOnce();
        expect(lookup).toHaveBeenCalledWith(environment, "PROGRAM_LIST");
        expect(lookup).toHaveReturnedWith(undefined);
    });

    it.each([{}, { token: nonce }, { nonce, extra: true }])("rejects a different or additional key before registry lookup %#", clientExtra => {
        const lookup = vi.spyOn(registry, "approvedProgramList");
        expect(() => checkQuickReplyInbound(payload(clientExtra), "PREVIEW")).toThrow(new ServiceDenied());
        expect(lookup).not.toHaveBeenCalled();
    });

    it.each(["a".repeat(63), "a".repeat(65), "A".repeat(64), "g".repeat(64), 64, null])("rejects malformed nonce before registry lookup %#", value => {
        const lookup = vi.spyOn(registry, "approvedProgramList");
        expect(() => checkQuickReplyInbound(payload({ nonce: value }), "PREVIEW")).toThrow(new ServiceDenied());
        expect(lookup).not.toHaveBeenCalled();
    });

    it.each(["nonce", 42, true, [], [{ nonce }]])("rejects clientExtra that is not a JSON object %#", clientExtra => {
        expect(() => checkQuickReplyInbound(payload(clientExtra), "PREVIEW")).toThrow(new ServiceDenied());
    });

    it("exposes neither nonce nor utterance in its fixed error or return value", () => {
        let returned: boolean | undefined;
        let caught: unknown;
        try {
            returned = checkQuickReplyInbound(payload({ nonce }), "PREVIEW");
        } catch (error) {
            caught = error;
        }
        expect(returned).toBeUndefined();
        expect(caught).toBeInstanceOf(ServiceDenied);
        expect((caught as Error).message).toBe("AI_SERVICE_DENIED");
        for (const value of [nonce, approved.expectedMessage]) {
            expect(String(caught)).not.toContain(value);
            expect(JSON.stringify(caught)).not.toContain(value);
        }
    });

    it("returns only a pass flag for a matching binding with a mocked approval", () => {
        vi.spyOn(registry, "approvedProgramList").mockReturnValue(approved);
        const body = payload({ nonce });
        const original = structuredClone(body);
        expect(checkQuickReplyInbound(body, "PREVIEW")).toBe(true);
        expect(body).toEqual(original);
    });

    it.each(["block", "utterance"] as const)("rejects a mismatched %s with a mocked approval", field => {
        vi.spyOn(registry, "approvedProgramList").mockReturnValue(approved);
        const body = payload({ nonce });
        if (field === "block") body.userRequest.block.id = "synthetic-other-block";
        else body.userRequest.utterance = "합성 다른 발화";
        expect(() => checkQuickReplyInbound(body, "PREVIEW")).toThrow(new ServiceDenied());
    });
});
