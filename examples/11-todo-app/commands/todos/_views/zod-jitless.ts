// ext-apps 번들 (app-with-deps) 안의 zod 는 객체 스키마를 만들 때 new Function("") 으로 JIT 가능 여부를 검사한다.
// 스키마는 모듈을 읽을 때 만들어지므로 App 생성자의 jitless 설정보다 먼저다 → 화면 CSP (unsafe-eval 없음) 에서 script-src eval 위반 1건.
// zod 는 전역 설정 globalThis.__zod_globalConfig 를 쓴다: ext-apps 보다 먼저 읽히는 이 모듈이 jitless 를 켠다 (todos.ts 의 첫 import)
const zod = globalThis as { __zod_globalConfig?: Record<string, unknown> }
zod.__zod_globalConfig = { ...zod.__zod_globalConfig, jitless: true }
