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

const NULLABLE_STRING = { anyOf: [{ type: "string" }, { type: "null" }] }
const NULLABLE_NUMBER = { anyOf: [{ type: "number" }, { type: "null" }] }
const closed = (properties) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
})

const PR_STATE_SCHEMA = closed({
  state: { type: "string", enum: ["open", "merged", "closed", "unknown"] },
  checkedAt: NULLABLE_NUMBER,
  source: { type: "string", enum: ["forge", "cache", "unavailable"] },
  stale: { type: "boolean" },
})

// Optional on the wire: older servers do not send it, and older clients ignore it.
const PROGRESS_SCHEMA = {
  type: "object",
  properties: {
    claimed: { type: "boolean" },
    steps: {
      type: "array",
      items: closed({
        text: { type: "string" },
        status: { type: "string", enum: ["pending", "in_progress", "completed", "stopped"] },
        note: NULLABLE_STRING,
      }),
    },
    facts: { type: "array", items: { type: "string" } },
    title: NULLABLE_STRING,
    pr: { anyOf: [closed({ number: { type: "integer", minimum: 1 }, url: NULLABLE_STRING }), { type: "null" }] },
    prState: PR_STATE_SCHEMA,
    links: { type: "array", maxItems: 30, items: closed({ label: { type: "string" }, url: { type: "string" } }) },
    activity: {
      anyOf: [
        closed({
          state: { type: "string", enum: ["active", "idle", "unknown"] },
          count: { type: "integer", minimum: 0 },
          lastAt: NULLABLE_NUMBER,
          agents: { type: "array", items: closed({ role: { type: "string" }, title: { type: "string" } }) },
        }),
        { type: "null" },
      ],
    },
  },
  required: ["claimed", "steps", "facts", "title", "pr", "activity"],
  additionalProperties: false,
}

// Optional on the wire: older servers do not send it, and older clients ignore it.
const NULLABLE_NONNEG_INT = { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }] }
const NULLABLE_HOLD_REASON = { anyOf: [{ type: "string", maxLength: 64 }, { type: "null" }] }

const SUPERVISOR_SCHEMA = closed({
  status: { type: "string", maxLength: 32 },
  lastSeenAt: NULLABLE_NUMBER,
  lastEventAt: NULLABLE_NUMBER,
  estimatedTokens: NULLABLE_NONNEG_INT,
  compactions: { type: "integer", minimum: 0 },
  lastError: { anyOf: [{ type: "string", maxLength: 64 }, { type: "null" }] },
  knowledgePending: { type: "integer", minimum: 0 },
})

const DECISION_OPTION_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", maxLength: 64 },
    label: { type: "string", maxLength: 80 },
    description: { type: "string", maxLength: 160 },
    recommended: { type: "boolean" },
  },
  required: ["id", "label"],
  additionalProperties: false,
}

const DECISIONS_SCHEMA = {
  type: "array",
  maxItems: 50,
  items: {
    type: "object",
    required: ["id", "stationId", "orderId", "question", "options", "createdAt", "reason"],
    additionalProperties: false,
    properties: {
      category: { type: "string", enum: ["security", "product-purpose", "uncategorized"] },
      source: { type: "string", enum: ["program", "question", "generated"] },
      id: { type: "string", maxLength: 128 },
      stationId: { anyOf: [{ type: "string", maxLength: 64 }, { type: "null" }] },
      orderId: { anyOf: [{ type: "string", maxLength: 64 }, { type: "null" }] },
      question: { type: "string", maxLength: 400 },
      options: { type: "array", maxItems: 8, items: DECISION_OPTION_SCHEMA },
      createdAt: NULLABLE_NUMBER,
      reason: { anyOf: [{ type: "string", maxLength: 64 }, { type: "null" }] },
    },
  },
}

const PROGRAMS_SCHEMA = {
  type: "array",
  maxItems: 50,
  items: closed({
    programId: { type: "string", maxLength: 64 },
    name: { type: "string", maxLength: 160 },
    blueprint: { anyOf: [{ type: "string", maxLength: 64 }, { type: "null" }] },
    status: { type: "string", maxLength: 32 },
    currentStageIndex: { type: "integer", minimum: 0 },
    totalStages: { type: "integer", minimum: 0 },
    currentStageId: { anyOf: [{ type: "string", maxLength: 64 }, { type: "null" }] },
    pendingDecisions: { type: "integer", minimum: 0 },
    updatedAt: NULLABLE_NUMBER,
  }),
}
const AUTOMATION_SKIPS_SCHEMA = {
  type: "object",
  properties: {
    pull_request: { type: "integer", minimum: 0 },
    assigned: { type: "integer", minimum: 0 },
    label: { type: "integer", minimum: 0 },
    too_new: { type: "integer", minimum: 0 },
    already_tracked: { type: "integer", minimum: 0 },
    suppressed: { type: "integer", minimum: 0 },
    linked_pr: { type: "integer", minimum: 0 },
    blocked_by: { type: "integer", minimum: 0 },
    milestone: { type: "integer", minimum: 0 },
  },
  required: ["pull_request", "assigned", "label", "too_new", "already_tracked", "suppressed", "linked_pr"],
  additionalProperties: false,
}

