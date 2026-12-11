import { explode } from "./explode.ts"

document.getElementById("app")!.textContent = "board"
setTimeout(() => explode(42), 0)
