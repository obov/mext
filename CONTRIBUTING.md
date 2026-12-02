# Contributing to mext

Thanks for your interest. Issues and pull requests are welcome in English or Korean.
This project follows the [Code of Conduct](CODE_OF_CONDUCT.md).
Specs (`specs/`), docs and commit history are mostly in Korean; you can write in English.

## Development setup

Requirements: Node >= 22.18 (CI also runs Node 24, 26 and Bun >= 1.4).

```bash
git clone https://github.com/obov/mext.git
cd mext
npm install          # also runs `gnam link`: sets core.hooksPath=.githooks in this clone (commit-msg · pre-push hooks)
npm run check        # typecheck + lint + tests (node --test). No build needed
```

Other useful commands:

```bash
npm run test:bun                                                 # the same tests on Bun
NODE_OPTIONS=--conditions=src node --test tests/<name>.test.ts   # one test file
npm run build                                                    # packages/mext/dist (what npm publishes)
npm run verify:release                                           # fresh clone · Node 22 · Bun · pack smoke (run before pushing)
```

Repository layout: `packages/mext/src` (the `@obov/mext` package), `tests/`, `examples/` (each has a README), `specs/` (the source of truth for behavior).

## Workflow

1. Fork, then create a branch from `main`.
2. Make one change per commit (one decision or one state change). Do not squash.
3. Run `npm run check` (and `npm run verify:release` for larger changes).
4. Open a pull request against `main`. CI must pass.
5. Maintainers merge with a **merge commit only**. Squash and rebase merges are disabled: they change commit hashes, and the history references commits by hash.

Never push to `main` directly (the pre-push hook blocks it) and do not bypass hooks with `--no-verify`.

## Commit messages

Commits follow [gnam](https://github.com/obov/gnam) format 2: a [Conventional Commits](https://www.conventionalcommits.org/) subject, plus a trailer paragraph for spec work.
The commit-msg hook checks messages locally, and CI runs `npx gnam verify` on every commit in a pull request.
No `Co-authored-by` lines.

### Changes not tied to a spec (most outside contributions)

Bug fixes for behavior that no spec defines, docs, tests, tooling: a plain subject, **no `Gnam:` trailer**.
The scope must not be a spec topic name (`mext`, `client`, `http`, `inspector`, `apps`, `extensions`; see `specs/`).

```text
fix: keep-alive connection stalls after an early 413 response

The node:http adapter left the request body unread after rejecting it.
```

```text
docs: fix the stdio example in examples/01-minimal
```

Other types: `perf`, `refactor` (behavior unchanged; body needs `Goal:`, `Scope:`, `Invariant:`), `test`, `build`, `ci`, `chore`.

### Spec work (new or changed behavior)

Behavior described in `specs/<topic>.md` changes in two steps: a **plan** commit, then one or more **impl** commits that point at it.
Open an issue first for larger features so the plan can be agreed on.

Plan commit (changes `specs/<topic>.md`, or `git commit --allow-empty` when the spec text does not change):

```text
docs(client): retry idempotent calls on 503

Goal:
Typed client retries read-only calls once when the server answers 503.

Plan:
1. Retry in the HTTP transport for readOnly commands
   완료: tests/client-http.test.ts asserts one retry on 503 and none for writes

Scope:
packages/mext/src/client/ · tests/client-http.test.ts · specs/client.md

Decisions expected:
D1. Retry delay (fixed or Retry-After)

Risks:
R1. Retrying a call the server already ran

Gnam: spec.client.plan
Summary: Read-only calls survive a single 503 from the server
Blocking: 없음
```

Each plan step needs a `완료:` line (the done condition; the tools parse this exact marker), and the trailer needs `Summary:` and `Blocking: 없음`.

Impl commit (`feat` for new behavior, `fix` for a bug in behavior a spec already defines):

```text
feat(client): retry idempotent calls on 503

Implementation:
- HTTP transport retries readOnly commands once on 503
- Retry-After respected (D1)

Gnam: spec.client.impl
Plan: <plan commit hash> 1
```

For a bug in spec-defined behavior, use `fix(<topic>)` with `Gnam: spec.<topic>.impl` and `Plan:` pointing at the plan that introduced the behavior
(`git log --oneline --grep '^Gnam: spec\.<topic>\.plan$'`).

Not sure which kind applies? Open the pull request with a plain `fix:` or `docs:` subject and ask; a maintainer will tell you what to change.
Because pull requests are merged with merge commits, your commits stay as written, so fixes to messages happen on your branch (`git commit --amend` or `git rebase -i`) before merging.

Full rules: [@obov/gnam commit references](https://github.com/obov/gnam) (`node_modules/@obov/gnam/skills/gnam/references/commits/`).

## Reporting security issues

Do not open a public issue. See [SECURITY.md](SECURITY.md).

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
