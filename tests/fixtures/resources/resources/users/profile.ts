import { defineResource } from "@obov/mext"

export default defineResource({
  uri: "users://{id}/profile",
  title: "User profile",
  description: "User profile as JSON",
  scopes: ["users:read"],
  subscribe: true,
  list: () => [
    { uri: "users://usr_2/profile", name: "usr_2" },
    { uri: "users://usr_1/profile", name: "usr_1", title: "First user" },
  ],
  complete: { id: () => ["usr_1", "usr_2"] },
  read: ({ id }) => ({ id, kind: "profile" }),
})
