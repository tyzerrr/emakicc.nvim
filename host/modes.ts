// Shift+Tab で切り替えるモードの順番。Claude Code の TUI と同じにする
// (https://code.claude.com/docs/en/permission-modes)。dontAsk は順番に入らない。
export type CycleOptions = { bypass: boolean; auto: boolean };

export function nextMode(current: string, opts: CycleOptions): string {
  const cycle = ["default", "acceptEdits", "plan"];
  if (opts.bypass) cycle.push("bypassPermissions");
  if (opts.auto) cycle.push("auto");
  const i = cycle.indexOf(current);
  return i < 0 ? "default" : cycle[(i + 1) % cycle.length];
}

// 分からないときは順番に入れておき、使えなければ Claude Code が断るのに任せる
export function autoModeAvailable(models: any[] | undefined, modelId: string | null): boolean {
  if (!modelId || !Array.isArray(models)) return true;
  const found = models.find((m) => m?.value !== "default" && (m?.resolvedModel === modelId || m?.value === modelId));
  return found ? found.supportsAutoMode === true : true;
}
