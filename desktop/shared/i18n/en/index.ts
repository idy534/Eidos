// English for every key the desktop shows. The key is the Chinese source text.
import { shell } from "./shell.js";
import { app } from "./app.js";
import { personal } from "./personal.js";
import { composer } from "./composer.js";
import { workspace } from "./workspace.js";
import { agents } from "./agents.js";
import { activity } from "./activity.js";
import { automations } from "./automations.js";
import { settings } from "./settings.js";
import { greetings } from "./greetings.js";
import { state } from "./state.js";

export const en = {
  ...shell,
  ...app,
  ...personal,
  ...composer,
  ...workspace,
  ...agents,
  ...activity,
  ...automations,
  ...settings,
  ...greetings,
  ...state,
};
