import { Rpc } from "@opencode/plugin/rpc"
import {
  DEFAULT_RAIL_SETTINGS,
  RAIL_ASSIGNMENT_STATUSES,
  RAIL_MAX_QUERY_LENGTH,
  RAIL_MAX_STATIONS,
  RAIL_MAX_STATION_ACTIVE,
  RAIL_PAGE_SIZE,
  RAIL_PUBLIC_ROLES,
  RAIL_RPC_ID,
  RAIL_SETTINGS_BOUNDS,
  RAIL_STATION_STATUSES,
} from "./settings.js"

export {
  DEFAULT_RAIL_SETTINGS,
  RAIL_ASSIGNMENT_STATUSES,
  RAIL_MAX_QUERY_LENGTH,
  RAIL_MAX_STATIONS,
  RAIL_MAX_STATION_ACTIVE,
  RAIL_PAGE_SIZE,
  RAIL_PUBLIC_ROLES,
  RAIL_RPC_ID,
  RAIL_SETTINGS_BOUNDS,
  RAIL_STATION_STATUSES,
}

const ERROR_SCHEMA = {
  type: "object",
  properties: {
    reason: { type: "string" },
  },
  required: ["reason"],
  additionalProperties: false,
}

export const RailRpc = Rpc.define({
  id: RAIL_RPC_ID,
  methods: {
    snapshot: {
      input: {
        type: "object",
        properties: {
          query: { type: "string", maxLength: RAIL_MAX_QUERY_LENGTH },
          offset: { type: "integer", minimum: 0 },
        },
        required: ["query", "offset"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          asOf: { type: "number" },
          settings: {
            type: "object",
            properties: {
              servedRetentionHours: {
                type: "integer",
                minimum: RAIL_SETTINGS_BOUNDS.servedRetentionHours.min,
                maximum: RAIL_SETTINGS_BOUNDS.servedRetentionHours.max,
              },
              autoRefreshSeconds: {
                type: "integer",
                minimum: RAIL_SETTINGS_BOUNDS.autoRefreshSeconds.min,
                maximum: RAIL_SETTINGS_BOUNDS.autoRefreshSeconds.max,
              },
              showAgent: { type: "boolean" },
              showElapsedTime: { type: "boolean" },
              highlightApprovals: { type: "boolean" },
            },
            required: [
              "servedRetentionHours",
              "autoRefreshSeconds",
              "showAgent",
              "showElapsedTime",
              "highlightApprovals",
            ],
            additionalProperties: false,
          },
          counts: {
            type: "object",
            properties: {
              orders: { type: "integer", minimum: 0 },
              cooking: { type: "integer", minimum: 0 },
              served: { type: "integer", minimum: 0 },
            },
            required: ["orders", "cooking", "served"],
            additionalProperties: false,
          },
          total: { type: "integer", minimum: 0 },
          cards: {
            type: "array",
            maxItems: RAIL_PAGE_SIZE,
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                column: { type: "string", enum: ["orders", "cooking", "served"] },
                stage: { type: "string" },
                stations: {
                  type: "array",
                  items: { type: "string" },
                },
                agent: {
                  anyOf: [{ type: "string" }, { type: "null" }],
                },
                createdAt: {
                  anyOf: [{ type: "number" }, { type: "null" }],
                },
                updatedAt: {
                  anyOf: [{ type: "number" }, { type: "null" }],
                },
                needsApproval: { type: "boolean" },
                blocked: { type: "boolean" },
                nodes: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      id: { type: "string" },
                      station: { type: "string" },
                      state: { type: "string" },
                    },
                    required: ["id", "station", "state"],
                    additionalProperties: false,
                  },
                },
              },
              required: [
                "id",
                "column",
                "stage",
                "stations",
                "agent",
                "createdAt",
                "updatedAt",
                "needsApproval",
                "blocked",
                "nodes",
              ],
              additionalProperties: false,
            },
          },
          stations: {
            type: "array",
            maxItems: RAIL_MAX_STATIONS,
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                status: { type: "string", enum: [...RAIL_STATION_STATUSES] },
                agent: {
                  anyOf: [{ type: "string" }, { type: "null" }],
                },
                capacity: {
                  anyOf: [{ type: "integer", minimum: 1, maximum: 64 }, { type: "null" }],
                },
                activeCount: { type: "integer", minimum: 0 },
                queuedCount: { type: "integer", minimum: 0 },
                needsApproval: { type: "boolean" },
                blocked: { type: "boolean" },
                active: {
                  type: "array",
                  maxItems: RAIL_MAX_STATION_ACTIVE,
                  items: {
                    type: "object",
                    properties: {
                      orderId: { type: "string" },
                      nodeId: { type: "string" },
                      status: { type: "string", enum: [...RAIL_ASSIGNMENT_STATUSES] },
                      agent: {
                        anyOf: [{ type: "string" }, { type: "null" }],
                      },
                      updatedAt: {
                        anyOf: [{ type: "number" }, { type: "null" }],
                      },
                      needsApproval: { type: "boolean" },
                      blocked: { type: "boolean" },
                    },
                    required: [
                      "orderId",
                      "nodeId",
                      "status",
                      "agent",
                      "updatedAt",
                      "needsApproval",
                      "blocked",
                    ],
                    additionalProperties: false,
                  },
                },
              },
              required: [
                "id",
                "status",
                "agent",
                "capacity",
                "activeCount",
                "queuedCount",
                "needsApproval",
                "blocked",
                "active",
              ],
              additionalProperties: false,
            },
          },
        },
        required: ["asOf", "settings", "counts", "total", "cards", "stations"],
        additionalProperties: false,
      },
      errors: {
        invalid_input: ERROR_SCHEMA,
        policy_denied: ERROR_SCHEMA,
        unavailable: ERROR_SCHEMA,
      },
    },
  },
  events: {},
})
