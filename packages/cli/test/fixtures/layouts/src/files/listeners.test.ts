// A test's own definitions are never registered on purpose: not reported
import { fn } from "../init";

export const scratch = fn({ handler: async () => 1 });
