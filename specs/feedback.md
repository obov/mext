# feedback — 에이전트가 보내는 개선 요청

미구현: §9.2 의 inspect "installFeedback was not called" 표시 (계획 = git log --grep "spec.feedback.plan").
구현됨: §1 ~ §8, §9.1 · §9.2.

에이전트가 명령어를 쓰다 막히거나 돌아갔을 때 (실패 · 헷갈리는 설명 · 없는 기능) 그 경험을 도입 프로젝트가 정한 형식으로
도입 프로젝트가 정한 곳 (GitHub issue · DB · 파일 · webhook) 에 보낸다. 도입 프로젝트가 켤 때만 동작한다 (opt-in).

배경

```text
문제          에이전트는 불친절한 오류 · 헷갈리는 설명 · 빠진 필터를 우회하고 결국 답을 낸다. 아무도 보고하지 않는다 ("silent detour")
MCP 사양      2026-07-28 에 해당 기능 없음. logging = 서버 → 클라이언트 방향, sampling · roots = Deprecated
논의          modelcontextprotocol discussion #2369 (feedback capability 제안, Ideas 단계) · Agent Change Requests 초안 (Events 위 확장)
현장 방식     서버의 피드백 도구 (mcp-tool-feedback · zenml report_feedback · Em See Pea · send/list/resolve). 프로토콜 변경 없이 지금 동작
현장 교훈     ① 도구 설명이 모델에 닿아야 쓴다. 지연 로딩 · 목록 안에 묻힌 도구 = 0건
              ② 사람이 있는 세션에서는 사람에게 말한다 → 무인 실행에서 가장 효과
              ③ 서버가 중복을 합친다 · 받은 내용은 데이터 (지시 아님) · 비밀 금지 · 읽는 담당자 필요
결정          mext = 서버 도구 방식 (명령어). 표준이 생기면 §10 으로 연결. 화면 (MCP Apps) 오류 = §9
```

## 1. 설정

```ts
// mext.config.ts
import { defineConfig } from "@obov/mext"
import { email, route, githubIssueLink } from "@obov/mext/feedback"

export default defineConfig({
  feedback: {
    sink: route([                                                       // 필수 (§5). 함수 하나도 가능
      { when: (r) => r.report.severity === "blocker", sink: callOnDuty },   // 도입 프로젝트 함수 (전화 · SMS, §5.3)
      { sink: email({ to: "dev@acme.com", send: (mail) => resend.emails.send(mail) }) },  // 그 외 = 메일
    ]),
    input: "structured",            // 선택. "structured" (기본) · "free" · zod object (§2 입력 형식)
    fields: z.object({ customerImpact: z.enum(["none", "some", "blocked"]).optional() }), // 선택. structured 에 더할 필드 (§2)
    namespace: "feedback",          // 선택. 기본 "feedback" → 명령어 ID feedback.send
    approval: false,                // 선택. true = 보내기 전 사람 확인 (§6)
    hints: { tool: true, errors: true, instructions: true },   // 선택. 기본 전부 true (§4)
    context: { principal: true },   // 선택. false = principal.id 를 싣지 않는다 (§3)
    dedupe: { windowMs: 86_400_000 },  // 선택. state.store 필요 (§7)
    rateLimit: { perPrincipal: 20, windowMs: 3_600_000 },   // 선택 (§7)
    onerror: (error) => {},         // 선택. sink 예외 보고. 기본 stderr 1줄
  },
})
```

```text
없음          feedback 설정 없음 = 명령어 · 힌트 · 영수증 모두 없음 (지금과 같은 동작 · 응답 바이트)
true          feedback: true = mext dev 에서만 기본 sink (.mext/dev/feedback.jsonl + stderr 1줄). mext types · openapi · api check 도 같은 명령어로 본다
              build · serve · run = 빌드 · 로드 오류 FEEDBACK_DEV_ONLY (운영 sink 를 정하지 않고 배포하지 않게)
형식 검사     설정 로드 시. sink = 함수 (내장 sink · route 도 함수를 돌려준다, 인자 오류 = 만들 때 TypeError), input = "structured" · "free" · zod object, fields = zod object, namespace = 명령어 ID 규칙
ID 충돌       commands/ 에 같은 ID (feedback.send, 별칭 포함) 가 있으면 빌드 오류 FEEDBACK_CONFLICT + namespace 안내 (mext dev · serve · run = 로드 오류)
빌드          manifest commands[].module = "mext:feedback" (모듈 파일 없음). mext start · handler.js · 로컬 bin = 번들한 config.feedback 으로 만든다
```

