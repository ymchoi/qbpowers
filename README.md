# qbpowers

매일 쓰는 스킬을 모아 둔 저장소다. 필요한 것만 골라 자기 프로젝트에 복사해 써라.

| 스킬 | 하는 일 |
|---|---|
| [backbrief](#backbrief) | 사용자의 목표와 풀려는 문제를 에이전트가 자기 말로 다시 정리한다. |
| [cldex](#cldex) | 메인 에이전트가 일을 종류별로 나누어 Claude, Codex, Gemini 워커에게 맡긴다. |
| [context-doc](#context-doc) | 대화 내용이 압축된 뒤에도 에이전트가 작업을 이어 가도록 자동으로 프로젝트 문서를 관리한다. |
| [freeze](#freeze) | `.temp_files/` 밖의 파일을 만들거나 고치거나 지우지 못하게 한다. |
| [grill-me](#grill-me) | 사용자가 하려는 일을 에이전트가 제대로 이해할 때까지 사용자에게 한 번에 하나씩 질문한다. |
| [wait-what](#wait-what) | 직전 답변을 쉬운 한국어로 다시 설명하도록 한다. |

스킬은 명령을 직접 입력할 때만 실행된다.

```
AGENTS.md, CLAUDE.md   개인 프로젝트에서 쓰는 규칙. 참고용이다. 위의 스킬들과 함께 쓰면 좋다.
```

설치는 [아래 안내](#설치)를 따른다.

## backbrief

에이전트가 하려는 일을 제대로 이해했는지 확인할 때 `/backbrief`를 입력한다. Claude가 사용자의 목표와 풀려는 문제를 자기 말로 다시 정리한다.

```
/backbrief
```

## cldex

`/cldex`로 설정을 고르면 Claude 메인 에이전트는 그 세션에서 일을 종류별로 나누어 워커에게 맡긴다. Claude는 사용자와 대화하며 일을 조율하고, 워커가 실제 작업을 한다.

Claude 워커는 `opus`, `fable` 서브에이전트다. Codex 워커는 codex app-server로 실행하는 `astra`, `sol`이다. Gemini 워커는 Antigravity CLI(`agy`)로 실행하는 `hydro`, `neon`이다.

### 설정

```
/cldex # 설정을 고르는 창을 연다.
/cldex <claude|codex|gemini>[-lighter|-light|-max] [fast|ultrafast] # codex-light를 추천한다.
/cldex none # 워커를 쓰지 않는다. 메인 에이전트가 직접 일한다.
/cldex off # cldex를 끈다. Claude Code의 평소 서브에이전트를 쓴다.
```

`codex` 계열의 설정 뒤에는 `fast`나 `ultrafast` 중 하나를 붙일 수 있다. 생략하면 표준 속도로 실행한다. `claude`와 `gemini` 계열은 속도 옵션을 받지 않는다.

설정은 그 세션에만 적용되고, 마지막으로 고른 설정을 따른다. 새 세션은 cldex가 꺼진 상태로 시작한다.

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
| Computer Use | 화면과 마우스, 키보드로 데스크톱이나 브라우저를 다루는 일. 한 번에 하나만 실행한다. |

`claude` 계열에서 Computer Use는 macOS에서만 Claude 워커가 맡는다. 다른 OS에서는 같은 단계의 `codex` 계열 설정에 따라 Codex 워커가 맡는다. `gemini` 계열에서는 OS와 상관없이 Codex 워커가 맡는다.

#### Claude 워커 중심

| 일 | claude-lighter | claude-light | claude | claude-max |
|---|---|---|---|---|
| Hard | opus high | opus xhigh | opus max | fable high |
| Deep Review | opus high | opus high | opus xhigh | opus max |
| Writing | opus medium | opus high | opus xhigh | opus max |
| General | opus medium | opus high | opus xhigh | opus max |
| Research | opus high | opus xhigh | opus max | opus max |
| Simple | opus medium | opus high | opus high | opus xhigh |
| Computer Use (macOS) | opus medium | opus high | opus high | opus high |
| Computer Use (다른 OS) | sol medium | sol medium | sol xhigh | sol xhigh |

#### Codex 워커만 사용

| 일 | codex-lighter | codex-light (추천) | codex | codex-max |
|---|---|---|---|---|
| Hard | sol xhigh | sol max | astra xhigh | astra xhigh |
| Deep Review | sol high | sol xhigh | sol max | astra xhigh |
| Writing | sol medium | sol high | sol xhigh | sol max |
| General | sol medium | sol high | sol xhigh | sol max |
| Research | sol xhigh | sol max | sol max | sol max |
| Simple | sol medium | sol medium | sol high | sol xhigh |
| Computer Use | sol medium | sol medium | sol xhigh | sol xhigh |

#### Gemini 워커 중심

| 일 | gemini-lighter | gemini-light | gemini | gemini-max |
|---|---|---|---|---|
| Hard | hydro xhigh | neon high | neon xhigh | neon xhigh |
| Deep Review | hydro xhigh | hydro xhigh | neon high | neon xhigh |
| Writing | hydro high | hydro high | hydro xhigh | neon high |
| General | hydro high | hydro high | hydro xhigh | neon high |
| Research | hydro xhigh | neon xhigh | neon xhigh | neon xhigh |
| Simple | hydro high | hydro high | hydro xhigh | neon high |
| Computer Use | sol medium | sol medium | sol xhigh | sol xhigh |

## context-doc

대화 내용이 압축돼도 작업을 이어 갈 수 있도록 Claude가 프로젝트 문서를 관리한다. 한 번 켜 두면 따로 시키지 않아도 Claude가 알아서 한다. 작업 중에 바뀐 규칙과 결정을 문서에 반영한다. 끝난 일은 진행 상황에서 지운다. 문서가 정해진 크기를 넘으면 줄이거나 나눈다.

문서는 영어로 관리된다. 기존 한국어 문서를 정리할 때도 영어로 옮기고, 영어로 쓰면 뜻이 틀리거나 모호해지는 곳만 한국어로 남긴다.

```
/context-doc <project path>
/context-doc <project path> review
/context-doc
/context-doc review
```

프로젝트 경로를 주면 세션이 끝날 때까지 그 프로젝트의 문서를 관리한다. 문서가 없으면 새로 만든다. 프로젝트의 `AGENTS.md`에 이 스킬의 문서 규칙이 없으면 기존 문서 구성을 정리한다. 이미 규칙이 있으면 문서를 읽고 검사한다.

`review`를 붙이면 문서 전체를 검토한다. 중복된 내용과 틀린 설명을 고친다. 근거만으로 정할 수 없는 내용 중 사용자가 정하기 전까지 잘못 따를 수 있는 것만 사용자에게 알린다.

경로를 생략하면 이 세션에서 앞서 지정한 프로젝트를 쓴다. 앞서 지정한 프로젝트가 없거나 여러 개면 어느 프로젝트인지 묻는다. 세션 중에는 이 스킬을 끌 수 없다.

## freeze

`/freeze`를 입력하면 Claude와 워커는 `.temp_files/` 밖의 파일을 만들거나 고치거나 지우지 않는다. 파일 읽기와 분석, 조사는 계속할 수 있다. `.temp_files/` 안의 파일은 바꿀 수 있다.

```
/freeze
/freeze end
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
```

다른 언어로 받으려면 [SKILL.md](.claude/skills/wait-what/SKILL.md)의 본문과 `description`에 있는 "Korean"을 바꾼다.

## 설치

본인이 쓰는 에이전트에게 이 저장소를 알려주고, 본인의 환경에 맞게 설치해달라고 부탁하자. 요새는 다 이렇게 한다.

- cldex는 프로젝트의 `.claude/skills/cldex/`나 `~/.claude/skills/cldex/`에 폴더째 둔다. Claude Code는 그 위치의 cldex를 스스로 불러온다.
- cldex를 쓰려면 Claude Code가 쓰는 PATH에 Node 26이 있어야 한다.
- Codex 워커를 쓰려면 같은 PATH에 로그인한 codex CLI가 있어야 하고, `~/.codex/config.toml`에 `sandbox_mode = "workspace-write"`를 넣는다. Windows에서는 `codex.cmd`가 아닌 `codex.exe`여야 한다.
- Gemini 워커를 쓰려면 같은 PATH에 로그인한 Antigravity CLI(`agy`)가 있어야 한다. macOS와 Windows에서만 쓸 수 있다. 무료 요금제에서는 `neon`을 쓸 수 없어서 모든 일을 맡길 수 있는 설정은 `gemini-lighter`뿐이다.
- context-doc을 쓰려면 프로젝트의 Python 환경에 `tiktoken`을 설치한다.
- cldex의 리뷰 워커는 프로젝트 `AGENTS.md`의 `## Comments` 절과 `## Code Changes` 절을 기준으로 검토한다. 이 두 절이 없으면 이 저장소의 [AGENTS.md](AGENTS.md)에서 복사해 넣는다.
- 내 환경에서는 이름을 붙여 띄운 서브에이전트가 지정한 effort를 무시했고, 결과도 4,000자에서 잘렸다. 그래서 [CLAUDE.md](CLAUDE.md)는 서브에이전트에 이름을 붙이지 못하게 한다.

## 라이선스

grill-me와 wait-what을 뺀 모든 파일은 [Unlicense](LICENSE)(퍼블릭 도메인)로 공개한다. 이 두 스킬은 [mattpocock/skills](https://github.com/mattpocock/skills)의 스킬을 고친 것이라 MIT 라이선스를 따른다. 두 스킬을 복사해 쓸 때는 [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md)의 고지도 함께 둔다.
