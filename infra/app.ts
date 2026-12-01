import { App } from "aws-cdk-lib";
import { fileURLToPath } from "node:url";
import { SlotbookStack } from "./stack.js";

const app = new App();
new SlotbookStack(app, "Slotbook", {
  bundleDir: fileURLToPath(new URL("../dist", import.meta.url)),
  retainData: app.node.tryGetContext("retainData") !== "false",
  // Environment-agnostic on purpose: `cdk synth` works with no AWS account.
  // `cdk deploy` picks the account/region from the caller's credentials.
});