## 2. 명령어 feedback.send

mext 가 만드는 명령어 1개. 일반 명령어와 같은 경로 (invoke 경계) 로 실행된다 → 모든 표면 (MCP HTTP · stdio · mext run · 고객 CLI · 타입 client · HTTP API) 에서 같다.

입력 형식 = 설정 input. 개발자가 받고 싶은 만큼만 에이전트에게 묻는다.

```text
"structured"  기본. 아래 기본 필드 + fields. 분류 · 심각도로 경로 (§5.3) · 중복 (§7) 이 정확하다
"free"        { message: string (8000자), command?: string, ref?: string }. 에이전트가 자유롭게 쓴다
              fingerprint = command + failure.code (분류 없음). report = { message, command? }
zod object    도입 프로젝트 스키마로 기본 필드를 대체. ref · command 는 이름이 같으면 mext 가 §3 · §4 대로 해석, 없으면 mext 가 ref 를 더한다
              fingerprint = command + failure.code. fields 와 함께 쓰면 설정 오류
설명          스키마 필드의 description (zod .describe) 이 그대로 도구 입력 설명이 된다 → 에이전트가 무엇을 써야 하는지 개발자가 정한다
```

기본 필드 (input "structured")

```ts
{
  summary: string                                   // 한 줄 (200자)
  category: "bug" | "confusing" | "missing" | "inefficient"
  severity: "blocker" | "workaround" | "minor"      // workaround = 결국 해냈지만 돌아감 (silent detour)
  command?: string                                  // 관련 명령어 ID (§3 command 판정)
  expected?: string                                 // 기대한 것
  actual?: string                                   // 실제로 일어난 것
  proposedFix?: string                              // 제안 (설명 · 매개변수 · 새 명령어)
  ref?: string                                      // 실패 영수증 (§4). 오류 응답의 feedback.ref 를 그대로
  ...fields                                         // 설정 fields (도입 프로젝트 형식). 기본 필드와 이름이 겹치면 설정 오류
}
```

```text
설명          명령어 description = "Report a problem or missing capability in this server to its maintainers. …"
              + 비밀 · 개인정보 · 사용자 데이터 원문을 넣지 말 것 + 사용자 프로젝트는 일반 용어로
category      #2369 분류와 대응: bug = reliability, confusing = usability · documentation, missing = capability_gap, inefficient = efficiency
길이          문자열 필드마다 상한 (summary 200 · 나머지 4000). 넘으면 INVALID_ARGUMENT
readOnly      false (감사 대상, §8). destructive false. scopes 없음. anonymous = PERMISSION_DENIED (mext.md §4: anonymous 는 readOnly 만)
              → auth 없는 HTTP 서버에서는 쓸 수 없다. 로컬 (mext run · stdio) · 인증 서버에서 동작
expose        기본 모든 표면. 설정 expose 로 좁힌다 (§4 표면별 노출 규칙 그대로)
help          help 목록 · tools/list · manifest 에 일반 명령어로 나타난다. tools: "command" = 도구 1개
```

응답 (에이전트가 받는 값)

```ts
{
  status: "recorded" | "draft" | "duplicate"
  id?: string           // sink 가 정한 ID (issue 번호 · DB id)
  url?: string          // draft = 사용자가 열어 제출할 링크, recorded = 기록 위치
  message: string       // 에이전트가 사용자에게 전할 문장 (예: "링크를 열어 내용을 확인한 뒤 제출하세요. 공개 issue 입니다")
}
```

## 3. mext 가 붙이는 맥락

에이전트가 쓰지 않는다. mext 가 실행 경계에서 채운다 → 에이전트가 틀리게 적거나 지어낼 수 없다.

```ts
interface FeedbackReport {
  id: string                       // mext 가 만든 ID (ULID)
  at: string                       // ISO 8601
  source: "agent" | "view"          // agent = feedback.send, view = 화면 오류 (§9)
  fingerprint: string              // structured = category + command + failure.code 해시, free · zod = command + failure.code (§7 중복)
  report: Record<string, unknown>  // 검증된 에이전트 입력 (ref 제외). 모양 = 입력 형식 (§2)
  context: {
    server: { name: string; version: string; manifestHash: string }   // 어느 빌드에서
    surface: string                // ctx.caller.surface
    transport: "local" | "http" | "stdio"
    actor?: Actor                  // human · agent (ctx.caller.actor)
    client?: ReportedClient        // 자가 신고 클라이언트 (이름 · 버전)
    principal?: { id: string; kind: "local" | "token" | "anonymous" }   // 설정 context.principal: false = 없음
    traceId?: string
    command?: { id: string; known: boolean; readOnly?: boolean; hidden?: boolean }
    failure?: { command: string; code: string; at: string; traceId?: string; surface: string }   // 검증된 영수증 (§4)
    view?: { resourceUri: string; viewHash: string; host?: { name: string; version: string } }   // source view (§9). 화면 자가 신고
  }
}
```

