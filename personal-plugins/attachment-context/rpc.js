const object = properties => ({
  type: "object", properties, required: Object.keys(properties), additionalProperties: false,
})
const target = {
  sessionID: { type: "string", pattern: "^ses" },
  messageID: { type: "string", pattern: "^msg_" },
}
const errors = { unavailable: { type: "null" } }
const attachment = {
  ordinal: { type: "integer" }, identity: { type: "string" }, excluded: { type: "boolean" },
}

export const Definition = {
  id: "experimental.attachmentContext",
  events: {},
  methods: {
    list: {
      input: object(target),
      output: object({ attachments: { type: "array", items: object(attachment) } }),
      errors,
    },
    set: {
      input: object({ ...target, ...attachment }),
      output: object(attachment),
      errors: { ...errors, stale: { type: "null" } },
    },
  },
}
