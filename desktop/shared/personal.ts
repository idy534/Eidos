import type { ValidateFunction } from "ajv";
import * as validators from "./personal-validators.generated.js";
import type { PersonalContract, PersonalChanged, PersonalReplyDelta } from "./personal.generated.js";
export type * from "./personal.generated.js";

type Call<Request, Response> = { request: Request; response: Response };
export interface PersonalMethods {
  "personal/listActivities": Call<PersonalContract["listActivities"], PersonalContract["activities"]>;
  "personal/readActivity": Call<PersonalContract["readActivity"], PersonalContract["activityDetail"]>;
  "personal/read": Call<PersonalContract["read"], PersonalContract["snapshot"]>;
  "personal/send": Call<PersonalContract["send"], PersonalContract["receipt"]>;
  "personal/resolve": Call<PersonalContract["resolve"], PersonalChanged>;
  "personal/cancel": Call<PersonalContract["cancel"], PersonalChanged>;
  "personal/setCompleted": Call<PersonalContract["setCompleted"], PersonalChanged>;
  "personal/reset": Call<PersonalContract["reset"], PersonalChanged>;
}
type Check = (value: unknown) => boolean;
const checks: Record<keyof PersonalMethods, [Check, Check]> = {
  "personal/listActivities": [validators.isPersonalListActivities, validators.isPersonalActivities],
  "personal/readActivity": [validators.isPersonalReadActivity, validators.isPersonalActivityDetail],
  "personal/read": [validators.isPersonalRead, validators.isPersonalSnapshot],
  "personal/send": [validators.isPersonalSend, validators.isPersonalReceipt],
  "personal/resolve": [validators.isPersonalResolve, validators.isPersonalChanged],
  "personal/cancel": [validators.isPersonalCancel, validators.isPersonalChanged],
  "personal/setCompleted": [validators.isPersonalSetCompleted, validators.isPersonalChanged],
  "personal/reset": [validators.isPersonalReset, validators.isPersonalChanged],
};
export function isPersonalMethod(value: unknown): value is keyof PersonalMethods {
  return typeof value === "string" && Object.hasOwn(checks, value);
}
export function isPersonalRequest<K extends keyof PersonalMethods>(
  method: K,
  value: unknown,
): value is PersonalMethods[K]["request"] {
  return isPersonalMethod(method) && checks[method][0](value);
}
export function isPersonalResponse<K extends keyof PersonalMethods>(
  method: K,
  value: unknown,
): value is PersonalMethods[K]["response"] {
  return isPersonalMethod(method) && checks[method][1](value);
}
export const isPersonalChanged = validators.isPersonalChanged as ValidateFunction<PersonalChanged>;
export const isPersonalReplyDelta = validators.isPersonalReplyDelta as ValidateFunction<PersonalReplyDelta>;