```text
command       report.command 를 registry 로 판정. 정식 ID · 별칭 = known true + 정식 ID
              없는 ID = known false (원문 유지) → 그 자체로 "missing" 신호 (에이전트가 있으리라 기대한 이름)
              그 호출자에게 숨긴 명령어 (expose) = known false 와 같게 보인다 (존재를 드러내지 않는다). sink 에는 hidden true
failure       ref 가 유효할 때만 (§4). 무효 · 만료 · 다른 principal = failure 없음 + 기록은 계속 (오류로 막지 않는다)
제외          토큰 원문 · claims · scopes · 실패한 호출의 입력 · 결과. 실패 호출 입력이 필요하면 sink 가 traceId 로 audit 을 조회
```

## 4. 발견 경로 (힌트) · 실패 영수증

현장 교훈 ①: 에이전트가 도구 설명을 보지 못하면 보내지 않는다. mext 는 도구 설명 · 오류 응답을 직접 만들므로 세 곳에 넣는다.

```text
hints.tool          execute · split 도구 description 끝에 1줄
                    "If a command fails, is confusing, or something you need is missing, report it with the \"feedback.send\" command
                    (pass feedback.ref from the error when there is one)." split = mutate 에만 (query 는 읽기 전용이라 feedback.send 를 부를 수 없다)
                    tools: "command" = feedback.send 도구 자체 description 으로 충분 (추가 없음)
hints.instructions  mcp.instructions 끝에 같은 1줄 (initialize · server/discover). 도입 프로젝트 instructions 뒤에 붙인다
hints.errors        오류 응답 본문에 feedback 키 (아래)
```

실패 영수증 (ref). 오류 응답이 곧 "무엇이 실패했는지" 의 증거다. 에이전트에게 다시 쓰게 하지 않고 서명된 조각으로 넘긴다.

```text
대상          invoke 가 오류로 끝난 호출: error 전부 · denied 의 PERMISSION_DENIED · APPROVAL_REQUIRED · INVALID_ARGUMENT · UNKNOWN_COMMAND
              (INVALID_ARGUMENT · UNKNOWN_COMMAND = 헷갈림의 가장 직접적인 신호라 포함. 감사 §11.1 과 다르다)
              INPUT_DECLINED (사람이 거절) · INTERRUPTED (취소) · 입력 대기 라운드 · feedback.send 자신의 오류 = 없음
              anonymous 호출자 = 없음 (feedback.send 를 부를 수 없다, §2)
본문          MCP structuredContent.error · CLI --json 에 키 하나 추가
              { code, message, ...details, feedback: { command: "feedback.send", ref: "<token>" } }
              CLI 사람용 출력 = 없음. 고객 CLI · mext run --url = 서버 본문 그대로 (mext.md §5)
token         "f1.<claims>.<mac>". HMAC-SHA256 서명 (16바이트). 키 = HMAC(config.secret > MEXT_SECRET, "mext.feedbackRef") (MRTR 과 같은 원천,
              용도 분리), 둘 다 없으면 프로세스별 임의 키. 내용 = command · code · at · surface · traceId · principal.id 해시 · 만료 (1시간).
              base64url, 300바이트 이하. 저장소 없음 (stateless). manifestHash 는 넣지 않는다 (feedback.send 가 context.server 에 싣는다)
검증          feedback.send 에서 서명 · 만료 · principal 일치 확인 → context.failure. 다른 principal 의 ref = 무효 (재사용 · 위조 방지)
              다중 인스턴스 = secret 공유 (MRTR 과 같은 조건). 임의 키 = 재시작 후 ref 무효 (기록은 됨, failure 만 없음)
숨김          expose 로 feedback.send 를 숨긴 표면 = 오류 본문에 feedback 키 없음
details 키    영수증이 붙으면 도입 프로젝트 CommandError details 의 feedback 키를 덮어쓴다 (code · message 와 같은 예약)
```

## 5. 전달 (sink · 형식 · 경로)

