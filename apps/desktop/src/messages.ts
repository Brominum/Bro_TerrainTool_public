// The messages of the status bar and its log. result: the job is done (the default). warning: the job did a part, or the user must do
// something first. error: the job stopped.
export type Level = "result" | "warning" | "error";
export type Say = (text: string, level?: Level) => void;
export const LEVEL_ICON: Record<Level, string> = { result: "information-line", warning: "alert-line", error: "error-warning-line" };
