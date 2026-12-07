import { Rpc } from "@opencode/plugin/rpc";

const sessionID = { type: "string", maxLength: 104 } as const;
const view = { type: "string", minLength: 36, maxLength: 36 } as const;

export type Status = { text: string; unread: number; cursor: number; paused: boolean };
export const Alerts = Rpc.define({
  id: "agent-pr-alerts",
  methods: {
    status: {
      input: {
        type: "object", required: ["sessionID", "view", "idle", "leave"], additionalProperties: false,
        properties: { sessionID, view, idle: { type: "boolean" }, leave: { type: "boolean" } },
      },
      output: {
        type: "object", required: ["text", "unread", "cursor", "paused"], additionalProperties: false,
        properties: { text: { type: "string" }, unread: { type: "integer" }, cursor: { type: "integer" }, paused: { type: "boolean" } },
      },
    },
    action: {
      input: {
        type: "object", required: ["sessionID", "action", "value"], additionalProperties: false,
        properties: { sessionID, action: { enum: ["watch", "inbox", "ack", "list", "unwatch"] }, value: { type: "string", maxLength: 240 } },
      },
      output: {
        type: "object", required: ["text"], additionalProperties: false,
        properties: { text: { type: "string" } },
      },
    },
  },
  events: {},
});
