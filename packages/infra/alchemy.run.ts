import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { kinhinRelay } from "./src/stack.ts";

// `alchemy deploy` and `alchemy dev` run this stack. State lives in the Cloudflare account, so a
// self-host deploy from alchemy.new needs nothing but a Cloudflare login.
export default Alchemy.Stack(
  "KinhinRelay",
  { providers: Cloudflare.providers(), state: Cloudflare.state() },
  kinhinRelay,
);