받는 쪽은 세 가지를 정한다: **무엇으로 받나 (전달)** · **어떤 모양으로 받나 (형식)** · **어떤 보고를 어디로 (경로)**.
mext 는 메일 · 전화 · 메신저 업체에 의존하지 않는다 (audit · state 와 같은 원칙). 업체 호출은 도입 프로젝트가 주입한 함수가 한다.

### 5.1 sink

```ts
type FeedbackSink = (report: FeedbackReport, ctx: { signal: AbortSignal; occurrences: number; render: Render }) =>
  Promise<{ status: "recorded" | "draft"; id?: string; url?: string; message?: string } | void>
// occurrences = §7 (dedupe 없음 = 1). render = §5.2
```

```text
반환          void = { status: "recorded" }. message 없음 = status 별 기본 문장
예외          응답 = EXECUTION_ERROR "feedback could not be delivered" (에이전트에게 원인 미전달) + onerror (기본 stderr 1줄) + onCommandError
시점          응답 전에 await. 실행 시간 상한 = 명령어 일반 규칙 (progress keepalive)
자유          sink = 아무 함수. 메일 · 전화 · Slack · DB · 사내 티켓 무엇이든. 아래 내장 sink 는 자주 쓰는 모양의 지름길
```

### 5.2 형식 (render)

보고 1건 → 받는 매체에 맞는 글. 내장 sink 는 모두 render 를 거친다. 도입 프로젝트 sink 는 ctx.render 로 같은 결과를 쓴다.

```ts
type Render = (report: FeedbackReport, as: "text" | "markdown" | "html" | "short") => { subject: string; body: string }
```

```text
text          메일 본문 · 로그. 요약 → 기대 · 실제 · 제안 → 맥락 (server · command · failure.code · client)
markdown      GitHub issue · Slack
html          메일 HTML 본문
short         한 줄 (160자). SMS · 음성 안내 · 알림 제목. "[blocker] users.get: INVALID_ARGUMENT — <summary>"
free 입력     body = message 원문 + 맥락. subject = message 첫 줄
zod 입력      body = 필드 이름: 값 목록 + 맥락
template      내장 sink 마다 선택 옵션 template: (report, as) => { subject, body } 로 대체 (개발자 자유 형식)
principal     render 결과에 principal.id 를 넣지 않는다 (사람이 읽는 글이 외부로 나간다). 필요하면 template 에서 직접
```

### 5.3 경로 (route)

```ts
route([
  { when: (r) => r.report.severity === "blocker", sink: callOnDuty },
  { when: (r) => r.report.category === "missing", sink: githubIssueLink({ repo }) },
  { sink: email({ to, send }) },            // when 없음 = 나머지 전부
], { mode: "first" })                        // first (기본) = 처음 맞는 하나 · all = 맞는 것 전부
```

```text
when          (report) => boolean | Promise<boolean>. 맥락 (§3) 전부 사용 가능 (surface · actor · failure.code …)
기본 경로     마지막 항목은 when 없음 (나머지 전부) 이어야 한다. 아니면 설정 오류 (어느 보고도 버려지지 않게)
all 응답      마지막 sink 의 반환값. 하나라도 예외 = 나머지는 계속, 응답 = EXECUTION_ERROR (sink 예외와 같다)
```

### 5.4 내장 sink (`@obov/mext/feedback`)

저장소 · 메일 · 전화 업체 의존 없음 (fetch · fs 만).

```text
email({ to, from?, send, as?, template? })
              메일. 업체 · SMTP 는 send 로 주입: send({ to, from?, subject, text, html? }, signal) (Resend · SES · nodemailer 등)
              as = "text" (기본) · "html" (text 도 함께). status recorded
mailto({ to, template? })
              보내지 않는다. 미리 채운 mailto: 링크 (status draft). 서버에 메일 비밀이 없는 공개 배포용. 2000자 넘으면 본문 잘림 + message 에 전체
githubIssueLink({ repo, labels?, template? })
              보내지 않는다. 미리 채운 new issue URL (status draft). 토큰 · 인프라 불필요, 사람이 보고 제출
              URL 8000자 상한: 넘으면 본문을 줄이고 "잘림" 줄 + 응답 message 에 전체 본문. 공개 배포 서버의 기본 권장
githubIssue({ repo, token, labels?, template?, apiUrl? })
              GitHub REST 로 issue 생성 (status recorded, id = 번호, url). 공개 저장소면 approval 권장 (§6)
webhook(url, { headers?, as?, template? })
              POST. 기본 = FeedbackReport JSON, as 지정 = { subject, body }. Slack · 사내 수집기 · 전화 연동 (PagerDuty 등). 2xx 외 = 예외
jsonl(path)   한 줄 = FeedbackReport JSON. 로컬 · 개발 · 사내
route(rules, { mode? })   §5.3
```

