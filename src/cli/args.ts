export const workItemOptions = { issue: { type: "string" }, spec: { type: "string" } } as const;

export function parsePositiveInt(name: string, raw: string): number {
  const value = Number(raw);
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(value)) {
    throw new Error(`参数 ${name} 必须为安全范围内的正整数，收到 ${JSON.stringify(raw)}。`);
  }
  return value;
}

export function parseWorkItemNumber(flags: { issue?: string; spec?: string }): number | undefined {
  const issue = flags.issue === undefined ? undefined : parsePositiveInt("--issue", flags.issue);
  const spec = flags.spec === undefined ? undefined : parsePositiveInt("--spec", flags.spec);
  if (issue !== undefined && spec !== undefined && issue !== spec) {
    throw new Error("--issue 与 --spec 必须指向同一议题。");
  }
  return issue ?? spec;
}
