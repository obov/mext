# 고객 CLI 배포 · 인증 조사 (mext 참고용)

조사일 2026-11-03. 문서 · npm 메타데이터 · 저장소 소스 읽기. 실행은 단일 실행 파일 크기 측정만 (macOS arm64). 대상 = spec §2 · §5 고객 CLI, 미결 D7 · R6 · 배포 형태. Apify mcpc 의 기본 내용은 others.md 에 있음.

## 1. API CLI 생성 · 배포

- Stainless CLI 생성기: Go SDK 를 감싼 Go 바이너리, GoReleaser 사용. Homebrew tap (`tap_repo`) · GitHub Release · `go install`. 인증은 환경변수 (`read_env`) 만, login 명령 · self-update 없음. "unstable" 표기 — https://www.stainless.com/docs/cli/index.md
- Speakeasy: Cobra 기반 Go, `.goreleaser.yaml` · 설치 스크립트 · Homebrew · WinGet · nFPM 생성. alpha 단계, Enterprise 전용 — https://www.speakeasy.com/docs/cli-generation/distribute-cli.md
- Fern CLI 생성기 (0.58.4): Rust 정적 바이너리. npm = Node launcher + 플랫폼별 optionalDependencies, GitHub Release 에 `curl | bash` 설치 스크립트, Homebrew · Scoop. `self-update` 는 바이너리를 직접 교체하므로 brew 가 아는 버전과 어긋날 수 있음 — https://buildwithfern.com/learn/cli-generator/get-started/publishing
  - 인증 (2026-07-28): `auth login` = PKCE loopback (기본 OS 할당 포트, 포트 고정 + 예비 포트 지정 가능) 또는 device-code. `--no-browser` · `--with-token` (stdin) · `auth status` · `auth logout`. 토큰 = OS keyring, 비밀이 아닌 설정 = `~/.config/<bin>/profiles.toml`. 환경변수 접두 = bin 이름 대문자 — https://buildwithfern.com/learn/cli-generator/get-started/authentication
- `gh`: Go 단일 바이너리. 업데이트 확인은 24시간에 한 번, `GH_NO_UPDATE_NOTIFIER` 로 끔. 설정 위치 `$XDG_CONFIG_HOME/gh` → `~/.config/gh`. 토큰 우선순위 `GH_TOKEN` > 저장 토큰 — https://cli.github.com/manual/gh_help_environment
- Stripe CLI (`@stripe/cli` 1.55.6): Go 바이너리. npm 은 shim + 플랫폼별 optionalDependencies + postinstall 스크립트. `stripe login list` · `switch` · `logout` (세션 폐기) — https://docs.stripe.com/cli/login
- Vercel CLI (`vercel` 65.10.0): npm 패키지 (Node). 인증 코드는 `@vercel/cli-auth` 0.3.15 로 분리
- Wrangler (4.156.2): npm 패키지. 업데이트 확인 = 프로세스당 한 번 npm registry 조회 (`packages/wrangler/src/update-check.ts`)
- Supabase CLI v3.0.0 (2026-11-02): Go 에서 TypeScript 로 재작성. ADR 0011 (2026-04) = Bun `--compile` 단일 실행 파일 8개 타깃 + npm 상위 패키지 `supabase` (Node shim 이 맞는 플랫폼 바이너리를 `execFileSync`) + `@supabase/cli-<platform>` optionalDependencies (`os` · `cpu` · `libc`), Homebrew · Scoop · nfpm. darwin-arm64 바이너리 = 115MB — https://github.com/supabase/cli/blob/develop/docs/adr/0011-cli-release-and-distribution-strategy.md
  - ADR 0014 (2026-06): macOS 26 이상에서 링커 ad-hoc 서명만 있는 Bun · Go 바이너리가 실행 즉시 SIGKILL 당함 → Linux 에서 `rcodesign` 으로 완전 ad-hoc 서명해 해결. Developer ID 서명 + 공증은 보류 — https://github.com/supabase/cli/blob/develop/docs/adr/0014-macos-code-signing-and-notarization.md
