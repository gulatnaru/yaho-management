import "server-only";
import { z } from "zod";
import { parse, ServiceDenied, type Environment } from "./contracts";
import { bindingsMatch, programListPayloadHash } from "./nonce-binding";
import { approvedProgramList } from "./nonce-registry";

const inboundSchema = z.object({
    action: z.object({ clientExtra: z.unknown() }).nullish(),
});
const clientExtraSchema = z.object({ nonce: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const requestBindingSchema = z.object({
    userRequest: z.object({
        block: z.object({ id: z.string().min(1) }),
        utterance: z.string().min(1),
    }),
});

export function checkQuickReplyInbound(body: unknown, environment: Environment): boolean {
    const { action } = parse(inboundSchema, body);
    if (action?.clientExtra == null) return false;
    parse(clientExtraSchema, action.clientExtra);
    const approved = approvedProgramList(environment, "PROGRAM_LIST");
    if (!approved || !approved.expectedBlock || !approved.expectedMessage) throw new ServiceDenied();
    const { userRequest } = parse(requestBindingSchema, body);
    const binding = {
        expectedBlock: userRequest.block.id,
        expectedMessage: userRequest.utterance,
        menuId: "PROGRAM_LIST",
        payloadHash: programListPayloadHash(userRequest.block.id),
    };
    if (!bindingsMatch(binding, {
        expectedBlock: approved.expectedBlock,
        expectedMessage: approved.expectedMessage,
        menuId: "PROGRAM_LIST",
        payloadHash: programListPayloadHash(approved.expectedBlock),
    })) throw new ServiceDenied();
    return true;
}