전화 · SMS · 메신저 = 내장 없음. 업체 (Twilio · PagerDuty · 카카오 알림톡 …) 마다 API · 인증이 달라 도입 프로젝트 함수로 한다.

```ts
// 예: 심각한 보고만 전화
const callOnDuty: FeedbackSink = async (report, { render }) => {
  const { body } = render(report, "short")                       // 음성으로 읽을 한 줄
  await twilio.calls.create({ to: ONCALL, from: LINE, twiml: `<Response><Say language="ko-KR">${escapeXml(body)}</Say></Response>` })
}
```

## 6. 사람 확인 (approval)

```text
approval: true   feedback.send = needsApproval: true. 승인 규칙 (mext.md §4 승인) 그대로
                 ask 표면 = MRTR elicitation 으로 요약 · 본문을 보여주고 확인, CLI = 프롬프트 · --yes
                 client 표면 = 확인 표시 있을 때만
                 거절 = INPUT_DECLINED (보내지 않음, 영수증 없음)
조건식           approval: (input, ctx) => boolean = needsApproval 조건식. input = 검증된 에이전트 입력 (예: severity blocker 만 확인)
기본 false       githubIssueLink 는 사람이 링크에서 제출하므로 확인이 이미 있다
```

## 7. 중복 · 남용 제한

```text
dedupe        state.store 필요 (없으면 설정 오류, 코드로 만든 Registry = TypeError). 키 "mext:feedback:<fingerprint>"
              창 = 첫 보고 (sink 성공) 부터 windowMs. sink 실패 = 기록 안 함 (다음 보고가 다시 보낸다)
              창 안의 같은 fingerprint = sink 호출 없이 { status: "duplicate", id, url } (첫 보고의 sink 반환값) + 합친 수 증가
              합친 수 = 창이 끝난 뒤 같은 fingerprint 의 다음 보고 때 sink ctx.occurrences (그동안 합친 수 + 1). 기록 보관 = windowMs × 8
              (그보다 늦은 다음 보고 = occurrences 1) · 선택 훅 onDuplicate(fingerprint, count) = 중복마다, count = 첫 보고 뒤 합친 수
rateLimit     principal.id (해시) 별 고정 창 windowMs 안 perPrincipal 건. dedupe 보다 먼저 센다 (중복도 1건)
              넘으면 RATE_LIMITED { command, retry_after_ms } (mext 예약 code). HTTP API = 429 + Retry-After (초), CLI exit 1
              감사 = denied. 영수증 없음 (feedback.send 자신의 오류)
              state.store 있으면 공유, 없으면 프로세스 메모리 (단일 인스턴스 정확, 다중 인스턴스 = 인스턴스별)
              기본 = { perPrincipal: 20, windowMs: 1시간 }. false = 끔
```

## 8. 다른 기능과의 관계

```text
감사 (§11.1)   feedback.send = readOnly 아님 → audit sink 에 일반 이벤트 (input = report, 가림 규칙 동일)
관측 (§11)     span mext.command feedback.send. onCommandError = sink 예외만 (EXECUTION_ERROR)
expose · scopes 도입 프로젝트가 표면 · 권한을 일반 명령어처럼 제한
타입 client    call("feedback.send", …) 타입 생성 (typegen) 에 포함
플러그인 묶음  미결: Claude · OpenAI target 의 skill 문서에 feedback 안내 1줄을 넣을지
dev            feedback: true = .mext/dev/feedback.jsonl + stderr 1줄 "feedback: <category> <summary>". 개발 중 에이전트 피드백을 바로 본다
               mext inspector 표시 = 미결
```

## 9. 화면 (MCP Apps) 오류

ui 명령어 (specs/apps.md) 의 화면은 호스트 iframe 안에서 돈다. 화면 안 오류는 모델도 서버도 보지 못한다.
화면 ↔ 호스트 대화에 서버는 참여하지 않는다 (apps.md §2). 그래서 §2 ~ §4 (에이전트가 보고) 만으로는 빠진다.

