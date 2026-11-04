import { defineResource } from "@obov/mext"

export default defineResource({
  uri: "docs://readme",
  title: "Readme",
  description: "Project readme",
  mimeType: "text/markdown",
  read: () => "# Readme\n",
})
