import { defineResource } from "@obov/mext"

export default defineResource({ uri: "docs://readme", description: "Readme", read: () => "# Readme\n" })