- flyctl: 설치 스크립트 · brew, `fly version upgrade`, 자동 업데이트 (`fly settings autoupdate`). 업데이트하는 동안 명령 실행이 지연된다는 보고 있음. 2021 년에는 오래된 버전을 API 가 거부 — https://community.fly.io/t/flyctl-versions-autoupdating-and-the-cli-apocalypse/13794
- MCP 서버 → CLI 생성
  - mcporter `generate-cli`: 서버 스키마를 스냅샷으로 포함 (실행 시 서버 정의 변경 불가). `--compile` = `bun build --compile`. 생성기 버전 · 서버 정의 · 생성 플래그를 바이너리에 넣고 숨김 명령 `__mcporter_inspect` 로 출력, `--from <artifact>` 로 재생성 — https://github.com/openclaw/mcporter/blob/main/docs/cli-generator.md
  - clihub: Go 정적 바이너리 (6.5MB), OAuth · DCR — https://github.com/thellimist/clihub

## 2. 서버에서 스키마를 받는 범용 클라이언트

- restish v2.3.0: `service-desc` (RFC 8631) → `describedby` → `/openapi.{json,yaml}` 순서로 탐색. 파싱한 결과를 CBOR 캐시, 응답에 캐시 헤더가 없으면 TTL 24시간. restish 버전이 바뀌면 캐시 무효화, `api sync <name>` = 강제 갱신. 시작 시에는 캐시만 쓰고 네트워크 조회는 명시 명령에서만 — https://github.com/rest-sh/restish `docs/design/000-restish-v1-baseline.md:249-277`, `007-api-command-generation.md:429-431`
- mcp2cli (knowsuchagency): spec · 도구 목록 캐시 `~/.cache/mcp2cli/`, 기본 TTL 1시간 (`--cache-ttl`), `bake` = 이름 붙인 연결 설정 (`@name`) — https://github.com/knowsuchagency/mcp2cli
- mcp2cli/source-code v0.1.10 (Rust): 바이너리 하나 + 이름 붙인 설정 + 심볼릭 링크 별칭 (`mcp2cli link create --name email` → `email ls`). argv[0] 으로 서버를 고르고, `ttlMs` · `cacheScope` · list_changed 로 영구 캐시 신선도 유지 — https://github.com/mcp2cli/source-code
- mcpc 0.7.0: `--schema` 스냅샷 비교 (others.md). 자격 증명 = `@napi-rs/keyring`, headless Linux 는 `~/.mcpc/credentials.json` (0600). 여러 프로세스 동시 접근 = `proper-lockfile`. 자체 호스팅 CIMD 의 redirect_uris = `127.0.0.1` 고정 포트 3개 (13316 · 31613 · 16133) — https://apify.github.io/mcpc/client-metadata.json
- mcp-remote 0.16.0: 서버 URL 에서 콜백 포트를 계산 (3335-49150 범위, 서버마다 고정, 사용 중이면 최대 8개 위로). 명시 포트는 그대로 쓰고 다른 포트로 바꾸지 않음. `--bind-host 0.0.0.0` (컨테이너). `--device-code` = RFC 8628 (AS 가 `device_authorization_endpoint` 를 알릴 때만, 없으면 명확한 오류). 저장소는 레이아웃 이름 (`mcp-remote-v1`) 을 쓰고, 이전 릴리스는 버전별 폴더라 업그레이드할 때마다 로그아웃됨 — https://github.com/geelen/mcp-remote README:194-215,543-575,672-677
- 공통: MCP 2026-07-28 은 `tools/list` 결과에 `ttlMs` · `cacheScope` 필수, 결정적 순서 SHOULD (SEP-2549) — https://modelcontextprotocol.io/specification/2026-07-28/changelog

## 3. 로그인 방식

