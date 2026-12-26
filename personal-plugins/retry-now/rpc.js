export const Definition = {
  id: "retry-now",
  events: {},
  methods: {
    release: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string", pattern: "^ses_[A-Za-z0-9_-]+$" },
          attempt: { type: "integer", minimum: 1 },
          at: { type: "integer", minimum: 0 },
        },
        required: ["sessionID", "attempt", "at"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { accepted: { type: "boolean" } },
        required: ["accepted"],
        additionalProperties: false,
      },
    },
  },
}
