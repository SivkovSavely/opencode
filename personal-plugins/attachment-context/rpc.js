const object = properties => ({
  type: "object", properties, required: Object.keys(properties), additionalProperties: false,
})
const target = { sessionID: { type: "string" }, messageID: { type: "string" } }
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
    },
    set: { input: object({ ...target, ...attachment }), output: object(attachment) },
  },
}