| 도구 | 기본 | headless · SSH |
| --- | --- | --- |
| gh | device flow (일회용 코드 + 브라우저) | 기본 흐름이 그대로 동작, `--with-token` stdin |
| vercel | device flow (2025). email · `--github` · `--oob` 등은 2026-02-26 제거 — https://vercel.com/changelog/new-vercel-cli-login-flow | 그대로 동작 |
| wrangler | PKCE loopback `localhost:8976` | `--callback-host` · `--callback-port` (컨테이너), `--device` (4.119.0, 2026-08-04, 자동 선택 안 함) — https://developers.cloudflare.com/changelog/post/2026-08-04-wrangler-login-device-flow/ |
| supabase | 브라우저 + 1회용 P-256 ECDH 키. 브라우저에 뜬 코드를 터미널에 입력, CLI 가 암호화된 토큰을 받아 복호화 | non-TTY 이면 오류 (`--token` · stdin · env 안내) — `apps/cli/src/commands/login/SIDE_EFFECTS.md` |
| stripe | 페어링 코드 + Dashboard 승인 | `--non-interactive` = `{browser_url, verification_code, next_step}` JSON 출력 후 종료, stdin 이 TTY 가 아니면 자동. `--complete <poll-url>` 로 마무리. `-i` = API key 붙여넣기 |
| fly | 브라우저 세션, 열 수 없으면 URL 출력 | `--code` 로 대기 중인 로그인 완료, `-t` 토큰 |
| gcloud | loopback | `--no-launch-browser` = URL 출력 + 코드 붙여넣기. `--no-browser` = 브라우저가 있는 다른 머신에서 `--remote-bootstrap` 실행 (gcloud 372.0 이상) — https://docs.cloud.google.com/sdk/gcloud/reference/auth/login |
| az | 브라우저 (Windows = WAM) | 브라우저를 열 수 없으면 device code 로 자동 전환, `--use-device-code` 로 강제 — https://learn.microsoft.com/en-us/cli/azure/authenticate-azure-cli-interactively |
| mcp2cli | loopback | `--oauth-manual-callback`: 실패한 리다이렉트 URL 을 stdin 에 붙여넣기 |

- 브라우저 판정 소스
  - gcloud `check_browser.py`: Linux 에서 `DISPLAY` · `WAYLAND_DISPLAY` · `MIR_SOCKET` 이 모두 없으면 열지 않음, `webbrowser.get()` 이 `www-browser` 이면 열지 않음 — https://github.com/google-cloud-sdk-unofficial/google-cloud-sdk `lib/googlecloudsdk/command_lib/util/check_browser.py`
  - az `can_launch_browser`: Linux 가 아니면 항상 true, WSL 은 `powershell.exe` 유무 — https://github.com/Azure/azure-cli `src/azure-cli-core/azure/cli/core/util.py:846`
  - 둘 다 `SSH_CONNECTION` 은 보지 않음 → macOS 에 SSH 로 접속하면 원격 머신 화면에서 브라우저가 열림. 브라우저 지정 = `BROWSER` · `GH_BROWSER`
