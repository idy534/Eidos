import type { ValidateFunction } from "ajv";
import * as validators from "./background-tasks-validators.generated.js";
import type {
  BackgroundTaskChangedNotice, BackgroundTaskList, BackgroundTaskPromoteResult, BackgroundTaskSummary,
} from "./background-tasks.generated.js";
export type * from "./background-tasks.generated.js";
export const isBackgroundTaskList = validators.isBackgroundTaskList as ValidateFunction<BackgroundTaskList>;
export const isBackgroundTaskSummary = validators.isBackgroundTaskSummary as ValidateFunction<BackgroundTaskSummary>;
export const isBackgroundTaskChangedNotice = validators.isBackgroundTaskChangedNotice as ValidateFunction<BackgroundTaskChangedNotice>;
export const isBackgroundTaskPromoteResult = validators.isBackgroundTaskPromoteResult as ValidateFunction<BackgroundTaskPromoteResult>;