```text
종류                           보는 곳        서버가 아나   처리
화면발 tools/call 실패          화면 (isError)  예 (invoke)   영수증 (§4) 이 이미 오류 본문에 있다 → 화면 런타임이 그대로 전달
화면 JS 예외                    화면           아니오        error · unhandledrejection 포착
결과 모양 불일치                화면           아니오        화면 코드가 reportViewError 로 보고 (또는 예외로 포착)
CSP 위반                        화면           아니오        securitypolicyviolation 포착 (차단된 origin · 지시어만)
호스트 거부                     화면           아니오        callServerTool 의 JSON-RPC 오류 (visibility 거부 · 미지원 메서드)
사람이 겪는 불편                사람           아니오        화면의 신고 버튼 → reportProblem (kind user)
화면이 아예 안 뜸               아무도         아니오        잡지 못한다 (초기화 전 크래시 · 호스트 렌더 거부). 한계. 사전 검증 = mext inspect 시나리오 (apps.md §10.9)
```

에이전트 보고와 성격이 다르다. 화면 오류 = 기계 보고 (Sentry 같은 오류 수집), 에이전트 보고 = 판단이 담긴 개선 요청. 같은 sink · route 로 받고 source 로 나눈다.

포착 (window.onerror · unhandledrejection) 자체는 웹의 전통 방식이다. mext 는 포착을 새로 만들지 않는다 (최소 포착기 + 기존 SDK 연결).
mext 가 맡는 것 = iframe (MCP Apps 샌드박스) 이라서 전통 방식이 깨지는 지점.

### 9.1 iframe 이라서 다른 점

근거 = ext-apps spec.types (2026-01-26): sandbox proxy · hostCapabilities (serverTools · logging · sandbox.csp) · ui/resource-teardown · hostInfo · hostContext.

```text
지점            전통 웹 앱                              MCP Apps iframe                                         mext 의 답
나갈 길         SDK 가 수집 서버로 직접 fetch · beacon   기본 CSP connect-src 'none'. connectDomains 선언 +       postMessage → 호스트 → tools/call → 내 서버 (feedback.view).
                                                        호스트 승인 (hostCapabilities.sandbox.csp, 선언보다 좁을 수 있다)   CSP 선언 없이 동작. 서버 sink 가 Sentry 등으로 중계 (9.3)
                                                        필요. 호스트 logging (notifications/message) 은 호스트에서 끝난다 (개발자에게 안 온다)
                                                        도구 중계도 호스트 선택 (hostCapabilities.serverTools)
수명            beforeunload · pagehide 에 비우기       호스트가 iframe 을 언제든 만들고 버린다. 대화 스크롤 · 다시 그림     즉시 전송 (모으지 않는다) + ui/resource-teardown 때 남은 큐 비우기
                                                        origin = 대화별 (기본) → 저장소에 남겼다 다음 로드에 보내기 불가
환경            user agent · URL                        호스트가 변수: 같은 화면이 Claude · ChatGPT · VS Code 에서 다르게 동작   context.view.host = hostInfo · hostCapabilities 요약 · hostContext
                                                        (_meta 버림 · 승인 CSP 차이 · displayMode · theme)                     (displayMode · theme · locale · platform). 호스트 탓 · 앱 탓 구분
스택 해석       소스맵을 수집 서버에 업로드              단일 파일 인라인 번들 · srcdoc · 샌드박스 origin → 스택이              mext 가 번들을 만든다 → 빌드 때 소스맵을 서버 쪽에 보관
                                                        about:srcdoc · 한 HTML 의 줄 번호                                      (.mext/ui/*.map, 화면에 싣지 않음, viewHash 로 연결) → 서버가 원본 위치로 해석
사용자 식별     쿠키 · 로그인 세션                      서드파티 iframe 이라 쿠키 없음                                          호스트가 중계한 tools/call 에 사용자 토큰 → principal 이 서버 인증 값 (자가 신고 아님)
옆의 AI         없음                                    대화 안의 화면. 모델이 다음 턴에 볼 수 있다 (ui/update-model-context)   notifyModel: 에이전트가 알고 우회 · 설명 · feedback.send
신뢰            자기 도메인 스크립트                    호스트가 중간에 있다. 화면 보고를 서버가 검증할 수 없다                 자가 신고로 취급. ref (§4) · principal 만 검증 값
```

설정

```ts
feedback: {
  sink,
  view: {                           // 선택. 없음 = 화면 오류 수집 없음 (번들 바이트 불변)
    capture: ["error", "rejection", "tool", "csp"],   // 기본 전부
    stack: true,                    // false = stack 을 싣지 않는다
    notifyModel: false,             // true = ui/update-model-context 로 모델에게도 1줄 (아래)
    maxPerLoad: 10,                 // 화면 1회 로드당 보내는 상한
  },
}
```

