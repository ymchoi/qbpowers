# qbpowers

매일 쓰는 스킬을 모아 둔 저장소다. 필요한 것만 골라 자기 프로젝트에 복사해 써라.

| 스킬 | 하는 일 |
|---|---|
| [cldex](#cldex) | 메인 에이전트가 일을 종류별로 나누어 Claude, Codex, Gemini 워커에게 맡긴다. |
| [context-doc](#context-doc) | 대화 내용이 압축된 뒤에도 에이전트가 작업을 이어 가도록 자동으로 프로젝트 문서를 관리한다. |
| [cc-compact-view](#cc-compact-view) | 이어진 도구 호출을 한 줄로 접어 보여 준다. |
| [writing-for-agents](.claude/skills/writing-for-agents/SKILL.md) | Claude가 스킬이나 에이전트 지침을 작성할 때 알아서 참고한다. |
| [backbrief](#backbrief) | 사용자의 목표와 풀려는 문제를 에이전트가 자기 말로 다시 정리한다. |
| [freeze](#freeze) | `.temp_files/` 밖의 파일을 만들거나 고치거나 지우지 못하게 한다. |
| [grill-me](#grill-me) | 사용자가 하려는 일을 에이전트가 제대로 이해할 때까지 사용자에게 한 번에 하나씩 질문한다. |
| [wait-what](#wait-what) | 직전 답변을 쉬운 한국어로 다시 설명하도록 한다. |
| [codex, gemini](#codex-gemini) | Codex나 Gemini가 Claude의 직전 답변을 쉬운 한국어로 다시 쓴다. |

cc-compact-view는 설치하면 바로 켜진다.

```
AGENTS.md, CLAUDE.md   개인 프로젝트에서 쓰는 규칙. 참고용이다. 위의 스킬들과 함께 쓰면 좋다.
```

설치는 [아래 안내](#설치)를 따른다.

## cldex

`/cldex`로 설정을 고르면 Claude 메인 에이전트는 그 세션에서 일을 종류별로 나누어 워커에게 맡긴다. Claude는 사용자와 대화하며 일을 조율하고, 워커가 실제 작업을 한다.

Claude 워커는 `opus`, `sonnet` 서브에이전트다. Codex 워커는 codex app-server로 실행하는 `astra`, `sol`이다. Gemini 워커는 Antigravity CLI(`agy`)로 실행하는 `helium`, `neon`이다.

### 설정

```
/cldex # 설정을 고르는 창을 연다.
/cldex <claude|codex|gemini|saved>[-lighter|-light|-max] [fast|ultrafast] # codex-light를 추천한다.
/cldex none # 워커를 쓰지 않는다. 메인 에이전트가 직접 일한다.
/cldex off # cldex를 끈다. Claude Code의 평소 서브에이전트를 쓴다.
```

설정 창에서는 일의 종류마다 Claude, Codex, Gemini 워커 중 하나를 고를 수 있다. 이렇게 고른 조합은 하나 저장해 두고 `saved`로 불러온다.

`fast`나 `ultrafast`는 Codex 워커가 맡는 일에만 적용된다. 생략하면 표준 속도로 실행한다.

### 작업별 모델과 effort

cldex를 켜면 Claude는 워커에게 시킬 일의 종류를 고르고, cldex가 그 종류에 맞는 모델과 effort를 정한다.

| 종류 | 하는 일 |
|---|---|
| Hard | 무엇을 해야 할지 아직 모르는 일. 원인을 모르는 버그, 설계·구조 결정, 실행한 뒤 되돌리는 데 큰 비용이 드는 일이 여기에 속한다. |
| Deep Review | 변경된 코드를 호출하는 곳과 테스트까지 읽으며 결함을 찾는 리뷰. Hard의 결과와, 잘못되면 되돌리는 데 큰 비용이 드는 변경에 쓴다. 파일이나 데이터를 지우거나 덮어쓰는 변경, 비밀정보나 권한을 다루는 변경, 돈을 쓰는 변경이 해당한다. |
| Writing | 코드·테스트·문서를 쓰거나 고치는 일. 이미 정한 설계를 구현하는 일은 여러 모듈을 고쳐도 여기에 속한다. |
| General | 범위가 정해져 있고 그 안에서 판단하는 일. 버그 재현, 간단한 진단, 측정, 일상적인 점검이 여기에 속한다. |
| Light Review | 코드 변경의 가벼운 리뷰. General과 같은 모델을 쓴다. |
| Slop Review | 코드 변경에서 필요 없는 코드를 찾는 리뷰. General과 같은 모델을 쓴다. |
| Research | 웹 검색과 외부 문서·오픈소스 조사. |
| Simple | 해석할 여지가 없는 일. 찾기와 읽기, 목록 만들기, 테스트 실행과 결과 보고, 한두 파일의 내용이 정해진 수정, 기계적인 반복이 여기에 속한다. |
| Computer Use | 데스크톱이나 브라우저를 다루는 일. 한 번에 하나만 실행한다. |

#### Claude 워커 중심

| 일 | claude-lighter | claude-light | claude | claude-max |
|---|---|---|---|---|
| Hard | opus high | opus xhigh | opus max | opus max |
| Deep Review | sonnet medium | opus high | opus xhigh | opus max |
| Writing | sonnet low | sonnet medium | opus high | opus xhigh |
| General | sonnet low | sonnet medium | opus high | opus xhigh |
| Research | sonnet xhigh | sonnet xhigh | opus xhigh | opus max |
| Simple | sonnet low | sonnet low | sonnet medium | opus high |
| Computer Use | sonnet medium | sonnet medium | sonnet medium | sonnet medium |

#### Codex 워커만 사용

| 일 | codex-lighter | codex-light (추천) | codex | codex-max |
|---|---|---|---|---|
| Hard | sol max | astra xhigh | astra max | astra max |
| Deep Review | sol xhigh | sol max | astra xhigh | astra max |
| Writing | sol high | sol xhigh | astra high | astra xhigh |
| General | sol high | sol xhigh | astra high | astra xhigh |
| Research | sol max | sol max | astra xhigh | astra max |
| Simple | sol medium | sol high | astra medium | astra high |
| Computer Use | sol medium | sol medium | astra medium | astra medium |

#### Gemini 워커 중심

| 일 | gemini-lighter | gemini-light | gemini | gemini-max |
|---|---|---|---|---|
| Hard | neon high | neon xhigh | neon xhigh | neon xhigh |
| Deep Review | helium xhigh | neon high | neon xhigh | neon xhigh |
| Writing | helium high | helium xhigh | neon high | neon xhigh |
| General | helium high | helium xhigh | neon high | neon xhigh |
| Research | helium xhigh | helium xhigh | neon xhigh | neon xhigh |
| Simple | helium high | helium xhigh | neon high | neon xhigh |

## context-doc

대화 내용이 압축돼도 작업을 이어 갈 수 있도록 Claude가 프로젝트의 `AGENTS.md`와 `docs/`를 관리한다.

```
/context-doc <project path>
/context-doc
/context-doc-compact
/context-doc-lighten
/context-doc-ultralighten
```

경로를 주면 그 폴더를 관리할 프로젝트로 정한다. 저장소 루트는 지정할 수 없다. 처음에는 문서를 규칙에 맞게 정리한다. 그 뒤로는 컨텍스트가 85% 차면 문서를 최신화하고 압축한 뒤, 문서를 다시 읽고 작업을 이어 간다.

경로 없이 입력하면 설정 창이 열린다.

문서는 영어로 관리된다. 영어로 쓰면 뜻이 틀리거나 모호해지는 곳만 한국어로 남긴다.

## cc-compact-view

Claude가 도구를 잇달아 호출하면 한 줄로 접어 보여 준다. 그 줄을 클릭하면 펼쳐지고, 다시 클릭하면 접힌다. 파일을 고친 결과도 한 줄로 줄인다.

```
/compact-view [on|off] # 켜거나 끈다. 생략하면 지금과 반대로 바꾼다.
```

도구 호출은 전체 화면 터미널에서만 접힌다.

## backbrief

에이전트가 하려는 일을 제대로 이해했는지 확인할 때 `/backbrief`를 입력한다. Claude가 사용자의 목표와 풀려는 문제를 자기 말로 다시 정리한다.

```
/backbrief
/backbrief 사용자 활동 로그를 남기고 나중에 분석하고 싶다.
```

## freeze

`/freeze`를 입력하면 Claude와 워커는 `.temp_files/` 밖의 파일을 만들거나 고치거나 지우지 않는다. 파일 읽기와 분석, 조사는 계속할 수 있다. `.temp_files/` 안의 파일은 바꿀 수 있다.

```
/freeze
/freeze end 작업 시작해
/freeze end 아직 작업 시작하지는 마
```

`.temp_files/` 밖의 파일을 바꿔야 하면 Claude는 무엇을 바꿀지만 알린다. 실제 변경은 `/freeze end` 뒤에 한다. `/freeze end`를 입력하면 제한이 풀리고 프로젝트의 평소 규칙을 다시 따른다. 마지막으로 입력한 설정이 세션 끝까지 유지된다.

## grill-me

생각이 덜 정리된 일을 시작할 때 쓴다. 대화에서 하려는 일을 이미 이야기했다면 `/grill-me`만 입력하면 된다. 아직 말하지 않았다면 `/grill-me` 뒤에 적는다. Claude는 그 일을 사용자와 똑같이 이해할 때까지 사용자에게 한 번에 하나씩 질문한다.

```
/grill-me
/grill-me 사용자 활동 로그를 남기고 나중에 분석하고 싶다.
```

Claude는 질문마다 추천 답과 짧은 이유를 제시한다. 추천할 근거가 없으면 그 사실을 알린다. 코드나 웹에서 알 수 있는 것은 먼저 찾아본다. 사용자에게는 취향이나 우선순위처럼 조사로 알 수 없는 것만 묻는다.

사용자가 되물으면 Claude는 인터뷰를 멈추고 그 질문에 답한다. 필요한 조사와 분석도 먼저 한다. 답변에 인터뷰 질문을 덧붙이지 않는다. 사용자의 질문이 끝나면 새로 알게 된 내용을 반영해 보류했던 질문으로 돌아간다.

## wait-what

답변이 잘 와닿지 않을 때 `/wait-what`을 입력한다. Claude가 맥락을 조금 더 붙여서 직전 답변을 쉬운 한국어로 다시 설명한다.

```
/wait-what
/wait-what 핵심만
```

다른 언어로 받으려면 [SKILL.md](.claude/skills/wait-what/SKILL.md)의 본문과 `description`에 있는 "Korean"을 바꾼다.

## codex, gemini

`/codex`나 `/gemini`를 입력하면 Claude가 직전 답변과 관련 자료를 각각 Codex나 Gemini에 보낸다. 다시 쓴 답변을 그대로 보여 준다.

## 설치

본인이 쓰는 에이전트에게 이 저장소를 알려주고, 본인의 환경에 맞게 설치해달라고 부탁하자. 요새는 다 이렇게 한다.

- cldex와 cc-compact-view는 프로젝트의 `.claude/skills/`나 `~/.claude/skills/`에 폴더째 둔다. Claude Code는 그 위치의 두 스킬을 스스로 불러온다.
- context-doc은 프로젝트의 `.claude/skills/context-doc/`에만 둔다.
- context-doc을 쓰려면 Claude Code가 `CLAUDE.md`와 함께 `AGENTS.md`도 읽도록 설정한다.
- cldex와 context-doc을 쓰려면 Claude Code가 쓰는 PATH에 Node 26이 있어야 한다.
- Codex 워커나 `/codex`를 쓰려면 같은 PATH에 로그인한 codex CLI가 있어야 한다.
- Codex 워커를 쓰려면 `~/.codex/config.toml`에 `sandbox_mode = "workspace-write"`를 넣는다. Windows에서는 `codex.cmd`가 아닌 `codex.exe`여야 한다.
- Gemini 워커나 `/gemini`를 쓰려면 같은 PATH에 로그인한 Antigravity CLI(`agy`)가 있어야 한다.
- `/codex`와 `/gemini`는 `/bin/sh`가 필요하다. gemini는 숨김 폴더 `.agents/`도 함께 복사한다.
- cldex의 리뷰 워커는 프로젝트 `AGENTS.md`의 `## Comments` 절과 `## Code Changes` 절을 기준으로 검토한다. 이 두 절이 없으면 이 저장소의 [AGENTS.md](AGENTS.md)에서 복사해 넣는다.

## 라이선스

grill-me, wait-what, writing-for-agents는 [MIT 라이선스 고지](THIRD-PARTY-LICENSES.md)를 함께 복사한다. cc-compact-view의 [MIT 라이선스 고지](.claude/skills/cc-compact-view/LICENSE)는 폴더 안에 있다. 나머지는 [Unlicense](LICENSE)(퍼블릭 도메인)로 공개한다.
