export const Definition = {
  id: "retry-now",
  events: {},
  methods: {
    release: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string", pattern: "^ses" },
          attempt: { type: "integer" },
          at: { type: "integer" },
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
