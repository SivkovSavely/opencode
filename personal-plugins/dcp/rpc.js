const sessionID = { type: "string", pattern: "^ses_[A-Za-z0-9_-]+$" }

export const Definition = {
  id: "dcp",
  events: {},
  methods: {
    get: {
      input: {
        type: "object",
        properties: { sessionID },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          sessionID,
          state: { type: "string", enum: ["available", "invalid", "missing", "unavailable"] },
        },
        required: ["sessionID", "state"],
        additionalProperties: true,
      },
    },
  },
}
