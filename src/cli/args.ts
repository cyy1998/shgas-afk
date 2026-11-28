export function parsePositiveInt(name: string, raw: string): number {
  const value = Number(raw);
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(value)) {
    throw new Error(`参数 ${name} 必须为安全范围内的正整数，收到 ${JSON.stringify(raw)}。`);
  }
  return value;
}