### 9.2 구성

```text
조기 포착기    mext 가 화면 번들 (apps.md §9) 의 <head> 맨 앞 (없으면 <html> · doctype 뒤) 에 고정 classic script 1개 주입
               (약 1KB, 결정적 번들 유지). 명령어마다 (같은 entry 도 resourceUri 가 달라서) 넣는다.
               도입 프로젝트 스크립트보다 먼저 error · unhandledrejection · securitypolicyviolation 를 받아 메모리 큐에 쌓는다.
               postMessage 를 직접 쓰지 않는다 (화면의 App 연결과 충돌하지 않게). 상수 = window.__mextFeedback
               { v: viewHash, u: resourceUri, t: feedback.view ID, c: capture, s: stack, m: maxPerLoad, n: notifyModel }
               viewHash = sha256(resourceUri + 포착기 없는 번들 HTML) 앞 16자. 포착기를 빼면 view 설정 없는 번들과 바이트가 같다
연결 헬퍼      @obov/mext/ui 의 installFeedback(app) (반환 = 해제). 화면 코드가 ext-apps App 연결 뒤 1회 호출.
               App 은 구조 타입 (ext-apps 에 의존하지 않는다). 포착기 없음 (view 설정 없음) = 아무것도 하지 않는다
               큐를 비우고 이후 오류를 feedback.view 로 보낸다 (app.callServerTool). app.callServerTool 을 감싸
               isError 결과 · JSON-RPC 오류를 kind tool 로 보고 (결과 본문의 feedback.ref 를 함께 → 서버가 검증, §4)
               reportViewError(app, error, extra?) · reportProblem(app, { message }) = 화면 코드가 직접 보고
               호출하지 않음 = 큐만 쌓이고 보내지 않는다. mext inspect 가 "view errors captured but installFeedback was not called" 표시
               hostCapabilities.serverTools 없음 = 전송 불가 → 호스트 logging 이 있으면 notifications/message 로만 (개발자 도구용), 없으면 버림
               app.onteardown 에 연결해 큐 비우기 (응답을 기다리지 않는다). 기존 onteardown 을 감싸므로 그것을 설정한 뒤에 부른다
               teardown 에 보내는 것 = 이미 보낸 오류의 추가 횟수 (count = 추가분) · 아직 못 보낸 오류. maxPerLoad 는 이것까지 센다
명령어         feedback.view (mext 생성, 화면 전용). _meta.ui.visibility ["app"] (모델 목록에 없다)
               입력 고정 = { kind: "error" | "rejection" | "tool" | "csp" | "user" | "envelope", message, stack?, envelope?, ref?, count, viewHash, resourceUri, host? }
               (envelope = §9.3). host = { name?, version?, capabilities? (hostCapabilities 키), displayMode?, theme?, locale?, platform? }
               report = { kind, message, stack?, count, frames? }. context.view = { resourceUri, viewHash, host?, stale? } (자가 신고)
               권한 = feedback.send 와 같다 (readOnly 아님 → anonymous = PERMISSION_DENIED). rateLimit 는 명령어별 따로 센다
               UI 미지원 클라이언트 = tools/list 에 없다 (apps.md §7 화면 전용 도구 규칙)
소스맵         view 설정 시 mext build 가 .mext/ui/<경로>.html.map 생성 (화면 HTML 에 sourceMappingURL 없음). 결정적 (번들과 같은 규칙)
               형식 = Source Map v3 index map (sections: 인라인 스크립트마다 HTML 안 위치 + rolldown 맵, sources = 프로젝트 기준 경로,
               sourcesContent 없음). 소스맵 생성은 rolldown sourcemap "hidden" (코드 바이트 같음)
               feedback.view 처리 때 viewHash 가 맞는 소스맵으로 stack 을 원본 파일 · 줄로 바꾼 report.frames 를 더한다 (원문 stack 유지)
               frames = [{ file, line, column, function? }] 해석된 것만 위에서 20개. 위치 기준: about:srcdoc · URL = 문서 기준 (호스트 srcdoc),
               "<anonymous>" = 스크립트 기준 (document.write · eval 로 띄운 경우, 해석되는 첫 스크립트)
               viewHash 불일치 (옛 화면 캐시) = 해석 없음 + context.view.stale true. mext dev = 메모리 번들의 소스맵
```

### 9.3 기존 오류 수집 도구와 함께

