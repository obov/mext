import { defineResource } from "@obov/mext"

export default defineResource({
  uri: "users://{id}/{section}",
  description: "Any user section",
  read: ({ id, section }) => ({ id, section, kind: "section" }),
})
