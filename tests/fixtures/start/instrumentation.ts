// register 횟수 (handler.js 초기화 시점 확인용)
export function register(): void {
  const g = globalThis as { __mextStartRegistered?: number }
  g.__mextStartRegistered = (g.__mextStartRegistered ?? 0) + 1
}