```text
화면 SDK       Sentry 같은 SDK 를 화면에서 그대로 쓰려면 전송만 바꾼다. @obov/mext/ui 의 viewTransport(app) = SDK 의 transport 자리에
               (envelope 을 feedback.view 의 kind "envelope" 로 보낸다. 크기 상한 64KB). CSP connectDomains 선언 불필요
서버 중계      sink 에서 원래 수집 서버로 보낸다. 내장 relay(url) = envelope 을 그대로 POST (Sentry DSN 의 envelope 엔드포인트 등)
               서버 맥락 (principal · host · frames) 은 envelope 에 태그로 더한다 (relay 옵션 tags: true)
고르기         오류 수집 도구가 이미 있다 = viewTransport + relay. 없다 = 최소 포착기 + 기존 sink (메일 · jsonl …)
```

```text
viewTransport  makeRequest 모양 ({ body: string | Uint8Array }) → { statusCode }. Sentry = createTransport(options, viewTransport(app))
               Uint8Array = base64 + encoding "base64". 64KB (인코딩 후) 초과 = 보내지 않고 413. 도구 isError · 예외 = 500, 수신 = 200
               feedback.view 설정 없음 (포착기 없음) = 보내지 않고 statusCode 없음. maxPerLoad 와 무관 (SDK 자체 상한), rateLimit (§7) 은 적용
envelope 보고   report = { kind "envelope", message, count, envelope, encoding? }. frames 해석 없음
               fingerprint = envelope 내용 해시 (내용이 다르면 따로 전달. 중복 합치기는 수집 서버 몫). envelope 없는 kind envelope = INVALID_ARGUMENT
relay          envelope 이 아닌 보고 = TypeError (route 의 when 으로 나눈다). POST content-type application/x-sentry-envelope, 2xx 외 = 예외
               tags true = event · transaction 항목의 tags 에 mext.surface · server · view · view_hash · stale · host · platform · principal
               (item length 갱신). 해석 실패 = 원본 그대로
```

```text
신뢰           visibility 는 보안 경계가 아니다 (apps.md §6). 누구든 feedback.view 를 부를 수 있다 → 내용 = 자가 신고 데이터
               context.view 를 판정 근거로 쓰지 않는다. ref 만 서버 검증 (§4). rateLimit (§7) 적용
               resourceUri = 이 서버의 ui:// 자원이 아니면 INVALID_ARGUMENT
개인정보       DOM · 입력 값 · 도구 입력 · 결과를 싣지 않는다. message 500자 · stack 4000자, stack 의 URL 은 query · fragment 제거
               CSP = 차단된 URI 의 origin · violatedDirective 만
중복           화면 안 = 같은 (kind, message, stack 첫 줄) 은 로드당 1번 + count. 서버 = fingerprint kind + resourceUri + viewHash + message 정규화 (숫자 · id 제거)
notifyModel    true = 보고와 함께 ui/update-model-context 로 "The view hit an error: <kind> <message 120자>" (호스트가 다음 턴 문맥에 넣는다)
               에이전트가 상황을 알고 feedback.send 로 판단을 덧붙이거나 우회할 수 있다. 기본 false (문맥 소음 · 사용자에게 보일 수 있음)
render         source view = 제목 "[view <kind>] <resourceUri>: <message>", 본문 stack · host · viewHash
route          when 에서 r.source 로 나눈다 (예: 화면 오류 = jsonl 수집, 에이전트 보고 = 메일)
호스트 차이    화면의 tools/call 을 허용하지 않거나 _meta 를 버리는 호스트 = 전달 실패 (화면 안에서 조용히 버림, 화면 동작에 영향 없음)
inspector      mext inspect 는 호스트 역할이라 화면 콘솔 오류를 직접 본다. 화면 오류 패널 · 시나리오 expect { viewErrors: 0 } = 미결
```

## 10. 남은 단계 · 표준 연결

```text
관리자 명령어   미결: feedback.list · feedback.resolve (sink 가 store 인터페이스 { list, resolve } 를 줄 때만, 기본 expose 숨김 + scopes)
수신함          미결: 보낸 principal 이 다음 세션에 처리 결과를 받는 inbox (Agent Change Requests 초안의 상태 흐름)
성공 응답 영수증 미결: 성공했지만 돌아간 호출 (workaround) 용 ref. 모든 결과에 싣는 비용 · 모델 노출 여부 확인 후
표준            MCP 에 feedback capability · 예약 도구 이름이 생기면 기능 카탈로그 (specs/extensions.md §3) 에 proposed → standard 로 연결.
                필드 이름은 #2369 초안 분류와 대응 (§2 category)
```
