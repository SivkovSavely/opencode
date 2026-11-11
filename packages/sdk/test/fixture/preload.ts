import { afterAll } from "bun:test"
import { suiteProfile } from "./suite-profile"

// Global.Path captures XDG roots on import. Install one profile before any test imports it.
const profile = await suiteProfile()
afterAll(() => profile[Symbol.asyncDispose]())