const AUTOMATION_COUNTS_SCHEMA = closed({
  runs: NULLABLE_NONNEG_INT,
  agents: NULLABLE_NONNEG_INT,
  skips: NULLABLE_NONNEG_INT,
})

const AUTOMATION_CONTROLS_SCHEMA = closed({
  available: { type: "boolean" },
  mode: { type: "string", enum: ["head_session", "unavailable"] },
  reason: { anyOf: [{ type: "string", maxLength: 64 }, { type: "null" }] },
})

const AUTOMATIONS_SCHEMA = {
  type: "array",
  items: {
    type: "object",
    properties: {
      jobId: { type: "string", maxLength: 64 },
      kind: { type: "string", enum: ["agent", "deterministic"] },
      paused: { type: "boolean" },
      nextDue: NULLABLE_NUMBER,
      lastAttempt: NULLABLE_NUMBER,
      lastSuccess: NULLABLE_NUMBER,
      skipped: { type: "integer", minimum: 0 },
      lastError: { anyOf: [{ type: "string", maxLength: 64 }, { type: "null" }] },
      lockActive: { type: "boolean" },
      lockState: { anyOf: [{ type: "string", maxLength: 64 }, { type: "null" }] },
      activeOrderId: { anyOf: [{ type: "string", maxLength: 64 }, { type: "null" }] },
      activeSource: { anyOf: [{ type: "string", maxLength: 200 }, { type: "null" }] },
      history: {
        type: "array",
        maxItems: 20,
        items: {
          type: "object",
          properties: {
            runId: { type: "string", maxLength: 160 },
            at: { type: "number" },
            status: { type: "string", maxLength: 64 },
            reason: { anyOf: [{ type: "string", maxLength: 64 }, { type: "null" }] },
            orderId: { anyOf: [{ type: "string", maxLength: 64 }, { type: "null" }] },
            source: { anyOf: [{ type: "string", maxLength: 200 }, { type: "null" }] },
            issueNumber: { anyOf: [{ type: "integer", minimum: 1 }, { type: "null" }] },
            issueUrl: { anyOf: [{ type: "string", maxLength: 300 }, { type: "null" }] },
            skips: AUTOMATION_SKIPS_SCHEMA,
          },
          required: ["runId", "at", "status", "reason", "orderId", "source", "issueNumber", "skips"],
          additionalProperties: false,
        },
      },
      // Optional enrichment fields: older servers omit them, older clients ignore them.
      stations: { type: "array", maxItems: 64, items: { type: "string", maxLength: 64 } },
      cron: { anyOf: [{ type: "string", maxLength: 256 }, { type: "null" }] },
      zone: { anyOf: [{ type: "string", maxLength: 100 }, { type: "null" }] },
      catchupMs: NULLABLE_NONNEG_INT,
      repo: { anyOf: [{ type: "string", maxLength: 200 }, { type: "null" }] },
      activeIssueUrl: { anyOf: [{ type: "string", maxLength: 300 }, { type: "null" }] },
      counts: AUTOMATION_COUNTS_SCHEMA,
      controls: AUTOMATION_CONTROLS_SCHEMA,
    },
    required: [
      "jobId",
      "kind",
      "paused",
      "nextDue",
      "lastAttempt",
      "lastSuccess",
      "skipped",
      "lastError",
      "lockActive",
      "lockState",
      "activeOrderId",
      "activeSource",
      "history",
    ],
    additionalProperties: false,
  },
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
                replacedBy: { type: "string" },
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
                startedAt: NULLABLE_NUMBER,
                needsApproval: { type: "boolean" },
                blocked: { type: "boolean" },
                holdReason: NULLABLE_HOLD_REASON,
                nodes: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      id: { type: "string" },
                      station: { type: "string" },
                      state: { type: "string" },
                      holdReason: NULLABLE_HOLD_REASON,
                      progress: PROGRESS_SCHEMA,
                      lane: { type: "string", enum: ["orders", "cooking", "served"] },
                      phase: { type: "string" },
                      nodeStage: { type: "string" },
                      dependsOn: { type: "array", items: { type: "string" } },
                      waitingOn: { type: "array", items: { type: "string" } },
                      dismissed: { type: "boolean" },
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
                supervisor: SUPERVISOR_SCHEMA,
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
          automations: AUTOMATIONS_SCHEMA,
          decisions: DECISIONS_SCHEMA,
          programs: PROGRAMS_SCHEMA,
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
  events: {
    changed: {
      schema: {
        type: "object",
        properties: {
          profile: { type: "string", maxLength: 32 },
          rev: NULLABLE_NONNEG_INT,
        },
        required: ["profile", "rev"],
        additionalProperties: false,
      },
    },
  },
})
