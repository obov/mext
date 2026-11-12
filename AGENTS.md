<!-- gnam:begin -->
<!-- gnam sync 가 생성. 이 블록 안은 직접 고치지 않는다 -->

## gnam (Git-Native Agent Memory)

파일에는 현재 상태, 커밋에는 상태가 변한 이유. 규약 원본 `.agents/skills/gnam/references/index.md`

```sh
git status
npx gnam status    # 설치 · 문제 · 인계 메모 · 요청 · plan 진행 · Blocking · 미결 (경로 · --json 으로 데이터)
```

```text
커밋 형식   제목 Conventional Commits + 메시지 끝 trailer 단락 (gnam.json format 2)
커밋 종류   docs(<topic>) + Gnam: spec.<topic>.plan · feat|fix(<topic>) + Gnam: spec.<topic>.impl · docs(<topic>) + Gnam: spec.<topic>.chore
            Gnam 없음 = spec 무관 (fix · chore · build · ci · docs · test …) · refactor:  (<topic> = specs/<topic>.md, feat 는 impl 만)
            format 1 저장소는 제목 접두 spec.<topic>.<kind>: (.agents/skills/gnam/references/commits/kinds.md 'format 1 대응')
작업 순서   spec 확인 → plan 커밋 (trailer Summary: 사람용 한 줄) → 한 단위 구현 → 검증 → impl 커밋 (trailer Plan: <plan hash> <단계>)
금지        공동 작성자 줄 · squash · plan.md 같은 별도 계획 파일
강제        commit-msg hook (.githooks) · CI 는 npx gnam verify
업그레이드  npx gnam outdated → 업그레이드 명령 실행 → 출력된 이전 항목 수행 (gnam link 도 업그레이드 직후 한 번 출력)
```

### 자율 진행 (사용자 확인 없음)

```text
진행        커밋 (plan · impl · chore · refactor) · 다음 plan 착수는 확인 없이 바로. 이 규칙이 상시 커밋 요청
            "커밋할까요" · "다음 plan 착수할까요" 로 턴을 끝내지 않는다. 다음 행동이 기록 · 다음 단계면 실행
보고        요구사항 진행 상태 (된 것 · 남은 것 · 필요한 판단). git 방법 · 커밋 목록은 요청 시만
질문        요구사항 판단 (미결: · Blocking) · git 예외만 (.agents/skills/gnam/references/agent-protocol.md '사용자 소통')
```

<!-- gnam:end -->

## 배포 흐름

```text
main        직접 push 금지 (.githooks/pre-push 가 차단). 작업 브랜치 push → PR → CI (ci.yml) 통과 → gh pr merge (squash 금지)
사전 검사    push 전 npm run verify:release (새 clone · Node 22 · Bun · pack smoke)
hook 우회    --no-verify 금지 (commit-msg · pre-push)
병합 방식    plan · Supersedes 체인 (Plan: 참조 포함) 이 있는 PR = merge 커밋 (gh pr merge --merge --subject "chore: … 병합 (#n)"). rebase 병합은 hash 를 바꿔 gnam verify 가 깨진다
```
