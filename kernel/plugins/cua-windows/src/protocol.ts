import { z } from "zod/v4";
import { boundedValue, MethodSchema, operations, RESPONSE_BYTES } from "./operations.ts";

export const PLUGIN_ID = "opencode.qol.cua";
export const PROTOCOL_VERSION = 1;
export const CONTROL_EVENT = `rpc.${PLUGIN_ID}.control`;

export const SessionID = z.string().min(3).max(256).startsWith("ses");
const connectionID = z.uuidv4();
const commandID = z.uuidv4();
const label = z.string().min(1).max(128);
const attachment = { connectionID, sessionID: SessionID };
const request = { ...attachment, commandID };
const ok = z.strictObject({ ok: z.literal(true) });

export const Attach = z.strictObject({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  sessionID: SessionID,
  directory: z.string().min(1).max(4096),
  replaceConnectionID: connectionID.optional(),
  clientInstanceID: label.optional(),
  clientName: label.optional(),
  clientVersion: label.optional(),
  helperVersion: label.optional(),
  capabilities: z.array(label).max(64).optional(),
});
export const Attached = z.strictObject({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  ...attachment,
  acceptedMethods: z.array(MethodSchema).max(25),
});
export const Heartbeat = z.strictObject(attachment);
export const Detach = z.strictObject({ ...attachment, reason: z.string().max(256).optional() });
export const Pull = z.strictObject(request);
export const Command = z.strictObject({ method: MethodSchema, params: z.unknown() })
  .refine(({ method, params }) => operations[method].input.safeParse(params).success, "Invalid CUA command parameters");
export const Respond = z.discriminatedUnion("ok", [
  z.strictObject({ ...request, ok: z.literal(true), result: boundedValue(RESPONSE_BYTES) }),
  z.strictObject({ ...request, ok: z.literal(false), error: z.string().min(1).max(2048) }),
]);
export const Control = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("command"), ...request }),
  z.strictObject({ type: z.literal("cancel"), ...request }),
  z.strictObject({ type: z.literal("detached"), ...attachment }),
]);

const unavailable = z.strictObject({});
export const definition = {
  id: PLUGIN_ID,
  methods: {
    attach: { input: Attach, output: Attached, errors: { unavailable } },
    detach: { input: Detach, output: ok, errors: { unavailable } },
    heartbeat: { input: Heartbeat, output: ok, errors: { unavailable } },
    pull: { input: Pull, output: Command, errors: { unavailable } },
    respond: { input: Respond, output: ok, errors: { unavailable, invalid_result: unavailable } },
  },
  events: { control: { schema: Control } },
} as const;

export type AttachInput = z.output<typeof Attach>;
export type Binding = z.output<typeof Heartbeat>;
export type PullInput = z.output<typeof Pull>;
export type RespondInput = z.output<typeof Respond>;
export type ControlSignal = z.output<typeof Control>;