- MCP 2026-07-28 인가
  - 등록 우선순위 = 사전 등록 → CIMD (`client_id_metadata_document_supported`) → DCR (deprecated, PR #2858) → 사용자 입력
  - CIMD: https URL + path, 문서의 `client_id` 가 URL 과 정확히 일치, `client_name` · `redirect_uris` 필수. AS 는 redirect URI 를 정확히 대조 (MUST). localhost 사칭은 CIMD 로 막을 수 없음 → AS 가 경고 표시 SHOULD — https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration
  - 클라이언트 자격 증명은 issuer 로 키를 잡아야 하고 AS 가 바뀌면 재등록 MUST (SEP-2352). 공개 클라이언트의 refresh token 은 AS 가 회전 MUST. 필요 scope 부족 = 403 `insufficient_scope` → 이전 scope 와 합집합으로 다시 인가 (step-up)
  - device flow: 사양에 없음. ext-auth 공식 확장은 client-credentials · enterprise-managed 둘. 제안 상태 = ext-auth #18 (2026-02, open), SEP-2059 (stdio 용 device flow, 2026-01 종료). AS 메타데이터 (RFC 8414) 에 `device_authorization_endpoint` 가 있으면 사양과 별개로 사용 가능 (mcp-remote 선례)

## 4. 자격 증명 저장

- keytar 7.9.0: 2022-12 archived, prebuild-install 사용
- `@napi-rs/keyring` 2.1.2 (2026-10-19, keyring-rs 기반, 12개 플랫폼 prebuilt). 사용처 = Vercel `@vercel/cli-auth` (1.2.0) · Supabase v3 (^1.3.0, Bun 컴파일 바이너리에 포함) · mcpc (^2.0.0)
- Wrangler `@cloudflare/workers-auth` (2026-07): macOS `/usr/bin/security` · Linux `secret-tool` 을 자식 프로세스로 실행, Windows 만 `@napi-rs/keyring` 1.3.0 을 첫 opt-in 때 지연 설치 ("사용자 대부분이 네이티브 바이너리를 받지 않게"). 키체인은 opt-in (`--use-keyring`, `CLOUDFLARE_AUTH_USE_KEYRING`). 명시 opt-in 이 실패하면 조용히 폴백하지 않고 오류. 암호화 파일 저장소 (키는 키체인) 있음 — `packages/workers-auth/src/credential-store/`
- gh: `zalando/go-keyring` v0.2.8. macOS 는 `/usr/bin/security -i` 에 stdin 으로 전달 (mext D6 와 같은 방식). 키체인을 쓸 수 없으면 평문 파일, `--insecure-storage` 로 명시. 다중 계정 = v2.40.0 (2023-12), `hosts.yml` 의 호스트별 users + 활성 user, `gh auth switch`
- Vercel: `credStorage` = `auto` (키체인 → `auth.json`) · `file` · `keyring`, service `com.vercel.vercel-cli`. 위치 = XDG data (`xdg-app-paths`). refresh 실패 = 저장분 삭제 후 재로그인. logout = `revocation_endpoint` 로 폐기 (`oauth.ts:206`). DPoP 하드웨어 키 (Secure Enclave · TPM) 실험 중
- Supabase v3: 키체인 (`Supabase CLI` / profile) → 불가 (WSL · `SUPABASE_NO_KEYRING`) 시 `~/.supabase/access-token` (0600). 토큰 우선순위 = `SUPABASE_ACCESS_TOKEN` → `--token` → stdin → 브라우저
- Fern: 토큰 = keyring, 설정 = `~/.config/<bin>/profiles.toml` (비밀 없음). 2026-09-27 부터 선택한 profile 이 환경변수보다 우선

## 5. 단일 실행 파일 (2026-11)

- Node SEA: 안정성 1.1. `node --build-sea` (25.5.0, 2026-01-26) 로 postject 불필요, ESM `mainFormat:"module"`, VFS 자산 (26.9.0, 1.0). 다른 플랫폼용 빌드는 `useCodeCache` · `useSnapshot` false, blob 과 같은 Node 버전의 대상 바이너리가 필요, macOS 는 `codesign --sign -` 필요 — https://nodejs.org/api/single-executable-applications.html. 현재 LTS = 26.13.0 · 24.22.2
  - 실측: Homebrew node 26.13.0 (libnode 공유 링크) = "Single executable application is disabled" → 공식 node 바이너리를 받아야 함
- Bun 1.4.4 (2026-10-22): `--compile --target=bun-{linux,darwin,windows}-{x64,arm64}[-musl]` 8개 타깃 교차 컴파일, `--bytecode`, `--define`, `.node` 포함 가능, `--no-compile-autoload-dotenv` · `--no-compile-autoload-bunfig`, codesign 안내 — https://github.com/oven-sh/bun/blob/bun-v1.4.4/docs/bundler/executables.mdx. 실측 hello = 62MB (darwin-arm64)
- Deno 2.9.8: `deno compile --target` 교차 컴파일, npm 패키지 지원, 크기 약 60MB (denort)

## 채택할 것

1. 고객 CLI 런타임은 하나. 번들 형태 = 범용 클라이언트 + 첫 캐시 항목으로 쓸 manifest 스냅샷 (mcporter · restish) → spec §5 형태 2개를 같은 코드 경로로
2. `mext build` 출력 (→ spec §2 · §5)
   - 기본 = npm 패키지 `dist/cli/` (`bin:{<bin>}` · `engines.node` · 번들된 `cli.js` 하나 · 의존성 0). 설정 `{serverUrl, bin, version, clientId?, manifest?, manifestHash?}` 을 상수로 포함. `npx <pkg>` 와 전역 설치 둘 다 가능
   - 범용 = 같은 패키지에서 manifest 만 빠진 것, 또는 `@obov/mext` 의 고객 진입점 + 설정 3줄 bin
   - 선택 `--compile` = `bun build --compile` 8개 타깃 + Supabase 식 optionalDependencies 상위 패키지 (Node shim) + macOS 완전 ad-hoc 서명 (`rcodesign`) + Homebrew formula 생성. 빌드할 때만 Bun 필요
3. D7: 빌드할 때 `manifestHash` (명령 ID · inputSchema · annotations 의 정규화 JSON 에 sha256) 를 포함. 서버도 같은 값을 `server/discover` 와 모든 결과의 `_meta` (`dev.mext/manifestHash`) 로 보냄
   - 해시가 같음 = 로컬 manifest 사용 (네트워크 왕복 없이 help · 플래그 파싱)
   - 다름 = 이번 응답은 그대로 쓰고, 캐시를 stale 로 표시해 다음 실행에서 서버 help 를 다시 받음. 로컬에서 UNKNOWN_COMMAND · INVALID_ARGUMENT 가 나면 실패 전에 서버 help 를 한 번 다시 받아 재시도 (서버가 더 새 버전일 수 있음)
   - 오프라인 = manifest 로 help 만. 입력 검증은 항상 서버가 최종
   - 호환 불가 = 서버의 `minClientVersion` (discover `_meta`) 보다 클라이언트 `clientInfo.version` 이 낮으면 exit 1 + 업데이트 명령 안내
4. 범용 캐시 = `${XDG_CACHE_HOME:-~/.cache}/<bin>/<urlhash>.json`, 수명 = 응답의 `ttlMs`. 저장하는 값 = tools/list · help 결과 + manifestHash + 클라이언트 버전 (버전이 바뀌면 무효화, restish). 갱신 실패 시 기존 캐시 사용 + stderr 경고. `<bin> sync` = 강제 갱신 → spec §5
5. 클라이언트 등록 순서 = 빌드 설정 `clientId` → 서버가 직접 호스팅하는 CIMD (`mext.config` 의 `oauth.cliClient` → `GET /.well-known/<bin>-cli.json`, `client_name` = bin, `application_type: native`) 를 AS 가 지원하면 사용 → DCR (deprecated) → spec §5 · §6
6. loopback 포트: CIMD · 사전 등록일 때는 고정 포트 3개 (bin 이름에서 계산, mcp-remote · mcpc). DCR 일 때만 임의 포트. 같은 고정 포트가 `ssh -L` 안내에도 쓰임 → R6 일부
7. 브라우저 판정 (R6): `--no-browser` 이거나 `SSH_CONNECTION` · `SSH_CLIENT` · `SSH_TTY` 가 있거나, Linux 에서 `DISPLAY` · `WAYLAND_DISPLAY` 가 없으면 열지 않음. `BROWSER` 존중. gcloud · az 의 판정 + SSH 검사 추가
8. headless 로그인 (R6)
   - AS 메타데이터에 `device_authorization_endpoint` 가 있으면 device flow (`--device` 로 강제)
   - 없으면 URL 출력 + loopback 대기와 리다이렉트 URL 붙여넣기 (stdin) 중 먼저 도착한 쪽을 채택. 둘 다 state · iss 검증 (gcloud · mcp2cli)
   - stdin 이 TTY 가 아님 · `--json` = URL · 코드 · 만료를 담은 JSON 한 줄을 먼저 출력하고 계속 polling (Stripe `--non-interactive`, 에이전트가 사람에게 전달)
9. 토큰 우선순위 = `<BIN>_TOKEN` → 저장 토큰 → 없음. `login --with-token` (stdin, gh) 으로 API key 저장 → spec §5
10. 자격 증명: D6 유지 (Wrangler 2026 · gh go-keyring 이 같은 방식). 추가할 것
    - 키 = 정규화한 서버 URL, 함께 저장한 client 등록은 issuer 로 키를 잡음 (issuer 가 바뀌면 폐기 · 재등록, SEP-2352)
    - `<BIN>_NO_KEYRING` 지원
    - Windows = `%APPDATA%\<bin>\credentials.json` (키체인은 나중에 `@napi-rs/keyring` 을 선택 import)
    - `auth status` 에 저장 위치 (keychain · file) 표시
11. refresh: 회전된 refresh token 은 원자적으로 저장, `<config>/<bin>/.lock` 파일 잠금으로 병렬 실행 (에이전트) 끼리의 refresh 경쟁 방지 (mcpc `proper-lockfile`). refresh 실패 = 저장분 삭제 + login 안내 exit 77
12. `logout [--url] [--all]` = `revocation_endpoint` (RFC 7009) 가 있으면 refresh token 부터 폐기 → 키체인 · 파일 삭제. `mext logout --url` 도 → spec §5
13. 다중 계정: v1 은 서버 URL 당 하나 (gh 호스트별). `--url` 덮어쓰기는 staging 용. profile 은 보류
14. 업데이트 안내: 24시간에 한 번, 비동기, stderr, TTY 이면서 CI 가 아닐 때만, `<BIN>_NO_UPDATE_NOTIFIER` 로 끔 (gh). 최신 버전 출처 = 서버 discover `_meta` 의 `latestClientVersion` (운영자 통제, 사설 registry 에서도 동작) → 없으면 npm registry. 설치 경로별 업데이트 명령만 안내
15. 숨김 `<bin> __mext_inspect` = 포함된 설정 · mext 버전 · manifestHash 출력 (mcporter) → 지원 · 디버깅용

## 피할 것

- keytar (2022 archived) · 네이티브 모듈 필수 의존성 (Wrangler 는 Windows 에서만 지연 설치)
- SSH 세션에서 무조건 브라우저 열기: gcloud · az 는 Linux 만 검사해서 macOS 원격 화면에 브라우저가 열림
- CIMD · 사전 등록과 임의 loopback 포트 조합 (AS 가 정확히 대조하므로 실패)
- OOB (`urn:ietf:wg:oauth:2.0:oob`) · email 로그인 (Vercel 2026-02 제거, OAuth 2.1 에 없음)
- device flow 를 MCP 사양 기능으로 가정하기 (ext-auth #18 미결). AS 메타데이터에 있을 때만
- 서명 안 된 · 링커 서명만 된 macOS 바이너리 (macOS 26 SIGKILL, Supabase ADR 0014)
- postinstall 로 바이너리 내려받기 (Stripe): Bun `trustedDependencies` 필요 · 패키지 관리자가 스크립트를 막음 → optionalDependencies
- Homebrew node 로 SEA 빌드 (비활성), 플랫폼별 Node 바이너리 다운로드가 필요한 SEA 를 기본 배포 경로로
- brew · npm 설치에 self-update 로 바이너리 직접 교체 (Fern 의 버전 불일치) · 명령 실행을 막는 자동 업데이트 (flyctl)
- 버전별 자격 증명 폴더 (mcp-remote 옛 레이아웃: 업그레이드 = 로그아웃)
- 해시 · 버전 없이 스키마 포함 → 조용한 drift. 반대로 실행마다 서버 help 조회 (현재 구현의 Deviation) → 지연
- 키체인 명시 opt-in 이 실패했는데 조용히 평문 폴백 (Wrangler 는 오류). 위치를 사용자에게 숨기기
