import type { ValidateFunction } from "ajv";
import * as validators from "./todos-validators.generated.js";
import type { TodoListData, TodoListSnapshot } from "./todos.generated.js";
export type * from "./todos.generated.js";
export const isTodoListSnapshot = validators.isTodoListSnapshot as ValidateFunction<TodoListSnapshot>;
export const isTodoListData = validators.isTodoListData as ValidateFunction<TodoListData>;
export const TODO_TOOL_NAME = "update_todos";
